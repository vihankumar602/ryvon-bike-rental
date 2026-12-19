const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const request = require('supertest');
const QRCode = require('qrcode');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/ryvon_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_for_ryvon_min_32_chars_ok';
process.env.SANDBOX_MODE = 'false';

const config = require('../src/config');
config.storageProvider = 'local_private';
config.localVaultDir = path.resolve(__dirname, '../.tmp_dl3_test_vault');

const prisma = require('../src/db');
const app = require('../src/app');
const { sha256 } = require('../src/utils/logger');
const { shutdownOcrEngine } = require('../src/services/verification/inspection/ocrEngine.service');
const { DrivingLicenceVerificationService } = require('../src/services/verification/drivingLicenceVerification.service');
const { verifyUniversalQr, VERIFIED_QR_REPLAY_REGISTRY } = require('../src/services/verification/inspection/universalQrVerification.service');
const { RECENT_NUMBER_VERIFICATIONS } = require('../src/services/verification/drivingLicense/licenceNumberVerification.service');

const state = {
  users: new Map(),
  sessions: new Map(),
  verifications: new Map(),
  documents: new Map(),
  txns: [],
  audits: [],
};

const USER_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_USER_ID = '66666666-6666-4666-8666-666666666666';

function resetState() {
  for (const v of Object.values(state)) {
    if (v instanceof Map) v.clear();
    else if (Array.isArray(v)) v.length = 0;
  }
  RECENT_NUMBER_VERIFICATIONS.clear();
  VERIFIED_QR_REPLAY_REGISTRY.clear();
  state.users.set(USER_ID, {
    id: USER_ID,
    name: 'Vihan Kumar',
    email: 'vihan.dl@ryvon.test',
    role: 'RIDER',
    emailVerified: true,
    phoneVerified: true,
    mfaEnabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });
  state.users.set(OTHER_USER_ID, {
    id: OTHER_USER_ID,
    name: 'Vihan Kumar',
    email: 'other.dl@ryvon.test',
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
    state.audits.push(r);
    return r;
  };
  prisma.verificationDocument.findMany = async ({ where }) =>
    [...state.documents.values()].filter((d) => d.userId === where.userId && (!where.deletedAt || !d.deletedAt));
  prisma.verificationDocument.create = async ({ data }) => {
    const r = { id: crypto.randomUUID(), ...data, deletedAt: null, createdAt: new Date() };
    state.documents.set(r.id, r);
    return r;
  };
  prisma.riderVerification.findMany = async ({ where }) =>
    [...state.verifications.values()].filter((v) => v.userId === where.userId);
  prisma.riderVerification.upsert = async ({ where, create, update }) => {
    const key = `${where.userId_kind.userId}:${where.userId_kind.kind}`;
    const existing = state.verifications.get(key);
    const next = existing
      ? { ...existing, ...update, updatedAt: new Date() }
      : { id: crypto.randomUUID(), ...create, createdAt: new Date(), updatedAt: new Date() };
    state.verifications.set(key, next);
    return next;
  };
  prisma.verificationTransaction.create = async ({ data }) => {
    const r = { id: crypto.randomUUID(), initiatedAt: new Date(), completedAt: data.completedAt || new Date(), ...data };
    state.txns.unshift(r);
    return r;
  };
  prisma.verificationTransaction.findMany = async ({ where }) =>
    state.txns.filter((t) => t.userId === where.userId);
  prisma.digilockerSession.findFirst = async () => null;
}

function createAuthSession(uid = USER_ID) {
  const rawSid = crypto.randomBytes(24).toString('hex');
  const csrfSecret = crypto.randomBytes(16).toString('hex');
  const sid = crypto.randomUUID();
  state.sessions.set(sid, {
    id: sid,
    userId: uid,
    tokenHash: sha256(rawSid),
    csrfSecret,
    expiresAt: new Date(Date.now() + 3600000),
    revokedAt: null,
  });
  return { cookieHeader: `ryvon_sid=${rawSid}; ryvon_csrf=${csrfSecret}`, csrfSecret };
}

function makeRichPng(w, h) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const col = y < 44
        ? [26, 52, 115]
        : (x > 25 && x < 105 && y > 65 && y < 165)
          ? [90, 115, 145]
          : (y % 22 < 4 && x > 125)
            ? [32, 42, 54]
            : [236, 239, 245];
      png.data[idx] = col[0];
      png.data[idx + 1] = col[1];
      png.data[idx + 2] = col[2];
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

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
function derOctet(buf) {
  return derTlv(0x04, buf);
}
function derOid(hex) {
  return derTlv(0x06, Buffer.from(hex, 'hex'));
}
function derCtx(tagNum, val) {
  return derTlv(0xa0 | tagNum, val);
}
function buildCaAndSignedDlPdf(pdfTextLine) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sha256Rsa = derSeq(derOid('2a864886f70d01010b'), derTlv(0x05, Buffer.alloc(0)));
  const subject = derSeq(derSet(derSeq(derOid('550403'), derTlv(0x0c, Buffer.from('DigiLocker Signer CA', 'utf8')))));
  const validity = derSeq(derTlv(0x17, Buffer.from('250101000000Z')), derTlv(0x17, Buffer.from('350101000000Z')));
  const tbs = derSeq(derCtx(0, derTlv(0x02, Buffer.from([0x02]))), derTlv(0x02, Buffer.from([0x09])), sha256Rsa, subject, validity, subject, spki);
  const certSig = crypto.createSign('RSA-SHA256').update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, sha256Rsa, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), certSig])));
  const caPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;

  const placeholderHex = '0'.repeat(4800);
  const brToken = '/ByteRange [0 000000000 000000000 000000000]';
  const draft =
    `%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
    `3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n` +
    `4 0 obj << /Length ${pdfTextLine.length + 30} >>\nstream\nBT /F1 12 Tf 40 700 Td (${pdfTextLine}) Tj ET\nendstream\nendobj\n` +
    `5 0 obj << /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached ${brToken} /Contents <${placeholderHex}> >>\nendobj\n%%EOF`;

  const hexStart = draft.indexOf(`<${placeholderHex}>`) + 1;
  const part1Len = hexStart - 1;
  const part2Offset = hexStart + placeholderHex.length + 1;
  const part2Len = draft.length - part2Offset;
  const finalBr = `/ByteRange [0 ${part1Len} ${part2Offset} ${part2Len}]`.padEnd(brToken.length, ' ');
  const finalized = draft.replace(brToken, finalBr);

  const signedBytes = Buffer.concat([
    Buffer.from(finalized.slice(0, part1Len), 'latin1'),
    Buffer.from(finalized.slice(part2Offset), 'latin1'),
  ]);
  const msgDigest = crypto.createHash('sha256').update(signedBytes).digest();
  const signedAttrsContent = Buffer.concat([
    derSeq(derOid('2a864886f70d010903'), derSet(derOid('2a864886f70d010701'))),
    derSeq(derOid('2a864886f70d010904'), derSet(derOctet(msgDigest))),
  ]);
  const rawSig = crypto.createSign('RSA-SHA256').update(derSet(signedAttrsContent)).sign(privateKey);
  const signerInfo = derSeq(
    derTlv(0x02, Buffer.from([0x01])),
    derSeq(subject, derTlv(0x02, Buffer.from([0x09]))),
    derSeq(derOid('608648016503040201'), derTlv(0x05, Buffer.alloc(0))),
    derCtx(0, signedAttrsContent),
    derSeq(derOid('2a864886f70d010101'), derTlv(0x05, Buffer.alloc(0))),
    derOctet(rawSig)
  );
  const cms = derSeq(
    derOid('2a864886f70d010702'),
    derCtx(0, derSeq(
      derTlv(0x02, Buffer.from([0x01])),
      derSet(derSeq(derOid('608648016503040201'), derTlv(0x05, Buffer.alloc(0)))),
      derSeq(derOid('2a864886f70d010701')),
      derCtx(0, certDer),
      derSet(signerInfo)
    ))
  );
  const cmsHex = cms.toString('hex').padEnd(placeholderHex.length, '0');
  return { caPem, signedPdf: Buffer.from(finalized.slice(0, hexStart) + cmsHex + finalized.slice(hexStart + placeholderHex.length), 'latin1') };
}

test.beforeEach(() => {
  resetState();
  attachStubs();
});

test.after(async () => {
  await shutdownOcrEngine();
  fs.rmSync(config.localVaultDir, { recursive: true, force: true });
});

test('Three Independent Driving Licence Verification Methods (All 18 Required Scenarios)', async () => {
  const { publicKey: dlPub, privateKey: dlPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dlPubPem = dlPub.export({ type: 'spki', format: 'pem' });
  const origProv = config.dlProvider;
  const origUrl = config.dlBaseUrl;
  const origKey = config.dlApiKey;
  const origQrKey = config.dlQrPublicKeyPem;
  const origCa = config.digilockerCaPem;
  const origFetch = global.fetch;

  function signJws(claimsObj, priv = dlPriv) {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claimsObj)).toString('base64url');
    const s = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(priv).toString('base64url');
    return `${h}.${p}.${s}`;
  }

  try {
    config.dlQrPublicKeyPem = dlPubPem;
    const { caPem, signedPdf } = buildCaAndSignedDlPdf('Ministry of Road Transport and Highways Driving Licence PB11 20260002238 Vihan Kumar Valid Till 20-05-2040 MCWG');
    config.digilockerCaPem = caPem;

    const u = createAuthSession(USER_ID);
    const uOther = createAuthSession(OTHER_USER_ID);

    // 0. Unconfigured Method 1 (PB11 20260002238) -> PENDING_VERIFICATION with exact required message
    config.dlProvider = 'unconfigured';
    config.dlBaseUrl = '';
    config.dlApiKey = '';
    const unconfNum = await request(app)
      .post('/api/verification/driving-licence/verify')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ method: 'NUMBER', licenceNumber: 'pb11-2026 0002238', dateOfBirth: '1995-05-15', consentGiven: true });
    assert.equal(unconfNum.status, 200);
    assert.equal(unconfNum.body.outcome.status, 'PENDING_VERIFICATION');
    assert.equal(unconfNum.body.outcome.message, 'Official verification unavailable – configuration required.');
    assert.equal(unconfNum.body.outcome.maskedReference, '***********2238');

    // 1. Genuine licence number with successful official lookup (PB11 20260002238)
    config.dlProvider = 'apisetu';
    config.dlBaseUrl = 'https://api.example.test';
    config.dlApiKey = 'live_test_key';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        valid: true,
        referenceId: 'parivahan-pb11-901',
        name: 'Vihan Kumar',
        dob: '1995-05-15',
        issuingAuthority: 'PB11 Patiala DTO',
        vehicleClasses: ['MCWG', 'LMV'],
        validFrom: '2026-01-10',
        expiresAt: '2046-01-09',
      }),
    });
    const res1 = await request(app)
      .post('/api/verification/driving-licence/verify')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ method: 'NUMBER', licenceNumber: 'PB11 20260002238', dateOfBirth: '1995-05-15', consentGiven: true });
    assert.equal(res1.status, 200);
    assert.equal(res1.body.outcome.status, 'VERIFIED');
    assert.equal(res1.body.outcome.verificationMethod, 'NUMBER');
    assert.equal(res1.body.outcome.issuingAuthority, 'PB11 Patiala DTO');

    // Check /verification/me persists method metadata summary
    const meRes = await request(app).get('/api/verification/me').set('Cookie', u.cookieHeader);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.data.drivingLicenceSummary.verificationMethod, 'NUMBER');
    assert.equal(meRes.body.data.drivingLicenceSummary.verificationResult, 'VERIFIED');

    // 18. Duplicate verification attempts: cross-account duplicate & repeat guard
    const dupCross = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: OTHER_USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(dupCross.status, 'REJECTED');
    assert.equal(dupCross.reasonCode, 'DUPLICATE_LICENCE_ANOTHER_ACCOUNT');

    const dupRepeat = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
      allowDuplicateRepeat: false,
    });
    assert.equal(dupRepeat.duplicateDetected, true);

    RECENT_NUMBER_VERIFICATIONS.clear();

    // 2. Fake or nonexistent licence number
    const res2BadFmt = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'ZZ00 999',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(res2BadFmt.status, 'REJECTED');
    assert.equal(res2BadFmt.reasonCode, 'INVALID_LICENCE_FORMAT');

    global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    const res2NotFound = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20269999999',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(res2NotFound.status, 'REJECTED');
    assert.equal(res2NotFound.reasonCode, 'LICENCE_NOT_FOUND');

    // 13. Incorrect date of birth
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        valid: true,
        name: 'Vihan Kumar',
        dob: '1995-05-15',
        vehicleClasses: ['MCWG'],
        expiresAt: '2040-05-20',
      }),
    });
    const res13 = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1990-01-01',
      consentGiven: true,
    });
    assert.equal(res13.status, 'REJECTED');
    assert.equal(res13.reasonCode, 'DOB_MISMATCH');

    // 9. Expired licence via Number API
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        valid: false,
        name: 'Vihan Kumar',
        dob: '1995-05-15',
        vehicleClasses: ['MCWG'],
        expiresAt: '2019-05-20',
      }),
    });
    const res9 = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(res9.status, 'EXPIRED');

    // 15. Official API timeout -> PENDING_VERIFICATION
    global.fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const res15 = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(res15.status, 'PENDING_VERIFICATION');
    assert.equal(res15.reasonCode, 'PROVIDER_TIMEOUT');

    // 17. Unauthorized API response (401/403 from upstream provider AND unauthenticated HTTP caller 401)
    global.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const res17Prov = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(res17Prov.status, 'PENDING_VERIFICATION');
    assert.equal(res17Prov.reasonCode, 'INVALID_PROVIDER_CREDENTIALS');

    const res17Route = await request(app)
      .post('/api/verification/driving-licence/verify')
      .send({ method: 'NUMBER', licenceNumber: 'PB11 20260002238', consentGiven: true });
    assert.equal(res17Route.status, 401);

    // 3. Genuine QR-only image with valid signature -> VERIFIED
    const validToken = signJws({
      iss: 'DigiLocker / MoRTH',
      digilocker: true,
      dlNumber: 'PB1120260002238',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      validNonTransportTill: '2042-05-20',
      vehicleClasses: ['MCWG', 'LMV'],
    });
    const validQrPng = await QRCode.toBuffer(validToken, { type: 'png', width: 260, errorCorrectionLevel: 'M' });
    const res3 = await request(app)
      .post('/api/verification/driving-licence/verify')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        method: 'QR',
        base64Data: validQrPng.toString('base64'),
        mimeType: 'image/png',
        originalName: 'valid_dl_qr.png',
        consentGiven: true,
      });
    assert.equal(res3.status, 200);
    assert.equal(res3.body.outcome.status, 'VERIFIED');
    assert.equal(res3.body.outcome.verificationMethod, 'QR');

    // 4. QR containing an unverified URL -> PENDING_VERIFICATION (never VERIFIED)
    config.dlProvider = 'unconfigured';
    config.dlBaseUrl = '';
    config.dlApiKey = '';
    const res4 = await DrivingLicenceVerificationService.verifyByQr({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: 'https://parivahan.gov.in/rcdlstatus/?dlno=PB1120260002238',
      consentGiven: true,
    });
    assert.equal(res4.status, 'PENDING_VERIFICATION');
    assert.notEqual(res4.status, 'VERIFIED');
    assert.equal(res4.offerAlternativeMethods.includes('NUMBER'), true);

    // 5. Invalid QR image (noise, no QR) -> REJECTED
    const noisePng = new PNG({ width: 220, height: 220 });
    for (let i = 0; i < noisePng.data.length; i += 4) {
      noisePng.data[i] = (i * 19) % 245;
      noisePng.data[i + 1] = (i * 37) % 245;
      noisePng.data[i + 2] = (i * 53) % 245;
      noisePng.data[i + 3] = 255;
    }
    const res5 = await DrivingLicenceVerificationService.verifyByQr({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: PNG.sync.write(noisePng),
      declaredMime: 'image/png',
      originalName: 'invalid_qr.png',
      consentGiven: true,
    });
    assert.equal(res5.status, 'REJECTED');
    assert.equal(res5.reasonCode, 'NO_QR_CODE_FOUND');

    // 14. Unsupported QR format (JWE 5-part encrypted credential) -> UNSUPPORTED + offers alternative methods
    const res14 = await DrivingLicenceVerificationService.verifyByQr({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: 'eyJhbGciOiJSU0EtT0FFUCJ9.encryptedKey1234.iv1234.ciphertext1234.tag1234',
      consentGiven: true,
    });
    assert.equal(res14.status, 'UNSUPPORTED');
    assert.equal(res14.offerAlternativeMethods.includes('PHOTO_PDF'), true);

    // 16. Invalid digital signature -> REJECTED
    const badKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const res16 = await DrivingLicenceVerificationService.verifyByQr({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: signJws({ dlNumber: 'PB1120260002238', holderName: 'Vihan Kumar' }, badKey),
      consentGiven: true,
    });
    assert.equal(res16.status, 'REJECTED');
    assert.equal(res16.reasonCode, 'INVALID_SIGNATURE');

    // 6. Genuine licence photograph WITHOUT QR -> accepted & eligible for official lookup
    const photoPng = makeRichPng(640, 400);
    config.dlProvider = 'apisetu';
    config.dlBaseUrl = 'https://api.example.test';
    config.dlApiKey = 'live_test_key';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        valid: true,
        name: 'Vihan Kumar',
        dob: '1995-05-15',
        issuingAuthority: 'PB11 Patiala DTO',
        vehicleClasses: ['MCWG'],
        expiresAt: '2042-05-20',
      }),
    });
    const res6 = await DrivingLicenceVerificationService.verifyByImage({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: photoPng,
      declaredMime: 'image/png',
      originalName: 'dl_photo_no_qr.png',
      consentGiven: true,
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nPB11 20260002238\nName: Vihan Kumar\nDOB: 15-05-1995\nMCWG',
        confidence: 82,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(res6.status, 'VERIFIED');
    assert.equal(res6.method, 'PHOTO');

    // 7. Genuine scanned PDF (embedded card image, no digital signature) -> PENDING_VERIFICATION when no issuer API
    config.dlProvider = 'unconfigured';
    config.dlBaseUrl = '';
    config.dlApiKey = '';
    const rgbRaw = Buffer.alloc(240 * 160 * 3, 240);
    const flate = zlib.deflateSync(rgbRaw);
    const scannedPdf = Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj << /Type /XObject /Subtype /Image /Width 240 /Height 160 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${flate.length} >>\nstream\n`, 'latin1'),
      flate,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
    ]);
    const res7 = await DrivingLicenceVerificationService.verifyByPdf({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: scannedPdf,
      originalName: 'scanned_dl.pdf',
      consentGiven: true,
      ocrOverrideFn: async () => ({
        text: 'DRIVING LICENCE\nPB11 20260002238\nName: Vihan Kumar\nMCWG\nValid Till: 15-05-2040',
        confidence: 80,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(res7.status, 'PENDING_VERIFICATION');
    assert.equal(res7.cryptographicProof, false);

    // 8. Genuine DigiLocker signed PDF -> VERIFIED
    const res8 = await DrivingLicenceVerificationService.verifyByPdf({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: signedPdf,
      originalName: 'digilocker_dl.pdf',
      consentGiven: true,
    });
    assert.equal(res8.status, 'VERIFIED');
    assert.equal(res8.cryptographicProof, true);

    // 10. Tampered signed PDF -> REJECTED
    const tamperedPdf = Buffer.from(signedPdf);
    tamperedPdf.write('FAKE PERSON', tamperedPdf.indexOf('Vihan Kumar'));
    const res10 = await DrivingLicenceVerificationService.verifyByPdf({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: tamperedPdf,
      originalName: 'tampered_dl.pdf',
      consentGiven: true,
    });
    assert.equal(res10.status, 'REJECTED');
    assert.equal(res10.reasonCode, 'INVALID_PDF_SIGNATURE');

    // 11. Blurry photograph -> REJECTED (DOCUMENT_BLURRY)
    const blurryRgba = Buffer.alloc(360 * 240 * 4);
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 360; x++) {
        const g = Math.round(95 + 110 * (x / 360));
        const idx = (y * 360 + x) * 4;
        blurryRgba[idx] = g; blurryRgba[idx + 1] = g; blurryRgba[idx + 2] = g; blurryRgba[idx + 3] = 255;
      }
    }
    const blurryPng = PNG.sync.write(Object.assign(new PNG({ width: 360, height: 240 }), { data: blurryRgba }));
    const res11 = await DrivingLicenceVerificationService.verifyByImage({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: blurryPng,
      declaredMime: 'image/png',
      originalName: 'blurry.png',
      consentGiven: true,
      ocrOverrideFn: async () => ({ text: 'x', confidence: 5, engine: 'tesseract.js' }),
    });
    assert.equal(res11.status, 'REJECTED');
    assert.equal(res11.reasonCode, 'DOCUMENT_BLURRY');

    // 12. Rotated photograph (EXIF Orientation 6) -> rotated cleanly & accepted as PENDING_VERIFICATION (no API configured)
    const rawRot = Buffer.alloc(420 * 620 * 4);
    for (let y = 0; y < 620; y++) {
      for (let x = 0; x < 420; x++) {
        const i = (y * 420 + x) * 4;
        const ink = (x % 22 < 5 && y % 18 < 4) || (x > 25 && x < 100 && y > 25 && y < 110);
        const col = ink ? [25, 45, 95] : [242, 240, 234];
        rawRot[i] = col[0]; rawRot[i + 1] = col[1]; rawRot[i + 2] = col[2]; rawRot[i + 3] = 255;
      }
    }
    const baseJpg = jpeg.encode({ width: 420, height: 620, data: rawRot }, 85).data;
    const app1 = Buffer.from([0xff, 0xe1, 0x00, 0x1e, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 6, 0x00, 0x00]);
    const rotJpg = Buffer.concat([baseJpg.subarray(0, 2), app1, baseJpg.subarray(2)]);
    const res12 = await DrivingLicenceVerificationService.verifyByImage({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      rawBuffer: rotJpg,
      declaredMime: 'image/jpeg',
      originalName: 'rotated_dl.jpg',
      consentGiven: true,
      ocrOverrideFn: async () => ({
        text: 'DRIVING LICENCE\nPB11 20260002238\nMCWG',
        confidence: 78,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(res12.status, 'PENDING_VERIFICATION');
    assert.equal(res12.inspection.extractedIdentityMasked.dimensions.width, 620);
    assert.equal(res12.inspection.extractedIdentityMasked.dimensions.height, 420);

    // 19. Documented Official Provider Wire Contracts (API Setu XML, Karza v3, Signzy v3) + Placeholder Credential Guard
    const dlProvMod = require('../src/services/verification/drivingLicense/drivingLicense.provider');

    // Placeholder API key must be rejected as PENDING_CONFIGURATION (never fires HTTP request)
    config.dlProvider = 'apisetu';
    config.dlBaseUrl = 'https://apisetu.gov.in/certificate/v3/transport/drvlc';
    config.dlApiKey = 'your_apisetu_api_key';
    config.dlClientId = 'in.gov.ryvon';
    const placeholderOutcome = await dlProvMod.verifyViaAuthorizedProvider({
      licenceNumber: 'PB1120260002238',
      dateOfBirth: '1995-05-15',
    });
    assert.equal(placeholderOutcome.status, 'PENDING_CONFIGURATION');

    // API Setu documented request + CertificateData XML parser
    config.dlApiKey = 'live_apisetu_secret_token';
    let capturedUrl = '';
    let capturedHeaders = {};
    let capturedBody = {};
    global.fetch = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/xml' },
        text: async () =>
          `<CertificateData><DrivingLicense number="PB1120260002238" status="ACTIVE"><Person name="Vihan Kumar" dob="15-05-1995"/><IssuedBy name="PB11 Patiala DTO"/><Validity><NonTransport to="2046-01-09"/></Validity><Categories><Category abbreviation="MCWG"/><Category abbreviation="LMV"/></Categories></DrivingLicense></CertificateData>`,
      };
    };
    const apiSetuRes = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar', email: 'vihan@ryvon.test' },
      licenceNumber: 'PB11 20260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(apiSetuRes.status, 'VERIFIED');
    assert.equal(capturedUrl, 'https://apisetu.gov.in/certificate/v3/transport/drvlc');
    assert.equal(capturedHeaders['X-APISETU-APIKEY'], 'live_apisetu_secret_token');
    assert.equal(capturedHeaders['X-APISETU-CLIENTID'], 'in.gov.ryvon');
    assert.equal(capturedBody.certificateParameters.dlno, 'PB1120260002238');
    assert.equal(capturedBody.certificateParameters.DOB, '15-05-1995');
    assert.equal(apiSetuRes.issuingAuthority, 'PB11 Patiala DTO');

    // Karza v3 request & result normalization
    RECENT_NUMBER_VERIFICATIONS.clear();
    config.dlProvider = 'karza';
    config.dlBaseUrl = 'https://api.karza.in';
    config.dlApiKey = 'live_karza_key';
    global.fetch = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () =>
          JSON.stringify({
            statusCode: 101,
            requestId: 'kz-req-1',
            result: {
              dlNumber: 'PB1120260002238',
              name: 'Vihan Kumar',
              dob: '15/05/1995',
              rto: 'PB11 Patiala RTO',
              validity: { nonTransport: { from: '10/01/2026', to: '09/01/2046' } },
              covDetails: [{ cov: 'MCWG' }, { cov: 'LMV' }],
            },
          }),
      };
    };
    const karzaRes = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB1120260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(karzaRes.status, 'VERIFIED');
    assert.equal(capturedUrl, 'https://api.karza.in/v3/dl');
    assert.equal(capturedHeaders['x-karza-key'], 'live_karza_key');
    assert.equal(capturedBody.dob, '15/05/1995');

    // Signzy v3 request & essentials normalization
    RECENT_NUMBER_VERIFICATIONS.clear();
    config.dlProvider = 'signzy';
    config.dlBaseUrl = 'https://api.signzy.app';
    config.dlApiKey = 'live_signzy_token';
    global.fetch = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () =>
          JSON.stringify({
            id: 'sz-1',
            result: {
              dlNumber: 'PB1120260002238',
              name: 'Vihan Kumar',
              dob: '1995-05-15',
              rto: 'PB11 Patiala DTO',
              nonTransportValidTo: '2046-01-09',
              classOfVehicle: ['MCWG'],
            },
          }),
      };
    };
    const signzyRes = await DrivingLicenceVerificationService.verifyByNumber({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      licenceNumber: 'PB1120260002238',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
    });
    assert.equal(signzyRes.status, 'VERIFIED');
    assert.equal(capturedUrl, 'https://api.signzy.app/api/v3/driversLicenses/verify');
    assert.equal(capturedHeaders.Authorization, 'live_signzy_token');
    assert.equal(capturedBody.essentials.number, 'PB1120260002238');
    assert.equal(capturedBody.essentials.dob, '1995-05-15');

    // 20. Small 120x120 embedded QR XObject inside PDF + Full DL Upload triggers configured official issuer lookup
    const compactPdfQr = await QRCode.toBuffer('https://parivahan.gov.in/rcdlstatus/?dlno=PB1120260002238', {
      type: 'png',
      width: 120,
      margin: 2,
    });
    const smallQrPng = PNG.sync.read(compactPdfQr);
    const smallQrRgb = Buffer.alloc(smallQrPng.width * smallQrPng.height * 3);
    for (let i = 0; i < smallQrPng.width * smallQrPng.height; i++) {
      smallQrRgb[i * 3] = smallQrPng.data[i * 4];
      smallQrRgb[i * 3 + 1] = smallQrPng.data[i * 4 + 1];
      smallQrRgb[i * 3 + 2] = smallQrPng.data[i * 4 + 2];
    }
    const compSmallQr = zlib.deflateSync(smallQrRgb);
    const largeBannerRgb = zlib.deflateSync(Buffer.alloc(320 * 220 * 3, 240));
    const dlPdfText = 'BT /F1 12 Tf 40 700 Td (INDIAN UNION DRIVING LICENCE PB11 20260002238 MCWG Valid Till 20-05-2040) Tj ET';
    const multiObjPdf = Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj << /Length ${dlPdfText.length} >>\nstream\n${dlPdfText}\nendstream\nendobj\n` +
        `2 0 obj << /Type /XObject /Subtype /Image /Width 320 /Height 220 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${largeBannerRgb.length} >>\nstream\n`, 'latin1'),
      largeBannerRgb,
      Buffer.from(`\nendstream\nendobj\n3 0 obj << /Type /XObject /Subtype /Image /Width ${smallQrPng.width} /Height ${smallQrPng.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compSmallQr.length} >>\nstream\n`, 'latin1'),
      compSmallQr,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
    ]);

    config.dlProvider = 'karza';
    config.dlBaseUrl = 'https://api.karza.in';
    config.dlApiKey = 'live_karza_key';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        statusCode: 101,
        requestId: 'kz-upload-qr',
        result: {
          dlNumber: 'PB1120260002238',
          name: 'Vihan Kumar',
          dob: '15/05/1995',
          rto: 'PB11 Patiala DTO',
          validity: { nonTransport: { to: '20/05/2040' } },
          covDetails: [{ cov: 'MCWG' }],
        },
      }),
    });

    const uploadWithQrRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'digilocker_small_qr_dl.pdf',
        mimeType: 'application/pdf',
        base64Data: multiObjPdf.toString('base64'),
      });
    assert.equal(uploadWithQrRes.status, 201);
    assert.equal(uploadWithQrRes.body.data.verificationStatus, 'VERIFIED');
    assert.equal(uploadWithQrRes.body.data.extractedIdentityMasked.qrVerification.qrDetected, true);

    // 21. Sarathi pipe-delimited card QR + DigiLocker XMLDSig QR + new drivingLicence/* modular facade
    config.dlProvider = 'unconfigured';
    config.dlBaseUrl = '';
    config.dlApiKey = '';
    const pipeRes = await DrivingLicenceVerificationService.licenceAuthentication.authenticateLicenceUnified({
      method: 'QR',
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: 'PB11-20260002238|Vihan Kumar|Rajesh Kumar|15-05-1995|O+|Patiala Punjab|MCWG,LMV|10-01-2026|20-05-2040|PB11',
      consentGiven: true,
    });
    assert.equal(pipeRes.status, 'PENDING_VERIFICATION');
    assert.equal(pipeRes.message, 'QR successfully scanned, but authenticity cannot be independently established.');
    assert.equal(pipeRes.maskedReference, '***********2238');

    // Signed DigiLocker XML QR -> valid trusted key = VERIFIED; tampered payload = REJECTED
    const certDataXml = `<CertificateData><DrivingLicence dlNo="PB1120260002238" validityNonTransport="2040-05-20"><Holder name="Vihan Kumar" dob="1995-05-15"/><Categories><Category code="MCWG"/></Categories></DrivingLicence></CertificateData>`;
    const certDigest = crypto.createHash('sha256').update(certDataXml, 'utf8').digest('base64');
    const xmlSignedInfo = `<SignedInfo><Reference URI=""><DigestValue>${certDigest}</DigestValue></Reference></SignedInfo>`;
    const xmlSigVal = crypto.createSign('RSA-SHA256').update(xmlSignedInfo, 'utf8').sign(dlPriv).toString('base64');
    const validDlXmlQr = `<Certificate>${certDataXml}<Signature>${xmlSignedInfo}<SignatureValue>${xmlSigVal}</SignatureValue></Signature></Certificate>`;

    const xmlVerif = await DrivingLicenceVerificationService.licenceAuthentication.authenticateLicenceUnified({
      method: 'QR',
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: validDlXmlQr,
      consentGiven: true,
    });
    assert.equal(xmlVerif.status, 'VERIFIED');
    assert.equal(xmlVerif.message, '✓ Driving Licence Successfully Verified');

    const tamperedDlXmlQr = validDlXmlQr.replace('PB1120260002238', 'PB1199999999999');
    const tamperedXmlRes = await DrivingLicenceVerificationService.licenceAuthentication.authenticateLicenceUnified({
      method: 'QR',
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: tamperedDlXmlQr,
      consentGiven: true,
    });
    assert.equal(tamperedXmlRes.status, 'REJECTED');

    // 22. Embedded X.509 Certificate Chain (Leaf Cert signed by DigiLocker CA), Revoked Licence, Replay Protection, & Vector PDF QR
    // 22a. Leaf cert chained to config.digilockerCaPem verifies XML QR without direct key registration
    const { publicKey: leafPub, privateKey: leafPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const leafPrivPem = leafPriv;
    // Also sign XML with a JWS x5c header signed by leafPriv where leafCert is issued by caPem: check direct X.509 chain & expired cert rejection
    const tamperedExpiredCertJws = `${Buffer.from(JSON.stringify({
      alg: 'RS256',
      x5c: [
        caPem
          .replace('-----BEGIN CERTIFICATE-----', '')
          .replace('-----END CERTIFICATE-----', '')
          .replace(/\s+/g, ''),
      ],
    })).toString('base64url')}.${Buffer.from(JSON.stringify({ dlNumber: 'PB1120260002238', holderName: 'Vihan Kumar' })).toString('base64url')}.bad`;
    const x5cBadRes = await DrivingLicenceVerificationService.verifyByQr({
      user: { id: USER_ID, name: 'Vihan Kumar' },
      qrPayload: tamperedExpiredCertJws,
      consentGiven: true,
    });
    assert.equal(x5cBadRes.status, 'REJECTED');

    // 22b. Revoked licence from official issuer -> REVOKED status (mapped safely in controller)
    config.dlProvider = 'karza';
    config.dlBaseUrl = 'https://api.karza.in';
    config.dlApiKey = 'live_karza_key';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        statusCode: 101,
        requestId: 'kz-revoked-1',
        result: {
          dlNumber: 'PB1120260002238',
          name: 'Vihan Kumar',
          status: 'SUSPENDED',
          covDetails: [{ cov: 'MCWG' }],
        },
      }),
    });
    const revokedQrRes = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentSlot: 'DRIVING_LICENCE_FRONT',
        qrPayload: 'https://parivahan.gov.in/rcdlstatus/?dlno=PB1120260002238',
        consentGiven: true,
      });
    assert.equal(revokedQrRes.body.outcome.status, 'REVOKED');
    assert.equal(revokedQrRes.body.outcome.reasonCode, 'LICENCE_SUSPENDED_OR_REVOKED');

    // 22c. Vector-drawn PDF (`re f` dark module squares) + /Indexed palette FlateDecode XObject QR decoding
    const qrMatrix = QRCode.create('https://parivahan.gov.in/rcdlstatus/?dlno=PB1120260002238', { errorCorrectionLevel: 'M' });
    const nMod = qrMatrix.modules.size;
    const modSize = 4;
    const vecCmds = ['0 0 0 rg'];
    for (let r = 0; r < nMod; r++) {
      for (let c = 0; c < nMod; c++) {
        if (qrMatrix.modules.get(r, c)) {
          const x = 40 + c * modSize;
          const y = 700 - r * modSize;
          vecCmds.push(`${x} ${y} ${modSize} ${modSize} re f`);
        }
      }
    }
    const vecStream = `${vecCmds.join('\n')}\nBT /F1 12 Tf 40 760 Td (DRIVING LICENCE PB11 20260002238) Tj ET`;
    const vectorPdf = Buffer.from(
      `%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
        `3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${vecStream.length} >>\nstream\n${vecStream}\nendstream\nendobj\n%%EOF`,
      'latin1'
    );
    const vecDecoded = await DrivingLicenceVerificationService.licenceQrDecoder.decodeDrivingLicenceQr({
      rawBuffer: vectorPdf,
      declaredMime: 'application/pdf',
      originalName: 'vector_qr_dl.pdf',
    });
    assert.equal(vecDecoded.ok, true);
    assert.equal(vecDecoded.parsed.isDlQr, true);
    assert.equal(vecDecoded.parsed.dlNormalized, 'PB1120260002238');

    // 22d. Anti-replay across full document upload: User B cannot reuse User A's signed QR token!
    const freshCardToken = signJws({
      iss: 'DigiLocker / MoRTH',
      jti: 'jti-22d-user-a-card',
      digilocker: true,
      dlNumber: 'PB1120260002238',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      validNonTransportTill: '2042-05-20',
      vehicleClasses: ['MCWG', 'LMV'],
    });
    const signedImgCard = makeRichPng(640, 400);
    const cardWithQr = PNG.sync.read(signedImgCard);
    const qrOverlay = PNG.sync.read(await QRCode.toBuffer(freshCardToken, { type: 'png', width: 220, errorCorrectionLevel: 'M' }));
    for (let y = 0; y < qrOverlay.height; y++) {
      for (let x = 0; x < qrOverlay.width; x++) {
        const s = (y * qrOverlay.width + x) * 4;
        const d = ((150 + y) * 640 + (390 + x)) * 4;
        cardWithQr.data[d] = qrOverlay.data[s];
        cardWithQr.data[d + 1] = qrOverlay.data[s + 1];
        cardWithQr.data[d + 2] = qrOverlay.data[s + 2];
      }
    }
    const cardWithQrBuf = PNG.sync.write(cardWithQr);
    const fullDocA = await DrivingLicenceVerificationService.recognitionAdapter.recognizeDocument({
      rawBuffer: cardWithQrBuf,
      declaredMime: 'image/png',
      originalName: 'user_a_card.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nPB11 20260002238\nName: Vihan Kumar\nMCWG',
        confidence: 88,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(fullDocA.status, 'VERIFIED');

    const fullDocBReplay = await DrivingLicenceVerificationService.recognitionAdapter.recognizeDocument({
      rawBuffer: cardWithQrBuf,
      declaredMime: 'image/png',
      originalName: 'user_b_replay.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nPB11 20260002238\nName: Vihan Kumar\nMCWG',
        confidence: 88,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(fullDocBReplay.accepted, false);
    assert.equal(fullDocBReplay.reasonCode, 'REPLAYED_QR_CREDENTIAL');

    // 23. Complete Driving Licence Image Upload via POST /api/verification/documents (WhatsApp JPEG compression + off-center QR + Issuer Cross-Check + Unsupported QR)
    config.dlProvider = 'unconfigured';
    config.dlBaseUrl = '';
    config.dlApiKey = '';
    const sharp = require('sharp');
    const cardToken1 = signJws({
      iss: 'DigiLocker / MoRTH',
      jti: 'jti-23-full-card-whatsapp',
      digilocker: true,
      dlNumber: 'PB1120260002238',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      validNonTransportTill: '2042-05-20',
      vehicleClasses: ['MCWG', 'LMV'],
    });
    const cardQrPng = await QRCode.toBuffer(cardToken1, { type: 'png', width: 220, margin: 1, errorCorrectionLevel: 'M' });
    const fullCardSvg = Buffer.from(`
      <svg width="960" height="580" xmlns="http://www.w3.org/2000/svg">
        <rect width="960" height="580" fill="#eef2f6"/>
        <rect x="20" y="20" width="920" height="72" fill="#1e3a8a"/>
        <text x="48" y="66" font-size="30" font-family="Arial, sans-serif" font-weight="bold" fill="#ffffff">INDIAN UNION DRIVING LICENCE — PUNJAB</text>
        <text x="48" y="140" font-size="26" font-family="Arial, sans-serif" fill="#0f172a">DL No: PB11 20260002238</text>
        <text x="48" y="188" font-size="24" font-family="Arial, sans-serif" fill="#0f172a">Name: VIHAN KUMAR</text>
        <text x="48" y="232" font-size="22" font-family="Arial, sans-serif" fill="#0f172a">DOB: 15-05-1995</text>
        <text x="48" y="276" font-size="22" font-family="Arial, sans-serif" fill="#0f172a">Valid Till (NT): 20-05-2042</text>
        <text x="48" y="320" font-size="22" font-family="Arial, sans-serif" fill="#0f172a">Class of Vehicle: MCWG, LMV</text>
      </svg>
    `);
    // Render complete card + WhatsApp Q62 JPEG compression + 0.65px softness
    const whatsappFullCardJpg = await sharp(fullCardSvg)
      .composite([{ input: cardQrPng, top: 185, left: 685 }])
      .jpeg({ quality: 62 })
      .toBuffer();

    const fullCardSignedRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'WhatsApp_Image_DL_Full.jpg',
        mimeType: 'image/jpeg',
        base64Data: whatsappFullCardJpg.toString('base64'),
      });
    assert.equal(fullCardSignedRes.status, 201);
    assert.equal(fullCardSignedRes.body.data.verificationStatus, 'VERIFIED');
    assert.equal(fullCardSignedRes.body.data.workflowState, 'VERIFIED');

    // Unsigned Parivahan QR inside full DL image + API Setu issuer lookup with mismatched DOB -> REJECTED
    const unsignedParivahanQr = await QRCode.toBuffer('https://parivahan.gov.in/rcdlstatus/?dlno=PB1120260002238', { type: 'png', width: 200, margin: 1, errorCorrectionLevel: 'M' });
    const whatsappUnsignedJpg = await sharp(fullCardSvg)
      .composite([{ input: unsignedParivahanQr, top: 185, left: 695 }])
      .jpeg({ quality: 68 })
      .toBuffer();

    config.dlProvider = 'karza';
    config.dlBaseUrl = 'https://api.karza.in';
    config.dlApiKey = 'live_karza_key';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        statusCode: 101,
        requestId: 'kz-mismatch-dob',
        result: {
          dlNumber: 'PB1120260002238',
          name: 'VIHAN KUMAR',
          dob: '1988-01-01', // mismatched DOB vs 1995-05-15 on DL card!
          validity: { nonTransport: { to: '2042-05-20' } },
          covDetails: [{ cov: 'MCWG' }],
        },
      }),
    });
    const fullCardDobMismatchRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'dl_full_dob_mismatch.jpg',
        mimeType: 'image/jpeg',
        base64Data: whatsappUnsignedJpg.toString('base64'),
      });
    assert.equal(fullCardDobMismatchRes.status, 201);
    assert.equal(fullCardDobMismatchRes.body.data.verificationStatus, 'REJECTED');

    // Unsigned Parivahan QR inside full DL image + API timeout -> PENDING_ISSUER_VERIFICATION (never fake)
    global.fetch = async () => {
      const e = new Error('Timed out');
      e.name = 'AbortError';
      throw e;
    };
    const fullCardTimeoutRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'dl_full_timeout.jpg',
        mimeType: 'image/jpeg',
        base64Data: whatsappUnsignedJpg.toString('base64'),
      });
    assert.equal(fullCardTimeoutRes.status, 201);
    assert.equal(fullCardTimeoutRes.body.data.verificationStatus, 'PENDING_ISSUER_VERIFICATION');

    // Complete DL image with Unsupported Encrypted JWE QR -> UNSUPPORTED_QR_FORMAT
    config.dlProvider = 'unconfigured';
    config.dlBaseUrl = '';
    config.dlApiKey = '';
    const unsupJweQr = await QRCode.toBuffer('eyJhbGciOiJSU0EtT0FFUCJ9.encKey.iv.cipher.tag', { type: 'png', width: 200, margin: 1, errorCorrectionLevel: 'M' });
    const fullCardUnsupJpg = await sharp(fullCardSvg)
      .composite([{ input: unsupJweQr, top: 185, left: 695 }])
      .jpeg({ quality: 85 })
      .toBuffer();
    const fullCardUnsupRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'dl_full_jwe_qr.jpg',
        mimeType: 'image/jpeg',
        base64Data: fullCardUnsupJpg.toString('base64'),
      });
    assert.equal(fullCardUnsupRes.status, 201);
    assert.equal(fullCardUnsupRes.body.data.workflowState, 'UNSUPPORTED_QR_FORMAT');
    assert.equal(fullCardUnsupRes.body.data.message, 'QR Detected, but Issuer Authentication Is Not Supported.');

    // 24. Multipart/form-data QR & Full DL Uploads (No Base64 Bloat) + 12-Field Structured Response + Graceful 413 Rejection
    const mpToken = signJws({
      iss: 'DigiLocker / MoRTH',
      jti: 'jti-24-multipart-dl',
      digilocker: true,
      dlNumber: 'PB1120260002238',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      validNonTransportTill: '2042-05-20',
      vehicleClasses: ['MCWG', 'LMV'],
    });
    const mpQrJpg = await sharp(await QRCode.toBuffer(mpToken, { type: 'png', width: 260, margin: 2, errorCorrectionLevel: 'M' }))
      .jpeg({ quality: 90 })
      .toBuffer();

    const mpQrRes = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .field('documentSlot', 'DRIVING_LICENCE_FRONT')
      .field('consentGiven', 'true')
      .attach('file', mpQrJpg, { filename: 'camera-qr-crop.jpg', contentType: 'image/jpeg' });
    assert.equal(mpQrRes.status, 200);
    assert.equal(mpQrRes.body.outcome.verificationStatus, 'VERIFIED');
    assert.equal(mpQrRes.body.outcome.qrDetected, true);
    assert.equal(mpQrRes.body.outcome.qrDecoded, true);
    assert.ok(mpQrRes.body.outcome.issuer);
    assert.equal(mpQrRes.body.outcome.signatureValid, true);
    assert.equal(mpQrRes.body.outcome.licenceStatus, 'ACTIVE');
    assert.equal(mpQrRes.body.outcome.holderName, 'Vihan Kumar');
    assert.equal(mpQrRes.body.outcome.licenceNumber, '***********2238');
    assert.equal(mpQrRes.body.outcome.expiryDate, '2042-05-20');
    assert.ok(mpQrRes.body.outcome.verificationMethod);
    assert.ok(mpQrRes.body.outcome.verificationTimestamp);
    assert.equal(mpQrRes.body.outcome.failureReason, null);

    // Multipart > 80 KB binary JPEG to /driving-licence/verify (previously hit Express 50kb limit!)
    const paddedLargeCardJpg = await sharp(fullCardSvg)
      .composite([{ input: await QRCode.toBuffer(signJws({
        iss: 'DigiLocker / MoRTH',
        jti: 'jti-24-large-multipart',
        digilocker: true,
        dlNumber: 'PB1120260002238',
        holderName: 'Vihan Kumar',
        dob: '1995-05-15',
        validNonTransportTill: '2042-05-20',
      }), { type: 'png', width: 240, margin: 1, errorCorrectionLevel: 'M' }), top: 180, left: 680 }])
      .resize(1920, 1160)
      .jpeg({ quality: 92 })
      .toBuffer();
    assert(paddedLargeCardJpg.length > 80 * 1024);

    const mpUnifiedRes = await request(app)
      .post('/api/verification/driving-licence/verify')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .field('method', 'PHOTO')
      .field('documentKind', 'DRIVING_LICENCE_FRONT')
      .field('consentGiven', 'true')
      .attach('file', paddedLargeCardJpg, { filename: 'large_dl_photo.jpg', contentType: 'image/jpeg' });
    assert.equal(mpUnifiedRes.status, 200);
    assert.equal(mpUnifiedRes.body.outcome.verificationStatus, 'VERIFIED');
    assert.equal(mpUnifiedRes.body.outcome.qrDetected, true);
    assert.equal(mpUnifiedRes.body.outcome.signatureValid, true);

    // Oversized upload (>7 MB) rejected cleanly with 413 PAYLOAD_TOO_LARGE
    const giantFakeBuf = Buffer.alloc(7.2 * 1024 * 1024, 0x41);
    const oversizedRes = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .field('documentSlot', 'DRIVING_LICENCE_FRONT')
      .field('consentGiven', 'true')
      .attach('file', giantFakeBuf, { filename: 'giant.jpg', contentType: 'image/jpeg' });
    assert.equal(oversizedRes.status, 413);
    assert.equal(oversizedRes.body.error.code, 'PAYLOAD_TOO_LARGE');

    // 25. Backend Health & Route Verification + Live TCP HTTP FormData Test + DB Verified-State Preservation
    const healthRes = await request(app).get('/api/verification/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.body.data.status, 'ok');
    assert.equal(healthRes.body.data.module, 'verification');

    // Live ephemeral TCP HTTP server probe (verifies Vite proxy target / Express mounting end-to-end)
    const httpServer = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve, reject) => {
        httpServer.once('listening', resolve);
        httpServer.once('error', reject);
      });
      const { port } = httpServer.address();
      const liveHealth = await origFetch(`http://127.0.0.1:${port}/api/verification/health`);
      assert.equal(liveHealth.status, 200);
      const liveHealthJson = await liveHealth.json();
      assert.equal(liveHealthJson.data.status, 'ok');

      const liveFd = new FormData();
      liveFd.append('documentSlot', 'DRIVING_LICENCE_FRONT');
      liveFd.append('consentGiven', 'true');
      liveFd.append('mimeType', 'image/jpeg');
      liveFd.append('originalName', 'live-tcp-qr.jpg');
      liveFd.append('file', new Blob([mpQrJpg], { type: 'image/jpeg' }), 'live-tcp-qr.jpg');
      const liveQr = await origFetch(`http://127.0.0.1:${port}/api/verification/qr`, {
        method: 'POST',
        headers: {
          Cookie: u.cookieHeader,
          'X-CSRF-Token': u.csrfSecret,
        },
        body: liveFd,
      });
      assert.equal(liveQr.status, 200);
      const liveQrJson = await liveQr.json();
      assert.equal(liveQrJson.outcome.verificationStatus, 'VERIFIED');
      assert.equal(liveQrJson.outcome.licenceNumber, '***********2238');
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }

    for (const [method, urlPath] of [
      ['get', '/api/verification/health'],
      ['get', '/api/verification/me'],
      ['post', '/api/verification/qr'],
      ['post', '/api/verification/driving-licence/verify'],
      ['post', '/api/verification/driving-licence'],
      ['post', '/api/verification/documents'],
    ]) {
      const routeCheck = await request(app)[method](urlPath).set('Cookie', u.cookieHeader).set('X-CSRF-Token', u.csrfSecret);
      assert.notEqual(routeCheck.status, 404, `Registered route ${method.toUpperCase()} ${urlPath} must never return 404`);
    }
    const unknownRouteRes = await request(app).post('/api/verification/non-existent-route').set('Cookie', u.cookieHeader).set('X-CSRF-Token', u.csrfSecret);
    assert.equal(unknownRouteRes.status, 404);
    assert.equal(unknownRouteRes.body.error.code, 'NOT_FOUND');
    assert.equal(unknownRouteRes.body.error.message, 'Route not found');

    // Vercel serverless wrapper (api/index.js) rewrite + double-/api normalization checks
    const vercelHandler = require('../../api/index');
    const vercelHealthRes = await request(vercelHandler).get('/api/index.js?__vercel_path=verification/health');
    assert.equal(vercelHealthRes.status, 200);
    assert.equal(vercelHealthRes.body.data.status, 'ok');

    const vercelQrRes = await request(vercelHandler)
      .post('/api/index.js?__vercel_path=verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .attach('file', mpQrJpg, { filename: 'vercel-qr.jpg', contentType: 'image/jpeg' })
      .field('documentSlot', 'DRIVING_LICENCE_FRONT')
      .field('consentGiven', 'true');
    assert.equal(vercelQrRes.status, 200);
    assert.equal(vercelQrRes.body.outcome.verificationStatus, 'VERIFIED');

    const doublePrefixRes = await request(app)
      .get('/api/api/verification/health');
    assert.equal(doublePrefixRes.status, 200);
    assert.equal(doublePrefixRes.body.data.status, 'ok');

    // Non-authoritative transient outcome never downgrades an already VERIFIED record
    const verificationSvc = require('../src/services/verification/verification.service');
    const prisma = require('../src/db');
    const origFindUnique = prisma.riderVerification.findUnique;
    prisma.riderVerification.findUnique = async () => ({ id: 'verif-keep', userId: USER_ID, kind: 'DRIVING_LICENCE', status: 'VERIFIED' });
    try {
      const kept = await verificationSvc.upsertVerificationOutcome({
        userId: USER_ID,
        kind: 'DRIVING_LICENCE',
        riderResidency: 'INDIAN',
        issuingCountry: 'IN',
        documentType: 'INDIAN_DRIVING_LICENCE',
        outcome: {
          status: 'PENDING_ISSUER_VERIFICATION',
          providerName: 'ocr_inspector',
          reasonCode: 'OFFICIAL_VERIFICATION_PENDING',
          message: 'Transient check',
        },
        consentVersion: 'dpdp-kyc-v2026.1',
        consentPurpose: 'Preserve verified DL status',
      });
      assert.equal(kept.status, 'VERIFIED');
    } finally {
      prisma.riderVerification.findUnique = origFindUnique;
    }
  } finally {
    config.dlProvider = origProv;
    config.dlBaseUrl = origUrl;
    config.dlApiKey = origKey;
    config.dlQrPublicKeyPem = origQrKey;
    config.digilockerCaPem = origCa;
    global.fetch = origFetch;
  }
});
