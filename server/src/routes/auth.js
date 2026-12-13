const crypto = require('crypto');
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const prisma = require('../db');
const config = require('../config');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { authLimiter } = require('../middleware/rateLimit');
const {
  signToken,
  signMfaChallenge,
  createSession,
  setSessionCookies,
  clearSessionCookies,
  requireAuth,
  requireCsrf,
} = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { badRequest, conflict, unauthorized, forbidden, isUniqueViolation } = require('../utils/errors');
const { serializeUser } = require('../serializers');
const { sha256 } = require('../utils/logger');
const { recordAudit } = require('../utils/audit');
const { dispatchNotification, isChannelConfigured } = require('../adapters/notificationProvider');
const totp = require('../utils/totp');

let dummyHash;
const getDummyHash = () => (dummyHash ||= bcrypt.hashSync('ryvon-dummy-password', config.bcryptRounds));

async function withDbRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (
      code === 'P1017' ||
      code === 'P1001' ||
      code === 'P1002' ||
      code === 'ECONNRESET' ||
      /closed the connection|Connection terminated|Can't reach database server/i.test(msg)
    ) {
      await new Promise((r) => setTimeout(r, 400));
      return await fn();
    }
    throw err;
  }
}

async function issueAuthToken({ userId, purpose, target, rawToken, ttlMinutes }) {
  // Invalidate prior unconsumed tokens for same purpose
  await prisma.authToken.updateMany({
    where: { userId, purpose, consumedAt: null },
    data: { consumedAt: new Date() },
  });
  return prisma.authToken.create({
    data: {
      userId,
      purpose,
      tokenHash: sha256(rawToken),
      target,
      expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
    },
  });
}

