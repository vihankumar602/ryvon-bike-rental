// Security, boundary, adapter, and full-workflow tests using Node --test + supertest.
// Sets isolated test env and in-memory Prisma delegate stubs when TEST_DATABASE_URL is absent.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://ryvon_test:ryvon_test@127.0.0.1:5432/ryvon_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ryvon-test-jwt-secret-key-min-32-bytes-ok';
process.env.MFA_ENCRYPTION_KEY = process.env.MFA_ENCRYPTION_KEY || 'ryvon-test-mfa-encryption-secret-32-bytes';
process.env.SANDBOX_MODE = 'false';
process.env.KYC_PROVIDER = 'unconfigured';
process.env.PAYMENT_PROVIDER = 'unconfigured';
process.env.EMAIL_PROVIDER = 'unconfigured';
process.env.SMS_PROVIDER = 'unconfigured';
process.env.STORAGE_PROVIDER = 'local_private';
process.env.STAFF_MFA_REQUIRED = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const config = require('../src/config');
config.localVaultDir = path.resolve(__dirname, '../.tmp_security_test_vault');
const prisma = require('../src/db');
const app = require('../src/app');
const totp = require('../src/utils/totp');
const { evaluateForeignLicenceRule } = require('../src/data/foreignLicenceRules');
const { detectMagicMime, stripImageMetadata } = require('../src/adapters/documentStorage');
const { verifyIndianDrivingLicence, verifyAadhaarOfflineXmlBoundary } = require('../src/adapters/kycProvider');
const paymentProvider = require('../src/adapters/paymentProvider');
const bookingService = require('../src/services/bookingService');

function sha256(val) {
  return crypto.createHash('sha256').update(String(val)).digest('hex');
}

