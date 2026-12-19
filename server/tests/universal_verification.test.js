const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');
const path = require('path');
const request = require('supertest');
const { PNG } = require('pngjs');
const QRCode = require('qrcode');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/ryvon_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_for_ryvon_min_32_chars_ok';
process.env.SANDBOX_MODE = 'false';

const config = require('../src/config');
config.storageProvider = 'local_private';
config.localVaultDir = path.resolve(__dirname, '../.tmp_universal_test_vault');

const prisma = require('../src/db');
const app = require('../src/app');
const { sha256 } = require('../src/utils/logger');
const {
  verifyUniversalDocument,
  verifyUniversalQr,
  drivingLicenceService,
  passportService,
  digilockerService,
} = require('../src/services/verification/universalDocumentVerification.service');
const { extractPassportFields } = require('../src/services/verification/inspection/ocrEngine.service');

const state = {
  users: new Map(),
  sessions: new Map(),
  verifications: new Map(),
  documents: new Map(),
  txns: [],
  audits: [],
};

function resetState() {
  for (const v of Object.values(state)) {
    if (v instanceof Map) v.clear();
    else if (Array.isArray(v)) v.length = 0;
  }
  state.users.set('33333333-3333-4333-8333-333333333333', {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Vihan Kumar',
    email: 'universal@ryvon.test',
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
  prisma.riderVerification.findMany = async ({ where }) =>
    [...state.verifications.values()].filter((v) => v.userId === where.userId);
  prisma.riderVerification.findUnique = async ({ where }) =>
    state.verifications.get(`${where.userId_kind.userId}:${where.userId_kind.kind}`) || null;
  prisma.riderVerification.upsert = async ({ where, create, update }) => {
    const key = `${where.userId_kind.userId}:${where.userId_kind.kind}`;
    const existing = state.verifications.get(key);
    const next = existing
      ? { ...existing, ...update, updatedAt: new Date() }
      : { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create };
    state.verifications.set(key, next);
    return next;
  };
  prisma.verificationDocument.findMany = async ({ where }) =>
    [...state.documents.values()].filter((d) => d.userId === where.userId && (!where.deletedAt || d.deletedAt === null));
  prisma.verificationDocument.create = async ({ data }) => {
    const rec = { id: crypto.randomUUID(), createdAt: new Date(), deletedAt: null, ...data };
    state.documents.set(rec.id, rec);
    return rec;
  };
  prisma.verificationTransaction.create = async ({ data }) => {
    const rec = { id: crypto.randomUUID(), initiatedAt: new Date(), ...data };
    state.txns.push(rec);
    return rec;
  };
  prisma.verificationTransaction.update = async ({ where, data }) => {
    const rec = state.txns.find((t) => t.id === where.id);
    if (rec) Object.assign(rec, data);
    return rec;
  };
  prisma.verificationTransaction.findMany = async () => state.txns;
  prisma.digilockerSession.findFirst = async () => null;
  prisma.auditLog.create = async ({ data }) => {
    state.audits.push(data);
    return data;
  };
}

function createAuthSession(userId = '33333333-3333-4333-8333-333333333333') {
  const sid = crypto.randomUUID();
  const rawSid = crypto.randomBytes(24).toString('hex');
  const csrfSecret = crypto.randomBytes(16).toString('hex');
  state.sessions.set(sid, {
    id: sid,
    userId,
    tokenHash: sha256(rawSid),
    csrfSecret,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 86400_000),
  });
  return {
    csrfSecret,
    cookieHeader: `ryvon_sid=${rawSid}; ryvon_csrf=${csrfSecret}`,
  };
}

function buildCaAndCmsPdf(bodyText) {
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
  const dn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8('DigiLocker Universal CA'))));
  const serial = Buffer.from([0x19, 0x28, 0x37, 0x46]);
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

  const textStream = `BT /F1 12 Tf 40 700 Td (${bodyText.replace(/[()]/g, '')}) Tj ET`;
  const placeholder = '0'.repeat(8192);
  const pre = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${textStream.length} >>\nstream\n${textStream}\nendstream\nendobj\n5 0 obj << /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached `;
  const brPlaceholder = '/ByteRange [0000000000 0000000000 0000000000 0000000000]';
  const mid = ` /Contents <${placeholder}> >>\nendobj\n%%EOF`;
  let raw = pre + brPlaceholder + mid;
  const contentsStart = raw.indexOf(`<${placeholder}>`);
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
  const signedPdf = Buffer.from(raw.replace(`<${placeholder}>`, `<${cmsHex.padEnd(placeholder.length, '0')}>`), 'latin1');

  return { caPem, signedPdf };
}

test('Universal Verification Suite: QR formats, camera/cropped/damaged/rotated/PDF QRs, issuers, passports & security', async () => {
  resetState();
  attachStubs();

  const { publicKey: dlPub, privateKey: dlPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dlPubPem = dlPub.export({ type: 'spki', format: 'pem' });
  const prevDlKey = config.dlQrPublicKeyPem;
  const prevDlCa = config.digilockerCaPem;
  const prevAadhaarCert = config.uidaiOfflineCertPem;

  function signJws(claimsObj, priv = dlPriv) {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claimsObj)).toString('base64url');
    const s = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(priv).toString('base64url');
    return `${h}.${p}.${s}`;
  }

  try {
    const { caPem, signedPdf } = buildCaAndCmsPdf('Ministry of Road Transport and Highways Driving Licence KA0120200012345 Vihan Kumar Valid Till 20-05-2040 MCWG');
    config.digilockerCaPem = caPem;
    config.dlQrPublicKeyPem = dlPubPem;

    const validClaims = {
      iss: 'DigiLocker / MoRTH',
      digilocker: true,
      dlNumber: 'KA0120200012345',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      validNonTransportTill: '2040-05-20',
      vehicleClasses: ['MCWG', 'LMV'],
    };
    const validToken = signJws(validClaims);

    // 1. Genuine DigiLocker-issued signed PDF
    const r1 = await verifyUniversalDocument({
      mode: 'DOCUMENT_UPLOAD',
      rawBuffer: signedPdf,
      declaredMime: 'application/pdf',
      originalName: 'dl.pdf',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
    });
    assert.equal(r1.universalDecision, 'VERIFIED');
    assert.equal(r1.cryptographicProof, true);

    // 2. Valid signed JWS QR, Compressed Base64/Zlib credential QR & W3C VC JSON QR
    const r2a = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: validToken,
      consentGiven: true,
    });
    assert.equal(r2a.universalDecision, 'VERIFIED');

    const compressedToken = zlib.deflateSync(Buffer.from(validToken, 'utf8')).toString('base64');
    const r2b = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: compressedToken,
      consentGiven: true,
    });
    assert.equal(r2b.universalDecision, 'VERIFIED');

    const w3cVc = JSON.stringify({
      '@context': ['https://www.w3.org/2018/credentials/v1'],
      type: ['VerifiableCredential', 'DrivingLicence'],
      credentialSubject: validClaims,
      proof: { type: 'RsaSignature2018', jws: validToken },
    });
    const r2c = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: w3cVc,
      consentGiven: true,
    });
    assert.equal(r2c.universalDecision, 'VERIFIED');

    // 3. Invalid QR image (noise with no QR) -> 400 NO_QR_CODE_FOUND via /api/verification/qr
    const noisePng = new PNG({ width: 220, height: 220 });
    for (let i = 0; i < noisePng.data.length; i += 4) {
      noisePng.data[i] = (i * 17) % 250;
      noisePng.data[i + 1] = (i * 31) % 250;
      noisePng.data[i + 2] = (i * 43) % 250;
      noisePng.data[i + 3] = 255;
    }
    const u = createAuthSession();
    const r3 = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ base64Data: PNG.sync.write(noisePng).toString('base64'), mimeType: 'image/png', originalName: 'no_qr.png', documentSlot: 'DRIVING_LICENCE_FRONT', consentGiven: true });
    assert.equal(r3.status, 400);
    assert.equal(r3.body.error.code, 'NO_QR_CODE_FOUND');

    // 4. Compact cropped QR-only PNG (140x140, below 180x110 doc minimum) & Signed QR-only upload via /api/verification/qr
    const compactUrlQr = await QRCode.toBuffer('https://parivahan.gov.in/rcdlstatus/?dlno=KA0120200012345', { type: 'png', width: 140 });
    const r4Compact = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ base64Data: compactUrlQr.toString('base64'), mimeType: 'image/png', originalName: 'compact_qr.png', documentSlot: 'DRIVING_LICENCE_FRONT', consentGiven: true });
    assert.equal(r4Compact.status, 200);
    assert.equal(r4Compact.body.outcome.universalDecision, 'PENDING');

    const compactQr = await QRCode.toBuffer(validToken, { type: 'png', width: 260, errorCorrectionLevel: 'M' });
    const r4 = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ base64Data: compactQr.toString('base64'), mimeType: 'image/png', originalName: 'cropped_qr.png', documentSlot: 'DRIVING_LICENCE_FRONT', consentGiven: true });
    assert.equal(r4.status, 200);
    assert.equal(r4.body.outcome.universalDecision, 'VERIFIED');
    assert.equal(state.verifications.get('33333333-3333-4333-8333-333333333333:DRIVING_LICENCE')?.status, 'VERIFIED');

    // 5. Low-contrast mobile camera photo of QR -> contrast/binarized pass decodes cleanly
    const mobileRawQr = PNG.sync.read(await QRCode.toBuffer(validToken, { type: 'png', width: 260, errorCorrectionLevel: 'M' }));
    for (let i = 0; i < mobileRawQr.data.length; i += 4) {
      const dark = mobileRawQr.data[i] < 128;
      mobileRawQr.data[i] = dark ? 75 : 165;
      mobileRawQr.data[i + 1] = dark ? 75 : 165;
      mobileRawQr.data[i + 2] = dark ? 75 : 165;
    }
    const r5 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: PNG.sync.write(mobileRawQr),
      declaredMime: 'image/png',
      originalName: 'camera_dim_qr.png',
      consentGiven: true,
    });
    assert.equal(r5.universalDecision, 'VERIFIED');

    // 6. QR embedded inside PDF (FlateDecode Image XObject) + Multiple QRs on card
    const baseQrImg = PNG.sync.read(await QRCode.toBuffer(validToken, { type: 'png', width: 280, errorCorrectionLevel: 'M' }));
    const strayQrImg = PNG.sync.read(await QRCode.toBuffer('https://example.com/promo', { type: 'png', width: 180 }));
    const composite = new PNG({ width: 720, height: 460 });
    composite.data.fill(245);
    for (let y = 0; y < strayQrImg.height; y++) {
      for (let x = 0; x < strayQrImg.width; x++) {
        const s = (y * strayQrImg.width + x) * 4;
        const d = ((20 + y) * 720 + (20 + x)) * 4;
        composite.data[d] = strayQrImg.data[s]; composite.data[d + 1] = strayQrImg.data[s + 1]; composite.data[d + 2] = strayQrImg.data[s + 2];
      }
    }
    for (let y = 0; y < baseQrImg.height; y++) {
      for (let x = 0; x < baseQrImg.width; x++) {
        const s = (y * baseQrImg.width + x) * 4;
        const d = ((160 + y) * 720 + (410 + x)) * 4;
        composite.data[d] = baseQrImg.data[s]; composite.data[d + 1] = baseQrImg.data[s + 1]; composite.data[d + 2] = baseQrImg.data[s + 2];
      }
    }
    const rgbRaw = Buffer.alloc(720 * 460 * 3);
    for (let i = 0; i < 720 * 460; i++) {
      rgbRaw[i * 3] = composite.data[i * 4];
      rgbRaw[i * 3 + 1] = composite.data[i * 4 + 1];
      rgbRaw[i * 3 + 2] = composite.data[i * 4 + 2];
    }
    const flateQr = zlib.deflateSync(rgbRaw);
    const pdfWithQr = Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj << /Type /XObject /Subtype /Image /Width 720 /Height 460 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${flateQr.length} >>\nstream\n`, 'latin1'),
      flateQr,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
    ]);
    const r6 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: pdfWithQr,
      declaredMime: 'application/pdf',
      originalName: 'multi_qr.pdf',
      consentGiven: true,
    });
    assert.equal(r6.universalDecision, 'VERIFIED');
    assert.equal(r6.payloadsDetected >= 2, true, 'Both stray promo QR and authentic DigiLocker QR must be extracted');

    // 7. QR with damaged data modules (Reed-Solomon ECC level H, crisp integer module scale 4)
    const damagedPng = PNG.sync.read(await QRCode.toBuffer(validToken, { type: 'png', scale: 4, errorCorrectionLevel: 'H' }));
    for (let y = 80; y < 94; y++) {
      for (let x = 150; x < 164; x++) {
        const idx = (y * damagedPng.width + x) * 4;
        damagedPng.data[idx] = 255; damagedPng.data[idx + 1] = 255; damagedPng.data[idx + 2] = 255;
      }
    }
    const r7 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: PNG.sync.write(damagedPng),
      declaredMime: 'image/png',
      originalName: 'damaged_qr.png',
      consentGiven: true,
    });
    assert.equal(r7.universalDecision, 'VERIFIED');

    // 8. Rotated QR (90 deg clockwise)
    const { rotateRgbaBuffer } = require('../src/services/verification/inspection/fileIntegrity.service');
    const rot90 = rotateRgbaBuffer(baseQrImg, 90);
    const rotPng = new PNG({ width: rot90.width, height: rot90.height });
    rot90.data.copy(rotPng.data);
    const r8 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: PNG.sync.write(rotPng),
      declaredMime: 'image/png',
      originalName: 'rot90_qr.png',
      consentGiven: true,
    });
    assert.equal(r8.universalDecision, 'VERIFIED');

    // 9. Invalid signature + "alg: none" downgrade + SSRF metadata IP URL
    const forgedPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const r9a = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: signJws(validClaims, forgedPair.privateKey),
      consentGiven: true,
    });
    assert.equal(r9a.universalDecision, 'INVALID');
    assert.equal(r9a.reasonCode, 'INVALID_SIGNATURE');

    const algNoneToken = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(JSON.stringify(validClaims)).toString('base64url')}.fake`;
    const r9b = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: algNoneToken,
      consentGiven: true,
    });
    assert.equal(r9b.universalDecision, 'INVALID');

    const r9c = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: 'http://169.254.169.254/latest/meta-data',
      consentGiven: true,
    });
    assert.equal(r9c.universalDecision, 'INVALID');
    assert.equal(r9c.reasonCode, 'SSRF_PRIVATE_OR_LOOPBACK_URL');

    // 10. Unsigned Parivahan URL QR -> PENDING (never VERIFIED)
    const r10 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: 'https://parivahan.gov.in/rcdlstatus/?dlno=KA0120200012345',
      consentGiven: true,
    });
    assert.equal(r10.universalDecision, 'PENDING');
    assert.notEqual(r10.status, 'VERIFIED');

    // 11. Expired signed QR -> INVALID / EXPIRED
    const r11 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: signJws({ ...validClaims, validNonTransportTill: '2018-01-01' }),
      consentGiven: true,
    });
    assert.equal(r11.universalDecision, 'INVALID');
    assert.equal(r11.status, 'EXPIRED');

    // 12. Forged tampered PDF -> INVALID
    const tampered = Buffer.from(signedPdf);
    tampered.write('FAKE PERSON', tampered.indexOf('Vihan Kumar'));
    const r12 = await verifyUniversalDocument({
      mode: 'DOCUMENT_UPLOAD',
      rawBuffer: tampered,
      declaredMime: 'application/pdf',
      originalName: 'tampered.pdf',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
    });
    assert.equal(r12.accepted, false);

    // 13. Manipulated photo metadata (Adobe Photoshop tEXt chunk) -> never VERIFIED, flagged MANUAL_REVIEW
    const editedPng = PNG.sync.read(await QRCode.toBuffer(validToken, { type: 'png', width: 260 }));
    const editedBuf = PNG.sync.write(editedPng);
    const body = Buffer.from('Software\0Adobe Photoshop CC', 'latin1');
    const lenB = Buffer.alloc(4); lenB.writeUInt32BE(body.length, 0);
    const chunk = Buffer.concat([lenB, Buffer.from('tEXt'), body, Buffer.alloc(4)]);
    const forgedMetaBuf = Buffer.concat([editedBuf.subarray(0, editedBuf.length - 12), chunk, editedBuf.subarray(editedBuf.length - 12)]);
    const r13 = await verifyUniversalDocument({
      mode: 'DOCUMENT_UPLOAD',
      rawBuffer: forgedMetaBuf,
      declaredMime: 'image/png',
      originalName: 'photoshopped.png',
      documentKind: 'DRIVING_LICENCE_FRONT',
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      ocrOverrideFn: async () => ({
        text: 'INDIAN UNION DRIVING LICENCE\nKA01 20200012345\nName: Vihan Kumar\nMCWG',
        confidence: 86,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(r13.universalDecision, 'MANUAL_REVIEW');
    assert.equal(r13.cryptographicProof, false);

    // 14. Multiple Indian state DL recognition check (KL, GJ, TN, RJ)
    const { extractDrivingLicenceFields } = require('../src/services/verification/inspection/ocrEngine.service');
    for (const sample of ['KL07 20190011223', 'GJ01-20210044556', 'TN09 20180077889', 'RJ14 20220033445']) {
      const f = extractDrivingLicenceFields(`Driving Licence\n${sample}\nValid Till: 12-10-2039\nMCWG`);
      assert.equal(f.dlNumberFormatValid, true, `${sample} must parse cleanly`);
    }

    // 15. International Passport formats (TD3 + TD1 + invalid MRZ check-digit fraud rejection)
    const td3Valid = extractPassportFields('PASSPORT\nP<USASMITH<<JOHN<<<<<<<<<<<<<<<<<<<<<<<<<<<<<\n5432109878USA8504122M2904114<<<<<<<<<<<<<<00');
    assert.equal(td3Valid.mrzDetected, true);
    assert.equal(td3Valid.mrzFormat, 'TD3');
    const td3Fraud = extractPassportFields('PASSPORT\nP<USASMITH<<JOHN<<<<<<<<<<<<<<<<<<<<<<<<<<<<<\n5432109879USA8504122M2904114<<<<<<<<<<<<<<00');
    assert.equal(td3Fraud.mrzValid, false, 'Tampered MRZ passport number check digit must fail');

    // 16. UIDAI Secure QR through unified /api/verification/qr (pending config without UIDAI cert, never raw 12-digit accepted)
    config.uidaiOfflineCertPem = '';
    const r16 = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      qrPayload: '9'.repeat(130),
      documentSlot: 'AADHAAR_CARD',
      consentGiven: true,
    });
    assert.notEqual(r16.universalDecision, 'VERIFIED');
    const r16b = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ qrPayload: '499118665246', documentSlot: 'AADHAAR_CARD', consentGiven: true });
    assert.equal(r16b.status, 400);
    assert.equal(r16b.body.error.code, 'RAW_AADHAAR_PROHIBITED');

    // 17 & 18. Government provider unavailable + DigiLocker auth failure
    const passportRes = await passportService.authenticatePassport({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      method: 'PROVIDER',
      passportNumber: 'A1234567',
      nationality: 'IN',
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(passportRes.status, 'PENDING_MANUAL_REVIEW');

    const dlUnconfigRes = await drivingLicenceService.authenticateDrivingLicence({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      method: 'PROVIDER',
      licenceNumber: 'KA0120200012345',
      dateOfBirth: '1995-05-15',
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(dlUnconfigRes.status, 'PENDING_CONFIGURATION');

    const origList = digilockerService.listIssuedDocuments;
    digilockerService.listIssuedDocuments = async () => ({ ok: false, status: 'TEMPORARILY_UNAVAILABLE', reasonCode: 'DIGILOCKER_DOWN', message: 'Down' });
    try {
      const dlFail = await drivingLicenceService.authenticateDrivingLicence({
        user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
        method: 'DIGILOCKER',
        consentGiven: true,
        consentVersion: '2026.1',
      });
      assert.equal(dlFail.status, 'TEMPORARILY_UNAVAILABLE');
    } finally {
      digilockerService.listIssuedDocuments = origList;
    }

    // 19. Incorrect identity info on signed QR -> MANUAL_REVIEW (never VERIFIED)
    const wrongOwner = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Different Rider' },
      qrPayload: validToken,
      consentGiven: true,
    });
    assert.equal(wrongOwner.universalDecision, 'MANUAL_REVIEW');
    assert.equal(wrongOwner.reasonCode, 'HOLDER_NAME_MISMATCH');

    // 20. Unauthorized frontend VERIFIED status injection ignored cleanly
    const injectRes = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        qrPayload: 'https://parivahan.gov.in/rcdlstatus/?dlno=KA0120200012345',
        status: 'VERIFIED',
        universalDecision: 'VERIFIED',
        documentSlot: 'DRIVING_LICENCE_FRONT',
        consentGiven: true,
      });
    assert.equal(injectRes.status, 200);
    assert.equal(injectRes.body.outcome.universalDecision, 'PENDING');
    assert.notEqual(injectRes.body.outcome.status, 'VERIFIED');

    // 21. Tightly cropped QR-only image (margin: 0) uploaded directly to /api/verification/documents -> routes cleanly through unified QR engine!
    const zeroMarginQr = await QRCode.toBuffer(validToken, { type: 'png', scale: 4, margin: 0, errorCorrectionLevel: 'M' });
    const zeroCropDocRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'cropped_dl_qr.png',
        mimeType: 'image/png',
        base64Data: zeroMarginQr.toString('base64'),
      });
    assert.equal(zeroCropDocRes.status, 201);
    assert.equal(zeroCropDocRes.body.data.verificationStatus, 'VERIFIED');
    assert.equal(zeroCropDocRes.body.data.extractedIdentityMasked.qrOnlyUpload, true);
    assert.equal(zeroCropDocRes.body.data.extractedIdentityMasked.universalDecision, 'VERIFIED');

    // 22. Encrypted JWE QR & Unsupported QR uploaded into DL card -> GREY UNSUPPORTED (never VERIFIED, never false "Invalid document")
    const jweQr = await QRCode.toBuffer('eyJhbGciOiJSU0EtT0FFUCJ9.dGVzdA.aXY.Y2lwaGVy.dGFn', { type: 'png', width: 240 });
    const jweRes = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'encrypted_qr.png',
        mimeType: 'image/png',
        base64Data: jweQr.toString('base64'),
      });
    assert.equal(jweRes.status, 201);
    assert.equal(jweRes.body.data.workflowState, 'UNSUPPORTED_QR_FORMAT');
    assert.equal(jweRes.body.data.extractedIdentityMasked.universalDecision, 'UNSUPPORTED');
    assert.notEqual(jweRes.body.data.verificationStatus, 'VERIFIED');

    // 23. Cross-user QR Replay attack -> INVALID (REPLAYED_QR_CREDENTIAL), same user idempotent
    state.users.set('44444444-4444-4444-8444-444444444444', {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Vihan Kumar',
      email: 'attacker@ryvon.test',
      role: 'RIDER',
      emailVerified: true,
      phoneVerified: true,
      mfaEnabled: false,
      tokenVersion: 0,
      createdAt: new Date(),
    });
    const replayRes = await verifyUniversalQr({
      user: { id: '44444444-4444-4444-8444-444444444444', name: 'Vihan Kumar' },
      qrPayload: validToken,
      consentGiven: true,
    });
    assert.equal(replayRes.universalDecision, 'INVALID');
    assert.equal(replayRes.reasonCode, 'REPLAYED_QR_CREDENTIAL');

    // 24. WEBP Driving Licence photo upload (sharp WEBP generation + magic bytes + EXIF/XMP metadata strip + QR verification)
    const sharp = require('sharp');
    const webpQrBuf = await sharp(compactQr).webp({ quality: 92 }).toBuffer();
    const { stripImageMetadata, detectMagicMime } = require('../src/adapters/documentStorage');
    assert.equal(detectMagicMime(webpQrBuf), 'image/webp');
    const fakeExifPayload = Buffer.from('Adobe Photoshop Metadata', 'latin1');
    const exifHdr = Buffer.alloc(8);
    exifHdr.write('EXIF', 0, 'ascii');
    exifHdr.writeUInt32LE(fakeExifPayload.length, 4);
    const webpWithExif = Buffer.concat([webpQrBuf, exifHdr, fakeExifPayload]);
    webpWithExif.writeUInt32LE(webpWithExif.length - 8, 4);
    const strippedWebp = stripImageMetadata(webpWithExif, 'image/webp');
    assert.equal(strippedWebp.stripped, true);

    const webpUpload = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: 'DRIVING_LICENCE_FRONT',
        originalName: 'dl_photo.webp',
        mimeType: 'image/webp',
        base64Data: webpQrBuf.toString('base64'),
      });
    assert.equal(webpUpload.status, 201);
    assert.equal(webpUpload.body.data.mimeType, 'image/webp');
    assert.equal(webpUpload.body.data.verificationStatus, 'VERIFIED');

    // 25. DrivingLicenceVerificationService 9-stage pipeline & Foreign Country Issuer Adapters (US DMV, GB DVLA)
    const { DrivingLicenceVerificationService } = require('../src/services/verification/drivingLicenceVerification.service');
    assert.equal(typeof DrivingLicenceVerificationService.recognitionAdapter.recognizeDocument, 'function');
    assert.equal(typeof DrivingLicenceVerificationService.qrDecodingAdapter.decodeFromBuffer, 'function');
    assert.equal(typeof DrivingLicenceVerificationService.cryptographicAdapter.verifyPdf, 'function');
    assert.equal(typeof DrivingLicenceVerificationService.officialIssuerAdapter.verifyForeignLicence, 'function');

    const usAdapter = DrivingLicenceVerificationService.getLicenceIssuerAdapter('US');
    assert.equal(usAdapter.issuingAuthority, 'State Department of Motor Vehicles (DMV)');
    assert.equal(usAdapter.validateLicenceNumber('D1234567').valid, true);

    const usPipelineRes = await DrivingLicenceVerificationService.verifyNineStagePipeline({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: webpQrBuf,
      declaredMime: 'image/webp',
      originalName: 'us_dmv.webp',
      countryCode: 'US',
      licenceNumber: 'D1234567',
      ocrOverrideFn: async () => ({
        text: 'CALIFORNIA DRIVER LICENSE\nDMV CLASS M1\nDL NO: D1234567\nNAME: VIHAN KUMAR\nDOB: 05/15/1995\nEXP: 05/15/2031',
        confidence: 88,
        engine: 'tesseract.js',
      }),
    });
    assert.equal(usPipelineRes.status, 'MANUAL_REVIEW', 'Foreign licences never auto-verify or apply Indian regex');
    assert.equal(usPipelineRes.stageReport.stage9Decision, 'MANUAL_REVIEW');

    const expiredForeign = await DrivingLicenceVerificationService.officialIssuerAdapter.verifyForeignLicence({
      countryCode: 'GB',
      licenceNumber: 'SMITH901234AB9XY',
      expiresAt: '2019-01-01',
    });
    assert.equal(expiredForeign.status, 'EXPIRED');

    // 26. Client Web Worker Vision Engine: off-center small DL card QRs, blurred poor-lighting glare frame, 90deg rotation & perspective skew
    const { decodeQrFromRgbaMultiEngine } = await import('../../src/components/profile/documents/qrVisionEngine.js');
    const denseCardQrBuf = await QRCode.toBuffer(validToken, { type: 'png', width: 224, margin: 1, errorCorrectionLevel: 'M' });
    const smallParivahanQrBuf = await QRCode.toBuffer('https://parivahan.gov.in/rcdlstatus/?dlno=KA0120200012345', { type: 'png', width: 132, margin: 1, errorCorrectionLevel: 'M' });
    const offCenterCardPng = await sharp({
      create: { width: 960, height: 540, channels: 4, background: { r: 22, g: 28, b: 42, alpha: 1 } },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 620, height: 360, channels: 4, background: { r: 242, g: 244, b: 248, alpha: 1 } },
          }).png().toBuffer(),
          top: 90,
          left: 170,
        },
        {
          // Placed intentionally on the far-right card corner (outside a tight center box)
          input: denseCardQrBuf,
          top: 155,
          left: 555,
        },
      ])
      .png()
      .toBuffer();

    const offCenterRaw = await sharp(offCenterCardPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const workerOffCenterRes = decodeQrFromRgbaMultiEngine({
      width: offCenterRaw.info.width,
      height: offCenterRaw.info.height,
      data: new Uint8ClampedArray(offCenterRaw.data),
    });
    assert.equal(workerOffCenterRes.decodedText, validToken);

    // Tiny 132px off-center Parivahan URL DL QR in 960x540 camera frame
    const tinyParivahanCard = await sharp({
      create: { width: 960, height: 540, channels: 4, background: { r: 22, g: 28, b: 42, alpha: 1 } },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 620, height: 360, channels: 4, background: { r: 242, g: 244, b: 248, alpha: 1 } },
          }).png().toBuffer(),
          top: 90,
          left: 170,
        },
        { input: smallParivahanQrBuf, top: 195, left: 645 },
      ])
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const tinyParivahanRes = decodeQrFromRgbaMultiEngine({
      width: tinyParivahanCard.info.width,
      height: tinyParivahanCard.info.height,
      data: new Uint8ClampedArray(tinyParivahanCard.data),
    });
    assert.equal(tinyParivahanRes.decodedText, 'https://parivahan.gov.in/rcdlstatus/?dlno=KA0120200012345');

    // Poor lighting + blur + specular glare dot frame
    const blurredDimPng = await sharp(offCenterCardPng)
      .modulate({ brightness: 0.58 })
      .blur(0.95)
      .composite([
        {
          input: await sharp({
            create: { width: 18, height: 18, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
          }).png().toBuffer(),
          top: 120,
          left: 220,
        },
      ])
      .png()
      .toBuffer();
    const blurredRaw = await sharp(blurredDimPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const workerBlurRes = decodeQrFromRgbaMultiEngine({
      width: blurredRaw.info.width,
      height: blurredRaw.info.height,
      data: new Uint8ClampedArray(blurredRaw.data),
    });
    assert.equal(workerBlurRes.decodedText, validToken);

    // Rotated 90deg & Perspective-tilted 14deg camera frame
    const rot90Raw = await sharp(offCenterCardPng).rotate(90).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const workerRotRes = decodeQrFromRgbaMultiEngine({
      width: rot90Raw.info.width,
      height: rot90Raw.info.height,
      data: new Uint8ClampedArray(rot90Raw.data),
    });
    assert.equal(workerRotRes.decodedText, validToken);

    const tiltedRaw = await sharp(offCenterCardPng)
      .rotate(14, { background: { r: 22, g: 28, b: 42, alpha: 1 } })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const workerTiltRes = decodeQrFromRgbaMultiEngine({
      width: tiltedRaw.info.width,
      height: tiltedRaw.info.height,
      data: new Uint8ClampedArray(tiltedRaw.data),
    });
    assert.equal(workerTiltRes.decodedText, validToken);

    // Noise image must not produce false decoded text
    const noiseRaw = { width: 320, height: 240, data: new Uint8ClampedArray(320 * 240 * 4).fill(128) };
    const workerNoiseRes = decodeQrFromRgbaMultiEngine(noiseRaw, { tryRotations: false });
    assert.equal(workerNoiseRes.decodedText, '');
  } finally {
    config.dlQrPublicKeyPem = prevDlKey;
    config.digilockerCaPem = prevDlCa;
    config.uidaiOfflineCertPem = prevAadhaarCert;
  }
});

test('Scenario 27: Complete Driving Licence Multi-Page PDF QR Authentication (Vector CTM, CMYK/Predictor Flate, Signed DigiLocker PDF, Expired, Tampered, Unsupported)', async () => {
  resetState();
  attachStubs();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const prevDlKey = config.dlQrPublicKeyPem;
  config.dlQrPublicKeyPem = pubPem;

  function buildPdfFromStreams(pageStreamBodies = [], extraImageObjects = []) {
    const objects = [];
    const pageObjIds = [];
    let nextId = 3;
    const xObjIds = [];
    for (const imgObj of extraImageObjects) {
      xObjIds.push({ id: nextId++, ...imgObj });
    }
    const contentIds = [];
    for (const body of pageStreamBodies) {
      const cid = nextId++;
      pageObjIds.push(nextId++);
      contentIds.push(cid);
    }
    objects.push(`1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`);
    objects.push(`2 0 obj << /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >> endobj`);
    for (const xo of xObjIds) {
      const header = `${xo.id} 0 obj << ${xo.dict} /Length ${xo.streamBytes.length} >>\nstream\n`;
      objects.push(Buffer.concat([Buffer.from(header, 'latin1'), xo.streamBytes, Buffer.from('\nendstream endobj', 'latin1')]));
    }
    const xObjRefStr = xObjIds.map((xo, idx) => `/Im${idx + 1} ${xo.id} 0 R`).join(' ');
    for (let i = 0; i < pageStreamBodies.length; i++) {
      const cid = contentIds[i];
      const pid = pageObjIds[i];
      const compressed = zlib.deflateSync(Buffer.from(pageStreamBodies[i], 'latin1'));
      objects.push(Buffer.concat([
        Buffer.from(`${cid} 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`, 'latin1'),
        compressed,
        Buffer.from('\nendstream endobj', 'latin1'),
      ]));
      objects.push(`${pid} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << ${xObjRefStr} >> >> /Contents ${cid} 0 R >> endobj`);
    }
    const chunks = [Buffer.from('%PDF-1.5\n', 'latin1')];
    for (const obj of objects) {
      chunks.push(Buffer.isBuffer(obj) ? obj : Buffer.from(obj, 'latin1'));
      chunks.push(Buffer.from('\n', 'latin1'));
    }
    chunks.push(Buffer.from('%%EOF', 'latin1'));
    return Buffer.concat(chunks);
  }

  function signDlJwt(claims) {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const s = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url');
    return `${h}.${p}.${s}`;
  }

  try {
    const validClaims = {
      iss: 'DigiLocker / MoRTH',
      digilocker: true,
      dlNumber: 'KA0120200012345',
      holderName: 'Vihan Kumar',
      dob: '1995-05-15',
      issuedAt: '2020-05-20',
      validNonTransportTill: '2040-05-20',
      issuingAuthority: 'RTO Bengaluru Central',
      vehicleClasses: ['MCWG', 'LMV'],
    };
    const signedPayload = signDlJwt(validClaims);

    // 1. Multi-page Driving Licence PDF with DigiLocker text on Page 1 + CTM-transformed vector polygon QR (`q cm m l h f Q`) on Page 2
    const qrMatrix = QRCode.create(signedPayload, { errorCorrectionLevel: 'M' });
    const modCount = qrMatrix.modules.size;
    const vecCmds = ['q 3.5 0 0 3.5 380 440 cm'];
    for (let r = 0; r < modCount; r++) {
      for (let c = 0; c < modCount; c++) {
        if (qrMatrix.modules.get(r, c)) {
          const yFlipped = modCount - 1 - r;
          vecCmds.push(`${c} ${yFlipped} m ${c + 1} ${yFlipped} l ${c + 1} ${yFlipped + 1} l ${c} ${yFlipped + 1} l h f`);
        }
      }
    }
    vecCmds.push('Q');
    const page1Text = 'BT (Ministry of Road Transport and Highways - DigiLocker Verified Driving Licence) Tj (Licence No: KA01 20200012345) Tj (Name: Vihan Kumar) Tj (DOB: 15-05-1995) Tj (Issue Date: 20-05-2020) Tj (Valid Till: 20-05-2040) Tj (Vehicle Class: MCWG LMV) Tj ET';
    const multiPageVectorPdf = buildPdfFromStreams([page1Text, vecCmds.join('\n')]);

    const resMultiVec = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: multiPageVectorPdf,
      declaredMime: 'application/pdf',
      originalName: 'digilocker_dl_multipage.pdf',
      documentSlot: 'DRIVING_LICENCE_FRONT',
      consentGiven: true,
    });
    assert.equal(resMultiVec.universalDecision, 'VERIFIED');
    assert.equal(resMultiVec.status, 'VERIFIED');
    assert.equal(resMultiVec.cryptographicProof, true);

    const { verifyLicenceByPdf } = require('../src/services/verification/drivingLicense/licencePdfVerification.service');
    const fullDocPdfRes = await verifyLicenceByPdf({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: multiPageVectorPdf,
      declaredMime: 'application/pdf',
      originalName: 'digilocker_dl_multipage.pdf',
      documentKind: 'DRIVING_LICENCE_FRONT',
      consentGiven: true,
    });
    assert.equal(fullDocPdfRes.status, 'VERIFIED');
    assert.equal(fullDocPdfRes.cryptographicProof, true);

    // 2. Complete DL PDF with CMYK FlateDecode QR Image XObject on Page 2
    const qrPng = PNG.sync.read(await QRCode.toBuffer(signedPayload, { type: 'png', width: 220 }));
    const cmykBuf = Buffer.alloc(qrPng.width * qrPng.height * 4);
    for (let i = 0; i < qrPng.width * qrPng.height; i++) {
      const dark = qrPng.data[i * 4] < 128;
      cmykBuf[i * 4] = 0;
      cmykBuf[i * 4 + 1] = 0;
      cmykBuf[i * 4 + 2] = 0;
      cmykBuf[i * 4 + 3] = dark ? 255 : 0;
    }
    const cmykPdf = buildPdfFromStreams(
      [page1Text, 'q 180 0 0 180 200 300 cm /Im1 Do Q'],
      [{
        dict: `/Type /XObject /Subtype /Image /Width ${qrPng.width} /Height ${qrPng.height} /ColorSpace /DeviceCMYK /BitsPerComponent 8 /Filter /FlateDecode`,
        streamBytes: zlib.deflateSync(cmykBuf),
      }]
    );
    const resCmyk = await verifyLicenceByPdf({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: cmykPdf,
      declaredMime: 'application/pdf',
      originalName: 'cmyk_dl.pdf',
      consentGiven: true,
    });
    assert.equal(resCmyk.status, 'VERIFIED');
    assert.equal(resCmyk.cryptographicProof, true);

    // 3. Expired authenticated DL PDF -> ORANGE EXPIRED
    const expiredPdf = buildPdfFromStreams(
      ['BT (Driving Licence) Tj ET'],
      [{
        dict: `/Type /XObject /Subtype /Image /Width ${qrPng.width} /Height ${qrPng.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`,
        streamBytes: await (async () => {
          const sharp = require('sharp');
          return sharp(await QRCode.toBuffer(signDlJwt({ ...validClaims, validNonTransportTill: '2019-01-10' }), { type: 'png', width: 220 })).jpeg({ quality: 92 }).toBuffer();
        })(),
      }]
    );
    const resExpired = await verifyLicenceByPdf({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: expiredPdf,
      declaredMime: 'application/pdf',
      originalName: 'expired_dl.pdf',
      consentGiven: true,
    });
    assert.equal(resExpired.status, 'EXPIRED');

    // 4. Tampered JWS QR PDF -> RED REJECTED
    const parts = signedPayload.split('.');
    const tamperedToken = `${parts[0]}.${Buffer.from(JSON.stringify({ ...validClaims, holderName: 'Tampered Person' })).toString('base64url')}.${parts[2]}`;
    const tamperedPng = PNG.sync.read(await QRCode.toBuffer(tamperedToken, { type: 'png', width: 220 }));
    const tamperedRawRgb = Buffer.alloc(tamperedPng.width * tamperedPng.height * 3);
    for (let i = 0; i < tamperedPng.width * tamperedPng.height; i++) {
      tamperedRawRgb[i * 3] = tamperedPng.data[i * 4];
      tamperedRawRgb[i * 3 + 1] = tamperedPng.data[i * 4 + 1];
      tamperedRawRgb[i * 3 + 2] = tamperedPng.data[i * 4 + 2];
    }
    const tamperedPdf = buildPdfFromStreams(
      [page1Text],
      [{
        dict: `/Type /XObject /Subtype /Image /Width ${tamperedPng.width} /Height ${tamperedPng.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
        streamBytes: zlib.deflateSync(tamperedRawRgb),
      }]
    );
    const resTampered = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: tamperedPdf,
      declaredMime: 'application/pdf',
      originalName: 'tampered_dl.pdf',
      documentSlot: 'DRIVING_LICENCE_FRONT',
      consentGiven: true,
    });
    assert.equal(resTampered.universalDecision, 'INVALID');
    assert.equal(resTampered.status, 'REJECTED');

    // 5. Unsupported QR-only PDF (e.g. random coupon/text QR inside PDF) -> GREY UNSUPPORTED (never fake VERIFIED)
    const unsupPng = PNG.sync.read(await QRCode.toBuffer('RYVON_RANDOM_TEXT_NOT_A_GOV_CREDENTIAL', { type: 'png', width: 200 }));
    const unsupGray = Buffer.alloc(unsupPng.width * unsupPng.height);
    for (let i = 0; i < unsupGray.length; i++) unsupGray[i] = unsupPng.data[i * 4];
    const unsupPdf = buildPdfFromStreams(
      ['BT (QR Document) Tj ET'],
      [{
        dict: `/Type /XObject /Subtype /Image /Width ${unsupPng.width} /Height ${unsupPng.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
        streamBytes: zlib.deflateSync(unsupGray),
      }]
    );
    const resUnsup = await verifyUniversalQr({
      user: { id: '33333333-3333-4333-8333-333333333333', name: 'Vihan Kumar' },
      rawBuffer: unsupPdf,
      declaredMime: 'application/pdf',
      originalName: 'unsupported_qr.pdf',
      documentSlot: 'DRIVING_LICENCE_FRONT',
      consentGiven: true,
    });
    assert.equal(resUnsup.universalDecision, 'UNSUPPORTED');
    assert.equal(resUnsup.status, 'UNSUPPORTED');

    // 6. Live HTTP POST /api/verification/qr with complete multi-page PDF returning all 12 structured fields
    const u = createAuthSession();
    const httpPdfRes = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .attach('file', multiPageVectorPdf, { filename: 'digilocker_dl_multipage.pdf', contentType: 'application/pdf' })
      .field('documentSlot', 'DRIVING_LICENCE_FRONT')
      .field('consentGiven', 'true');
    assert.equal(httpPdfRes.status, 200);
    assert.equal(httpPdfRes.body.success, true);
    assert.equal(httpPdfRes.body.status, 'VERIFIED');
    assert.equal(httpPdfRes.body.documentType, 'DRIVING_LICENCE');
    assert.equal(httpPdfRes.body.issuerAuthenticated, true);
    assert.equal(httpPdfRes.body.outcome.verificationStatus, 'VERIFIED');
    assert.equal(httpPdfRes.body.outcome.qrDetected, true);
    assert.equal(httpPdfRes.body.outcome.qrDecoded, true);
    assert.equal(httpPdfRes.body.outcome.signatureValid, true);
    assert.equal(httpPdfRes.body.outcome.licenceStatus, 'ACTIVE');
    assert.equal(httpPdfRes.body.outcome.holderName, 'Vihan Kumar');
    assert.ok(httpPdfRes.body.outcome.verificationTimestamp);

    // 7. Synthetic 3-finder QR whose payload modules are obliterated -> returns UNREADABLE (never INVALID!)
    const sharp = require('sharp');
    const obliteratedQrBuf = await sharp(
      await QRCode.toBuffer(signedPayload, { type: 'png', width: 240, errorCorrectionLevel: 'L' })
    )
      .composite([
        {
          input: await sharp({
            create: { width: 120, height: 120, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
          }).png().toBuffer(),
          top: 60,
          left: 60,
        },
      ])
      .png()
      .toBuffer();
    const unreadableRes = await request(app)
      .post('/api/verification/qr')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .attach('file', obliteratedQrBuf, { filename: 'damaged_qr.png', contentType: 'image/png' })
      .field('documentSlot', 'DRIVING_LICENCE_FRONT')
      .field('consentGiven', 'true');
    assert.equal(unreadableRes.status, 200);
    assert.equal(unreadableRes.body.success, false);
    assert.equal(unreadableRes.body.status, 'UNREADABLE');
    assert.equal(unreadableRes.body.qrDetected, true);
    assert.equal(unreadableRes.body.qrDecoded, false);
    assert.equal(unreadableRes.body.outcome.reasonCode, 'QR_UNREADABLE');
  } finally {
    config.dlQrPublicKeyPem = prevDlKey;
  }
});
