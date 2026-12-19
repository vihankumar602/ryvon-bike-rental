// Indian mobile number validation & real SMS OTP verification test suite (all 16 required scenarios).
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://ryvon_test:ryvon_test@127.0.0.1:5432/ryvon_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ryvon-test-jwt-secret-key-min-32-bytes-ok';
process.env.MFA_ENCRYPTION_KEY = process.env.MFA_ENCRYPTION_KEY || 'ryvon-test-mfa-encryption-secret-32-bytes';
process.env.KYC_ENCRYPTION_KEY = process.env.KYC_ENCRYPTION_KEY || 'ryvon-test-kyc-encryption-secret-32-bytes';
process.env.AUTH_RATE_LIMIT_MAX = '500';
process.env.SANDBOX_MODE = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

const config = require('../src/config');
const prisma = require('../src/db');
const app = require('../src/app');
const { sha256 } = require('../src/utils/logger');

const state = {
  users: new Map(),
  sessions: new Map(),
  phoneVerifications: new Map(),
  auditLogs: [],
};

const originalFetch = global.fetch;

function resetState() {
  for (const v of Object.values(state)) {
    if (v instanceof Map) v.clear();
    else if (Array.isArray(v)) v.length = 0;
  }

  state.users.set('11111111-1111-4111-8111-111111111111', {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Rider One',
    email: 'rider1@ryvon.test',
    role: 'RIDER',
    phone: null,
    phoneCountryCode: '+91',
    phoneVerified: false,
    phoneVerifiedAt: null,
    phoneVerificationStatus: 'NOT_ADDED',
    phoneProviderRef: null,
    emailVerified: true,
    mfaEnabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });

  state.users.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Rider Two',
    email: 'rider2@ryvon.test',
    role: 'RIDER',
    phone: '9988776655',
    phoneCountryCode: '+91',
    phoneVerified: true,
    phoneVerifiedAt: new Date(),
    phoneVerificationStatus: 'VERIFIED',
    phoneProviderRef: 'msg91_existing',
    emailVerified: true,
    mfaEnabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });
}

function attachStubs() {
  prisma.$transaction = async (ops) => {
    if (Array.isArray(ops)) return Promise.all(ops);
    if (typeof ops === 'function') return ops(prisma);
    return ops;
  };

  prisma.user.findUnique = async ({ where }) => {
    if (where.id) return state.users.get(where.id) || null;
    if (where.email) return [...state.users.values()].find((u) => u.email === where.email) || null;
    return null;
  };

  prisma.user.findFirst = async ({ where }) => {
    return (
      [...state.users.values()].find((u) => {
        if (where.id?.not && u.id === where.id.not) return false;
        if (where.phoneVerified !== undefined && Boolean(u.phoneVerified) !== where.phoneVerified) return false;
        if (where.phone?.in && !where.phone.in.includes(u.phone)) return false;
        return true;
      }) || null
    );
  };

  prisma.user.update = async ({ where, data }) => {
    const u = state.users.get(where.id);
    if (!u) return null;
    Object.assign(u, data, { updatedAt: new Date() });
    return u;
  };

  prisma.userSession.findUnique = async ({ where, include }) => {
    const s = [...state.sessions.values()].find((x) => x.id === where.id || x.tokenHash === where.tokenHash) || null;
    if (!s) return null;
    return include?.user ? { ...s, user: state.users.get(s.userId) } : s;
  };

  prisma.userSession.update = async ({ where, data }) => {
    const s = state.sessions.get(where.id);
    if (s) Object.assign(s, data);
    return s;
  };

  prisma.auditLog.create = async ({ data }) => {
    const r = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
    state.auditLogs.push(r);
    return r;
  };

  prisma.phoneVerification.findFirst = async ({ where, orderBy }) => {
    let matches = [...state.phoneVerifications.values()].filter((pv) => {
      if (where.userId && pv.userId !== where.userId) return false;
      if (where.phone && pv.phone !== where.phone) return false;
      if (where.status && pv.status !== where.status) return false;
      return true;
    });
    if (orderBy?.createdAt === 'desc') {
      matches.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    return matches[0] || null;
  };

  prisma.phoneVerification.create = async ({ data }) => {
    const row = {
      id: crypto.randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
      verifiedAt: null,
      failureReason: null,
      ...data,
    };
    state.phoneVerifications.set(row.id, row);
    return row;
  };

  prisma.phoneVerification.update = async ({ where, data }) => {
    const row = state.phoneVerifications.get(where.id);
    if (row) Object.assign(row, data, { updatedAt: new Date() });
    return row;
  };

  prisma.phoneVerification.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const row of state.phoneVerifications.values()) {
      if (where.userId && row.userId !== where.userId) continue;
      if (where.status && row.status !== where.status) continue;
      Object.assign(row, data, { updatedAt: new Date() });
      count++;
    }
    return { count };
  };
}

