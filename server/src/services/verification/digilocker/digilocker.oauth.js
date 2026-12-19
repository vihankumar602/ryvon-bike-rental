const crypto = require('crypto');
const prisma = require('../../../db');
const config = require('../../../config');
const logger = require('../../../utils/logger');
const { encryptText, decryptText, sha256Hex, generatePkcePair } = require('../crypto.utils');

const STATE_TTL_MS = 15 * 60 * 1000; // 15 minutes

function isValidRedirectUri(uri) {
  if (!uri) return false;
  try {
    const parsed = new URL(uri);
    if (config.isProd) return parsed.protocol === 'https:';
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname));
  } catch {
    return false;
  }
}

function getDigilockerConfigStatus() {
  const missing = [];
  if (!config.digilockerClientId) missing.push('DIGILOCKER_CLIENT_ID');
  if (!config.digilockerClientSecret) missing.push('DIGILOCKER_CLIENT_SECRET');
  if (!config.digilockerRedirectUri || !isValidRedirectUri(config.digilockerRedirectUri)) {
    missing.push('DIGILOCKER_REDIRECT_URI');
  }
  return {
    configured: missing.length === 0,
    missing,
    baseUrl: (config.digilockerBaseUrl || 'https://digilocker.meripehchaan.gov.in').replace(/\/+$/, ''),
  };
}

/**
 * Initiates official DigiLocker OAuth 2.0 + PKCE (S256) authorization flow with cryptographic state & nonce.
 * Never exposes client secrets or code_verifier to the browser.
 */
async function initiateAuthorization({ userId, scope }) {
  const status = getDigilockerConfigStatus();
  if (!status.configured) {
    return {
      ok: false,
      status: 'PENDING_CONFIGURATION',
      reasonCode: 'DIGILOCKER_NOT_CONFIGURED',
      message: `DigiLocker partner integration requires ${status.missing.join(', ')} to be configured on the server.`,
    };
  }

  const rawState = crypto.randomBytes(32).toString('hex');
  const rawNonce = crypto.randomBytes(24).toString('hex');
  const { codeVerifier, codeChallenge, codeChallengeMethod } = generatePkcePair();
  const encryptedVerifier = encryptText(codeVerifier, config.kycEncryptionKey);

  const session = await prisma.digilockerSession.create({
    data: {
      userId,
      stateHash: sha256Hex(rawState),
      codeVerifierEncrypted: encryptedVerifier,
      scope: scope || config.digilockerScope || null,
      status: 'PENDING',
    },
  });

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.digilockerClientId,
    redirect_uri: config.digilockerRedirectUri,
    state: rawState,
    nonce: rawNonce,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
  });
  const effectiveScope = scope || config.digilockerScope;
  if (effectiveScope) params.set('scope', effectiveScope);

  return {
    ok: true,
    sessionId: session.id,
    authorizationUrl: `${status.baseUrl}/public/oauth2/1/authorize?${params.toString()}`,
    expiresInSeconds: Math.floor(STATE_TTL_MS / 1000),
  };
}

/**
 * Exchanges DigiLocker OAuth authorization code for an access token server-side using PKCE code_verifier.
 */
