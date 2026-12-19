// Comprehensive KYC & Document Authentication test suite (Aadhaar, Driving Licence, Passport, DigiLocker, Security).
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://ryvon_test:ryvon_test@127.0.0.1:5432/ryvon_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ryvon-test-jwt-secret-key-min-32-bytes-ok';
process.env.MFA_ENCRYPTION_KEY = process.env.MFA_ENCRYPTION_KEY || 'ryvon-test-mfa-encryption-secret-32-bytes';
process.env.KYC_ENCRYPTION_KEY = process.env.KYC_ENCRYPTION_KEY || 'ryvon-test-kyc-encryption-secret-32-bytes';
process.env.SANDBOX_MODE = 'false';
process.env.STORAGE_PROVIDER = 'local_private';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const request = require('supertest');

const config = require('../src/config');
config.localVaultDir = path.resolve(__dirname, '../.tmp_kyc_test_vault');
const prisma = require('../src/db');
const app = require('../src/app');
const { sha256 } = require('../src/utils/logger');
const { createSingleEntryZip } = require('../src/services/verification/aadhaar/aadhaarZip.utils');

// ---- Pure-JS minimal X.509 self-signed certificate builder for RSA-SHA256 XML/QR signature tests ----
function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const hex = len.toString(16);
  const bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
}
function derTlv(tag, val) {
  return Buffer.concat([Buffer.from([tag]), derLen(val.length), val]);
}
function derSeq(...items) {
  return derTlv(0x30, Buffer.concat(items));
}
function derSet(...items) {
  return derTlv(0x31, Buffer.concat(items));
}
function derBitString(buf) {
  return derTlv(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}
function createTestX509Pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const sha256WithRsaOid = Buffer.from('06092a864886f70d01010b0500', 'hex');
  const algId = derSeq(sha256WithRsaOid);
  const cnOid = Buffer.from('0603550403', 'hex');
  const cnAttr = derSeq(cnOid, derTlv(0x0c, Buffer.from('UIDAI Test Cert', 'utf8')));
  const name = derSeq(derSet(cnAttr));
  const validity = derSeq(derTlv(0x17, Buffer.from('250101000000Z')), derTlv(0x17, Buffer.from('350101000000Z')));
  const version = derTlv(0xa0, derTlv(0x02, Buffer.from([0x02])));
  const serial = derTlv(0x02, Buffer.from([0x01]));
  const tbs = derSeq(version, serial, algId, name, validity, name, spkiDer);
  const sig = crypto.createSign('RSA-SHA256').update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, algId, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
  return { certPem, privateKey };
}

function buildSignedOfflineXml({ privateKey, name = 'Rider One', dob = '15-05-1995', referenceId = '123420261217' }) {
  const body = `<OfflinePaperlessKyc referenceId="${referenceId}"><UidData><Poi dob="${dob}" gender="M" name="${name}"/><Poa country="India" state="Karnataka"/></UidData></OfflinePaperlessKyc>`;
  const digest = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const signedInfo = `<SignedInfo><Reference URI=""><DigestValue>${digest}</DigestValue></Reference></SignedInfo>`;
  const sigVal = crypto.createSign('RSA-SHA256').update(signedInfo, 'utf8').sign(privateKey).toString('base64');
  return body.replace('</OfflinePaperlessKyc>', `<Signature>${signedInfo}<SignatureValue>${sigVal}</SignatureValue></Signature></OfflinePaperlessKyc>`);
}

function buildSignedSecureQr({ privateKey, name = 'Rider One', dob = '15-05-1995', referenceId = '987620261217' }) {
  const fields = ['V2', '0', referenceId, name, dob, 'M', 'C/O Guardian', 'Bengaluru', '', '', '', '560038', '', 'Karnataka', '', ''];
  const payload = Buffer.from(fields.join('\xff') + '\xff', 'latin1');
  const sig = crypto.createSign('RSA-SHA256').update(payload).sign(privateKey);
  const combined = Buffer.concat([payload, sig]);
  const deflated = zlib.deflateSync(combined);
  return BigInt('0x' + deflated.toString('hex')).toString(10);
}