function futureDateStr(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

// Install clean stateful in-memory stubs on the singleton prisma instance for isolated route testing
const dbState = {
  users: new Map(),
  sessions: new Map(),
  authTokens: new Map(),
  verifications: new Map(),
  documents: new Map(),
  bikes: new Map(),
  assets: new Map(),
  extras: new Map(),
  agreements: new Map(),
  bookings: new Map(),
  payments: new Map(),
  paymentEvents: new Map(),
  tickets: new Map(),
  auditLogs: [],
  outbox: [],
};

function resetDbState() {
  for (const col of Object.values(dbState)) {
    if (col instanceof Map) col.clear();
    else if (Array.isArray(col)) col.length = 0;
  }

  dbState.users.set('11111111-1111-4111-8111-111111111111', {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Rider One',
    email: 'rider1@ryvon.test',
    role: 'RIDER',
    passwordHash: '$2a$10$dummyhashvalueforuser1',
    phone: '+91 9876543210',
    licenseNumber: null,
    avatar: null,
    emailVerified: false,
    emailVerifiedAt: null,
    phoneVerified: false,
    phoneVerifiedAt: null,
    mfaEnabled: false,
    mfaSecretEncrypted: null,
    tokenVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  dbState.users.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Rider Two',
    email: 'rider2@ryvon.test',
    role: 'RIDER',
    passwordHash: '$2a$10$dummyhashvalueforuser2',
    phone: null,
    licenseNumber: null,
    avatar: null,
    emailVerified: true,
    emailVerifiedAt: new Date(),
    phoneVerified: false,
    phoneVerifiedAt: null,
    mfaEnabled: false,
    mfaSecretEncrypted: null,
    tokenVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const staffSecret = totp.generateSecret();
  dbState.staffSecret = staffSecret;
  dbState.users.set('33333333-3333-4333-8333-333333333333', {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Ops Staff MFA Off',
    email: 'staff-nomfa@ryvon.test',
    role: 'STAFF',
    passwordHash: '$2a$10$dummyhash',
    emailVerified: true,
    phoneVerified: true,
    mfaEnabled: false,
    mfaSecretEncrypted: null,
    tokenVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  dbState.users.set('44444444-4444-4444-8444-444444444444', {
    id: '44444444-4444-4444-8444-444444444444',
    name: 'Ops Staff MFA Active',
    email: 'staff-mfa@ryvon.test',
    role: 'STAFF',
    passwordHash: '$2a$10$dummyhash',
    emailVerified: true,
    phoneVerified: true,
    mfaEnabled: true,
    mfaSecretEncrypted: totp.encryptSecret(staffSecret, config.mfaEncryptionKey),
    tokenVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  dbState.bikes.set('scrambler400x', {
    id: 'scrambler400x',
    name: 'Triumph Scrambler 400X',
    brand: 'Triumph',
    type: 'Adventure',
    pricePerDay: 1999,
    deposit: 5000,
    rating: { toString: () => '4.9' },
    fuel: 'Petrol',
    transmission: '6-Speed',
    available: true,
    imgFile: 'scrambler-400x.jpg',
    engine: '398 cc',
    power: '40 PS',
    torque: '37.5 Nm',
    weight: '185 kg',
    seat: '835 mm',
    topSpeed: '160 km/h',
    fuelCap: '13 L',
    extra: {},
  });

  dbState.extras.set('helmet', { id: 'helmet', name: 'Certified Helmet', pricePerDay: 0, active: true });
  dbState.extras.set('jacket', { id: 'jacket', name: 'Riding Jacket', pricePerDay: 199, active: true });

  dbState.assets.set('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    bikeModelId: 'scrambler400x',
    registrationNumber: 'KA-01-RY-0101',
    hubName: 'Bengaluru',
    status: 'ACTIVE',
    conditionGrade: 'A',
    odometerKm: 1200,
    insuranceExpiresAt: new Date('2028-01-01T00:00:00Z'),
    maintenanceLogs: [],
    createdAt: new Date(),
  });

  dbState.agreements.set('v2026.1', {
    version: 'v2026.1',
    title: 'RYVON Motorcycle Rental Agreement',
    summary: 'Terms summary',
    termsText: 'Full legal terms v2026.1',
    termsHash: sha256('Full legal terms v2026.1'),
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    active: true,
  });
}

function attachStubs() {
  prisma.$queryRaw = async () => [{ '?column?': 1 }];
  prisma.$executeRaw = async () => 1;
  prisma.$transaction = async (arg) => {
    if (typeof arg === 'function') return arg(prisma);
    return Promise.all(arg);
  };

  prisma.user.findUnique = async ({ where }) => {
    if (where.id) return dbState.users.get(where.id) || null;
    if (where.email) return [...dbState.users.values()].find((u) => u.email === where.email) || null;
    return null;
  };
  prisma.user.create = async ({ data }) => {
    const existing = [...dbState.users.values()].find((u) => u.email === data.email);
    if (existing) {
      const err = new Error('Unique constraint failed');
      err.code = 'P2002';
      throw err;
    }
    const u = {
      id: crypto.randomUUID(),
      role: 'RIDER',
      phone: null,
      licenseNumber: null,
      location: null,
      gender: null,
      emergencyName: null,
      emergencyRelation: null,
      emergencyPhone: null,
      notifySms: false,
      notifyEmail: true,
      avatar: null,
      emailVerified: false,
      emailVerifiedAt: null,
      phoneVerified: false,
      phoneVerifiedAt: null,
      mfaEnabled: false,
      mfaSecretEncrypted: null,
      tokenVersion: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    };
    dbState.users.set(u.id, u);
    return u;
  };
  prisma.user.update = async ({ where, data }) => {
    const u = dbState.users.get(where.id);
    if (!u) return null;
    if (data.tokenVersion?.increment) {
      u.tokenVersion += data.tokenVersion.increment;
      const rest = { ...data };
      delete rest.tokenVersion;
      Object.assign(u, rest);
    } else {
      Object.assign(u, data);
    }
    return u;
  };

  prisma.userSession.create = async ({ data }) => {
    const s = { id: crypto.randomUUID(), lastSeenAt: new Date(), revokedAt: null, createdAt: new Date(), ...data };
    dbState.sessions.set(s.id, s);
    return s;
  };
  prisma.userSession.findUnique = async ({ where, include }) => {
    let found = null;
    if (where.id) found = dbState.sessions.get(where.id) || null;
    else if (where.tokenHash) found = [...dbState.sessions.values()].find((s) => s.tokenHash === where.tokenHash) || null;
    if (!found) return null;
    if (include?.user) {
      return { ...found, user: dbState.users.get(found.userId) || null };
    }
    return found;
  };
  prisma.userSession.update = async ({ where, data }) => {
    const s = dbState.sessions.get(where.id);
    if (s) Object.assign(s, data);
    return s;
  };
  prisma.userSession.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const s of dbState.sessions.values()) {
      if (where.userId && s.userId !== where.userId) continue;
      if (where.revokedAt === null && s.revokedAt !== null) continue;
      Object.assign(s, data);
      count++;
    }
    return { count };
  };
  prisma.authToken.updateMany = async () => ({ count: 0 });
  prisma.authToken.create = async ({ data }) => {
    const t = { id: crypto.randomUUID(), attempts: 0, consumedAt: null, createdAt: new Date(), ...data };
    dbState.authTokens.set(t.id, t);
    return t;
  };
  prisma.userSession.findMany = async ({ where }) => {
    return [...dbState.sessions.values()].filter((s) => s.userId === where.userId && !s.revokedAt && s.expiresAt > new Date());
  };

  prisma.auditLog.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
    dbState.auditLogs.push(row);
    return row;
  };

  prisma.notificationOutbox.findUnique = async () => null;
  prisma.notificationOutbox.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), ...data };
    dbState.outbox.push(row);
    return row;
  };
  prisma.notificationOutbox.update = async ({ where, data }) => ({ id: where.id, ...data });

  prisma.bike.findUnique = async ({ where }) => dbState.bikes.get(where.id) || null;
  prisma.rentalExtra.findMany = async ({ where }) => {
    const ids = where?.id?.in || [];
    return [...dbState.extras.values()].filter((e) => ids.includes(e.id) && e.active);
  };
  prisma.physicalBikeAsset.findMany = async ({ where }) => {
    return [...dbState.assets.values()].filter((a) => !where.bikeModelId || a.bikeModelId === where.bikeModelId);
  };
  prisma.rentalAgreementVersion.findFirst = async () => dbState.agreements.get('v2026.1') || null;
  prisma.rentalAgreementVersion.findUnique = async ({ where }) => dbState.agreements.get(where.version) || null;

  prisma.riderVerification.findUnique = async ({ where }) => {
    if (where.userId_kind) {
      return dbState.verifications.get(`${where.userId_kind.userId}:${where.userId_kind.kind}`) || null;
    }
    return [...dbState.verifications.values()].find((v) => v.id === where.id) || null;
  };
  prisma.riderVerification.findMany = async ({ where }) => {
    return [...dbState.verifications.values()].filter((v) => !where.userId || v.userId === where.userId);
  };
  prisma.riderVerification.upsert = async ({ where, create, update }) => {
    const key = `${where.userId_kind.userId}:${where.userId_kind.kind}`;
    const existing = dbState.verifications.get(key);
    if (existing) {
      Object.assign(existing, update, { updatedAt: new Date() });
      return existing;
    }
    const created = { id: crypto.randomUUID(), ...create, createdAt: new Date(), updatedAt: new Date() };
    dbState.verifications.set(key, created);
    return created;
  };

  prisma.verificationDocument.findMany = async ({ where }) =>
    [...dbState.documents.values()].filter((d) => d.userId === where.userId && d.deletedAt === null);
  prisma.verificationDocument.create = async ({ data }) => {
    const doc = { id: crypto.randomUUID(), ...data, deletedAt: null, createdAt: new Date() };
    dbState.documents.set(doc.id, doc);
    return doc;
  };
  prisma.verificationDocument.findUnique = async ({ where }) => dbState.documents.get(where.id) || null;
  prisma.verificationDocument.update = async ({ where, data }) => {
    const doc = dbState.documents.get(where.id);
    if (doc) Object.assign(doc, data);
    return doc;
  };

  prisma.booking.findMany = async ({ where }) => {
    return [...dbState.bookings.values()].filter((b) => {
      if (where.userId && b.userId !== where.userId) return false;
      if (where.bikeId && b.bikeId !== where.bikeId) return false;
      if (where.status && b.status !== where.status) return false;
      if (where.operationalStatus?.notIn && where.operationalStatus.notIn.includes(b.operationalStatus)) return false;
      if (where.startDate?.lte && b.startDate > where.startDate.lte) return false;
      if (where.endDate?.gte && b.endDate < where.endDate.gte) return false;
      return true;
    });
  };
  prisma.booking.count = async ({ where }) => (await prisma.booking.findMany({ where })).length;
  prisma.booking.findUnique = async ({ where }) => {
    const b = dbState.bookings.get(where.id);
    if (!b) return null;
    return { ...b, user: dbState.users.get(b.userId) || null };
  };
  prisma.booking.update = async ({ where, data }) => {
    const b = dbState.bookings.get(where.id);
    if (b) Object.assign(b, data);
    return b;
  };
  prisma.handoverChecklist.upsert = async ({ create }) => ({ id: crypto.randomUUID(), ...create });
  prisma.booking.findFirst = async ({ where }) => {
    for (const b of dbState.bookings.values()) {
      if (where.id && b.id !== where.id) continue;
      if (where.userId && b.userId !== where.userId) continue;
      return b;
    }
    return null;
  };
  prisma.booking.updateMany = async ({ where, data }) => {
    let count = 0;
    const now = new Date();
    for (const b of dbState.bookings.values()) {
      if (where.id && b.id !== where.id) continue;
      if (where.userId && b.userId !== where.userId) continue;
      if (where.status && b.status !== where.status) continue;
      if (where.operationalStatus?.in && !where.operationalStatus.in.includes(b.operationalStatus)) continue;
      if (where.operationalStatus?.notIn && where.operationalStatus.notIn.includes(b.operationalStatus)) continue;
      if (where.holdExpiresAt?.lte && (!b.holdExpiresAt || b.holdExpiresAt > where.holdExpiresAt.lte)) continue;
      if (where.startDate?.gt && b.startDate <= where.startDate.gt) continue;
      Object.assign(b, data);
      count++;
    }
    return { count };
  };
  prisma.booking.create = async ({ data }) => {
    const bike = dbState.bikes.get(data.bikeId) || null;
    const asset = data.assetId ? dbState.assets.get(data.assetId) || null : null;
    const agreementAcceptance = data.agreementAcceptance?.create
      ? { ...data.agreementAcceptance.create, acceptedAt: new Date() }
      : null;
    const row = {
      ...data,
      bike,
      asset,
      agreementAcceptance,
      status: 'CONFIRMED',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    dbState.bookings.set(row.id, row);
    return row;
  };

  prisma.paymentTransaction.findUnique = async ({ where }) =>
    [...dbState.payments.values()].find((p) => p.id === where.id || p.idempotencyKey === where.idempotencyKey) || null;
  prisma.paymentTransaction.findFirst = async ({ where }) =>
    [...dbState.payments.values()].find((p) => p.providerOrderId === where.providerOrderId) || null;
  prisma.paymentTransaction.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
    dbState.payments.set(row.id, row);
    return row;
  };
  prisma.paymentTransaction.update = async ({ where, data }) => {
    const p = dbState.payments.get(where.id);
    if (p) Object.assign(p, data);
    return p;
  };
  prisma.paymentEvent.findUnique = async ({ where }) => dbState.paymentEvents.get(where.providerEventId) || null;
  prisma.paymentEvent.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), ...data, receivedAt: new Date() };
    dbState.paymentEvents.set(data.providerEventId, row);
    return row;
  };

  prisma.supportTicket.create = async ({ data }) => {
    const id = crypto.randomUUID();
    const row = {
      id,
      ...data,
      messages: data.messages?.create ? [{ id: crypto.randomUUID(), ...data.messages.create, createdAt: new Date() }] : [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    dbState.tickets.set(id, row);
    return row;
  };
  prisma.supportTicket.findUnique = async ({ where }) => dbState.tickets.get(where.id) || null;
  prisma.supportTicket.findMany = async ({ where }) =>
    [...dbState.tickets.values()].filter((t) => !where.userId || t.userId === where.userId);
}

function issueCookieAuth(userId, csrfSecret = 'csrf-secret-token-1234') {
  const sid = crypto.randomUUID();
  const rawToken = crypto.randomBytes(24).toString('hex');
  dbState.sessions.set(sid, {
    id: sid,
    userId,
    tokenHash: sha256(rawToken),
    csrfSecret,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 3600 * 1000),
  });
  return {
    sid,
    csrfSecret,
    cookieHeader: `ryvon_sid=${rawToken}; ryvon_csrf=${csrfSecret}`,
  };
}