async function exchangeCodeForToken({ code, state, userId = null }) {
  const cfg = getDigilockerConfigStatus();
  if (!cfg.configured) {
    return {
      ok: false,
      status: 'PENDING_CONFIGURATION',
      reasonCode: 'DIGILOCKER_NOT_CONFIGURED',
      message: 'DigiLocker credentials are not configured on this server.',
    };
  }
  if (!code || !state) {
    return { ok: false, status: 'REJECTED', reasonCode: 'INVALID_OAUTH_CALLBACK', message: 'Missing authorization code or state.' };
  }

  const session = await prisma.digilockerSession.findUnique({
    where: { stateHash: sha256Hex(state) },
  });

  if (!session || session.status !== 'PENDING' || session.consumedAt) {
    return { ok: false, status: 'REJECTED', reasonCode: 'INVALID_OAUTH_STATE', message: 'Authorization state is invalid or already used.' };
  }
  if (userId && session.userId !== userId) {
    return { ok: false, status: 'REJECTED', reasonCode: 'OAUTH_USER_MISMATCH', message: 'OAuth session does not belong to the signed-in rider.' };
  }
  if (Date.now() - new Date(session.createdAt).getTime() > STATE_TTL_MS) {
    await prisma.digilockerSession.update({ where: { id: session.id }, data: { status: 'EXPIRED' } });
    return { ok: false, status: 'EXPIRED', reasonCode: 'OAUTH_STATE_EXPIRED', message: 'DigiLocker authorization session expired. Please retry.' };
  }

  const codeVerifier = decryptText(session.codeVerifierEncrypted, config.kycEncryptionKey);
  if (!codeVerifier) {
    return { ok: false, status: 'TEMPORARILY_UNAVAILABLE', reasonCode: 'PKCE_DECRYPT_FAILED', message: 'Unable to validate PKCE verifier.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
      client_id: config.digilockerClientId,
      client_secret: config.digilockerClientSecret,
      redirect_uri: config.digilockerRedirectUri,
      code_verifier: codeVerifier,
    });

    const res = await fetch(`${cfg.baseUrl}/public/oauth2/1/token`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      logger.warn('digilocker.token_exchange_failed', { status: res.status });
      await prisma.digilockerSession.update({ where: { id: session.id }, data: { status: 'EXPIRED', consumedAt: new Date() } });
      return {
        ok: false,
        status: res.status === 401 || res.status === 400 ? 'REJECTED' : 'TEMPORARILY_UNAVAILABLE',
        reasonCode: data.error || `DIGILOCKER_TOKEN_HTTP_${res.status}`,
        message: 'DigiLocker authorization code exchange failed.',
      };
    }

    const expiresInSec = Math.max(60, Number(data.expires_in) || 3600);
    const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000);

    const updated = await prisma.digilockerSession.update({
      where: { id: session.id },
      data: {
        status: 'ACTIVE',
        consumedAt: new Date(),
        accessTokenEncrypted: encryptText(data.access_token, config.kycEncryptionKey),
        refreshTokenEncrypted: data.refresh_token ? encryptText(data.refresh_token, config.kycEncryptionKey) : null,
        digilockerId: data.digilockerid ? String(data.digilockerid).slice(0, 64) : null,
        tokenExpiresAt,
      },
    });

    return {
      ok: true,
      userId: updated.userId,
      sessionId: updated.id,
      expiresAt: tokenExpiresAt.toISOString(),
      holderName: data.name || null,
      holderDob: data.dob || null,
    };
  } catch (err) {
    logger.warn('digilocker.token_exchange_error', { message: err.message });
    return {
      ok: false,
      status: 'TEMPORARILY_UNAVAILABLE',
      reasonCode: err.name === 'AbortError' ? 'DIGILOCKER_TIMEOUT' : 'DIGILOCKER_UNREACHABLE',
      message: 'DigiLocker service timed out or was unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function getActiveSessionWithToken(userId) {
  const session = await prisma.digilockerSession.findFirst({
    where: {
      userId,
      status: 'ACTIVE',
      revokedAt: null,
      tokenExpiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!session || !session.accessTokenEncrypted) return null;
  const accessToken = decryptText(session.accessTokenEncrypted, config.kycEncryptionKey);
  if (!accessToken) return null;
  return { session, accessToken };
}

async function revokeSession(userId) {
  const active = await getActiveSessionWithToken(userId);
  const cfg = getDigilockerConfigStatus();

  if (active && cfg.configured) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      await fetch(`${cfg.baseUrl}/public/oauth2/1/revoke`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: active.accessToken,
          client_id: config.digilockerClientId,
          client_secret: config.digilockerClientSecret,
        }).toString(),
      }).catch(() => {});
    } finally {
      clearTimeout(timeout);
    }
  }

  await prisma.digilockerSession.updateMany({
    where: { userId, status: { in: ['PENDING', 'ACTIVE'] }, revokedAt: null },
    data: {
      status: 'REVOKED',
      revokedAt: new Date(),
      accessTokenEncrypted: null,
      refreshTokenEncrypted: null,
    },
  });
  return { revoked: true };
}

module.exports = {
  getDigilockerConfigStatus,
  initiateAuthorization,
  exchangeCodeForToken,
  getActiveSessionWithToken,
  revokeSession,
};