// ---- In-memory stateful Prisma stubs ----
const state = {
  users: new Map(),
  sessions: new Map(),
  verifications: new Map(),
  documents: new Map(),
  submissions: new Map(),
  transactions: new Map(),
  digilockerSessions: new Map(),
  auditLogs: [],
};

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
    emailVerified: true,
    phoneVerified: true,
    mfaEnabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });
  state.users.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Rider Two',
    email: 'rider2@ryvon.test',
    role: 'RIDER',
    emailVerified: true,
    phoneVerified: true,
    mfaEnabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });
}

function attachStubs() {
  prisma.user.findUnique = async ({ where }) => state.users.get(where.id) || null;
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
  prisma.riderVerification.findUnique = async ({ where }) => {
    if (where.userId_kind) return state.verifications.get(`${where.userId_kind.userId}:${where.userId_kind.kind}`) || null;
    return [...state.verifications.values()].find((v) => v.id === where.id) || null;
  };
  prisma.riderVerification.findMany = async ({ where }) =>
    [...state.verifications.values()].filter((v) => !where.userId || v.userId === where.userId);
  prisma.$transaction = async (fn) => fn(prisma);
  prisma.riderVerification.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const v of state.verifications.values()) {
      if (where.id && v.id !== where.id) continue;
      if (where.userId && v.userId !== where.userId) continue;
      if (where.kind && v.kind !== where.kind) continue;
      Object.assign(v, data);
      count++;
    }
    return { count };
  };
  prisma.riderVerification.upsert = async ({ where, create, update }) => {
    const k = `${where.userId_kind.userId}:${where.userId_kind.kind}`;
    const existing = state.verifications.get(k);
    if (existing) {
      Object.assign(existing, update, { updatedAt: new Date() });
      return existing;
    }
    const row = { id: crypto.randomUUID(), ...create, createdAt: new Date(), updatedAt: new Date() };
    state.verifications.set(k, row);
    return row;
  };
  prisma.verificationDocument.findMany = async ({ where }) =>
    [...state.documents.values()].filter((d) => d.userId === where.userId && d.deletedAt === null);
  prisma.verificationDocument.findFirst = async ({ where }) =>
    [...state.documents.values()].find((d) => d.id === where.id && d.deletedAt === null) || null;
  prisma.verificationDocument.create = async ({ data }) => {
    const doc = { id: crypto.randomUUID(), ...data, deletedAt: null, createdAt: new Date() };
    state.documents.set(doc.id, doc);
    return doc;
  };
  prisma.verificationDocument.update = async ({ where, data }) => {
    const doc = state.documents.get(where.id);
    if (doc) Object.assign(doc, data);
    return doc;
  };
  prisma.verificationDocument.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const d of state.documents.values()) {
      if (where.id) {
        if (typeof where.id === 'string' && d.id !== where.id) continue;
        if (where.id.in && !where.id.in.includes(d.id)) continue;
      }
      if (where.userId && d.userId !== where.userId) continue;
      Object.assign(d, data);
      count++;
    }
    return { count };
  };
  prisma.verificationSubmission.findFirst = async ({ where }) =>
    [...state.submissions.values()].find((s) =>
      (!where.userId || s.userId === where.userId) &&
      (!where.status || s.status === where.status) &&
      (where.invalidatedAt !== null || s.invalidatedAt === null)
    ) || null;
  prisma.verificationSubmission.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), invalidatedAt: null, ...data };
    state.submissions.set(row.id, row);
    return row;
  };
  prisma.verificationSubmission.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const s of state.submissions.values()) {
      if (where.userId && s.userId !== where.userId) continue;
      if (where.status && s.status !== where.status) continue;
      if (where.invalidatedAt === null && s.invalidatedAt !== null) continue;
      Object.assign(s, data, { updatedAt: new Date() });
      count++;
    }
    return { count };
  };
  prisma.verificationTransaction.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), initiatedAt: new Date(), ...data };
    state.transactions.set(row.id, row);
    return row;
  };
  prisma.verificationTransaction.update = async ({ where, data }) => {
    const row = state.transactions.get(where.id);
    if (row) Object.assign(row, data);
    return row;
  };
  prisma.verificationTransaction.findMany = async ({ where }) =>
    [...state.transactions.values()].filter((t) => t.userId === where.userId);
  prisma.digilockerSession.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), createdAt: new Date(), revokedAt: null, consumedAt: null, ...data };
    state.digilockerSessions.set(row.id, row);
    return row;
  };
  prisma.digilockerSession.findUnique = async ({ where }) =>
    [...state.digilockerSessions.values()].find((s) => s.stateHash === where.stateHash) || null;
  prisma.digilockerSession.findFirst = async ({ where }) =>
    [...state.digilockerSessions.values()]
      .filter((s) => s.userId === where.userId && s.status === where.status && !s.revokedAt && s.tokenExpiresAt > new Date())
      .pop() || null;
  prisma.digilockerSession.update = async ({ where, data }) => {
    const s = state.digilockerSessions.get(where.id);
    if (s) Object.assign(s, data);
    return s;
  };
  prisma.digilockerSession.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const s of state.digilockerSessions.values()) {
      if (where.userId && s.userId !== where.userId) continue;
      Object.assign(s, data);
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

test.beforeEach(() => {
  resetState();
  attachStubs();
  config.sandboxMode = false;
  config.aadhaarProvider = 'unconfigured';
  config.dlProvider = 'unconfigured';
  config.passportProvider = 'unconfigured';
  config.uidaiOfflineCertPem = '';
  config.digilockerClientId = '';
  config.digilockerClientSecret = '';
  config.digilockerRedirectUri = '';
});

test.after(() => {
  if (fs.existsSync(config.localVaultDir)) {
    fs.rmSync(config.localVaultDir, { recursive: true, force: true });
  }
});

test('Aadhaar verification: valid Offline XML & Secure QR, invalid signature, corrupted doc, consent denied, raw 12-digit rejected, unconfigured', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const { certPem, privateKey } = createTestX509Pair();

  // 1. Consent denied -> 400 CONSENT_REQUIRED
  const noConsent = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML', xmlContent: '<OfflinePaperlessKyc/>', consentGiven: false });
  assert.equal(noConsent.status, 400);

  // 2. Raw 12-digit Aadhaar rejected at boundary -> 400 RAW_AADHAAR_PROHIBITED
  const rawNum = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'AUA', vidOrToken: '123456789012', consentGiven: true });
  assert.equal(rawNum.status, 400);
  assert.equal(rawNum.body.error.code, 'RAW_AADHAAR_PROHIBITED');

  // 3. Unconfigured UIDAI cert -> 503 PENDING_CONFIGURATION (never fake VERIFIED)
  const validXml = buildSignedOfflineXml({ privateKey, name: 'Rider One' });
  const unconfigured = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML', xmlContent: validXml, consentGiven: true });
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.body.data.status, 'PENDING_CONFIGURATION');

  // 4. Configure UIDAI X.509 cert -> valid Offline XML verifies cleanly
  config.uidaiOfflineCertPem = certPem;
  const okXml = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML', xmlContent: validXml, consentGiven: true });
  assert.equal(okXml.status, 200);
  assert.equal(okXml.body.data.status, 'VERIFIED');
  assert.equal(okXml.body.outcome.reasonCode, 'UIDAI_XML_SIGNATURE_VERIFIED');

  // 5. Valid Secure QR -> VERIFIED
  const validQr = buildSignedSecureQr({ privateKey, name: 'Rider One' });
  const okQr = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'SECURE_QR', qrPayload: validQr, consentGiven: true });
  assert.equal(okQr.status, 200);
  assert.equal(okQr.body.data.status, 'VERIFIED');
  assert.equal(okQr.body.outcome.reasonCode, 'UIDAI_QR_SIGNATURE_VERIFIED');

  // 6. Tampered XML -> invalid signature -> REJECTED
  const tamperedXml = validXml.replace('Rider One', 'Tampered Name');
  const badSig = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML', xmlContent: tamperedXml, consentGiven: true });
  assert.equal(badSig.status, 200);
  assert.equal(badSig.body.data.status, 'REJECTED');
  assert.equal(badSig.body.outcome.reasonCode, 'INVALID_SIGNATURE');

  // 6b. Valid UIDAI Share-Code ZIP -> VERIFIED, wrong Share Code -> REJECTED, malicious/corrupt ZIP -> REJECTED
  const zipBuf = createSingleEntryZip('offlineaadhaar20261217.xml', Buffer.from(validXml, 'utf8'), { shareCode: '4821' });
  const zipOk = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML_ZIP', zipBase64: zipBuf.toString('base64'), shareCode: '4821', consentGiven: true });
  assert.equal(zipOk.status, 200);
  assert.equal(zipOk.body.data.status, 'VERIFIED');
  assert.equal(zipOk.body.outcome.reasonCode, 'UIDAI_XML_SIGNATURE_VERIFIED');
  assert.equal(JSON.stringify(state.auditLogs).includes('4821'), false, 'Share code must NEVER be logged');

  const wrongShare = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML_ZIP', zipBase64: zipBuf.toString('base64'), shareCode: '9999', consentGiven: true });
  assert.equal(wrongShare.status, 200);
  assert.equal(wrongShare.body.data.status, 'REJECTED');
  assert.equal(wrongShare.body.outcome.reasonCode, 'INCORRECT_SHARE_CODE');

  const evilZip = createSingleEntryZip('../evil.exe', Buffer.from('MZbad'), { shareCode: '4821' });
  const evilZipRes = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML_ZIP', zipBase64: evilZip.toString('base64'), shareCode: '4821', consentGiven: true });
  assert.equal(evilZipRes.status, 200);
  assert.equal(evilZipRes.body.data.status, 'REJECTED');
  assert.equal(evilZipRes.body.outcome.reasonCode, 'MALICIOUS_ARCHIVE');

  const badZipRes = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML_ZIP', zipBase64: Buffer.from('NOT-A-ZIP').toString('base64'), shareCode: '4821', consentGiven: true });
  assert.equal(badZipRes.status, 200);
  assert.equal(badZipRes.body.data.status, 'REJECTED');
  assert.equal(badZipRes.body.outcome.reasonCode, 'CORRUPTED_DOCUMENT');

  // 7. Corrupted XML / QR -> REJECTED (CORRUPTED_DOCUMENT)
  const corrupt = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'SECURE_QR', qrPayload: '999999999999999999999999999999', consentGiven: true });
  assert.equal(corrupt.status, 200);
  assert.equal(corrupt.body.data.status, 'REJECTED');
  assert.equal(corrupt.body.outcome.reasonCode, 'CORRUPTED_DOCUMENT');

  // 8. Name mismatch against signed XML -> REJECTED (NAME_MISMATCH)
  const mismatchXml = buildSignedOfflineXml({ privateKey, name: 'Different Person' });
  const mismatchRes = await request(app)
    .post('/api/verification/aadhaar')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'OFFLINE_XML', xmlContent: mismatchXml, consentGiven: true });
  assert.equal(mismatchRes.status, 200);
  assert.equal(mismatchRes.body.data.status, 'REJECTED');
  assert.equal(mismatchRes.body.outcome.reasonCode, 'NAME_MISMATCH');
});