attachStubs();
test.beforeEach(() => resetDbState());

test('safety guard: production startup MUST refuse SANDBOX_MODE=true', () => {
  const res = spawnSync(process.execPath, ['-e', "require('./src/config')"], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      SANDBOX_MODE: 'true',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      JWT_SECRET: 'prod-secret-key-must-be-at-least-32-bytes-123',
    },
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Refusing startup/);
});

test('auth: unauthenticated requests fail closed (401), invalid/expired tokens fail closed (401)', async () => {
  const r1 = await request(app).get('/api/bookings');
  assert.equal(r1.status, 401);
  const r2 = await request(app).get('/api/verification/me');
  assert.equal(r2.status, 401);
  const r3 = await request(app).get('/api/ops/bookings');
  assert.equal(r3.status, 401);

  const expiredJwt = jwt.sign(
    { sub: '11111111-1111-4111-8111-111111111111', tv: 0 },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: -10 }
  );
  const r4 = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expiredJwt}`);
  assert.equal(r4.status, 401);

  const badSig = jwt.sign({ sub: '11111111-1111-4111-8111-111111111111' }, 'wrong-secret', { algorithm: 'HS256' });
  const r5 = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${badSig}`);
  assert.equal(r5.status, 401);
});

test('CSRF: cookie-authenticated mutation without matching X-CSRF-Token is rejected (403)', async () => {
  const auth = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const resNoHeader = await request(app)
    .patch('/api/users/me')
    .set('Cookie', auth.cookieHeader)
    .send({ name: 'Hijacked Name' });
  assert.equal(resNoHeader.status, 403);
  assert.equal(resNoHeader.body.error.code, 'CSRF_TOKEN_INVALID');

  const resValid = await request(app)
    .patch('/api/users/me')
    .set('Cookie', auth.cookieHeader)
    .set('X-CSRF-Token', auth.csrfSecret)
    .send({ name: 'Rider One Updated' });
  assert.equal(resValid.status, 200);
  assert.equal(resValid.body.data.user.name, 'Rider One Updated');
});

