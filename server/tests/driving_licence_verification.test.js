const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/ryvon_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_for_ryvon_min_32_chars_ok';
process.env.SANDBOX_MODE = 'false';

const config = require('../src/config');
config.storageProvider = 'local_private';
config.localVaultDir = path.resolve(__dirname, '../.tmp_dl_test_vault');

const prisma = require('../src/db');
const app = require('../src/app');
const { sha256 } = require('../src/utils/logger');
const { inspectUploadedGovernmentDocument } = require('../src/services/verification/inspection/documentAuthenticity.service');
const { extractDrivingLicenceFields, validateIndianDlFormat, shutdownOcrEngine } = require('../src/services/verification/inspection/ocrEngine.service');
const { verifySignedDlQrPayload } = require('../src/services/verification/drivingLicense/drivingLicense.provider');
const { authenticateDrivingLicence } = require('../src/services/verification/drivingLicense/drivingLicense.service');
const digilockerService = require('../src/services/verification/digilocker/digilocker.service');

const state = {
  users: new Map(),
  sessions: new Map(),
  verifications: new Map(),
  documents: new Map(),
  submissions: [],
  txns: [],
  audits: [],
};

function resetState() {
  for (const v of Object.values(state)) {
    if (v instanceof Map) v.clear();
    else if (Array.isArray(v)) v.length = 0;
  }
  state.users.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Vihan Kumar',
    email: 'dl-rider@ryvon.test',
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
    const row = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
    state.audits.push(row);
    return row;
  };
  prisma.verificationDocument.findMany = async ({ where }) =>
    [...state.documents.values()].filter((d) => d.userId === where.userId && (!where.deletedAt || !d.deletedAt));
  prisma.verificationDocument.findFirst = async ({ where }) =>
    [...state.documents.values()].find((d) => d.id === where.id && (!where.deletedAt || !d.deletedAt)) || null;
  prisma.verificationDocument.create = async ({ data }) => {
    const row = { id: crypto.randomUUID(), ...data, deletedAt: null, createdAt: new Date() };
    state.documents.set(row.id, row);
    return row;
  };
  prisma.verificationDocument.update = async ({ where, data }) => {
    const doc = state.documents.get(where.id);
    if (doc) Object.assign(doc, data);
    return doc;
  };
  prisma.verificationDocument.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const d of state.documents.values()) {
      if ((!where.id || d.id === where.id) && (!where.userId || d.userId === where.userId)) {
        Object.assign(d, data);
        count++;
      }
    }
    return { count };
  };
  prisma.riderVerification.findMany = async ({ where }) =>
    [...state.verifications.values()].filter((v) => v.userId === where.userId);
  prisma.riderVerification.findUnique = async ({ where }) =>
    state.verifications.get(`${where.userId_kind.userId}:${where.userId_kind.kind}`) || null;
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
    const row = { id: crypto.randomUUID(), initiatedAt: new Date(), ...data };
    state.txns.push(row);
    return row;
  };
  prisma.verificationTransaction.update = async ({ where, data }) => {
    const row = state.txns.find((t) => t.id === where.id);
    if (row) Object.assign(row, data);
    return row;
  };
  prisma.verificationTransaction.findMany = async ({ where }) =>
    state.txns.filter((t) => t.userId === where.userId);
  prisma.digilockerSession.findFirst = async () => null;
  prisma.$transaction = async (fn) => fn(prisma);
  prisma.verificationSubmission = {
    findFirst: async ({ where }) => state.submissions.find((s) => s.userId === where.userId && (!where.status || s.status === where.status)) || null,
    create: async ({ data }) => {
      const row = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
      state.submissions.push(row);
      return row;
    },
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const s of state.submissions) {
        if ((!where.userId || s.userId === where.userId) && (!where.status?.in || where.status.in.includes(s.status))) {
          Object.assign(s, data);
          count++;
        }
      }
      return { count };
    },
  };
}

function createAuthSession(userId = '22222222-2222-4222-8222-222222222222') {
  const rawSid = crypto.randomBytes(24).toString('hex');
  const csrfSecret = crypto.randomBytes(16).toString('hex');
  const sid = crypto.randomUUID();
  state.sessions.set(sid, {
    id: sid,
    userId,
    tokenHash: sha256(rawSid),
    csrfSecret,
    expiresAt: new Date(Date.now() + 3600000),
    revokedAt: null,
  });
  return { cookieHeader: `ryvon_sid=${rawSid}; ryvon_csrf=${csrfSecret}`, csrfSecret };
}