function issueCookieAuth(userId, expired = false) {
  const rawSid = crypto.randomBytes(24).toString('hex');
  const csrfSecret = crypto.randomBytes(16).toString('hex');
  const sid = crypto.randomUUID();
  state.sessions.set(sid, {
    id: sid,
    userId,
    tokenHash: sha256(rawSid),
    csrfSecret,
    expiresAt: new Date(Date.now() + (expired ? -60000 : 3600000)),
    revokedAt: null,
  });
  return {
    cookieHeader: `ryvon_sid=${rawSid}; ryvon_csrf=${csrfSecret}`,
    csrfSecret,
  };
}

function configureMsg91() {
  config.sandboxMode = false;
  config.smsProvider = 'msg91';
  config.msg91AuthKey = 'msg91-test-auth-key';
  config.msg91TemplateId = 'msg91-test-template';
  config.msg91SenderId = 'RYVONB';
  config.twilioAccountSid = '';
  config.twilioAuthToken = '';
  config.twilioVerifyServiceSid = '';
}

function configureTwilio() {
  config.sandboxMode = false;
  config.smsProvider = 'twilio';
  config.twilioAccountSid = 'AC00000000000000000000000000000000';
  config.twilioAuthToken = 'twilio-test-auth-token';
  config.twilioVerifyServiceSid = 'VA00000000000000000000000000000000';
  config.msg91AuthKey = '';
  config.msg91TemplateId = '';
}

test.beforeEach(() => {
  resetState();
  attachStubs();
  configureMsg91();
  global.fetch = originalFetch;
});

test.afterEach(() => {
  global.fetch = originalFetch;
});

test('1-6. Indian mobile number strict format validation (valid & invalid cases)', async () => {
  const { cookieHeader, csrfSecret } = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  const invalidCases = [
    { label: '9-digit number', phone: '987654321' },
    { label: '11-digit number', phone: '98765432101' },
    { label: 'starts below 6', phone: '1234567890' },
    { label: 'alphabetic input', phone: 'abcdefghij' },
    { label: 'negative input', phone: '-9876543210' },
    { label: 'special chars', phone: '98765-43210' },
    { label: 'spaces', phone: '98765 43210' },
  ];

  for (const c of invalidCases) {
    const res = await request(app)
      .post('/api/phone/send-otp')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfSecret)
      .send({ phone: c.phone, countryCode: '+91' });
    assert.equal(res.status, 400, `Expected 400 for ${c.label}, got ${res.status}`);
  }

  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ type: 'success', request_id: 'req_valid_1' }),
  });

  for (const validPhone of ['9876543210', '9123456789']) {
    resetState();
    const auth = issueCookieAuth('11111111-1111-4111-8111-111111111111');
    const res = await request(app)
      .post('/api/phone/send-otp')
      .set('Cookie', auth.cookieHeader)
      .set('X-CSRF-Token', auth.csrfSecret)
      .send({ phone: validPhone, countryCode: '+91' });
    assert.equal(res.status, 200, `Expected 200 for valid ${validPhone}`);
    assert.equal(res.body.data.status, 'PENDING');
    assert.equal(res.body.data.phoneMasked, `******${validPhone.slice(-4)}`);
  }
});