test('RBAC & MFA: riders denied /api/ops/* (403), staff without MFA denied (403 MFA_REQUIRED), staff with MFA allowed', async () => {
  const riderAuth = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const r1 = await request(app).get('/api/ops/bookings').set('Cookie', riderAuth.cookieHeader);
  assert.equal(r1.status, 403);

  const staffNoMfa = issueCookieAuth('33333333-3333-4333-8333-333333333333');
  const r2 = await request(app).get('/api/ops/bookings').set('Cookie', staffNoMfa.cookieHeader);
  assert.equal(r2.status, 403);
  assert.equal(r2.body.error.code, 'STAFF_MFA_REQUIRED');

  const staffWithMfa = issueCookieAuth('44444444-4444-4444-8444-444444444444');
  const r3 = await request(app).get('/api/ops/bookings').set('Cookie', staffWithMfa.cookieHeader);
  assert.equal(r3.status, 200);
});

test('cross-user isolation: booking, verification documents, and support tickets stay isolated per user', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const u2 = issueCookieAuth('22222222-2222-4222-8222-222222222222');

  const createRes = await request(app)
    .post('/api/bookings')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      bikeId: 'scrambler400x',
      startDate: futureDateStr(5),
      endDate: futureDateStr(6),
      pickupHub: 'Bengaluru',
      acceptAgreement: true,
      agreementVersion: 'v2026.1',
    });
  assert.equal(createRes.status, 201);
  const bookingId = createRes.body.data.booking.id;

  const u2GetBooking = await request(app).get(`/api/bookings/${bookingId}`).set('Cookie', u2.cookieHeader);
  assert.equal(u2GetBooking.status, 404);

  const ticketRes = await request(app)
    .post('/api/support/tickets')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      contactName: 'Rider One',
      contactEmail: 'rider1@ryvon.test',
      category: 'General',
      subject: 'Private booking question',
      message: 'Please check my luggage rack accessory.',
    });
  assert.equal(ticketRes.status, 201);
  const ticketId = ticketRes.body.data.id;

  const u2TicketReply = await request(app)
    .post(`/api/support/tickets/${ticketId}/messages`)
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret)
    .send({ body: 'Snooping reply' });
  assert.equal(u2TicketReply.status, 404);
});