test('Driving Licence verification: valid provider, expired, invalid, details mismatch, timeout/unavailable', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  // 1. Unconfigured provider -> 503 PENDING_CONFIGURATION
  const unconf = await request(app)
    .post('/api/verification/driving-licence')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', licenceNumber: 'KA0120200012345', dateOfBirth: '1995-05-15', consentGiven: true });
  assert.equal(unconf.status, 503);
  assert.equal(unconf.body.data.status, 'PENDING_CONFIGURATION');

  // 2. Sandbox deterministic scenarios
  config.sandboxMode = true;
  config.dlProvider = 'sandbox';

  const validDl = await request(app)
    .post('/api/verification/driving-licence')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', licenceNumber: 'KA0120200012345', dateOfBirth: '1995-05-15', consentGiven: true });
  assert.equal(validDl.status, 200);
  assert.equal(validDl.body.data.status, 'VERIFIED');

  const expiredDl = await request(app)
    .post('/api/verification/driving-licence')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', licenceNumber: 'KA01EXPIRED1234', consentGiven: true });
  assert.equal(expiredDl.status, 200);
  assert.equal(expiredDl.body.data.status, 'EXPIRED');

  const invalidDl = await request(app)
    .post('/api/verification/driving-licence')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', licenceNumber: 'KA01REJECT1234', consentGiven: true });
  assert.equal(invalidDl.status, 200);
  assert.equal(invalidDl.body.data.status, 'REJECTED');

  const mismatchDl = await request(app)
    .post('/api/verification/driving-licence')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', licenceNumber: 'KA01MISMATCH123', consentGiven: true });
  assert.equal(mismatchDl.status, 200);
  assert.equal(mismatchDl.body.data.status, 'REJECTED');
  assert.equal(mismatchDl.body.outcome.reasonCode, 'NAME_MISMATCH');

  const timeoutDl = await request(app)
    .post('/api/verification/driving-licence')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', licenceNumber: 'KA01TIMEOUT1234', consentGiven: true });
  assert.equal(timeoutDl.status, 503);
  assert.equal(timeoutDl.body.data.status, 'TEMPORARILY_UNAVAILABLE');
});