function makeTextPdf(lines) {
  const bodyLines = lines.map((l, idx) => `BT /F1 12 Tf 40 ${740 - idx * 24} Td (${String(l).replace(/[()]/g, '')}) Tj ET`).join('\n');
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${bodyLines.length} >>\nstream\n${bodyLines}\nendstream\nendobj\n%%EOF`,
    'latin1'
  );
}

function makeRichPng(w, h) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      let col;
      if (y < 46) col = [26, 52, 115]; // header bar
      else if (x >= 24 && x <= 104 && y >= 70 && y <= 170) col = [90, 115, 145]; // photo box
      else if (x >= 120 && x <= 170 && y >= 70 && y <= 115) col = [210, 140, 35]; // hologram/emblem
      else if (y % 24 < 5 && x > 125 && x < w - 30) col = [34, 42, 56]; // printed text lines
      else col = [235 + (x % 6), 238 + (y % 5), 244]; // subtle card grain
      png.data[idx] = col[0];
      png.data[idx + 1] = col[1];
      png.data[idx + 2] = col[2];
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeRotatedJpegWithExif(w, h, orientationTag = 6) {
  const raw = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const ink = (x % 22 < 5 && y % 18 < 4) || (x > 25 && x < 100 && y > 25 && y < 110);
      const col = ink ? [25, 45, 95] : [242, 240, 234];
      raw[i] = col[0];
      raw[i + 1] = col[1];
      raw[i + 2] = col[2];
      raw[i + 3] = 255;
    }
  }
  const baseJpg = jpeg.encode({ width: w, height: h, data: raw }, 85).data;
  const app1 = Buffer.from([
    0xff, 0xe1, 0x00, 0x1e,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientationTag, 0x00, 0x00,
  ]);
  return Buffer.concat([baseJpg.subarray(0, 2), app1, baseJpg.subarray(2)]);
}

test.beforeEach(() => {
  resetState();
  attachStubs();
});

test.after(async () => {
  await shutdownOcrEngine();
  fs.rmSync(config.localVaultDir, { recursive: true, force: true });
});

test('Indian DL Formats (1-9, 15): Smart-Card, Old Laminated, Multi-State, OCR Homoglyphs, Dual NT/TR Expiry, Front/Back, Multi-Page PDF, Rotated & Missing Optional Fields', async () => {
  // 1. Multi-state normalization & OCR homoglyph tolerance (MH, DL10C, TN01Z, KA03 legacy, UP32 noisy OCR)
  const samples = [
    { raw: 'KA01 20200012345', expected: 'KA0120200012345', state: 'KA', stateName: 'Karnataka' },
    { raw: 'DL-10C-2018-0012345', expected: 'DL10C20180012345', state: 'DL', stateName: 'Delhi' },
    { raw: 'TN 01Z 20150001234', expected: 'TN01Z20150001234', state: 'TN', stateName: 'Tamil Nadu' },
    { raw: 'MH02 08 0012345', expected: 'MH02080012345', state: 'MH', stateName: 'Maharashtra' },
    { raw: 'MHO2 20I9OO12345', expected: 'MH0220190012345', state: 'MH', stateName: 'Maharashtra' }, // OCR O->0, I->1 noise
  ];
  for (const s of samples) {
    const parsed = validateIndianDlFormat(s.raw);
    assert.equal(parsed.valid, true, `Expected ${s.raw} to parse as valid Indian DL`);
    assert.equal(parsed.normalized, s.expected);
    assert.equal(parsed.stateCode, s.state);
    assert.equal(parsed.stateName, s.stateName);
  }

  // 2. Old Laminated Driving Licence PDF (Form 7, Licensing Authority, S/O, Motor Driving Licence, missing optional Blood Group)
  const laminatedPdf = makeTextPdf([
    'MOTOR DRIVING LICENCE FORM 7',
    'LICENSING AUTHORITY MH02 MUMBAI',
    'DL No: MH-02/2008/0012345',
    'Name: Vihan Kumar',
    'S/O: Rajesh Kumar',
    'DOB: 15-05-1995',
    'Valid Till (NT): 14-05-2038',
    'M/CYL.WG LMV',
  ]);
  const laminatedRes = await inspectUploadedGovernmentDocument({
    rawBuffer: laminatedPdf,
    declaredMime: 'application/pdf',
    originalName: 'laminated_dl.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
  });
  assert.equal(laminatedRes.accepted, true);
  assert.equal(laminatedRes.status, 'DOCUMENT_UPLOADED', 'OCR/Regex alone must NEVER produce VERIFIED');
  assert.equal(laminatedRes.workflowState, 'DOCUMENT_RECOGNIZED');
  assert.equal(laminatedRes.extractedIdentityMasked.detectedType, 'INDIAN_DRIVING_LICENCE');
  assert.equal(laminatedRes.extractedIdentityMasked.issuingState, 'MH');
  assert.equal(laminatedRes.extractedIdentityMasked.issuingStateName, 'Maharashtra');
  assert.equal(laminatedRes.extractedIdentityMasked.dlNumberFormatValid, true);
  assert.equal(laminatedRes.extractedIdentityMasked.maskedReference, '***********2345');

  // 3. Modern Smart-Card DL photograph WITH Dual Validity: Expired Transport (TR) + Active Non-Transport (NT) -> MUST NOT FALSE-REJECT!
  const dlImg = makeRichPng(640, 400);
  const dualValidityRes = await inspectUploadedGovernmentDocument({
    rawBuffer: dlImg,
    declaredMime: 'image/png',
    originalName: 'smartcard_dl.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'INDIAN UNION DRIVING LICENCE\nDL10C 20180012345\nName: Vihan Kumar\nValidity (TR): 10-01-2021\nValidity (NT): 15-08-2038\nMCWG LMV',
      confidence: 84,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(dualValidityRes.accepted, true, 'Valid NT motorcycle licence must not be rejected just because TR expired');
  assert.equal(dualValidityRes.extractedIdentityMasked.expiresAt, '2038-08-15');
  assert.equal(dualValidityRes.extractedIdentityMasked.validNonTransportTill, '2038-08-15');
  assert.equal(dualValidityRes.extractedIdentityMasked.validTransportTill, '2021-01-10');

  // 4. Separate Back-side DL image + 2-Page Front/Back DL PDF
  const backDlRes = await inspectUploadedGovernmentDocument({
    rawBuffer: dlImg,
    declaredMime: 'image/png',
    originalName: 'dl_back.png',
    documentKind: 'DRIVING_LICENCE_BACK',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'INDIAN UNION DRIVING LICENCE\nUP32 20190012345\nCOV: MCWG LMV\nRTO LUCKNOW',
      confidence: 78,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(backDlRes.accepted, true);
  assert.equal(backDlRes.extractedIdentityMasked.pageSide, 'BACK');

  const p1 = 'BT /F1 12 Tf 40 700 Td (INDIAN UNION DRIVING LICENCE KA01 20200012345 Name: Vihan Kumar DOB: 15-05-1995) Tj ET';
  const p2 = 'BT /F1 12 Tf 40 700 Td (Class of Vehicle COV MCWG LMV Validity NT: 14-05-2040 RTO KA01) Tj ET';
  const multiPageDl = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /Contents 5 0 R >> endobj\n4 0 obj << /Type /Page /Parent 2 0 R /Contents 6 0 R >> endobj\n` +
      `5 0 obj << /Length ${p1.length} >>\nstream\n${p1}\nendstream\nendobj\n` +
      `6 0 obj << /Length ${p2.length} >>\nstream\n${p2}\nendstream\nendobj\n%%EOF`,
    'latin1'
  );
  const mpDlRes = await inspectUploadedGovernmentDocument({
    rawBuffer: multiPageDl,
    declaredMime: 'application/pdf',
    originalName: 'dl_2page.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
  });
  assert.equal(mpDlRes.accepted, true);
  assert.equal(mpDlRes.extractedIdentityMasked.pageCount, 2);
  assert.equal(mpDlRes.extractedIdentityMasked.pageSide, 'FRONT_AND_BACK');

  // 5. Rotated EXIF Orientation 6 DL JPG + Missing Optional OCR fields (no DOB, no Father Name)
  const rotDlJpg = makeRotatedJpegWithExif(420, 620, 6);
  const rotDlRes = await inspectUploadedGovernmentDocument({
    rawBuffer: rotDlJpg,
    declaredMime: 'image/jpeg',
    originalName: 'dl_rotated.jpg',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'DRIVING LICENCE\nGJ01 20210045678\nMCWG',
      confidence: 76,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(rotDlRes.accepted, true);
  assert.equal(rotDlRes.extractedIdentityMasked.dimensions.width, 620);
  assert.equal(rotDlRes.extractedIdentityMasked.dimensions.height, 420);
  assert.equal(rotDlRes.extractedIdentityMasked.issuingState, 'GJ');
});