test('inventory, maintenance blocks, overlapping bookings, expired holds, and agreement acceptance', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const startDate = futureDateStr(10);
  const endDate = futureDateStr(12);

  // First booking holds the sole physical asset KA-01-RY-0101
  const b1 = await request(app)
    .post('/api/bookings')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      bikeId: 'scrambler400x',
      startDate,
      endDate,
      pickupHub: 'Bengaluru',
      acceptAgreement: true,
      agreementVersion: 'v2026.1',
    });
  assert.equal(b1.status, 201);
  assert.equal(b1.body.data.booking.assetRegistration, 'KA-01-RY-0101');
  assert.equal(b1.body.data.booking.paymentStatus, 'PENDING');
  assert.equal(b1.body.data.booking.agreementVersion, 'v2026.1');

  // Overlapping booking must conflict (409)
  const b2 = await request(app)
    .post('/api/bookings')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      bikeId: 'scrambler400x',
      startDate,
      endDate,
      pickupHub: 'Bengaluru',
      acceptAgreement: true,
    });
  assert.equal(b2.status, 409);

  // Simulate hold expiration and verify cleanup frees the unit
  const stored = dbState.bookings.get(b1.body.data.booking.id);
  stored.holdExpiresAt = new Date(Date.now() - 60000);
  const released = await bookingService.releaseExpiredHolds(prisma);
  assert.equal(released, 1);
  assert.equal(stored.operationalStatus, 'HOLD_EXPIRED');

  // Now booking succeeds again; if asset enters maintenance, booking fails with IN_MAINTENANCE
  dbState.assets.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1').status = 'MAINTENANCE';
  const bMaint = await request(app)
    .post('/api/bookings')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ bikeId: 'scrambler400x', startDate, endDate, pickupHub: 'Bengaluru', acceptAgreement: true });
  assert.equal(bMaint.status, 409);
  assert.equal(bMaint.body.error.code, 'IN_MAINTENANCE');
});

test('KYC, Aadhaar prohibition, foreign unknown rules, and provider unavailable/timeout behavior', async () => {
  // Unconfigured Indian provider fails closed -> PROVIDER_UNAVAILABLE
  const dlUnconfigured = await verifyIndianDrivingLicence({
    licenceNumber: 'KA0120200012345',
    dateOfBirth: '1995-05-05',
    consentGiven: true,
  });
  assert.equal(dlUnconfigured.status, 'PROVIDER_UNAVAILABLE');

  // Aadhaar OVSE disabled fails closed -> PROVIDER_UNAVAILABLE
  const aadhaarBoundary = verifyAadhaarOfflineXmlBoundary({ consentGiven: true, consentVersion: 'v1' });
  assert.equal(aadhaarBoundary.status, 'PROVIDER_UNAVAILABLE');

  // Raw 12-digit Aadhaar number MUST be rejected at API boundary
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const rawAadhaarRes = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'IDENTITY',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'AADHAAR_OFFLINE_XML',
      documentReference: '123456789012',
      consentGiven: true,
      consentVersion: 'dpdp-kyc-v2026.1',
      consentPurpose: 'Rider identity verification',
    });
  assert.equal(rawAadhaarRes.status, 400);

  // Unknown or unverified foreign country routes strictly to NEEDS_MANUAL_REVIEW (never auto-approved)
  const zzRule = evaluateForeignLicenceRule({
    issuingCountry: 'ZZ',
    hasIdp: true,
    hasHomeMotorcycleEndorsement: true,
    intendedStayDays: 10,
  });
  assert.equal(zzRule.outcome, 'NEEDS_MANUAL_REVIEW');

  const foreignRes = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      riderResidency: 'FOREIGN',
      issuingCountry: 'ZZ',
      documentType: 'DRIVING_LICENCE',
      documentReference: 'ZZ-99887766',
      hasIdp: true,
      hasHomeMotorcycleEndorsement: true,
      intendedStayDays: 10,
      consentGiven: true,
      consentVersion: 'dpdp-kyc-v2026.1',
      consentPurpose: 'Foreign rider licence eligibility check',
    });
  assert.equal(foreignRes.status, 200);
  assert.equal(foreignRes.body.data.status, 'NEEDS_MANUAL_REVIEW');
});