test('7. MSG91 OTP send & verify flow verifies phone only on provider success and never leaks OTP', async () => {
  const { cookieHeader, csrfSecret } = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const calls = [];

  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts?.method || 'GET' });
    if (String(url).includes('/api/v5/otp/verify')) {
      const u = new URL(url);
      if (u.searchParams.get('otp') === '482910') {
        return { ok: true, status: 200, json: async () => ({ type: 'success', message: 'OTP verified success' }) };
      }
      return { ok: true, status: 200, json: async () => ({ type: 'error', message: 'OTP not match' }) };
    }
    return { ok: true, status: 200, json: async () => ({ type: 'success', request_id: 'msg91_req_123' }) };
  };

  const sendRes = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210', countryCode: '+91' });

  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.body.data.provider, 'msg91');
  assert.equal(sendRes.body.data.otp, undefined);
  assert.equal(sendRes.body.data.user.phoneVerified, false);

  // Wrong OTP keeps status unverified
  const badVerify = await request(app)
    .post('/api/phone/verify-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210', otp: '111111' });
  assert.equal(badVerify.status, 400);
  assert.equal(badVerify.body.error.code, 'INVALID_OTP');
  assert.equal(state.users.get('11111111-1111-4111-8111-111111111111').phoneVerified, false);

  // Correct OTP verifies phone via MSG91
  const okVerify = await request(app)
    .post('/api/phone/verify-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210', otp: '482910' });
  assert.equal(okVerify.status, 200);
  assert.equal(okVerify.body.data.verified, true);
  assert.equal(okVerify.body.data.status, 'VERIFIED');
  assert.equal(okVerify.body.data.user.phoneVerified, true);
  assert.equal(okVerify.body.data.user.phoneVerificationStatus, 'VERIFIED');
  assert.ok(calls.some((c) => c.url.includes('https://control.msg91.com/api/v5/otp?')));
  assert.ok(calls.some((c) => c.url.includes('https://control.msg91.com/api/v5/otp/verify?')));

  // Audit logs must never contain raw OTP
  assert.equal(JSON.stringify(state.auditLogs).includes('482910'), false);
});

test('8. Twilio Verify v2 OTP send & verification check flow', async () => {
  configureTwilio();
  const { cookieHeader, csrfSecret } = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  global.fetch = async (url) => {
    if (String(url).endsWith('/Verifications')) {
      return { ok: true, status: 201, json: async () => ({ sid: 'VExxx123', status: 'pending' }) };
    }
    if (String(url).endsWith('/VerificationCheck')) {
      return { ok: true, status: 200, json: async () => ({ sid: 'VExxx123', status: 'approved', valid: true }) };
    }
    throw new Error('Unexpected URL');
  };

  const sendRes = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9123456789', countryCode: '+91' });
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.body.data.provider, 'twilio');

  const verifyRes = await request(app)
    .post('/api/phone/verify-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9123456789', otp: '654321' });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.data.verified, true);
  assert.equal(verifyRes.body.data.user.phoneVerified, true);
});