router.post('/register', authLimiter, validate({ body: schemas.register }), asyncHandler(async (req, res) => {
  const { name, email, password, phone, licenseNumber } = req.body;
  const passwordHash = await bcrypt.hash(password, config.bcryptRounds);
  let user;
  try {
    user = await withDbRetry(() =>
      prisma.user.create({
        data: { name, email, passwordHash, phone, licenseNumber, emailVerified: false, phoneVerified: false },
      })
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    throw err;
  }

  const rawVerifyToken = crypto.randomBytes(24).toString('hex');
  await issueAuthToken({
    userId: user.id,
    purpose: 'EMAIL_VERIFY',
    target: user.email,
    rawToken: rawVerifyToken,
    ttlMinutes: 30,
  });

  const baseUrl = config.appPublicUrl || '';
  const verifyUrl = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/profile?verifyEmail=${rawVerifyToken}` : rawVerifyToken;
  const notif = await dispatchNotification({
    userId: user.id,
    channel: 'EMAIL',
    template: 'EMAIL_VERIFICATION',
    recipient: user.email,
    payload: { name: user.name, verifyUrl, token: rawVerifyToken },
    idempotencyKey: `email-verify-${user.id}-${sha256(rawVerifyToken).slice(0, 12)}`,
  });

  const { session, rawSessionToken, csrfSecret, maxAgeMs } = await createSession({ user, req });
  setSessionCookies(res, {
    rawSessionToken,
    csrfSecret,
    maxAgeMs,
    sessionOnly: req.body.rememberMe === false,
  });
  const token = signToken(user.id, { sid: session.id, tv: user.tokenVersion });

  await recordAudit({
    req,
    actorId: user.id,
    actorRole: user.role,
    action: 'AUTH_REGISTER',
    resourceType: 'User',
    resourceId: user.id,
    metadata: { emailDeliveryStatus: notif.status },
  });

  res.status(201).json({
    data: {
      user: serializeUser(user),
      token,
      csrfToken: csrfSecret,
      verificationDeliveryStatus: notif.status,
      ...(config.env === 'test' || config.sandboxMode ? { devVerificationToken: rawVerifyToken } : {}),
    },
  });
}));

router.post('/login', authLimiter, validate({ body: schemas.login }), asyncHandler(async (req, res) => {
  const { email, password, totpCode } = req.body;
  const user = await withDbRetry(() => prisma.user.findUnique({ where: { email } }));
  const ok = Boolean(user && user.passwordHash) && (await bcrypt.compare(password, user.passwordHash));
  if (!user || !user.passwordHash || !ok) {
    if (!user) await bcrypt.compare(password, getDummyHash());
    throw unauthorized('Invalid email or password');
  }

  // If MFA is enabled (required for STAFF/ADMIN operations), enforce TOTP before issuing a session.
  if (user.mfaEnabled && user.mfaSecretEncrypted) {
    if (!totpCode) {
      return res.status(200).json({
        data: {
          mfaRequired: true,
          challengeToken: signMfaChallenge(user.id),
        },
      });
    }
    const secret = totp.decryptSecret(user.mfaSecretEncrypted, config.mfaEncryptionKey);
    if (!totp.verifyTotp(secret, totpCode)) {
      throw unauthorized('Invalid authenticator code');
    }
  }

  const { session, rawSessionToken, csrfSecret, maxAgeMs } = await createSession({ user, req });
  setSessionCookies(res, {
    rawSessionToken,
    csrfSecret,
    maxAgeMs,
    sessionOnly: req.body.rememberMe === false,
  });
  const token = signToken(user.id, { sid: session.id, tv: user.tokenVersion });

  await recordAudit({
    req,
    actorId: user.id,
    actorRole: user.role,
    action: 'AUTH_LOGIN',
    resourceType: 'UserSession',
    resourceId: session.id,
  });

  res.json({ data: { user: serializeUser(user), token, csrfToken: csrfSecret } });
}));

router.post('/login/mfa', authLimiter, validate({ body: schemas.mfaChallengeLogin }), asyncHandler(async (req, res) => {
  let payload;
  try {
    payload = jwt.verify(req.body.challengeToken, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    throw unauthorized('MFA challenge expired or invalid');
  }
  if (payload.purpose !== 'mfa_challenge') throw unauthorized('Invalid MFA challenge');
  const user = await prisma.user.findUnique({ where: { id: String(payload.sub) } });
  if (!user || !user.mfaEnabled || !user.mfaSecretEncrypted) throw unauthorized('MFA not active');

  const secret = totp.decryptSecret(user.mfaSecretEncrypted, config.mfaEncryptionKey);
  if (!totp.verifyTotp(secret, req.body.code)) {
    throw unauthorized('Invalid authenticator code');
  }

  const { session, rawSessionToken, csrfSecret, maxAgeMs } = await createSession({ user, req });
  setSessionCookies(res, {
    rawSessionToken,
    csrfSecret,
    maxAgeMs,
    sessionOnly: req.body.rememberMe === false,
  });
  const token = signToken(user.id, { sid: session.id, tv: user.tokenVersion });

  await recordAudit({
    req,
    actorId: user.id,
    actorRole: user.role,
    action: 'AUTH_MFA_LOGIN',
    resourceType: 'UserSession',
    resourceId: session.id,
  });

  res.json({ data: { user: serializeUser(user), token, csrfToken: csrfSecret } });
}));

router.get('/me', requireAuth, (req, res) => {
  res.json({
    data: {
      user: serializeUser(req.user),
      csrfToken: req.session ? req.session.csrfSecret : undefined,
    },
  });
});

router.post('/logout', requireAuth, requireCsrf, asyncHandler(async (req, res) => {
  if (req.session) {
    await prisma.userSession.update({
      where: { id: req.session.id },
      data: { revokedAt: new Date() },
    });
    await recordAudit({
      req,
      action: 'AUTH_LOGOUT',
      resourceType: 'UserSession',
      resourceId: req.session.id,
    });
  }
  clearSessionCookies(res);
  res.json({ data: { loggedOut: true } });
}));

router.post('/logout-all', requireAuth, requireCsrf, asyncHandler(async (req, res) => {
  await prisma.$transaction([
    prisma.userSession.updateMany({
      where: { userId: req.user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
    prisma.user.update({
      where: { id: req.user.id },
      data: { tokenVersion: { increment: 1 } },
    }),
  ]);
  clearSessionCookies(res);
  await recordAudit({ req, action: 'AUTH_LOGOUT_ALL', resourceType: 'User', resourceId: req.user.id });
  res.json({ data: { revokedAll: true } });
}));

router.get('/sessions', requireAuth, asyncHandler(async (req, res) => {
  const sessions = await prisma.userSession.findMany({
    where: { userId: req.user.id, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { lastSeenAt: 'desc' },
    select: { id: true, userAgent: true, ipAddress: true, lastSeenAt: true, createdAt: true, expiresAt: true },
  });
  res.json({
    data: sessions.map((s) => ({
      ...s,
      isCurrent: Boolean(req.session && req.session.id === s.id),
    })),
  });
}));

router.delete('/sessions/:id', requireAuth, requireCsrf, validate({ params: schemas.uuidParam }), asyncHandler(async (req, res) => {
  const session = await prisma.userSession.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!session) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Session not found' } });
  await prisma.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
  await recordAudit({ req, action: 'SESSION_REVOKED', resourceType: 'UserSession', resourceId: session.id });
  res.json({ data: { revoked: true } });
}));

// ---- Email Verification ----
router.post('/verify-email/request', authLimiter, requireAuth, requireCsrf, asyncHandler(async (req, res) => {
  if (req.user.emailVerified) {
    return res.json({ data: { alreadyVerified: true, emailVerified: true } });
  }
  if (!isChannelConfigured('EMAIL')) {
    return res.status(503).json({
      error: {
        code: 'EMAIL_PROVIDER_UNAVAILABLE',
        message: 'Email verification delivery is not configured on this server.',
      },
    });
  }
  const rawToken = crypto.randomBytes(24).toString('hex');
  await issueAuthToken({
    userId: req.user.id,
    purpose: 'EMAIL_VERIFY',
    target: req.user.email,
    rawToken,
    ttlMinutes: 30,
  });
  const baseUrl = config.appPublicUrl || '';
  const verifyUrl = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/profile?verifyEmail=${rawToken}` : rawToken;
  const notif = await dispatchNotification({
    userId: req.user.id,
    channel: 'EMAIL',
    template: 'EMAIL_VERIFICATION',
    recipient: req.user.email,
    payload: { name: req.user.name, verifyUrl, token: rawToken },
    idempotencyKey: `email-verify-req-${req.user.id}-${sha256(rawToken).slice(0, 12)}`,
  });
  if (notif.status === 'PROVIDER_UNAVAILABLE' || notif.status === 'FAILED') {
    return res.status(503).json({
      error: {
        code: 'EMAIL_PROVIDER_UNAVAILABLE',
        message: 'Email verification delivery is unavailable.',
      },
    });
  }
  res.json({
    data: {
      deliveryStatus: notif.status,
      ...(config.env === 'test' || config.sandboxMode ? { devVerificationToken: rawToken } : {}),
    },
  });
}));

router.post('/verify-email/confirm', authLimiter, validate({ body: schemas.verifyTokenConfirm }), asyncHandler(async (req, res) => {
  const tokenRow = await prisma.authToken.findFirst({
    where: {
      purpose: 'EMAIL_VERIFY',
      tokenHash: sha256(req.body.token),
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (!tokenRow) throw badRequest('Invalid or expired verification token');

  const [, updatedUser] = await prisma.$transaction([
    prisma.authToken.update({ where: { id: tokenRow.id }, data: { consumedAt: new Date() } }),
    prisma.user.update({
      where: { id: tokenRow.userId },
      data: { emailVerified: true, emailVerifiedAt: new Date() },
    }),
  ]);
  await recordAudit({
    req,
    actorId: updatedUser.id,
    actorRole: updatedUser.role,
    action: 'EMAIL_VERIFIED',
    resourceType: 'User',
    resourceId: updatedUser.id,
  });
  res.json({ data: { emailVerified: true, user: serializeUser(updatedUser) } });
}));

// ---- Phone Verification ----
router.post('/verify-phone/request', authLimiter, requireAuth, requireCsrf, validate({ body: schemas.verifyPhoneRequest }), asyncHandler(async (req, res) => {
  if (!isChannelConfigured('SMS')) {
    return res.status(503).json({
      error: {
        code: 'SMS_PROVIDER_UNAVAILABLE',
        message: 'SMS verification provider is not configured. Phone OTP cannot be delivered in this environment.',
      },
    });
  }
  const otp = String(crypto.randomInt(100000, 1000000));
  await issueAuthToken({
    userId: req.user.id,
    purpose: 'PHONE_OTP',
    target: req.body.phone,
    rawToken: otp,
    ttlMinutes: 10,
  });
  const notif = await dispatchNotification({
    userId: req.user.id,
    channel: 'SMS',
    template: 'PHONE_OTP',
    recipient: req.body.phone,
    payload: { otp },
    idempotencyKey: `phone-otp-${req.user.id}-${Date.now()}`,
  });
  if (notif.status === 'PROVIDER_UNAVAILABLE') {
    return res.status(503).json({
      error: {
        code: 'SMS_PROVIDER_UNAVAILABLE',
        message: 'SMS verification provider is not configured. Phone OTP cannot be delivered in this environment.',
      },
    });
  }
  res.json({
    data: {
      deliveryStatus: notif.status,
      ...(config.env === 'test' || config.sandboxMode ? { devOtp: otp } : {}),
    },
  });
}));

router.post('/verify-phone/confirm', authLimiter, requireAuth, requireCsrf, validate({ body: schemas.verifyTokenConfirm }), asyncHandler(async (req, res) => {
  const pending = await prisma.authToken.findFirst({
    where: { userId: req.user.id, purpose: 'PHONE_OTP', consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!pending || pending.attempts >= 5) {
    throw badRequest('OTP expired or maximum attempts exceeded. Request a new code.');
  }
  if (pending.tokenHash !== sha256(req.body.token)) {
    await prisma.authToken.update({ where: { id: pending.id }, data: { attempts: { increment: 1 } } });
    throw badRequest('Invalid verification code');
  }
  const [, updatedUser] = await prisma.$transaction([
    prisma.authToken.update({ where: { id: pending.id }, data: { consumedAt: new Date() } }),
    prisma.user.update({
      where: { id: req.user.id },
      data: { phone: pending.target, phoneVerified: true, phoneVerifiedAt: new Date() },
    }),
  ]);
  await recordAudit({ req, action: 'PHONE_VERIFIED', resourceType: 'User', resourceId: updatedUser.id });
  res.json({ data: { phoneVerified: true, user: serializeUser(updatedUser) } });
}));

// ---- Password Recovery (Generic non-enumerating responses + single-use expiring tokens; requires email delivery) ----
router.post('/forgot-password', authLimiter, validate({ body: schemas.forgotPassword }), asyncHandler(async (req, res) => {
  if (!isChannelConfigured('EMAIL')) {
    return res.status(503).json({
      error: {
        code: 'EMAIL_PROVIDER_UNAVAILABLE',
        message: 'Account recovery is unavailable because email delivery is not configured.',
      },
    });
  }
  const genericResponse = {
    message: 'If an account exists for that email address, password recovery instructions have been queued.',
  };
  const user = await prisma.user.findUnique({ where: { email: req.body.email } });
  if (!user) {
    return res.json({ data: genericResponse });
  }
  const rawToken = crypto.randomBytes(24).toString('hex');
  await issueAuthToken({
    userId: user.id,
    purpose: 'PASSWORD_RESET',
    target: user.email,
    rawToken,
    ttlMinutes: 20,
  });
  const baseUrl = config.appPublicUrl || '';
  const resetUrl = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/login?resetToken=${rawToken}` : rawToken;
  const notif = await dispatchNotification({
    userId: user.id,
    channel: 'EMAIL',
    template: 'PASSWORD_RESET',
    recipient: user.email,
    payload: { resetUrl, token: rawToken },
    idempotencyKey: `pwd-reset-${user.id}-${sha256(rawToken).slice(0, 12)}`,
  });
  if (notif.status === 'PROVIDER_UNAVAILABLE') {
    return res.status(503).json({
      error: {
        code: 'EMAIL_PROVIDER_UNAVAILABLE',
        message: 'Account recovery is unavailable because email delivery is not configured.',
      },
    });
  }

  await recordAudit({
    req,
    actorId: user.id,
    actorRole: user.role,
    action: 'PASSWORD_RESET_REQUESTED',
    resourceType: 'User',
    resourceId: user.id,
    metadata: { deliveryStatus: notif.status },
  });

  res.json({
    data: {
      ...genericResponse,
      deliveryStatus: notif.status,
      ...(config.env === 'test' || config.sandboxMode ? { devResetToken: rawToken } : {}),
    },
  });
}));

router.post('/reset-password', authLimiter, validate({ body: schemas.resetPasswordConfirm }), asyncHandler(async (req, res) => {
  const tokenRow = await prisma.authToken.findFirst({
    where: {
      purpose: 'PASSWORD_RESET',
      tokenHash: sha256(req.body.token),
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (!tokenRow) throw badRequest('Invalid or expired password reset token');

  const passwordHash = await bcrypt.hash(req.body.newPassword, config.bcryptRounds);
  await prisma.$transaction([
    prisma.authToken.update({ where: { id: tokenRow.id }, data: { consumedAt: new Date() } }),
    prisma.user.update({
      where: { id: tokenRow.userId },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    }),
    prisma.userSession.updateMany({
      where: { userId: tokenRow.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  ]);
  clearSessionCookies(res);
  await recordAudit({
    req,
    actorId: tokenRow.userId,
    action: 'PASSWORD_RESET_COMPLETED',
    resourceType: 'User',
    resourceId: tokenRow.userId,
  });
  res.json({ data: { message: 'Password updated and all prior sessions revoked. Please sign in.' } });
}));

router.post('/change-password', requireAuth, requireCsrf, validate({ body: schemas.changePassword }), asyncHandler(async (req, res) => {
  const ok = Boolean(req.user.passwordHash) && (await bcrypt.compare(req.body.currentPassword, req.user.passwordHash));
  if (!ok) throw unauthorized('Current password is incorrect');
  const passwordHash = await bcrypt.hash(req.body.newPassword, config.bcryptRounds);
  await prisma.$transaction([
    prisma.user.update({
      where: { id: req.user.id },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    }),
    prisma.userSession.updateMany({
      where: { userId: req.user.id, revokedAt: null, ...(req.session ? { id: { not: req.session.id } } : {}) },
      data: { revokedAt: new Date() },
    }),
  ]);
  await recordAudit({ req, action: 'PASSWORD_CHANGED', resourceType: 'User', resourceId: req.user.id });
  res.json({ data: { message: 'Password updated successfully. Other sessions have been signed out.' } });
}));

// ---- TOTP MFA for Staff/Admins & Security-Conscious Riders ----
router.post('/mfa/setup', requireAuth, requireCsrf, asyncHandler(async (req, res) => {
  const secret = totp.generateSecret();
  const encrypted = totp.encryptSecret(secret, config.mfaEncryptionKey);
  await prisma.user.update({
    where: { id: req.user.id },
    data: { mfaSecretEncrypted: encrypted },
  });
  await recordAudit({ req, action: 'MFA_SETUP_INITIATED', resourceType: 'User', resourceId: req.user.id });
  res.json({
    data: {
      secret,
      otpauthUri: totp.buildOtpAuthUri({ secret, email: req.user.email }),
    },
  });
}));

router.post('/mfa/verify', requireAuth, requireCsrf, validate({ body: schemas.mfaVerify }), asyncHandler(async (req, res) => {
  if (!req.user.mfaSecretEncrypted) throw badRequest('Run MFA setup before verifying');
  const secret = totp.decryptSecret(req.user.mfaSecretEncrypted, config.mfaEncryptionKey);
  if (!totp.verifyTotp(secret, req.body.code)) throw badRequest('Invalid 6-digit authenticator code');
  const updated = await prisma.user.update({
    where: { id: req.user.id },
    data: { mfaEnabled: true },
  });
  await recordAudit({ req, action: 'MFA_ENABLED', resourceType: 'User', resourceId: req.user.id });
  res.json({ data: { mfaEnabled: true, user: serializeUser(updated) } });
}));

router.post('/mfa/disable', requireAuth, requireCsrf, validate({ body: schemas.mfaVerify }), asyncHandler(async (req, res) => {
  if (config.staffMfaRequired && (req.user.role === 'STAFF' || req.user.role === 'ADMIN')) {
    throw forbidden('STAFF_MFA_REQUIRED', 'Staff and administrator accounts cannot disable MFA while STAFF_MFA_REQUIRED is enabled.');
  }
  if (!req.user.mfaSecretEncrypted) throw badRequest('MFA is not enabled');
  const secret = totp.decryptSecret(req.user.mfaSecretEncrypted, config.mfaEncryptionKey);
  if (!totp.verifyTotp(secret, req.body.code)) throw badRequest('Invalid 6-digit authenticator code');
  const updated = await prisma.user.update({
    where: { id: req.user.id },
    data: { mfaEnabled: false, mfaSecretEncrypted: null },
  });
  await recordAudit({ req, action: 'MFA_DISABLED', resourceType: 'User', resourceId: req.user.id });
  res.json({ data: { mfaEnabled: false, user: serializeUser(updated) } });
}));

// Explicit OAuth disabled notice (never creates fake OAuth identities)
router.get('/oauth/status', (req, res) => {
  res.json({
    data: {
      googleEnabled: false,
      appleEnabled: false,
      reason: 'OAuth providers are disabled until real client credentials, redirect URIs, and callback verification are configured.',
    },
  });
});

router.get('/capabilities', (req, res) => {
  res.json({
    data: {
      emailConfigured: isChannelConfigured('EMAIL'),
      smsConfigured: isChannelConfigured('SMS'),
      recoveryAvailable: isChannelConfigured('EMAIL'),
      oauthConfigured: false,
      staffMfaRequired: Boolean(config.staffMfaRequired),
    },
  });
});

module.exports = router;