test('document vault: magic-byte spoof rejected (400) and JPEG EXIF APP1 metadata stripped safely', async () => {
  // Pure unit verification of magic bytes + EXIF stripping
  assert.equal(detectMagicMime(Buffer.from('MZfake-exe-payload-here')), null);

  // Minimal valid JPEG with APP1 EXIF chunk (FF E1 len "Exif...") + SOS (FF DA ...) + EOI (FF D9)
  const exifPayload = Buffer.from('Exif\0\0MM_FAKE_GPS_DATA', 'ascii');
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 2 + exifPayload.length]), exifPayload]);
  const jpegWithExif = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app1,
    Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xff, 0xd9]),
  ]);
  assert.equal(detectMagicMime(jpegWithExif), 'image/jpeg');
  const stripped = stripImageMetadata(jpegWithExif, 'image/jpeg');
  assert.equal(stripped.stripped, true);
  assert.equal(stripped.buffer.includes(Buffer.from('FAKE_GPS_DATA')), false);

  // API rejection of EXE disguised as image/jpeg
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const badUpload = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'fake-dl.jpg',
      mimeType: 'image/jpeg',
      base64Data: Buffer.from('MZthis-is-not-a-jpeg-file-binary').toString('base64'),
    });
  assert.equal(badUpload.status, 400);
});

test('payments: fails closed when unconfigured (503) and enforces webhook signature + idempotency', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const b1 = await request(app)
    .post('/api/bookings')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      bikeId: 'scrambler400x',
      startDate: futureDateStr(20),
      endDate: futureDateStr(21),
      pickupHub: 'Bengaluru',
      acceptAgreement: true,
    });
  assert.equal(b1.status, 201);

  const payOrder = await request(app)
    .post('/api/payments/orders')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ bookingId: b1.body.data.booking.id });
  assert.equal(payOrder.status, 503);
  assert.equal(payOrder.body.error.code, 'PAYMENT_PROVIDER_UNAVAILABLE');

  // Invalid webhook signature MUST return 401
  const badHook = await request(app)
    .post('/api/payments/webhook/razorpay')
    .set('x-razorpay-signature', 'invalid-hmac')
    .send({ id: 'evt_1', event: 'payment.captured' });
  assert.equal(badHook.status, 401);

  // Verify webhook idempotency under sandbox signature helper
  config.paymentProvider = 'sandbox';
  config.sandboxMode = true;
  const payloadStr = JSON.stringify({ id: 'evt_unique_999', event: 'payment.captured', orderId: 'ord_missing' });
  const sig = crypto.createHmac('sha256', config.jwtSecret).update(payloadStr).digest('hex');

  const hook1 = await request(app)
    .post('/api/payments/webhook/sandbox')
    .set('Content-Type', 'application/json')
    .set('x-ryvon-sandbox-signature', sig)
    .send(payloadStr);
  assert.equal(hook1.status, 200);
  assert.equal(hook1.body.data.received, true);

  const hook2 = await request(app)
    .post('/api/payments/webhook/sandbox')
    .set('Content-Type', 'application/json')
    .set('x-ryvon-sandbox-signature', sig)
    .send(payloadStr);
  assert.equal(hook2.status, 200);
  assert.equal(hook2.body.data.duplicate, true);

  config.paymentProvider = 'unconfigured';
  config.sandboxMode = false;
  assert.equal(paymentProvider.getPaymentProviderStatus().enabled, false);
});

test('email/SMS verification & password recovery fail closed when providers are unconfigured', async () => {
  const caps = await request(app).get('/api/auth/capabilities');
  assert.equal(caps.status, 200);
  assert.equal(caps.body.data.emailConfigured, false);
  assert.equal(caps.body.data.smsConfigured, false);
  assert.equal(caps.body.data.recoveryAvailable, false);

  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const emailReq = await request(app)
    .post('/api/auth/verify-email/request')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret);
  assert.equal(emailReq.status, 503);
  assert.equal(emailReq.body.error.code, 'EMAIL_PROVIDER_UNAVAILABLE');

  const phoneReq = await request(app)
    .post('/api/auth/verify-phone/request')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ phone: '+91 9876543210' });
  assert.equal(phoneReq.status, 503);
  assert.equal(phoneReq.body.error.code, 'SMS_PROVIDER_UNAVAILABLE');

  const forgotReq = await request(app)
    .post('/api/auth/forgot-password')
    .send({ email: 'rider1@ryvon.test' });
  assert.equal(forgotReq.status, 503);
  assert.equal(forgotReq.body.error.code, 'EMAIL_PROVIDER_UNAVAILABLE');
});