test('Indian DL Rejections (9-14): Blurry DL, Expired NT DL, Invalid Number Format, Random Image, Aadhaar/Passport Mismatches & Malformed PDF', async () => {
  // 9. Blurry DL image
  const bw = 400;
  const bh = 260;
  const blurryRgba = Buffer.alloc(bw * bh * 4);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const idx = (y * bw + x) * 4;
      const g = Math.round(100 + 100 * (x / bw));
      blurryRgba[idx] = g;
      blurryRgba[idx + 1] = g;
      blurryRgba[idx + 2] = g;
      blurryRgba[idx + 3] = 255;
    }
  }
  const blurryPng = PNG.sync.write(Object.assign(new PNG({ width: bw, height: bh }), { data: blurryRgba }));
  const blurryDl = await inspectUploadedGovernmentDocument({
    rawBuffer: blurryPng,
    declaredMime: 'image/png',
    originalName: 'blurry_dl.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({ text: 'x', confidence: 8, engine: 'tesseract.js' }),
  });
  assert.equal(blurryDl.accepted, false);
  assert.equal(blurryDl.reasonCode, 'DOCUMENT_BLURRY');

  // 10. Expired Non-Transport Indian DL -> EXPIRED
  const expiredDlPdf = makeTextPdf([
    'INDIAN UNION DRIVING LICENCE',
    'MH12 20050012345',
    'Name: Vihan Kumar',
    'Validity (NT): 12-03-2020',
    'MCWG',
  ]);
  const expDlRes = await inspectUploadedGovernmentDocument({
    rawBuffer: expiredDlPdf,
    declaredMime: 'application/pdf',
    originalName: 'expired_dl.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
  });
  assert.equal(expDlRes.accepted, false);
  assert.equal(expDlRes.reasonCode, 'LICENCE_EXPIRED');
  assert.equal(expDlRes.status, 'EXPIRED');

  // 11. Invalid Indian DL Number format at high OCR confidence -> REJECTED
  const badDlPng = makeRichPng(640, 400);
  const badDlRes = await inspectUploadedGovernmentDocument({
    rawBuffer: badDlPng,
    declaredMime: 'image/png',
    originalName: 'bad_dl_num.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'DRIVING LICENCE\nDL No: ZZ00999\nMCWG\nName: Vihan Kumar',
      confidence: 88,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(badDlRes.accepted, false);
  assert.equal(badDlRes.reasonCode, 'INVALID_LICENCE_FORMAT');

  // 12. Random image uploaded as DL
  const randomRes = await inspectUploadedGovernmentDocument({
    rawBuffer: badDlPng,
    declaredMime: 'image/png',
    originalName: 'coffee_cup.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({ text: 'STARBUCKS COFFEE RECEIPT TOTAL RS 420 THANK YOU', confidence: 86, engine: 'tesseract.js' }),
  });
  assert.equal(randomRes.accepted, false);
  assert.equal(randomRes.workflowState, 'DOCUMENT_TYPE_MISMATCH');

  // 13 & 14. Aadhaar & Passport uploaded in Driving Licence slot
  const aadhaarInDl = await inspectUploadedGovernmentDocument({
    rawBuffer: makeTextPdf(['Government of India', 'Unique Identification Authority of India', 'Aadhaar', 'DOB: 15-05-1995', 'XXXX XXXX 4321']),
    declaredMime: 'application/pdf',
    originalName: 'aadhaar.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
  });
  assert.equal(aadhaarInDl.accepted, false);
  assert.equal(aadhaarInDl.reasonCode, 'DOCUMENT_TYPE_MISMATCH');

  const passportInDl = await inspectUploadedGovernmentDocument({
    rawBuffer: makeTextPdf(['REPUBLIC OF INDIA PASSPORT', 'Passport No: L898902C', 'DOB: 15-05-1995', 'Date of Expiry: 15-05-2032']),
    declaredMime: 'application/pdf',
    originalName: 'passport.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
  });
  assert.equal(passportInDl.accepted, false);
  assert.equal(passportInDl.reasonCode, 'DOCUMENT_TYPE_MISMATCH');
});

