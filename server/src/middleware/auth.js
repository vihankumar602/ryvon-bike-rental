const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../db');
const { unauthorized, forbidden } = require('../utils/errors');
const asyncHandler = require('../utils/asyncHandler');
const { sha256 } = require('../utils/logger');

const SESSION_COOKIE_NAME = 'ryvon_sid';
const CSRF_COOKIE_NAME = 'ryvon_csrf';

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function setSessionCookies(res, { rawSessionToken, csrfSecret, maxAgeMs, sessionOnly = false }) {
  const secureAttr = config.isProd ? '; Secure' : '';
  const maxAgeAttr = sessionOnly ? '' : `; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
  res.append(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawSessionToken)}; Path=/; HttpOnly; SameSite=Lax${maxAgeAttr}${secureAttr}`
  );
  res.append(
    'Set-Cookie',
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfSecret)}; Path=/; SameSite=Lax${maxAgeAttr}${secureAttr}`
  );
}

function clearSessionCookies(res) {
  const secureAttr = config.isProd ? '; Secure' : '';
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`);
  res.append('Set-Cookie', `${CSRF_COOKIE_NAME}=; Path=/; SameSite=Lax; Max-Age=0${secureAttr}`);
}

const signToken = (userId, extraClaims = {}) =>
  jwt.sign({ sub: userId, ...extraClaims }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: config.jwtExpiresIn,
  });

const signMfaChallenge = (userId) =>
  jwt.sign({ sub: userId, purpose: 'mfa_challenge' }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '10m',
  });

async function createSession({ user, req }) {
  const rawSessionToken = crypto.randomBytes(32).toString('hex');
  const csrfSecret = crypto.randomBytes(24).toString('hex');
  const ttlMs = config.sessionTtlHours * 3600 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs);

  const session = await prisma.userSession.create({
    data: {
      userId: user.id,
      tokenHash: sha256(rawSessionToken),
      csrfSecret,
      userAgent: req && req.headers['user-agent'] ? String(req.headers['user-agent']).slice(0, 250) : null,
      ipAddress: req ? req.ip : null,
      expiresAt,
    },
  });

  return { session, rawSessionToken, csrfSecret, maxAgeMs: ttlMs };
}

/**
 * Authenticates via HttpOnly session cookie (primary browser design) OR Authorization: Bearer <jwt>.
 * Enforces session revocation, expiry, and tokenVersion checks.
 */
const requireAuth = asyncHandler(async (req, res, next) => {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  const header = req.headers.authorization || '';
  const [scheme, bearerToken] = header.split(' ');

  if (cookieToken) {
    const session = await prisma.userSession.findUnique({
      where: { tokenHash: sha256(cookieToken) },
      include: { user: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= new Date() || !session.user) {
      throw unauthorized('Session expired or revoked');
    }
    req.user = session.user;
    req.session = session;
    req.authMethod = 'cookie';
    // Best-effort lastSeen update without blocking request
    prisma.userSession
      .update({ where: { id: session.id }, data: { lastSeenAt: new Date() } })
      .catch(() => {});
    return next();
  }

  if (scheme === 'Bearer' && bearerToken) {
    let payload;
    try {
      payload = jwt.verify(bearerToken, config.jwtSecret, { algorithms: ['HS256'] });
    } catch {
      throw unauthorized('Invalid or expired token');
    }
    if (payload.purpose === 'mfa_challenge') {
      throw unauthorized('Complete MFA verification before accessing protected resources');
    }
    const user = await prisma.user.findUnique({ where: { id: String(payload.sub) } });
    if (!user) throw unauthorized('Invalid or expired token');
    if (typeof payload.tv === 'number' && payload.tv !== user.tokenVersion) {
      throw unauthorized('Session has been revoked');
    }
    if (payload.sid) {
      const session = await prisma.userSession.findUnique({ where: { id: String(payload.sid) } });
      if (!session || session.revokedAt || session.expiresAt <= new Date()) {
        throw unauthorized('Session expired or revoked');
      }
      req.session = session;
    }
    req.user = user;
    req.authMethod = 'bearer';
    return next();
  }

  throw unauthorized();
});

const optionalAuth = asyncHandler(async (req, res, next) => {
  try {
    await new Promise((resolve, reject) => {
      requireAuth(req, res, (err) => (err ? reject(err) : resolve()));
    });
  } catch {
    req.user = null;
    req.session = null;
  }
  next();
});

/**
 * Double-submit CSRF guard for cookie-authenticated state-changing endpoints.
 * Skipped only for non-browser Bearer clients or explicitly exempted webhook routes.
 */
function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.authMethod !== 'cookie') return next();
  const headerToken = req.headers['x-csrf-token'];
  const cookies = parseCookies(req.headers.cookie);
  const cookieCsrf = cookies[CSRF_COOKIE_NAME];
  if (!headerToken || !cookieCsrf || !req.session) {
    return next(forbidden('CSRF_TOKEN_INVALID', 'Missing or invalid CSRF token'));
  }
  const a = Buffer.from(String(headerToken));
  const b = Buffer.from(String(req.session.csrfSecret));
  const c = Buffer.from(String(cookieCsrf));
  if (
    a.length !== b.length ||
    a.length !== c.length ||
    !crypto.timingSafeEqual(a, b) ||
    !crypto.timingSafeEqual(a, c)
  ) {
    return next(forbidden('CSRF_TOKEN_INVALID', 'Missing or invalid CSRF token'));
  }
  return next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) {
      return next(forbidden('INSUFFICIENT_ROLE', 'Staff or administrator permissions required'));
    }
    if (config.staffMfaRequired && (req.user.role === 'STAFF' || req.user.role === 'ADMIN') && !req.user.mfaEnabled) {
      return next(
        forbidden(
          'STAFF_MFA_REQUIRED',
          'Multi-factor authentication (TOTP) must be enabled on your staff/admin account before accessing operations tools.'
        )
      );
    }
    return next();
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  parseCookies,
  setSessionCookies,
  clearSessionCookies,
  signToken,
  signMfaChallenge,
  createSession,
  requireAuth,
  optionalAuth,
  requireCsrf,
  requireRole,
};