test('profile settings persistence, phone-change resets phoneVerified, and staff handover eligibility block', async () => {
  const rider = dbState.users.get('11111111-1111-4111-8111-111111111111');
  rider.phoneVerified = true;
  const u1 = issueCookieAuth(rider.id);

  // Changing phone number + profile settings persists cleanly and resets phoneVerified
  const patchRes = await request(app)
    .patch('/api/users/me')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      location: 'Bengaluru',
      gender: 'Male',
      phone: '+91 9000011111',
      emergencyName: 'Alex Rider',
      emergencyRelation: 'Sibling',
      emergencyPhone: '+91 9000022222',
      notifyEmail: false,
      role: 'ADMIN',
      emailVerified: true,
    });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.data.user.location, 'Bengaluru');
  assert.equal(patchRes.body.data.user.emergencyName, 'Alex Rider');
  assert.equal(patchRes.body.data.user.notifyEmail, false);
  assert.equal(patchRes.body.data.user.phoneVerified, false);
  assert.equal(patchRes.body.data.user.role, 'RIDER');
  assert.equal(patchRes.body.data.user.emailVerified, false);

  // Create a booking and verify staff CANNOT approve or complete PRE_HANDOVER while DL is unverified
  const bookRes = await request(app)
    .post('/api/bookings')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      bikeId: 'scrambler400x',
      startDate: futureDateStr(14),
      endDate: futureDateStr(15),
      pickupHub: 'Bengaluru',
      acceptAgreement: true,
    });
  assert.equal(bookRes.status, 201);
  const bookingId = bookRes.body.data.booking.id;

  const staffAuth = issueCookieAuth('44444444-4444-4444-8444-444444444444');
  const blockedApprove = await request(app)
    .post(`/api/ops/bookings/${bookingId}/action`)
    .set('Cookie', staffAuth.cookieHeader)
    .set('X-CSRF-Token', staffAuth.csrfSecret)
    .send({ action: 'APPROVE', reasonCode: 'TRY_UNVERIFIED' });
  assert.equal(blockedApprove.status, 409);
  assert.equal(blockedApprove.body.error.code, 'ELIGIBILITY_NOT_VERIFIED');

  const blockedHandover = await request(app)
    .post(`/api/ops/bookings/${bookingId}/checklists`)
    .set('Cookie', staffAuth.cookieHeader)
    .set('X-CSRF-Token', staffAuth.csrfSecret)
    .send({ phase: 'PRE_HANDOVER', odometerKm: 1200, fuelPercent: 90, inPersonIdMatched: true, riderAcknowledged: true });
  assert.equal(blockedHandover.status, 409);
  assert.equal(blockedHandover.body.error.code, 'ELIGIBILITY_NOT_VERIFIED');

  // Once staff verifies the rider's DL, approval + handover succeed cleanly
  dbState.verifications.set(`${rider.id}:DRIVING_LICENCE`, {
    id: crypto.randomUUID(),
    userId: rider.id,
    kind: 'DRIVING_LICENCE',
    status: 'VERIFIED',
    expiresAt: new Date('2030-01-01T00:00:00Z'),
  });
  const okApprove = await request(app)
    .post(`/api/ops/bookings/${bookingId}/action`)
    .set('Cookie', staffAuth.cookieHeader)
    .set('X-CSRF-Token', staffAuth.csrfSecret)
    .send({ action: 'APPROVE', reasonCode: 'VERIFIED_AND_APPROVED' });
  assert.equal(okApprove.status, 200);
});

test('cross-device authentication: register on Device A, verify bcrypt hash, independent login on Device B, and logout-all invalidation', async () => {
  const email = 'crossdevice.rider@ryvon.test';
  const password = 'StrongCrossDevicePassword2026!';

  // Device A registers
  const regRes = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Cross Device Rider', email, password });
  assert.equal(regRes.status, 201);
  assert.equal(regRes.body.data.user.email, email);
  assert.equal(regRes.body.data.user.passwordHash, undefined);
  assert.ok(regRes.body.data.token);

  const stored = [...dbState.users.values()].find((u) => u.email === email);
  assert.ok(stored);
  assert.match(stored.passwordHash, /^\$2[aby]\$/);
  assert.notEqual(stored.passwordHash, password);

  // Duplicate registration on any device rejected with 409
  const dupRes = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Duplicate', email: email.toUpperCase(), password });
  assert.equal(dupRes.status, 409);

  // Device B logs in independently without Device A cookies (and rememberMe: false sets session-only cookie)
  const loginB = await request(app)
    .post('/api/auth/login')
    .send({ email: email.toUpperCase(), password, rememberMe: false });
  assert.equal(loginB.status, 200);
  assert.equal(loginB.body.data.user.id, stored.id);
  const cookiesB = loginB.headers['set-cookie'] || [];
  assert.ok(cookiesB.some((c) => c.startsWith('ryvon_sid=') && c.includes('HttpOnly') && !c.includes('Max-Age=')));
  assert.ok(cookiesB.some((c) => c.startsWith('ryvon_csrf=') && !c.includes('Max-Age=')));

  const cookieHeaderB = cookiesB.map((c) => c.split(';')[0]).join('; ');
  const csrfB = loginB.body.data.csrfToken;

  // Device B loads authoritative profile via session cookie
  const meB = await request(app).get('/api/auth/me').set('Cookie', cookieHeaderB);
  assert.equal(meB.status, 200);
  assert.equal(meB.body.data.user.email, email);

  // Wrong password rejected (401)
  const badLogin = await request(app).post('/api/auth/login').send({ email, password: 'WrongPassword123!' });
  assert.equal(badLogin.status, 401);

  // Device B logs out all devices -> revokes sessions and bumps tokenVersion so Device A Bearer token is also invalidated
  const logoutAllRes = await request(app)
    .post('/api/auth/logout-all')
    .set('Cookie', cookieHeaderB)
    .set('X-CSRF-Token', csrfB)
    .send({});
  assert.equal(logoutAllRes.status, 200);

  const meAfterLogoutA = await request(app)
    .get('/api/auth/me')
    .set('Authorization', `Bearer ${regRes.body.data.token}`);
  assert.equal(meAfterLogoutA.status, 401);

  const meAfterLogoutB = await request(app)
    .get('/api/auth/me')
    .set('Cookie', cookieHeaderB);
  assert.equal(meAfterLogoutB.status, 401);
});