test('Passport verification: valid supported, expired, invalid format, unsupported country, manual review fallback', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  // 1. Unconfigured real-time passport provider -> PENDING_MANUAL_REVIEW (never VERIFIED)
  const manualFallback = await request(app)
    .post('/api/verification/passport')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', passportNumber: 'US1234567', nationality: 'US', expiryDate: '2030-01-01', consentGiven: true });
  assert.equal(manualFallback.status, 200);
  assert.equal(manualFallback.body.data.status, 'PENDING_MANUAL_REVIEW');

  // 2. Expired passport date caught immediately even without external provider -> EXPIRED
  const expiredDate = await request(app)
    .post('/api/verification/passport')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', passportNumber: 'US1234567', nationality: 'US', expiryDate: '2020-01-01', consentGiven: true });
  assert.equal(expiredDate.status, 200);
  assert.equal(expiredDate.body.data.status, 'EXPIRED');

  // 3. Sandbox provider checks
  config.sandboxMode = true;
  config.passportProvider = 'sandbox';

  const validPp = await request(app)
    .post('/api/verification/passport')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', passportNumber: 'A1234567', nationality: 'IN', expiryDate: '2032-05-01', consentGiven: true });
  assert.equal(validPp.status, 200);
  assert.equal(validPp.body.data.status, 'VERIFIED');

  const shortPassport = await request(app)
    .post('/api/verification/passport')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', passportNumber: '123', nationality: 'IN', consentGiven: true });
  assert.equal(shortPassport.status, 400);

  const badFormat = await request(app)
    .post('/api/verification/passport')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', passportNumber: 'BAD123', nationality: 'IN', consentGiven: true });
  assert.equal(badFormat.status, 200);
  assert.equal(badFormat.body.data.status, 'REJECTED');
  assert.equal(badFormat.body.outcome.reasonCode, 'INVALID_PASSPORT_FORMAT');

  const unsupportedCountry = await request(app)
    .post('/api/verification/passport')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ method: 'PROVIDER', passportNumber: 'ZZ998877', nationality: 'ZZ', consentGiven: true });
  assert.equal(unsupportedCountry.status, 200);
  assert.equal(unsupportedCountry.body.data.status, 'PENDING_MANUAL_REVIEW');
  assert.equal(unsupportedCountry.body.outcome.reasonCode, 'UNSUPPORTED_PASSPORT_COUNTRY');
});