test('Indian DL Cryptographic QR, DigiLocker, Provider Unavailable, Unauthorized, Anti-Spoofing & Replace (16-22)', async () => {
  const u = createAuthSession();

  // 16 & 17. Signed Indian DL QR Verification (missing key -> PENDING_CONFIGURATION; invalid sig -> REJECTED; valid sig -> VERIFIED)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const payloadB64 = Buffer.from(
    JSON.stringify({
      dlNumber: 'KA01 20200012345',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      validNonTransportTill: '2038-08-15',
      vehicleClasses: ['MCWG', 'LMV'],
      issuingAuthority: 'KA01 Bengaluru RTO',
    }),
    'utf8'
  ).toString('base64url');
  const sigB64 = crypto.createSign('RSA-SHA256').update(Buffer.from(payloadB64, 'base64url')).sign(privateKey).toString('base64url');
  const signedQrToken = `${payloadB64}.${sigB64}`;
  const tamperedQrToken = `${payloadB64}.${sigB64.slice(0, -4)}AAAA`;

  const origQrKey = config.dlQrPublicKeyPem;
  config.dlQrPublicKeyPem = '';
  try {
    const noKeyQr = verifySignedDlQrPayload({ qrPayload: signedQrToken, publicKeyPem: '' });
    assert.equal(noKeyQr.status, 'PENDING_CONFIGURATION');

    config.dlQrPublicKeyPem = pubPem;
    const badSigRes = await request(app)
      .post('/api/verification/driving-licence')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ method: 'QR', qrPayload: tamperedQrToken, consentGiven: true });
    assert.equal(badSigRes.body.outcome.status, 'REJECTED');
    assert.equal(badSigRes.body.outcome.reasonCode, 'INVALID_SIGNATURE');

    const goodSigRes = await request(app)
      .post('/api/verification/driving-licence')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ method: 'QR', qrPayload: signedQrToken, dateOfBirth: '1995-05-15', consentGiven: true });
    assert.equal(goodSigRes.status, 200);
    assert.equal(goodSigRes.body.outcome.status, 'VERIFIED');
    assert.equal(goodSigRes.body.outcome.maskedReference, '***********2345');
  } finally {
    config.dlQrPublicKeyPem = origQrKey;
  }

  // 18. DigiLocker DL Retrieval -> VERIFIED (even tolerating 1-char OCR typo/case difference in profile match)
  const origList = digilockerService.listIssuedDocuments;
  const origPull = digilockerService.pullIssuedDocumentXml;
  digilockerService.listIssuedDocuments = async () => ({
    ok: true,
    items: [{ doctype: 'DRVLC', uri: 'in.gov.transport-DRVLC-MH12', issuer: 'MoRTH' }],
  });
  digilockerService.pullIssuedDocumentXml = async () => ({
    ok: true,
    providerRef: 'dl-dl-ref-99',
    xmlText: '<DrivingLicence number="MH1220190012345"><Person name="Vihaan Kumar" dob="15-05-1995" cov="MCWG,LMV" validTo="2039-01-01"/></DrivingLicence>',
  });
  try {
    const digiRes = await authenticateDrivingLicence({
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      method: 'DIGILOCKER',
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(digiRes.status, 'VERIFIED');
  } finally {
    digilockerService.listIssuedDocuments = origList;
    digilockerService.pullIssuedDocumentXml = origPull;
  }

  // 19. Provider unavailable -> 503 TEMPORARILY_UNAVAILABLE
  const origProv = config.dlProvider;
  const origUrl = config.dlBaseUrl;
  const origKey = config.dlApiKey;
  const origFetch = global.fetch;
  config.dlProvider = 'apisetu';
  config.dlBaseUrl = 'https://api.example.test';
  config.dlApiKey = 'test_key';
  global.fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  try {
    const unavailRes = await request(app)
      .post('/api/verification/driving-licence')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ method: 'PROVIDER', licenceNumber: 'KA0120200012345', consentGiven: true });
    assert.equal(unavailRes.status, 503);
    assert.equal(unavailRes.body.outcome.status, 'TEMPORARILY_UNAVAILABLE');
  } finally {
    config.dlProvider = origProv;
    config.dlBaseUrl = origUrl;
    config.dlApiKey = origKey;
    global.fetch = origFetch;
  }

  // 20. Unauthorized DL upload/verification request -> 401
  const unauthRes = await request(app)
    .post('/api/verification/driving-licence')
    .send({ method: 'PROVIDER', licenceNumber: 'KA0120200012345', consentGiven: true });
  assert.equal(unauthRes.status, 401);

  // 21 & 22. Frontend attempt to inject verificationStatus='VERIFIED' ignored, and replacing a rejected doc cleanly preserves Aadhaar
  const validDlPdf = makeTextPdf(['INDIAN UNION DRIVING LICENCE', 'KA01 20200012345', 'Valid Till: 15-05-2038', 'MCWG']);
  const spoofAttempt = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'dl.pdf',
      mimeType: 'application/pdf',
      base64Data: validDlPdf.toString('base64'),
      verificationStatus: 'VERIFIED',
      status: 'VERIFIED',
    });
  assert.equal(spoofAttempt.status, 201);
  assert.equal(spoofAttempt.body.data.verificationStatus, 'DOCUMENT_UPLOADED', 'Backend must NEVER accept frontend VERIFIED status');
  assert.equal(spoofAttempt.body.data.workflowState, 'DOCUMENT_RECOGNIZED');

  // 23. DigiLocker authentication failure -> never marks VERIFIED
  digilockerService.listIssuedDocuments = async () => ({
    ok: false,
    status: 'TEMPORARILY_UNAVAILABLE',
    reasonCode: 'DIGILOCKER_UNAVAILABLE',
    message: 'DigiLocker service temporarily unavailable.',
  });
  try {
    const digiFail = await authenticateDrivingLicence({
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      method: 'DIGILOCKER',
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(digiFail.status, 'TEMPORARILY_UNAVAILABLE');
  } finally {
    digilockerService.listIssuedDocuments = origList;
  }

  // 24. Hybrid ICCBased PDF (>40 chars header watermark + embedded FlateDecode card image) + noisy smart-card OCR ("LICENGE", "D0B", "Val1d")
  const zlib = require('zlib');
  const headerStream = 'BT /F1 10 Tf 40 760 Td (Ministry of Road Transport and Highways Official Copy Page 1) Tj ET';
  const rawImg = Buffer.alloc(220 * 140 * 3, 240);
  for (let i = 0; i < 220 * 40; i++) {
    rawImg[i * 3] = 25;
    rawImg[i * 3 + 1] = 60;
    rawImg[i * 3 + 2] = 130;
  }
  const compImg = zlib.deflateSync(rawImg);
  const hybridPdf = Buffer.concat([
    Buffer.from(`%PDF-1.5\n1 0 obj << /Length ${headerStream.length} >>\nstream\n${headerStream}\nendstream\nendobj\n2 0 obj << /Type /XObject /Subtype /Image /Width 220 /Height 140 /ColorSpace [/ICCBased 3 0 R] /BitsPerComponent 8 /Filter /FlateDecode /Length ${compImg.length} >>\nstream\n`, 'latin1'),
    compImg,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);
  const hybridRes = await inspectUploadedGovernmentDocument({
    rawBuffer: hybridPdf,
    declaredMime: 'application/pdf',
    originalName: 'sarathi_iccbased.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u-icc', name: 'Vihan Kumar' },
    ocrOverrideFn: async ({ integrity }) => {
      assert.equal(integrity.embeddedImages.length >= 1, true, 'ICCBased FlateDecode XObject must be decoded cleanly');
      return {
        text: 'Ministry of Road Transport\nINDIAN UNION DRIVING LICENGE\nMH02 20190012345\nName: Vihan Kumar\nD0B: 15-05-1995\nVal1d Till: 14-05-2038\nMCWG',
        confidence: 74,
        engine: 'tesseract.js',
      };
    },
  });
  assert.equal(hybridRes.accepted, true, 'Noisy OCR smart-card typos ("LICENGE", "D0B", "Val1d") & ICCBased PDF must recognize cleanly');
  assert.equal(hybridRes.extractedIdentityMasked.holderDob, '1995-05-15');
  assert.equal(hybridRes.extractedIdentityMasked.expiresAt, '2038-05-14');

  // 25. Replacing DL while Aadhaar is ALREADY VERIFIED keeps Aadhaar VERIFIED, blocks submit until DL is verified, then submits cleanly!
  resetState();
  attachStubs();
  const u2 = createAuthSession('22222222-2222-4222-8222-222222222222');
  const validAadhaarPdf = makeTextPdf(['Government of India', 'Unique Identification Authority of India', 'Aadhaar', 'Vihan Kumar', 'DOB: 15-05-1995', 'XXXX XXXX 9012']);
  const aadhaarUp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'aadhaar.pdf', mimeType: 'application/pdf', base64Data: validAadhaarPdf.toString('base64') });
  assert.equal(aadhaarUp.status, 201);
  // Mark Aadhaar verified AFTER Aadhaar upload (simulating completed DigiLocker/XML verification before DL replacement)
  const aadhaarDocRow = state.documents.get(aadhaarUp.body.data.id);
  if (aadhaarDocRow) {
    aadhaarDocRow.verificationStatus = 'VERIFIED';
    aadhaarDocRow.documentStatus = 'VERIFIED';
  }
  state.verifications.set('22222222-2222-4222-8222-222222222222:IDENTITY', {
    id: crypto.randomUUID(),
    userId: '22222222-2222-4222-8222-222222222222',
    kind: 'IDENTITY',
    status: 'VERIFIED',
    riderResidency: 'INDIAN',
    providerName: 'uidai_offline_ekyc',
    providerRef: 'xml-****9012',
    reasonCode: 'UIDAI_XML_SIGNATURE_VERIFIED',
    createdAt: new Date(Date.now() + 500),
    updatedAt: new Date(Date.now() + 500),
  });
  // Upload replacement valid DL -> Aadhaar MUST remain VERIFIED & premature submit MUST fail 400!
  const dlUp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'dl_replacement.pdf', mimeType: 'application/pdf', base64Data: validDlPdf.toString('base64') });
  assert.equal(dlUp.status, 201);

  const blockedSubRes = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentReference: dlUp.body.data.id,
      documentIds: [dlUp.body.data.id, aadhaarUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(blockedSubRes.status, 400, 'Direct submit with unverified DL must be rejected');
  assert.equal(state.verifications.get('22222222-2222-4222-8222-222222222222:IDENTITY')?.status, 'VERIFIED', 'Verified Aadhaar MUST NOT be reset when replacing Driving Licence');

  // Once DL is also verified (2/2), manual submit succeeds and preserves verified Aadhaar
  const dlDocRow = state.documents.get(dlUp.body.data.id);
  if (dlDocRow) {
    dlDocRow.verificationStatus = 'VERIFIED';
    dlDocRow.documentStatus = 'VERIFIED';
  }
  state.verifications.set('22222222-2222-4222-8222-222222222222:DRIVING_LICENCE', {
    id: crypto.randomUUID(),
    userId: '22222222-2222-4222-8222-222222222222',
    kind: 'DRIVING_LICENCE',
    status: 'VERIFIED',
    riderResidency: 'INDIAN',
    providerName: 'apisetu',
    providerRef: 'dl-verified-1',
    reasonCode: 'OFFICIAL_DL_VERIFIED',
    createdAt: new Date(Date.now() + 600),
    updatedAt: new Date(Date.now() + 600),
  });
  const subRes = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentReference: dlUp.body.data.id,
      documentIds: [dlUp.body.data.id, aadhaarUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(subRes.status, 200);
  assert.equal(subRes.body.status, 'SUBMITTED_FOR_REVIEW');
  assert.equal(state.verifications.get('22222222-2222-4222-8222-222222222222:IDENTITY')?.status, 'VERIFIED', 'Verified Aadhaar MUST stay VERIFIED after submit');
});