test('database resilience: Prisma P1001 outage during login returns 503 DATABASE_UNAVAILABLE separately from invalid credentials', async () => {
  const originalFindUnique = prisma.user.findUnique;
  prisma.user.findUnique = async () => {
    const err = new Error("Can't reach database server at neon.tech:5432");
    err.code = 'P1001';
    throw err;
  };
  try {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'rider1@ryvon.test', password: 'SomePassword123!' });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, 'DATABASE_UNAVAILABLE');
  } finally {
    prisma.user.findUnique = originalFindUnique;
  }
});

test('booking self-healing: canonical bikes (vstrom250) and extras (knee-guards, rain-cover) auto-sync and book cleanly', async () => {
  resetDbState();
  const originalBikeUpsert = prisma.bike.upsert;
  const originalExtraUpsert = prisma.rentalExtra.upsert;
  prisma.bike.upsert = async ({ where, create }) => {
    const existing = dbState.bikes.get(where.id);
    if (existing) return existing;
    const created = { ...create, rating: { toString: () => String(create.rating) } };
    dbState.bikes.set(created.id, created);
    return created;
  };
  prisma.rentalExtra.upsert = async ({ where, create, update }) => {
    const existing = dbState.extras.get(where.id);
    if (existing) {
      Object.assign(existing, update);
      return existing;
    }
    const created = { ...create };
    dbState.extras.set(created.id, created);
    return created;
  };

  try {
    const riderToken = jwt.sign({ sub: '11111111-1111-4111-8111-111111111111', tv: 0 }, config.jwtSecret, { expiresIn: '1h' });
    const res = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({
        bikeId: 'vstrom250',
        startDate: futureDateStr(2),
        endDate: futureDateStr(3),
        pickupHub: 'Indiranagar Hub, Bengaluru',
        pickupTime: '09:00 AM',
        paymentMode: 'Instant UPI',
        extras: ['knee-guards', 'rain-cover'],
        acceptAgreement: true,
        agreementVersion: 'v2026.1',
      });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const b = res.body.data.booking;
    assert.equal(b.bikeId, 'vstrom250');
    assert.equal(b.extrasTotal, 100 + 80);
    assert.ok(b.extras.some((e) => e.id === 'knee-guards'));
    assert.ok(b.extras.some((e) => e.id === 'rain-cover'));

    const badExtra = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({
        bikeId: 'vstrom250',
        startDate: futureDateStr(5),
        endDate: futureDateStr(6),
        pickupHub: 'Indiranagar Hub, Bengaluru',
        pickupTime: '09:00 AM',
        paymentMode: 'Instant UPI',
        extras: ['teleporter'],
        acceptAgreement: true,
      });
    assert.equal(badExtra.status, 400);
    assert.match(badExtra.body.error.message, /Unknown extras: teleporter/);

    const badBike = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({
        bikeId: 'unknown-bike-xyz',
        startDate: futureDateStr(5),
        endDate: futureDateStr(6),
        pickupHub: 'Indiranagar Hub, Bengaluru',
        pickupTime: '09:00 AM',
        paymentMode: 'Instant UPI',
        extras: [],
        acceptAgreement: true,
      });
    assert.equal(badBike.status, 404);
  } finally {
    prisma.bike.upsert = originalBikeUpsert;
    prisma.rentalExtra.upsert = originalExtraUpsert;
  }
});

test('readiness & clean vault artifacts check', async () => {
  const ready = await request(app).get('/api/ready');
  assert.equal(ready.status, 200);
  assert.equal(ready.body.data.capabilities.oauthConfigured, false);
  assert.equal(ready.body.data.capabilities.aadhaarOvse, false);

  // Clean up test vault if created
  if (fs.existsSync(config.localVaultDir)) {
    fs.rmSync(config.localVaultDir, { recursive: true, force: true });
  }
});