test('9-11. Expired OTP (5 min TTL), Resend OTP cooldown, and Max 5 incorrect attempts lockout', async () => {
  const { cookieHeader, csrfSecret } = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  global.fetch = async (url) => {
    if (String(url).includes('/verify')) {
      return { ok: true, status: 200, json: async () => ({ type: 'error', message: 'OTP not match' }) };
    }
    return { ok: true, status: 200, json: async () => ({ type: 'success', request_id: 'msg91_req_seq' }) };
  };

  // Send initial OTP
  const s1 = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210' });
  assert.equal(s1.status, 200);

  // Immediate resend hits 45s cooldown -> 429
  const sCool = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210' });
  assert.equal(sCool.status, 429);
  assert.equal(sCool.body.error.code, 'OTP_COOLDOWN');

  // Simulate cooldown passed -> resend succeeds and supersedes old pending txn
  const txn1 = [...state.phoneVerifications.values()][0];
  txn1.resendAvailableAt = new Date(Date.now() - 1000);
  const sResend = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210' });
  assert.equal(sResend.status, 200);
  assert.equal(txn1.status, 'EXPIRED');

  // Simulate 5-minute TTL expiry on newest transaction
  const txn2 = state.phoneVerifications.get(sResend.body.data.transactionId);
  txn2.expiresAt = new Date(Date.now() - 1000);
  const expRes = await request(app)
    .post('/api/phone/verify-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210', otp: '123456' });
  assert.equal(expRes.status, 400);
  assert.equal(expRes.body.error.code, 'OTP_EXPIRED');

  // Issue fresh OTP and exhaust max 5 incorrect attempts
  const s3 = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210' });
  assert.equal(s3.status, 200);

  for (let i = 1; i <= 4; i++) {
    const attempt = await request(app)
      .post('/api/phone/verify-otp')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfSecret)
      .send({ phone: '9876543210', otp: '000000' });
    assert.equal(attempt.status, 400);
    assert.equal(attempt.body.error.code, 'INVALID_OTP');
  }

  const locked = await request(app)
    .post('/api/phone/verify-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210', otp: '000000' });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'MAX_OTP_ATTEMPTS');
  assert.equal(state.users.get('11111111-1111-4111-8111-111111111111').phoneVerificationStatus, 'FAILED');
});

test('12-14. Duplicate number prevention, SMS provider unconfigured & network failure fail-closed', async () => {
  const { cookieHeader, csrfSecret } = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  // Duplicate number belonging to verified Rider Two (9988776655) -> 409
  const dupRes = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9988776655' });
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.body.error.code, 'DUPLICATE_PHONE_NUMBER');

  // Provider unconfigured -> 503
  config.smsProvider = 'unconfigured';
  config.msg91AuthKey = '';
  const uncfgRes = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210' });
  assert.equal(uncfgRes.status, 503);
  assert.equal(uncfgRes.body.error.code, 'SMS_PROVIDER_UNAVAILABLE');

  // Network failure -> 503
  configureMsg91();
  global.fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  const netRes = await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfSecret)
    .send({ phone: '9876543210' });
  assert.equal(netRes.status, 503);
  assert.equal(netRes.body.error.code, 'SMS_PROVIDER_UNAVAILABLE');
});

test('15-16. Changing already verified number invalidates status & unauthorized / cross-user access rejected', async () => {
  // Rider Two already has verified 9988776655
  const rider2 = issueCookieAuth('22222222-2222-4222-8222-222222222222');

  const changeRes = await request(app)
    .put('/api/phone/change-number')
    .set('Cookie', rider2.cookieHeader)
    .set('X-CSRF-Token', rider2.csrfSecret)
    .send({ phone: '9876543210', countryCode: '+91' });

  assert.equal(changeRes.status, 200);
  assert.equal(changeRes.body.data.status, 'PENDING');
  assert.equal(changeRes.body.data.user.phoneVerified, false);
  assert.equal(changeRes.body.data.user.phone, '9876543210');

  // Unauthenticated request -> 401
  const unauthRes = await request(app)
    .get('/api/phone/verification-status');
  assert.equal(unauthRes.status, 401);

  // Rider One cannot verify Rider Two's pending OTP transaction
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ type: 'success', request_id: 'req_r2' }),
  });
  await request(app)
    .post('/api/phone/send-otp')
    .set('Cookie', rider2.cookieHeader)
    .set('X-CSRF-Token', rider2.csrfSecret)
    .send({ phone: '9876543210' });

  const rider1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const crossUser = await request(app)
    .post('/api/phone/verify-otp')
    .set('Cookie', rider1.cookieHeader)
    .set('X-CSRF-Token', rider1.csrfSecret)
    .send({ phone: '9876543210', otp: '123456' });
  assert.equal(crossUser.status, 400);
});