test('DigiLocker OAuth 2.0 + PKCE flow, issued document verification, token encryption & revocation', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const u2 = issueCookieAuth('22222222-2222-4222-8222-222222222222');

  // Unconfigured DigiLocker -> 503
  const unconf = await request(app)
    .post('/api/verification/digilocker/authorize')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ consentGiven: true });
  assert.equal(unconf.status, 503);
  assert.equal(unconf.body.error.code, 'DIGILOCKER_NOT_CONFIGURED');

  // Configure DigiLocker partner metadata
  config.digilockerClientId = 'ryvon-dlkr-client';
  config.digilockerClientSecret = 'super-secret-client-secret-never-exposed';
  config.digilockerRedirectUri = 'https://ryvon.example/api/verification/digilocker/callback';

  const authInit = await request(app)
    .post('/api/verification/digilocker/authorize')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ consentGiven: true });
  assert.equal(authInit.status, 200);
  const authUrl = new URL(authInit.body.data.authorizationUrl);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authUrl.searchParams.get('code_challenge'));
  assert.equal(JSON.stringify(authInit.body).includes('super-secret-client-secret'), false);

  const stateParam = authUrl.searchParams.get('state');

  // Mock DigiLocker token, issued files, XML pull, and revoke HTTP endpoints
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/public/oauth2/1/token')) {
      assert.ok(String(opts.body).includes('code_verifier='));
      return new Response(
        JSON.stringify({ access_token: 'dlkr-live-access-token', refresh_token: 'dlkr-refresh-tok', expires_in: 3600, digilockerid: 'DLKR-12345678' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.endsWith('/public/oauth2/2/files/issued')) {
      return new Response(
        JSON.stringify({
          items: [
            { name: 'Driving License', doctype: 'DRVLC', uri: 'in.gov.transport-DRVLC-111', issuer: 'MoRTH', issuerid: 'in.gov.transport' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/public/oauth2/1/xml/')) {
      return new Response(
        '<DrivingLicense><Holder name="Rider One" dob="15-05-1995" dlNo="KA0120200012345" validTo="2035-12-31" cov="MCWG,LMV"/></DrivingLicense>',
        { status: 200 }
      );
    }
    if (u.endsWith('/public/oauth2/1/revoke')) {
      return new Response('{}', { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // User mismatch on callback rejected
    const wrongUserCb = await request(app)
      .get(`/api/verification/digilocker/callback?code=authcode123&state=${stateParam}`)
      .set('Cookie', u2.cookieHeader)
      .set('Accept', 'application/json');
    assert.equal(wrongUserCb.status, 400);

    // Legit callback succeeds and encrypts token at rest
    const okCb = await request(app)
      .get(`/api/verification/digilocker/callback?code=authcode123&state=${stateParam}`)
      .set('Cookie', u1.cookieHeader)
      .set('Accept', 'application/json');
    assert.equal(okCb.status, 200);
    assert.equal(okCb.body.data.connected, true);

    const storedSession = [...state.digilockerSessions.values()][0];
    assert.notEqual(storedSession.accessTokenEncrypted, 'dlkr-live-access-token');

    // Verify Driving Licence via DigiLocker
    const dlRes = await request(app)
      .post('/api/verification/driving-licence')
      .set('Cookie', u1.cookieHeader)
      .set('X-CSRF-Token', u1.csrfSecret)
      .send({ method: 'DIGILOCKER', consentGiven: true });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.body.data.status, 'VERIFIED');

    // Disconnect / revoke clears token
    const revRes = await request(app)
      .post('/api/verification/digilocker/revoke')
      .set('Cookie', u1.cookieHeader)
      .set('X-CSRF-Token', u1.csrfSecret)
      .send({});
    assert.equal(revRes.status, 200);
    assert.equal(storedSession.accessTokenEncrypted, null);
    assert.equal(storedSession.status, 'REVOKED');

    // DigiLocker provider unavailable (network outage on token exchange) -> 400/503 failure, never VERIFIED
    const authRes2 = await request(app)
      .post('/api/verification/digilocker/authorize')
      .set('Cookie', u1.cookieHeader)
      .set('X-CSRF-Token', u1.csrfSecret)
      .send({ consentGiven: true });
    assert.equal(authRes2.status, 200);
    const state2 = new URL(authRes2.body.data.authorizationUrl).searchParams.get('state');
    global.fetch = async () => {
      throw new Error('ECONNRESET DigiLocker');
    };
    const downCb = await request(app)
      .get(`/api/verification/digilocker/callback?code=c2&state=${state2}`)
      .set('Cookie', u1.cookieHeader)
      .set('Accept', 'application/json');
    assert.equal(downCb.status, 400);
    assert.equal(downCb.body.error.code, 'DIGILOCKER_UNREACHABLE');
  } finally {
    global.fetch = origFetch;
  }
});

test('Security & error handling: unauthorized, expired session, oversized file, spoofed MIME, duplicate submit', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const expiredAuth = issueCookieAuth('11111111-1111-4111-8111-111111111111', true);

  // 1. Unauthorized
  assert.equal((await request(app).get('/api/verification/me')).status, 401);

  // 2. Expired session
  assert.equal((await request(app).get('/api/verification/me').set('Cookie', expiredAuth.cookieHeader)).status, 401);

  // 3. Oversized file (>5 MB)
  const bigBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5 * 1024 * 1024 + 64)]);
  const bigRes = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'huge.jpg',
      mimeType: 'image/jpeg',
      base64Data: bigBuf.toString('base64'),
    });
  assert.equal(bigRes.status, 400);

  // 4. Corrupted 12-byte stub JPEG is rejected by Layer 1 integrity check, while valid DL & Aadhaar PDFs upload as DOCUMENT_UPLOADED
  const smallJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const corruptUp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'corrupt.jpg',
      mimeType: 'image/jpeg',
      base64Data: smallJpg.toString('base64'),
    });
  assert.equal(corruptUp.status, 400);

  const makeTextPdf = (lines) => {
    const stream = `BT /F1 12 Tf 72 720 Td ${lines.map((l, i) => `${i > 0 ? '0 -18 Td ' : ''}(${l}) Tj`).join(' ')} ET`;
    return Buffer.from(
      `%PDF-1.4\n1 0 obj<<>>endobj\n2 0 obj<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\ntrailer<<>>\n%%EOF`,
      'latin1'
    );
  };

  const validDlPdf = makeTextPdf([
    'INDIAN UNION DRIVING LICENCE',
    'Transport Department MCWG LMV',
    'DL0120180012345 Valid Till 31/12/2035',
    'Name: Rider One',
  ]);
  const dlUp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'dl.pdf',
      mimeType: 'application/pdf',
      base64Data: validDlPdf.toString('base64'),
    });
  assert.equal(dlUp.status, 201);
  assert.equal(dlUp.body.data.verificationStatus, 'DOCUMENT_UPLOADED');

  const validAadhaarPdf = makeTextPdf([
    'GOVERNMENT OF INDIA',
    'UNIQUE IDENTIFICATION AUTHORITY OF INDIA',
    'AADHAAR Card XXXX XXXX 4321',
    'Rider One DOB 15/05/1995 MALE',
  ]);
  const idUp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      documentKind: 'AADHAAR_CARD',
      originalName: 'aadhaar.pdf',
      mimeType: 'application/pdf',
      base64Data: validAadhaarPdf.toString('base64'),
    });
  assert.equal(idUp.status, 201);

  // 5. Attempting to submit unverified / pending documents MUST fail-closed (no fake review submission without verified docs)
  const subUnverified = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentIds: [dlUp.body.data.id, idUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(subUnverified.status, 400);
  assert.equal(subUnverified.body.error.code, 'VERIFICATION_INCOMPLETE');

  // 6. Verify both uploaded documents via trusted verification state, submit once (200 SUBMITTED_FOR_REVIEW), then duplicate rejected (409)
  const storedDl = state.documents.get(dlUp.body.data.id);
  const storedId = state.documents.get(idUp.body.data.id);
  storedDl.verificationStatus = 'VERIFIED';
  storedDl.documentStatus = 'VERIFIED';
  storedId.verificationStatus = 'VERIFIED';
  storedId.documentStatus = 'VERIFIED';

  const sub1 = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentIds: [dlUp.body.data.id, idUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(sub1.status, 200);
  assert.equal(sub1.body.status, 'SUBMITTED_FOR_REVIEW');
  assert.ok(sub1.body.referenceId);

  const sub2 = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentIds: [dlUp.body.data.id, idUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(sub2.status, 409);
  assert.equal(sub2.body.error.code, 'DUPLICATE_SUBMISSION');

  // 7. IDOR: User 2 cannot access or delete User 1's uploaded document
  const u2 = issueCookieAuth('22222222-2222-4222-8222-222222222222');
  const idorRead = await request(app)
    .get(`/api/verification/documents/${dlUp.body.data.id}/access`)
    .set('Cookie', u2.cookieHeader);
  assert.equal(idorRead.status, 404);

  const idorDel = await request(app)
    .delete(`/api/verification/documents/${dlUp.body.data.id}`)
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret);
  assert.equal(idorDel.status, 404);

  // 8. Database outage (P1001) returns 503 DATABASE_UNAVAILABLE
  const origFindMany = prisma.riderVerification.findMany;
  prisma.riderVerification.findMany = async () => {
    const e = new Error("Can't reach database server");
    e.code = 'P1001';
    throw e;
  };
  try {
    const dbDown = await request(app).get('/api/verification/me').set('Cookie', u1.cookieHeader);
    assert.equal(dbDown.status, 503);
    assert.equal(dbDown.body.error.code, 'DATABASE_UNAVAILABLE');
  } finally {
    prisma.riderVerification.findMany = origFindMany;
  }
});