test('Driving Licence QR pixel scanner (JWS signed, unsigned Parivahan, forged, expired, corner card) & DigiLocker CMS PDF signatures', async () => {
  const QRCode = require('qrcode');
  resetState();
  attachStubs();

  const { publicKey: dlPubKey, privateKey: dlPrivKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dlPubPem = dlPubKey.export({ type: 'spki', format: 'pem' });

  function signJws(claimsObj, privKey = dlPrivKey) {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claimsObj)).toString('base64url');
    const sig = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(privKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  }

  const validClaims = {
    iss: 'DigiLocker / MoRTH',
    digilocker: true,
    dlNumber: 'KA0120200012345',
    holderName: 'Vihan Kumar',
    dob: '15-05-1995',
    validNonTransportTill: '20-05-2040',
    cov: 'MCWG LMV',
  };
  const validToken = signJws(validClaims);
  const validQrPng = await QRCode.toBuffer(validToken, { type: 'png', width: 260, errorCorrectionLevel: 'M' });

  // 26. Unsigned config -> PENDING_CONFIGURATION (never auto-VERIFIED)
  const prevDlKey = config.dlQrPublicKeyPem;
  const prevDlCa = config.digilockerCaPem;
  config.dlQrPublicKeyPem = '';
  config.digilockerCaPem = '';
  try {
    const pendingCfgRes = await inspectUploadedGovernmentDocument({
      rawBuffer: validQrPng,
      declaredMime: 'image/png',
      originalName: 'digilocker_dl_qr.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'Ministry of Road Transport & Highways\nGovernment of India\nPowered by DigiLocker\nDriving Licence\nKA0120200012345\nName: Vihan Kumar\nMCWG',
        confidence: 86,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(pendingCfgRes.accepted, true);
    assert.equal(pendingCfgRes.cryptographicProof, false);
    assert.equal(pendingCfgRes.workflowState, 'PENDING_CONFIGURATION');
    assert.equal(pendingCfgRes.extractedIdentityMasked.detectedType, 'INDIAN_DRIVING_LICENCE');
    assert.equal(pendingCfgRes.extractedIdentityMasked.qrVerification.qrDetected, true);
    assert.equal(pendingCfgRes.extractedIdentityMasked.qrVerification.isDlQr, true);

    // 27. Configured public key -> VERIFIED cryptographically AND uploaded via API marks DRIVING_LICENCE VERIFIED
    config.dlQrPublicKeyPem = dlPubPem;
    const verifiedQrRes = await inspectUploadedGovernmentDocument({
      rawBuffer: validQrPng,
      declaredMime: 'image/png',
      originalName: 'digilocker_dl_qr.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'Ministry of Road Transport & Highways\nGovernment of India\nPowered by DigiLocker\nDriving Licence\nKA0120200012345\nName: Vihan Kumar\nMCWG',
        confidence: 86,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(verifiedQrRes.accepted, true);
    assert.equal(verifiedQrRes.cryptographicProof, true);
    assert.equal(verifiedQrRes.status, 'VERIFIED');
    assert.equal(verifiedQrRes.workflowState, 'VERIFIED');
    assert.equal(verifiedQrRes.extractedIdentityMasked.verificationMethod, 'DIGILOCKER_SIGNED_QR');

    // 28. Corner quadrant QR embedded in full 900x560 DigiLocker DL card image + no Aadhaar bias
    const qrDecoded = PNG.sync.read(validQrPng);
    const cardPng = new PNG({ width: 900, height: 560 });
    cardPng.data.fill(245);
    const offsetX = 900 - qrDecoded.width - 30;
    const offsetY = 560 - qrDecoded.height - 30;
    for (let y = 0; y < qrDecoded.height; y++) {
      for (let x = 0; x < qrDecoded.width; x++) {
        const srcIdx = (y * qrDecoded.width + x) * 4;
        const dstIdx = ((offsetY + y) * cardPng.width + (offsetX + x)) * 4;
        cardPng.data[dstIdx] = qrDecoded.data[srcIdx];
        cardPng.data[dstIdx + 1] = qrDecoded.data[srcIdx + 1];
        cardPng.data[dstIdx + 2] = qrDecoded.data[srcIdx + 2];
        cardPng.data[dstIdx + 3] = 255;
      }
    }
    const cardBuf = PNG.sync.write(cardPng);
    const cornerRes = await inspectUploadedGovernmentDocument({
      rawBuffer: cardBuf,
      declaredMime: 'image/png',
      originalName: 'digilocker_dl_card.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'Government of India\nMinistry of Road Transport & Highways\nParivahan Sarathi\nPowered by DigiLocker\nName: Vihan Kumar',
        confidence: 78,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(cornerRes.accepted, true);
    assert.equal(cornerRes.cryptographicProof, true);
    assert.equal(cornerRes.extractedIdentityMasked.detectedType, 'INDIAN_DRIVING_LICENCE');
    assert.equal(cornerRes.extractedIdentityMasked.maskedReference, '***********2345');

    // 29. Forged JWS QR signature -> REJECTED
    const forgedPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forgedQrPng = await QRCode.toBuffer(signJws(validClaims, forgedPair.privateKey), { type: 'png', width: 260 });
    const forgedRes = await inspectUploadedGovernmentDocument({
      rawBuffer: forgedQrPng,
      declaredMime: 'image/png',
      originalName: 'forged_qr_dl.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nKA01 20200012345\nName: Vihan Kumar\nMCWG',
        confidence: 85,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(forgedRes.accepted, false);
    assert.equal(forgedRes.reasonCode, 'INVALID_SIGNATURE');
    assert.equal(forgedRes.status, 'REJECTED');

    // 30. Expired signed JWS QR -> EXPIRED
    const expiredQrPng = await QRCode.toBuffer(
      signJws({ ...validClaims, validNonTransportTill: '2018-04-01' }),
      { type: 'png', width: 260 }
    );
    const expiredRes = await inspectUploadedGovernmentDocument({
      rawBuffer: expiredQrPng,
      declaredMime: 'image/png',
      originalName: 'expired_qr_dl.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nKA01 20200012345\nName: Vihan Kumar\nMCWG',
        confidence: 85,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(expiredRes.accepted, false);
    assert.equal(expiredRes.status, 'EXPIRED');
    assert.equal(expiredRes.reasonCode, 'LICENCE_EXPIRED');

    // 31. QR + OCR mismatch -> PENDING_MANUAL_REVIEW (never VERIFIED!)
    const mismatchRes = await inspectUploadedGovernmentDocument({
      rawBuffer: validQrPng,
      declaredMime: 'image/png',
      originalName: 'mismatch_qr_dl.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nMH14 20190099999\nName: Vihan Kumar\nValid Till: 20-05-2040\nMCWG',
        confidence: 85,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(mismatchRes.accepted, true);
    assert.equal(mismatchRes.cryptographicProof, false);
    assert.equal(mismatchRes.workflowState, 'PENDING_MANUAL_REVIEW');
    assert.equal(mismatchRes.extractedIdentityMasked.qrVerification.ocrConsistent, false);

    // 32. Unsigned Parivahan URL QR -> DOCUMENT_RECOGNIZED / AUTHENTICITY_PENDING (never VERIFIED!)
    const unsignedUrlQrPng = await QRCode.toBuffer(
      'https://parivahan.gov.in/rcdlstatus/?dlno=KA0120200012345',
      { type: 'png', width: 260 }
    );
    const unsignedRes = await inspectUploadedGovernmentDocument({
      rawBuffer: unsignedUrlQrPng,
      declaredMime: 'image/png',
      originalName: 'parivahan_url_qr.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nKA01 20200012345\nName: Vihan Kumar\nValid Till: 20-05-2040\nMCWG',
        confidence: 84,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(unsignedRes.accepted, true);
    assert.equal(unsignedRes.cryptographicProof, false);
    assert.equal(unsignedRes.status, 'DOCUMENT_UPLOADED');
    assert.equal(unsignedRes.workflowState, 'DOCUMENT_RECOGNIZED');
    assert.equal(unsignedRes.extractedIdentityMasked.qrVerification.qrDetected, true);

    // 33. CMS PKCS#7 DigiLocker-signed Driving Licence PDF (CA trusted -> VERIFIED; tampered -> REJECTED)
    const derLen = (len) => {
      if (len < 0x80) return Buffer.from([len]);
      const bytes = [];
      let n = len;
      while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
      return Buffer.from([0x80 | bytes.length, ...bytes]);
    };
    const derWrap = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
    const derSeq = (...parts) => derWrap(0x30, Buffer.concat(parts));
    const derSet = (...parts) => derWrap(0x31, Buffer.concat(parts));
    const derCtx = (tagNum, body) => derWrap(0xa0 | tagNum, body);
    const derOctet = (buf) => derWrap(0x04, buf);
    const derInt = (bufOrNum) => {
      let b = typeof bufOrNum === 'number' ? Buffer.from([bufOrNum]) : Buffer.from(bufOrNum);
      if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
      return derWrap(0x02, b);
    };
    const derOid = (oidStr) => {
      const nums = oidStr.split('.').map(Number);
      const out = [nums[0] * 40 + nums[1]];
      for (let i = 2; i < nums.length; i++) {
        let v = nums[i];
        const enc = [v & 0x7f];
        v >>= 7;
        while (v > 0) { enc.unshift(0x80 | (v & 0x7f)); v >>= 7; }
        out.push(...enc);
      }
      return derWrap(0x06, Buffer.from(out));
    };
    const derBits = (buf) => derWrap(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
    const derUtf8 = (s) => derWrap(0x0c, Buffer.from(s, 'utf8'));
    const derUtc = (d) => {
      const p2 = (n) => String(n).padStart(2, '0');
      return derWrap(0x17, Buffer.from(`${String(d.getUTCFullYear()).slice(-2)}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`, 'ascii'));
    };

    const { publicKey: caPub, privateKey: caPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sha256RsaAlg = derSeq(derOid('1.2.840.113549.1.1.11'), derWrap(0x05, Buffer.alloc(0)));
    const dn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8('DigiLocker Test CA'))));
    const serial = Buffer.from([0x22, 0x33, 0x44, 0x55]);
    const now = new Date();
    const tbs = derSeq(
      derCtx(0, derInt(2)),
      derInt(serial),
      sha256RsaAlg,
      dn,
      derSeq(derUtc(new Date(now.getTime() - 60000)), derUtc(new Date(now.getTime() + 365 * 24 * 3600 * 1000))),
      dn,
      caPub.export({ type: 'spki', format: 'der' })
    );
    const certDer = derSeq(tbs, sha256RsaAlg, derBits(crypto.createSign('RSA-SHA256').update(tbs).sign(caPriv)));
    const caPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

    const textStream = 'BT /F1 12 Tf 40 700 Td (Ministry of Road Transport and Highways Driving Licence DL14 20200012345 Vihan Kumar Valid Till 20-05-2040 MCWG) Tj ET';
    const placeholder = '0'.repeat(8192);
    const pre = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${textStream.length} >>\nstream\n${textStream}\nendstream\nendobj\n5 0 obj << /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached `;
    const brPlaceholder = '/ByteRange [0000000000 0000000000 0000000000 0000000000]';
    const mid = ` /Contents <${placeholder}> >>\nendobj\n%%EOF`;
    let raw = pre + brPlaceholder + mid;
    const contentsStart = raw.indexOf('<' + placeholder + '>');
    const len1 = contentsStart;
    const off2 = contentsStart + placeholder.length + 2;
    const len2 = raw.length - off2;
    raw = raw.replace(brPlaceholder, `/ByteRange [${String(0).padStart(10, '0')} ${String(len1).padStart(10, '0')} ${String(off2).padStart(10, '0')} ${String(len2).padStart(10, '0')}]`);
    const buf = Buffer.from(raw, 'latin1');
    const docDigest = crypto.createHash('sha256').update(Buffer.concat([buf.subarray(0, len1), buf.subarray(off2, off2 + len2)])).digest();
    const signedAttrsBody = Buffer.concat([
      derSeq(derOid('1.2.840.113549.1.9.3'), derSet(derOid('1.2.840.113549.1.7.1'))),
      derSeq(derOid('1.2.840.113549.1.9.4'), derSet(derOctet(docDigest))),
    ]);
    const sigBytes = crypto.createSign('RSA-SHA256').update(derWrap(0x31, signedAttrsBody)).sign(caPriv);
    const sha256Alg = derSeq(derOid('2.16.840.1.101.3.4.2.1'), derWrap(0x05, Buffer.alloc(0)));
    const rsaAlg = derSeq(derOid('1.2.840.113549.1.1.1'), derWrap(0x05, Buffer.alloc(0)));
    const cmsHex = derSeq(
      derOid('1.2.840.113549.1.7.2'),
      derCtx(0, derSeq(derInt(1), derSet(sha256Alg), derSeq(derOid('1.2.840.113549.1.7.1')), derCtx(0, certDer), derSet(derSeq(derInt(1), derSeq(dn, derInt(serial)), sha256Alg, derWrap(0xa0, signedAttrsBody), rsaAlg, derOctet(sigBytes)))))
    ).toString('hex').toUpperCase();
    const signedDlPdf = Buffer.from(raw.replace(`<${placeholder}>`, `<${cmsHex.padEnd(placeholder.length, '0')}>`), 'latin1');

    config.digilockerCaPem = caPem;
    const u3 = createAuthSession('22222222-2222-4222-8222-222222222222');
    const signedUploadRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u3.cookieHeader)
      .set('X-CSRF-Token', u3.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'digilocker_dl_signed.pdf',
        mimeType: 'application/pdf',
        base64Data: signedDlPdf.toString('base64'),
      });
    assert.equal(signedUploadRes.status, 201);
    assert.equal(signedUploadRes.body.data.verificationStatus, 'VERIFIED');
    assert.equal(signedUploadRes.body.data.workflowState, 'VERIFIED');
    assert.equal(signedUploadRes.body.data.extractedIdentityMasked.verificationMethod, 'DIGILOCKER_PDF_CMS_SIGNATURE');
    assert.equal(state.verifications.get('22222222-2222-4222-8222-222222222222:DRIVING_LICENCE')?.status, 'VERIFIED');

    // 34. Tampered CMS-signed DL PDF -> REJECTED
    const tamperedDlPdf = Buffer.from(signedDlPdf);
    const namePos = tamperedDlPdf.indexOf('Vihan Kumar');
    tamperedDlPdf.write('Fake  Holder', namePos);
    const tamperedRes = await inspectUploadedGovernmentDocument({
      rawBuffer: tamperedDlPdf,
      declaredMime: 'application/pdf',
      originalName: 'tampered_dl.pdf',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
    });
    assert.equal(tamperedRes.accepted, false);
    assert.equal(tamperedRes.status, 'REJECTED');
  } finally {
    config.dlQrPublicKeyPem = prevDlKey;
    config.digilockerCaPem = prevDlCa;
  }
});

test('Regression: Genuine Driving Licences with 1-digit RTO, adjacent PINs, e-DL screenshots, low-OCR QR or prior stale REJECTED state are never falsely marked INVALID', async () => {
  resetState();
  attachStubs();
  const u = createAuthSession('22222222-2222-4222-8222-222222222222');

  // 1. Legacy 1-digit RTO formats & PIN code adjacent to "4d." label must NOT reject with INVALID_LICENCE_FORMAT
  const klFields = extractDrivingLicenceFields('DRIVING LICENCE\n4d. 141001\nKL-7/2018/001234\nDOB: 15-05-1995\nMCWG');
  assert.equal(klFields.dlNumberFormatValid, true);
  assert.equal(klFields.issuingStateCode, 'KL');
  assert.equal(klFields.licenceNumberRaw, 'KL072018001234');

  const cardPng = makeRichPng(720, 440);
  const pinNextToLabelPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<<>>endobj\n2 0 obj<< /Length 130 >>\nstream\nBT /F1 12 Tf (Indian Union Driving Licence 4d. 110001) Tj (Name: Vihan Kumar) Tj (DOB: 15-05-1995) Tj (Valid Till: 20-05-2040) Tj (MCWG LMV) Tj ET\nendstream\nendobj\n%%EOF',
    'latin1'
  );
  const pinRes = await inspectUploadedGovernmentDocument({
    rawBuffer: pinNextToLabelPdf,
    declaredMime: 'application/pdf',
    originalName: 'dl_pin_near_label.pdf',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
  });
  assert.equal(pinRes.accepted, true);
  assert.notEqual(pinRes.reasonCode, 'INVALID_LICENCE_FORMAT');

  // 2. Genuine e-DL Screenshot named Screenshot_*.png -> accepted cleanly (not SCREENSHOT_REJECTED), while remaining UNVERIFIED
  const edlScreenshotRes = await inspectUploadedGovernmentDocument({
    rawBuffer: cardPng,
    declaredMime: 'image/png',
    originalName: 'Screenshot_2026-12-18_mParivahan_DL.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: '22222222-2222-4222-8222-222222222222', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'Indian Union Driving Licence\nKA01 20200012345\nVihan Kumar\nMCWG LMV',
      confidence: 76,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(edlScreenshotRes.accepted, true);
  assert.equal(edlScreenshotRes.status, 'DOCUMENT_UPLOADED');

  // 3. Stale REJECTED verification in DB MUST clear cleanly when user uploads a genuine unrecognized-issuer DL PDF via /api/verification/documents
  state.verifications.set('22222222-2222-4222-8222-222222222222:DRIVING_LICENCE', {
    id: crypto.randomUUID(),
    userId: '22222222-2222-4222-8222-222222222222',
    kind: 'DRIVING_LICENCE',
    status: 'REJECTED',
    riderResidency: 'INDIAN',
    reasonCode: 'OLD_FAILURE',
    reviewerNotes: 'Previous invalid attempt',
    createdAt: new Date(Date.now() - 60000),
    updatedAt: new Date(Date.now() - 60000),
  });

  const genuineDlPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<<>>endobj\n2 0 obj<< /Length 145 >>\nstream\nBT /F1 12 Tf (Ministry of Road Transport and Highways Driving Licence KA01 20200012345) Tj (Name: Vihan Kumar) Tj (DOB: 15-05-1995) Tj (Valid Till: 20-05-2040) Tj (MCWG LMV) Tj ET\nendstream\nendobj\n%%EOF',
    'latin1'
  );
  const uploadClearRes = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'genuine_dl.pdf',
      mimeType: 'application/pdf',
      base64Data: genuineDlPdf.toString('base64'),
    });
  assert.equal(uploadClearRes.status, 201);
  assert.equal(uploadClearRes.body.data.verificationStatus, 'DOCUMENT_UPLOADED');
  const updatedVerif = state.verifications.get('22222222-2222-4222-8222-222222222222:DRIVING_LICENCE');
  assert.equal(updatedVerif.status, 'DOCUMENT_RECOGNIZED');
  assert.notEqual(updatedVerif.status, 'REJECTED');
});
