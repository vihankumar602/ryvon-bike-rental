// Multi-Layer Automated Government Document Inspection & Authentication Tests (Layers 1 -> 4).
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
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const request = require('supertest');

const config = require('../src/config');
config.localVaultDir = path.resolve(__dirname, '../.tmp_inspection_test_vault');
const prisma = require('../src/db');
const app = require('../src/app');
const { sha256 } = require('../src/utils/logger');
const { inspectUploadedGovernmentDocument } = require('../src/services/verification/inspection/documentAuthenticity.service');
const {
  verifyVerhoeffChecksum,
  computeMrzCheckDigit,
  shutdownOcrEngine,
} = require('../src/services/verification/inspection/ocrEngine.service');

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

function makeTextPdf(lines, extraDict = '') {
  const escaped = lines.map((l) => l.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'));
  const stream = `BT /F1 12 Tf 72 720 Td ${escaped.map((l, i) => `${i > 0 ? '0 -18 Td ' : ''}(${l}) Tj`).join(' ')} ET`;
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<<${extraDict}>>endobj\n2 0 obj<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\ntrailer<<>>\n%%EOF`,
    'latin1'
  );
}

function makePatternPng(width, height, bgRgb, stripeRgb = null, injectTextChunk = null) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const useStripe = stripeRgb && ((x + y) % 19 === 0 || (y > 40 && y < 60 && x > 30 && x < width - 30));
      const c = useStripe ? stripeRgb : bgRgb;
      const shade = stripeRgb ? ((x * 3 + y * 5) % 45) : 0;
      png.data[idx] = Math.max(0, Math.min(255, c[0] - shade));
      png.data[idx + 1] = Math.max(0, Math.min(255, c[1] - (shade >> 1)));
      png.data[idx + 2] = Math.max(0, Math.min(255, c[2] - ((shade * 2) % 40)));
      png.data[idx + 3] = 255;
    }
  }
  const raw = PNG.sync.write(png);
  if (!injectTextChunk) return raw;

  // Insert PNG tEXt chunk with valid CRC-32 before IEND to test tampering metadata inspection
  const keyword = Buffer.from(injectTextChunk.key, 'latin1');
  const val = Buffer.from(injectTextChunk.val, 'latin1');
  const data = Buffer.concat([keyword, Buffer.from([0]), val]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from('tEXt', 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  let crc = 0xffffffff;
  for (let i = 0; i < crcInput.length; i++) {
    crc ^= crcInput[i];
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  const iendPos = raw.lastIndexOf(Buffer.from('IEND')) - 4;
  return Buffer.concat([raw.subarray(0, iendPos), lenBuf, typeBuf, data, crcBuf, raw.subarray(iendPos)]);
}

function makeVerhoeffValid12(prefix11 = '23456789012') {
  for (let d = 0; d <= 9; d++) {
    const cand = `${prefix11}${d}`;
    if (verifyVerhoeffChecksum(cand)) return cand;
  }
  throw new Error('Failed to generate Verhoeff number');
}

function makeValidMrzLines({ passportNo = 'L898902C', country = 'IND', surname = 'KUMAR', given = 'VIHAN', dob = '950515', exp = '301231' }) {
  const line1 = `P<${country}${surname}<<${given}`.padEnd(44, '<').slice(0, 44);
  const pField = passportNo.padEnd(9, '<').slice(0, 9);
  const pCd = computeMrzCheckDigit(pField);
  const dobCd = computeMrzCheckDigit(dob);
  const expCd = computeMrzCheckDigit(exp);
  const opt = '<<<<<<<<<<<<<<<';
  const line2 = `${pField}${pCd}${country}${dob}${dobCd}M${exp}${expCd}${opt}`.padEnd(44, '<').slice(0, 44);
  return [line1, line2];
}

function resetState() {
  for (const v of Object.values(state)) {
    if (v instanceof Map) v.clear();
    else if (Array.isArray(v)) v.length = 0;
  }
  state.users.set('11111111-1111-4111-8111-111111111111', {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Vihan Kumar',
    email: 'vihan@ryvon.test',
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
  prisma.$transaction = async (fn) => fn(prisma);
  prisma.riderVerification.findMany = async ({ where }) =>
    [...state.verifications.values()].filter((v) => !where.userId || v.userId === where.userId);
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
  prisma.riderVerification.findUnique = async ({ where }) => {
    if (where.userId_kind) return state.verifications.get(`${where.userId_kind.userId}:${where.userId_kind.kind}`) || null;
    return null;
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
  prisma.verificationTransaction.findMany = async ({ where }) =>
    [...state.transactions.values()].filter((t) => t.userId === where.userId);
  prisma.digilockerSession.findFirst = async () => null;
}

function issueCookieAuth(userId) {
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
  return {
    cookieHeader: `ryvon_sid=${rawSid}; ryvon_csrf=${csrfSecret}`,
    csrfSecret,
  };
}

test.beforeEach(() => {
  resetState();
  attachStubs();
});

test.after(async () => {
  await shutdownOcrEngine();
  if (fs.existsSync(config.localVaultDir)) {
    fs.rmSync(config.localVaultDir, { recursive: true, force: true });
  }
});

test('Layer 1: Rejects corrupted, blank, low-res, malicious PDF (/JavaScript), and encrypted PDF', async () => {
  const u = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  // 1. Corrupted PNG bytes
  const corruptPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff]);
  const r1 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'bad.png', mimeType: 'image/png', base64Data: corruptPng.toString('base64') });
  assert.equal(r1.status, 400);
  assert.equal(r1.body.error.code, 'CORRUPTED_DOCUMENT');

  // 2. Low-resolution PNG (< 220x140)
  const tinyPng = makePatternPng(100, 80, [240, 240, 240], [20, 40, 80]);
  const r2 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'tiny.png', mimeType: 'image/png', base64Data: tinyPng.toString('base64') });
  assert.equal(r2.status, 400);
  assert.equal(r2.body.error.code, 'IMAGE_RESOLUTION_TOO_LOW');

  // 3. Blank solid white PNG
  const blankPng = makePatternPng(320, 220, [255, 255, 255], null);
  const r3 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'blank.png', mimeType: 'image/png', base64Data: blankPng.toString('base64') });
  assert.equal(r3.status, 400);
  assert.equal(r3.body.error.code, 'BLANK_OR_UNREADABLE_DOCUMENT');

  // 4. Malicious PDF with /JavaScript
  const evilPdf = makeTextPdf(['DRIVING LICENCE MCWG'], '/JavaScript (app.alert(1))');
  const r4 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'evil.pdf', mimeType: 'application/pdf', base64Data: evilPdf.toString('base64') });
  assert.equal(r4.status, 400);
  assert.equal(r4.body.error.code, 'MALICIOUS_DOCUMENT');

  // 5. Encrypted PDF with /Encrypt
  const encPdf = makeTextPdf(['AADHAAR'], '/Encrypt 5 0 R');
  const r5 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'locked.pdf', mimeType: 'application/pdf', base64Data: encPdf.toString('base64') });
  assert.equal(r5.status, 400);
  assert.equal(r5.body.error.code, 'ENCRYPTED_DOCUMENT_UNSUPPORTED');
});

test('Layer 2: Rejects VS Code/IDE dark screenshots, unrelated documents, and wrong document-slot mismatches', async () => {
  const u = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  // 1. Dark VS Code screenshot PNG (multi-color syntax pixels on #1e1e22 dark editor canvas -> rejected by Layer 2 dark-UI classifier!)
  const darkIdePng = (() => {
    const png = new PNG({ width: 420, height: 260 });
    const syntaxColors = [
      [86, 156, 214],
      [206, 145, 120],
      [197, 134, 192],
      [78, 201, 176],
      [220, 220, 170],
      [106, 153, 85],
    ];
    for (let y = 0; y < 260; y++) {
      for (let x = 0; x < 420; x++) {
        const idx = (y * 420 + x) * 4;
        const isCodeToken = y % 14 >= 4 && y % 14 <= 9 && x > 45 && x < 340 && ((x + y) % 7 < 3);
        const c = isCodeToken ? syntaxColors[(y + x) % syntaxColors.length] : [26, 28, 34];
        png.data[idx] = c[0];
        png.data[idx + 1] = c[1];
        png.data[idx + 2] = c[2];
        png.data[idx + 3] = 255;
      }
    }
    return PNG.sync.write(png);
  })();
  const rIde = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'Screenshot_2026-11-26_123342.png',
      mimeType: 'image/png',
      base64Data: darkIdePng.toString('base64'),
    });
  assert.equal(rIde.status, 400);
  assert.ok(['SCREENSHOT_REJECTED', 'UNREADABLE_OR_BLANK_DOCUMENT', 'CODE_OR_APP_SCREENSHOT'].includes(rIde.body.error.code));

  // 2. Code text PDF (even if the code itself mentions Aadhaar/UIDAI/Driving Licence!) uploaded as Aadhaar/DL -> MUST reject
  const codePdf = makeTextPdf([
    "import React, { useState } from 'react';",
    'const [count, setCount] = useState(0); // Driving Licence MCWG LMV Aadhaar UIDAI',
    'export default function RiderVerificationPanel() { return handleFileSelected(documentKind); }',
  ]);
  const rCodePdf = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'Screenshot_code.pdf', mimeType: 'application/pdf', base64Data: codePdf.toString('base64') });
  assert.equal(rCodePdf.status, 400);
  assert.equal(rCodePdf.body.error.code, 'CODE_OR_APP_SCREENSHOT');
  assert.equal(rCodePdf.body.error.details.workflowState, 'DOCUMENT_TYPE_MISMATCH');

  // 2b. Adversarial VS Code PNG (light-mode simulation via ocrOverrideFn) containing KYC keywords + code identifiers -> MUST reject
  const lightCanvasPng = makePatternPng(420, 260, [250, 250, 250], [60, 60, 65]);
  const vsCodeLightCheck = await inspectUploadedGovernmentDocument({
    rawBuffer: lightCanvasPng,
    declaredMime: 'image/png',
    originalName: 'Screenshot_2026-11-26_123342.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: "RiderVerificationPanel.jsx Visual Studio Code\nimport api from '../../utils/api';\nconst documentKind = 'DRIVING_LICENCE_FRONT'; // Indian Union Driving Licence MCWG LMV DL0120180012345",
      confidence: 88,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(vsCodeLightCheck.accepted, false);
  assert.equal(vsCodeLightCheck.workflowState, 'DOCUMENT_TYPE_MISMATCH');
  assert.equal(vsCodeLightCheck.reasonCode, 'CODE_OR_APP_SCREENSHOT');

  // 2c. Website screenshot containing RYVON webpage UI chrome + URL bar -> MUST reject
  const webScreenshotCheck = await inspectUploadedGovernmentDocument({
    rawBuffer: lightCanvasPng,
    declaredMime: 'image/png',
    originalName: 'Screenshot_website.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'http://localhost:5173/profile\nUpload Required Documents\nDriving Licence Aadhaar Card\nDrag & drop your Aadhaar Card here Choose File',
      confidence: 90,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(webScreenshotCheck.accepted, false);
  assert.equal(webScreenshotCheck.workflowState, 'DOCUMENT_TYPE_MISMATCH');

  // 3. Random store receipt uploaded as Passport -> UNRECOGNIZED_DOCUMENT
  const receiptPdf = makeTextPdf(['STARBUCKS COFFEE HOUSE', 'Order #9921 Latte Grande Rs 340', 'Thank you for visiting!']);
  const rReceipt = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'PASSPORT', originalName: 'receipt.pdf', mimeType: 'application/pdf', base64Data: receiptPdf.toString('base64') });
  assert.equal(rReceipt.status, 400);
  assert.equal(rReceipt.body.error.code, 'UNRECOGNIZED_DOCUMENT');

  // 4. Driving Licence uploaded into AADHAAR_CARD slot -> DOCUMENT_TYPE_MISMATCH
  const dlPdf = makeTextPdf([
    'INDIAN UNION DRIVING LICENCE',
    'Transport Department MCWG LMV',
    'DL0120180012345 Valid Till 31/12/2035',
  ]);
  const rMismatch1 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'my-doc.pdf', mimeType: 'application/pdf', base64Data: dlPdf.toString('base64') });
  assert.equal(rMismatch1.status, 400);
  assert.equal(rMismatch1.body.error.code, 'DOCUMENT_TYPE_MISMATCH');

  // 5. Aadhaar uploaded into DRIVING_LICENCE_FRONT slot -> DOCUMENT_TYPE_MISMATCH
  const aadhaarPdf = makeTextPdf([
    'GOVERNMENT OF INDIA',
    'UNIQUE IDENTIFICATION AUTHORITY OF INDIA',
    'AADHAAR Card XXXX XXXX 9012 DOB 15/05/1995 MALE',
  ]);
  const rMismatch2 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'aadhaar.pdf', mimeType: 'application/pdf', base64Data: aadhaarPdf.toString('base64') });
  assert.equal(rMismatch2.status, 400);
  assert.equal(rMismatch2.body.error.code, 'DOCUMENT_TYPE_MISMATCH');
});

test('Layer 3 & 4: Verhoeff masking on Aadhaar, ICAO MRZ check-digit & tampering, expiry rejection & Foreign DL acceptance', async () => {
  const u = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const valid12 = makeVerhoeffValid12('23456789012');

  // 1. Valid Aadhaar with 12-digit UID -> passes, masks UID completely, NEVER VERIFIED automatically
  const aadhaarPdf = makeTextPdf([
    'GOVERNMENT OF INDIA',
    'Unique Identification Authority of India',
    'Aadhaar',
    'Vihan Kumar',
    'DOB: 15/05/1995 MALE',
    `${valid12.slice(0, 4)} ${valid12.slice(4, 8)} ${valid12.slice(8, 12)}`,
  ]);
  const aOk = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'aadhaar.pdf', mimeType: 'application/pdf', base64Data: aadhaarPdf.toString('base64') });
  assert.equal(aOk.status, 201);
  assert.equal(aOk.body.data.verificationStatus, 'DOCUMENT_UPLOADED');
  assert.equal(aOk.body.data.workflowState, 'DOCUMENT_RECOGNIZED');
  assert.equal(aOk.body.data.extractedIdentityMasked.ocrIsNotProofOfAuthenticity, true);
  assert.equal(aOk.body.data.extractedIdentityMasked.detectedType, 'AADHAAR');
  assert.equal(aOk.body.data.extractedIdentityMasked.verhoeffValid, true);
  assert.equal(aOk.body.data.extractedIdentityMasked.maskedReference, `XXXX-XXXX-${valid12.slice(-4)}`);
  assert.equal(JSON.stringify(aOk.body).includes(valid12), false, 'Raw 12-digit Aadhaar must NEVER appear in response');

  // 2. Invalid Verhoeff checksum on Aadhaar -> rejected (INVALID_AADHAAR_CHECKSUM)
  const wrongLast = String((Number(valid12.slice(-1)) + 1) % 10);
  const bad12 = `${valid12.slice(0, 11)}${wrongLast}`;
  const badAadhaarPdf = makeTextPdf([
    'GOVERNMENT OF INDIA',
    'Unique Identification Authority of India AADHAAR',
    `${bad12.slice(0, 4)} ${bad12.slice(4, 8)} ${bad12.slice(8, 12)}`,
  ]);
  const aBad = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'bad-aadhaar.pdf', mimeType: 'application/pdf', base64Data: badAadhaarPdf.toString('base64') });
  assert.equal(aBad.status, 400);
  assert.equal(aBad.body.error.code, 'INVALID_AADHAAR_CHECKSUM');

  // 3. Expired Indian Driving Licence -> rejected (LICENCE_EXPIRED)
  const expiredDlPdf = makeTextPdf([
    'INDIAN UNION DRIVING LICENCE',
    'Transport Department MCWG',
    'KA0320150009999 Valid Till 01/01/2020',
  ]);
  const dExp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'dl-old.pdf', mimeType: 'application/pdf', base64Data: expiredDlPdf.toString('base64') });
  assert.equal(dExp.status, 400);
  assert.equal(dExp.body.error.code, 'LICENCE_EXPIRED');

  // 4. Valid Indian Driving Licence -> DOCUMENT_UPLOADED + extracts MCWG class + masked ref
  const validDlPdf = makeTextPdf([
    'INDIAN UNION DRIVING LICENCE',
    'Transport Department RTO MCWG LMV',
    'Name: Vihan Kumar',
    'DL0120190054321 Valid Till 15/08/2034',
  ]);
  const dOk = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'dl.pdf', mimeType: 'application/pdf', base64Data: validDlPdf.toString('base64') });
  assert.equal(dOk.status, 201);
  assert.equal(dOk.body.data.verificationStatus, 'DOCUMENT_UPLOADED');
  assert.equal(dOk.body.data.extractedIdentityMasked.maskedReference, '***********4321');
  assert.ok(dOk.body.data.extractedIdentityMasked.vehicleClasses.includes('MCWG'));

  // 5. Valid Passport with authentic ICAO 9303 MRZ -> accepted + mrzValid: true
  const [m1, m2] = makeValidMrzLines({ passportNo: 'Z4455661', country: 'USA', surname: 'SMITH', given: 'ALEX', dob: '940210', exp: '320520' });
  const validPpPdf = makeTextPdf(['PASSPORT UNITED STATES OF AMERICA', m1, m2]);
  const pOk = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'PASSPORT', originalName: 'passport.pdf', mimeType: 'application/pdf', base64Data: validPpPdf.toString('base64') });
  assert.equal(pOk.status, 201);
  assert.equal(pOk.body.data.extractedIdentityMasked.mrzValid, true);
  assert.equal(pOk.body.data.extractedIdentityMasked.mrzIsNotProofOfAuthenticity, true);
  assert.equal(pOk.body.data.extractedIdentityMasked.nationality, 'USA');

  // 6. Altered Passport with tampered MRZ check digit -> rejected (INVALID_MRZ_CHECKSUM)
  const alteredM2 = `${m2.slice(0, 9)}${(Number(m2[9]) + 1) % 10}${m2.slice(10)}`;
  const forgedPpPdf = makeTextPdf(['PASSPORT REPUBLIC OF INDIA', m1, alteredM2]);
  const pBad = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'PASSPORT', originalName: 'forged-pp.pdf', mimeType: 'application/pdf', base64Data: forgedPpPdf.toString('base64') });
  assert.equal(pBad.status, 400);
  assert.equal(pBad.body.error.code, 'INVALID_MRZ_CHECKSUM');

  // 7. Expired Passport MRZ -> rejected (PASSPORT_EXPIRED)
  const [em1, em2] = makeValidMrzLines({ passportNo: 'K1122334', country: 'GBR', dob: '920101', exp: '200101' });
  const expPpPdf = makeTextPdf(['PASSPORT UNITED KINGDOM', em1, em2]);
  const pExp = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'PASSPORT', originalName: 'old-pp.pdf', mimeType: 'application/pdf', base64Data: expPpPdf.toString('base64') });
  assert.equal(pExp.status, 400);
  assert.equal(pExp.body.error.code, 'PASSPORT_EXPIRED');

  // 8. Foreign Driving Licence / IDP accepted under FOREIGN_DRIVING_LICENCE
  const foreignDlPdf = makeTextPdf([
    'INTERNATIONAL DRIVING PERMIT',
    'Driver License Class M Motorcycle DMV',
    'No: USCA99887766 Valid Till 30/11/2031',
  ]);
  const fDl = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'FOREIGN_DRIVING_LICENCE', originalName: 'foreign-dl.pdf', mimeType: 'application/pdf', base64Data: foreignDlPdf.toString('base64') });
  assert.equal(fDl.status, 201);
  assert.equal(fDl.body.data.verificationStatus, 'DOCUMENT_UPLOADED');

  // 9. Adobe Photoshop editing trace in PNG raises tampering warning for manual review
  const photoshopPng = makePatternPng(360, 220, [245, 245, 245], [30, 60, 120], { key: 'Software', val: 'Adobe Photoshop 25.0' });
  const tamperCheck = await inspectUploadedGovernmentDocument({
    rawBuffer: photoshopPng,
    declaredMime: 'image/png',
    originalName: 'dl-scan.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'INDIAN UNION DRIVING LICENCE Transport Department MCWG DL0120190054321 Name: Another Person Valid Till 15/08/2034',
      confidence: 92,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(tamperCheck.accepted, true);
  assert.equal(tamperCheck.extractedIdentityMasked.editingSoftwareDetected, true);
  assert.equal(tamperCheck.extractedIdentityMasked.nameMatch, false);
  assert.ok(tamperCheck.extractedIdentityMasked.warnings.length >= 2);
});

test('Security: Blocks legacy uninspected screenshots from Submit & prevents frontend from forcing VERIFIED status', async () => {
  const u = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const dlId = crypto.randomUUID();
  const idId = crypto.randomUUID();

  // Seed legacy pre-inspection screenshot rows (extractedIdentityMasked: null, status: DOCUMENT_UPLOADED)
  state.documents.set(dlId, {
    id: dlId,
    userId: '11111111-1111-4111-8111-111111111111',
    verificationId: null,
    documentKind: 'DRIVING_LICENCE_FRONT',
    storageKey: 'kyc/legacy-vscode-dl.png',
    originalName: 'Screenshot_2026-11-26_123342.png',
    mimeType: 'image/png',
    sizeBytes: 227000,
    sha256: 'abc',
    malwareScanStatus: 'CLEAN',
    metadataStripped: true,
    verificationStatus: 'DOCUMENT_UPLOADED',
    extractedIdentityMasked: null,
    retentionUntil: new Date(Date.now() + 86400000),
    deletedAt: null,
    createdAt: new Date(),
  });
  state.documents.set(idId, {
    id: idId,
    userId: '11111111-1111-4111-8111-111111111111',
    verificationId: null,
    documentKind: 'AADHAAR_CARD',
    storageKey: 'kyc/legacy-vscode-id.png',
    originalName: 'Screenshot_2026-11-25_141752.png',
    mimeType: 'image/png',
    sizeBytes: 279000,
    sha256: 'def',
    malwareScanStatus: 'CLEAN',
    metadataStripped: true,
    verificationStatus: 'DOCUMENT_UPLOADED',
    extractedIdentityMasked: null,
    retentionUntil: new Date(Date.now() + 86400000),
    deletedAt: null,
    createdAt: new Date(),
  });

  // 1. GET /api/verification/me reconciles legacy uninspected uploads and flags them REJECTED / DOCUMENT_TYPE_MISMATCH
  const meRes = await request(app).get('/api/verification/me').set('Cookie', u.cookieHeader);
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.data.documents.every((d) => d.verificationStatus === 'REJECTED'), true);
  assert.equal(meRes.body.data.documents.every((d) => d.extractedIdentityMasked?.workflowState === 'DOCUMENT_TYPE_MISMATCH'), true);
  assert.equal(meRes.body.data.documents.some((d) => 'storageKey' in d), false);

  // 2. POST /api/verification/submit refuses submission when flagged/rejected documents are present, even if frontend injects status:'VERIFIED'
  const forgedSubmit = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentIds: [dlId, idId],
      status: 'VERIFIED',
      verificationStatus: 'VERIFIED',
      verified: true,
      consentGiven: true,
    });
  assert.equal(forgedSubmit.status, 400);

  // 3. Genuine synthetic uploads ignore injected status:'VERIFIED' and never mark VERIFIED without trusted issuer verification
  resetState();
  const uFresh = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const dlPdf = makeTextPdf(['INDIAN UNION DRIVING LICENCE', 'Transport Department MCWG', 'DL0120190054321 Valid Till 15/08/2034']);
  const aadhaarPdf = makeTextPdf(['GOVERNMENT OF INDIA', 'Unique Identification Authority of India AADHAAR', 'XXXX XXXX 4321 DOB 15/05/1995']);

  const up1 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', uFresh.cookieHeader)
    .set('X-CSRF-Token', uFresh.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      originalName: 'dl.pdf',
      mimeType: 'application/pdf',
      base64Data: dlPdf.toString('base64'),
      verificationStatus: 'VERIFIED',
      status: 'VERIFIED',
      verified: true,
    });
  assert.equal(up1.status, 201);
  assert.equal(up1.body.data.verificationStatus, 'DOCUMENT_UPLOADED');
  assert.equal(up1.body.data.workflowState, 'DOCUMENT_RECOGNIZED');

  const up2 = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', uFresh.cookieHeader)
    .set('X-CSRF-Token', uFresh.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'aadhaar.pdf', mimeType: 'application/pdf', base64Data: aadhaarPdf.toString('base64') });
  assert.equal(up2.status, 201);

  const subRes = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', uFresh.cookieHeader)
    .set('X-CSRF-Token', uFresh.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentType: 'DRIVING_LICENCE',
      documentIds: [up1.body.data.id, up2.body.data.id],
      status: 'VERIFIED',
      verificationStatus: 'VERIFIED',
      verified: true,
      consentGiven: true,
    });
  assert.equal(subRes.status, 400);
  assert.equal(subRes.body.error.code, 'VERIFICATION_INCOMPLETE');
});

test('Infrastructure failures: unauthorized upload (401), storage unavailable (503), DB unavailable/schema mismatch (503), OCR unavailable (503)', async () => {
  const dlPdf = makeTextPdf(['INDIAN UNION DRIVING LICENCE', 'Transport Department MCWG', 'DL0120190054321 Valid Till 15/08/2034']);

  // 1. Unauthorized upload -> 401
  const unauthRes = await request(app)
    .post('/api/verification/documents')
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'dl.pdf', mimeType: 'application/pdf', base64Data: dlPdf.toString('base64') });
  assert.equal(unauthRes.status, 401);

  const u = issueCookieAuth('11111111-1111-4111-8111-111111111111');

  // 2. Storage unconfigured -> 503 STORAGE_NOT_CONFIGURED (never generic 500 or false auth failure)
  const origStorage = config.storageProvider;
  config.storageProvider = 'unconfigured';
  try {
    const noStore = await request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'dl.pdf', mimeType: 'application/pdf', base64Data: dlPdf.toString('base64') });
    assert.equal(noStore.status, 503);
    assert.equal(noStore.body.error.code, 'STORAGE_NOT_CONFIGURED');
  } finally {
    config.storageProvider = origStorage;
  }

  // 3. Database schema mismatch P2022 -> 503 DATABASE_SCHEMA_OUT_OF_SYNC (not opaque 500 "Something went wrong")
  const origFindDocs = prisma.verificationDocument.findMany;
  prisma.verificationDocument.findMany = async () => {
    const e = new Error('The column verification_documents.verificationStatus does not exist');
    e.code = 'P2022';
    throw e;
  };
  try {
    const schemaErr = await request(app).get('/api/verification/me').set('Cookie', u.cookieHeader);
    assert.equal(schemaErr.status, 503);
    assert.equal(schemaErr.body.error.code, 'DATABASE_SCHEMA_OUT_OF_SYNC');
  } finally {
    prisma.verificationDocument.findMany = origFindDocs;
  }

  // 4. OCR unavailable (ocrOverrideFn throws on image without PDF text) -> 503 PROVIDER_UNAVAILABLE / OCR_UNAVAILABLE
  const pngBuf = makePatternPng(360, 220, [245, 245, 245], [30, 60, 120]);
  const ocrDown = await inspectUploadedGovernmentDocument({
    rawBuffer: pngBuf,
    declaredMime: 'image/png',
    originalName: 'dl.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u1', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => {
      throw new Error('OCR worker crashed');
    },
  });
  assert.equal(ocrDown.accepted, false);
  assert.equal(ocrDown.httpStatus, 503);
  assert.equal(ocrDown.reasonCode, 'OCR_UNAVAILABLE');

  // 5. Part 7 Rule 8: Previously VERIFIED document/verification whose expiresAt is in the past automatically downgrades to EXPIRED
  const expId = crypto.randomUUID();
  state.verifications.set('11111111-1111-4111-8111-111111111111:DRIVING_LICENCE', {
    id: expId,
    userId: '11111111-1111-4111-8111-111111111111',
    kind: 'DRIVING_LICENCE',
    status: 'VERIFIED',
    expiresAt: new Date('2020-01-01T00:00:00Z'),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const meExp = await request(app).get('/api/verification/me').set('Cookie', u.cookieHeader);
  assert.equal(meExp.status, 200);
  const dlRow = meExp.body.data.verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  assert.equal(dlRow.status, 'EXPIRED');
  assert.equal(dlRow.reasonCode, 'DOCUMENT_EXPIRED');

  // 6. Encryption at rest: local vault writes AES-256-GCM RYVON_ENC_V1 ciphertext, and /access decrypts cleanly
  const encUpload = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'enc-dl.pdf', mimeType: 'application/pdf', base64Data: dlPdf.toString('base64') });
  assert.equal(encUpload.status, 201);
  const storedDoc = state.documents.get(encUpload.body.data.id);
  const diskBytes = fs.readFileSync(require('path').resolve(config.localVaultDir, storedDoc.storageKey));
  assert.equal(diskBytes.subarray(0, 13).toString('utf8'), 'RYVON_ENC_V1:');
  assert.equal(diskBytes.includes(Buffer.from('INDIAN UNION DRIVING LICENCE')), false, 'Plaintext must NOT appear encrypted at rest');

  const accessRes = await request(app)
    .get(`/api/verification/documents/${encUpload.body.data.id}/access`)
    .set('Cookie', u.cookieHeader);
  assert.equal(accessRes.status, 200);
  assert.equal(accessRes.headers['cache-control'], 'no-store, private');
  assert.equal(Buffer.from(accessRes.body).subarray(0, 5).toString('ascii'), '%PDF-');
});

test('False-rejection elimination & global recognition: EXIF/90deg rotations, dark-desk photos, international passports, blank rejection', async () => {
  const { rotateRgbaBuffer, extractJpegExifOrientation } = require('../src/services/verification/inspection/fileIntegrity.service');
  const { computeMrzCheckDigit } = require('../src/services/verification/inspection/ocrEngine.service');
  const { authenticatePassport } = require('../src/services/verification/passport/passport.service');
  const jpeg = require('jpeg-js');

  function makeSyntheticJpegWithExif(width, height, bgColor, orientationTag) {
    const raw = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const isInk = (x % 24 < 6 && y % 20 < 4) || (x > 20 && x < 90 && y > 30 && y < 120);
        const col = isInk ? [28, 44, 82] : bgColor;
        raw[i * 4] = col[0];
        raw[i * 4 + 1] = col[1];
        raw[i * 4 + 2] = col[2];
        raw[i * 4 + 3] = 255;
      }
    }
    const baseJpg = jpeg.encode({ width, height, data: raw }, 85).data;
    // Inject minimal TIFF/EXIF APP1 header right after SOI (FF D8) with Orientation tag (0x0112)
    const app1 = Buffer.from([
      0xff, 0xe1, 0x00, 0x1e, // APP1 length = 30
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // Big-endian TIFF, IFD0 @ 8
      0x00, 0x01, // 1 directory entry
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientationTag, 0x00, 0x00, // Tag 0x0112 SHORT orientation
    ]);
    return Buffer.concat([baseJpg.subarray(0, 2), app1, baseJpg.subarray(2)]);
  }

  // 1. EXIF Orientation 6 (90deg CW camera photo) parses & corrects automatically to upright dimensions
  const portraitShot = makeSyntheticJpegWithExif(420, 640, [242, 236, 224], 6);
  assert.equal(extractJpegExifOrientation(portraitShot), 6);
  const rotatedRes = await inspectUploadedGovernmentDocument({
    rawBuffer: portraitShot,
    declaredMime: 'image/jpeg',
    originalName: 'rotated-mobile-dl.jpg',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u-rot', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'INDIAN UNION DRIVING LICENCE\nMH12 20210045678\nName: Vihan Kumar\nDOB: 12-04-1996\nValid Till: 15-05-2035\nMCWG LMV',
      confidence: 82,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(rotatedRes.accepted, true);
  assert.equal(rotatedRes.workflowState, 'DOCUMENT_RECOGNIZED');
  assert.equal(rotatedRes.status, 'DOCUMENT_UPLOADED');
  assert.equal(rotatedRes.extractedIdentityMasked.detectedType, 'INDIAN_DRIVING_LICENCE');
  // Swapped dimensions 640x420 confirm 90deg EXIF auto-rotation occurred before pixel/OCR analysis
  assert.equal(rotatedRes.extractedIdentityMasked.dimensions.width, 640);
  assert.equal(rotatedRes.extractedIdentityMasked.dimensions.height, 420);

  // 2. rotateRgbaBuffer helper correctly rotates 90, 180, 270 degrees clockwise
  const rot90 = rotateRgbaBuffer({ width: 300, height: 180, data: Buffer.alloc(300 * 180 * 4) }, 90);
  assert.equal(rot90.width, 180);
  assert.equal(rot90.height, 300);

  // 3. Dark-table mobile Aadhaar photo with noisy OCR punctuation (must NOT trigger false code/screenshot rejection!)
  const darkDeskW = 820;
  const darkDeskH = 520;
  const darkRgba = Buffer.alloc(darkDeskW * darkDeskH * 4);
  for (let y = 0; y < darkDeskH; y++) {
    for (let x = 0; x < darkDeskW; x++) {
      const idx = (y * darkDeskW + x) * 4;
      const inCard = x >= 180 && x <= 640 && y >= 110 && y <= 410;
      const inEmblem = x >= 200 && x <= 260 && y >= 125 && y <= 170;
      const inPhoto = x >= 200 && x <= 270 && y >= 195 && y <= 290;
      const inText = x >= 290 && x <= 600 && (y % 28 < 6) && inCard;
      const col = inEmblem
        ? [210, 110, 30]
        : inPhoto
          ? [95, 115, 140]
          : inText
            ? [32, 36, 44]
            : inCard
              ? [238, 240, 244]
              : [18 + (x % 3), 20 + (y % 3), 25];
      darkRgba[idx] = col[0];
      darkRgba[idx + 1] = col[1];
      darkRgba[idx + 2] = col[2];
      darkRgba[idx + 3] = 255;
    }
  }
  const { PNG } = require('pngjs');
  const darkTablePhoto = PNG.sync.write(Object.assign(new PNG({ width: darkDeskW, height: darkDeskH }), { data: darkRgba }));
  const noisyAadhaar = await inspectUploadedGovernmentDocument({
    rawBuffer: darkTablePhoto,
    declaredMime: 'image/png',
    originalName: 'aadhaar_desk_photo.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-dark', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'Government of India\nUnique Identification Authority of India\ngov_india ref\nhttps://uidai.gov.in\nVihan Kumar\nDOB: 12/04/1996\nMALE\nXXXX XXXX 4321\nAadhaar',
      confidence: 74,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(noisyAadhaar.accepted, true, 'Genuine dark-table Aadhaar photo with uidai.gov.in URL and noisy OCR must NOT false-reject');
  assert.equal(noisyAadhaar.workflowState, 'DOCUMENT_RECOGNIZED');
  assert.equal(noisyAadhaar.status, 'DOCUMENT_UPLOADED');
  assert.equal(noisyAadhaar.extractedIdentityMasked.ocrIsNotProofOfAuthenticity, true);

  // 4. Blurry / Blank unreadable image is clearly rejected with readable guidance
  const blankPng = makePatternPng(400, 260, [252, 252, 252], [250, 250, 250]);
  const blankCheck = await inspectUploadedGovernmentDocument({
    rawBuffer: blankPng,
    declaredMime: 'image/png',
    originalName: 'blank_aadhaar.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-blank', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({ text: '', confidence: 0, engine: 'tesseract.js' }),
  });
  assert.equal(blankCheck.accepted, false);
  assert.equal(blankCheck.reasonCode, 'BLANK_OR_UNREADABLE_DOCUMENT');

  // 5. International Passports (USA, GBR, DEU, JPN, IND) across countries with ICAO TD3 MRZ check digits
  const intlCountries = [
    { iso3: 'USA', doc: 'C12345678', name: 'DOE<<JOHN', full: 'John Doe' },
    { iso3: 'GBR', doc: '533120987', name: 'SMITH<<EMMA', full: 'Emma Smith' },
    { iso3: 'DEU', doc: 'C01X00T47', name: 'MUELLER<<LUKAS', full: 'Lukas Mueller' },
    { iso3: 'JPN', doc: 'TK1234567', name: 'TANAKA<<KENJI', full: 'Kenji Tanaka' },
  ];
  for (const pp of intlCountries) {
    const l1 = `P<${pp.iso3}${pp.name}`.padEnd(44, '<');
    const dob = '940815';
    const exp = '320520';
    const docCd = computeMrzCheckDigit(pp.doc);
    const dobCd = computeMrzCheckDigit(dob);
    const expCd = computeMrzCheckDigit(exp);
    const l2 = `${pp.doc}${docCd}${pp.iso3}${dob}${dobCd}M${exp}${expCd}<<<<<<<<<<<<<<00`.slice(0, 44);
    const ppPdf = makeTextPdf(['PASSPORT', pp.full, l1, l2]);

    const ppRes = await inspectUploadedGovernmentDocument({
      rawBuffer: ppPdf,
      declaredMime: 'application/pdf',
      originalName: `${pp.iso3}-passport.pdf`,
      documentKind: 'PASSPORT',
      user: { id: `u-${pp.iso3}`, name: pp.full },
    });
    assert.equal(ppRes.accepted, true, `${pp.iso3} passport should be recognized cleanly`);
    assert.equal(ppRes.workflowState, 'DOCUMENT_RECOGNIZED');
    assert.equal(ppRes.status, 'DOCUMENT_UPLOADED');
    assert.equal(ppRes.extractedIdentityMasked.mrzValid, true);
    assert.equal(ppRes.extractedIdentityMasked.mrzIsNotProofOfAuthenticity, true);
    assert.equal(ppRes.extractedIdentityMasked.nationality, pp.iso3);

    // Confirm passport.provider routes global ICAO-3 nationalities to PENDING_MANUAL_REVIEW when unconfigured (NOT rejected!)
    const provOutcome = await authenticatePassport({
      user: { id: `u-${pp.iso3}`, name: pp.full },
      method: 'PROVIDER',
      passportNumber: pp.doc,
      nationality: pp.iso3,
      dateOfBirth: '1994-08-15',
      expiryDate: '2032-05-20',
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(provOutcome.status, 'PENDING_MANUAL_REVIEW', `${pp.iso3} must never false-reject or auto-verify`);
  }

  // 6. Foreign Driving Licence (expired vs valid month-name date format)
  const expForeignDlPdf = makeTextPdf([
    'INTERNATIONAL DRIVING PERMIT',
    'UK DVLA Driver License',
    'DL No: GBR987654',
    'Name: Vihan Kumar',
    'Expiry: 15 MAY 2021',
    'Class M Motorcycle',
  ]);
  const expForeignRes = await inspectUploadedGovernmentDocument({
    rawBuffer: expForeignDlPdf,
    declaredMime: 'application/pdf',
    originalName: 'uk-dl-expired.pdf',
    documentKind: 'FOREIGN_DRIVING_LICENCE',
    user: { id: 'u-uk-exp', name: 'Vihan Kumar' },
  });
  assert.equal(expForeignRes.accepted, false);
  assert.equal(expForeignRes.reasonCode, 'LICENCE_EXPIRED');
  assert.equal(expForeignRes.status, 'EXPIRED');
});

test('Aadhaar Verification Engine: ToUnicode/TJ/FlateDecode PDFs, CMS PKCS#7 Signatures, Secure QR, Tampering & Slot Mismatches', async () => {
  const zlib = require('zlib');
  const { PNG } = require('pngjs');
  const { verifyPdfDigitalSignature } = require('../src/services/verification/aadhaar/pdfSignature.service');
  const { authenticateAadhaar } = require('../src/services/verification/aadhaar/aadhaar.service');

  // Minimal DER encoder helpers for authentic X.509 certificate + RFC 5652 CMS SignedData inside PDF
  const derLen = (len) => {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    let tmp = len;
    while (tmp > 0) {
      bytes.unshift(tmp & 0xff);
      tmp >>= 8;
    }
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
      while (v > 0) {
        enc.unshift(0x80 | (v & 0x7f));
        v >>= 7;
      }
      out.push(...enc);
    }
    return derWrap(0x06, Buffer.from(out));
  };
  const derBits = (buf) => derWrap(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
  const derUtf8 = (s) => derWrap(0x0c, Buffer.from(s, 'utf8'));
  const derUtc = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    const s = `${String(d.getUTCFullYear()).slice(-2)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
    return derWrap(0x17, Buffer.from(s, 'ascii'));
  };

  function makeTestCaCert(cnName) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const sha256RsaAlg = derSeq(derOid('1.2.840.113549.1.1.11'), derWrap(0x05, Buffer.alloc(0)));
    const dn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cnName))));
    const now = new Date();
    const later = new Date(now.getTime() + 365 * 24 * 3600 * 1000);
    const serial = Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a]);
    const tbs = derSeq(
      derCtx(0, derInt(2)),
      derInt(serial),
      sha256RsaAlg,
      dn,
      derSeq(derUtc(new Date(now.getTime() - 60000)), derUtc(later)),
      dn,
      spkiDer
    );
    const sig = crypto.createSign('RSA-SHA256').update(tbs).sign(privateKey);
    const certDer = derSeq(tbs, sha256RsaAlg, derBits(sig));
    const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
    return { certDer, certPem, privateKey, dn, serial };
  }

  function buildCmsSignedPdf(basePdfBodyText, signer) {
    const textStream = `BT /F1 12 Tf 40 700 Td (${basePdfBodyText.replace(/[()]/g, '')}) Tj ET`;
    const placeholder = '0'.repeat(8192);
    const pre = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${textStream.length} >>\nstream\n${textStream}\nendstream\nendobj\n5 0 obj << /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached `;
    const brPlaceholder = '/ByteRange [0000000000 0000000000 0000000000 0000000000]';
    const mid = ` /Contents <${placeholder}> >>\nendobj\n%%EOF`;

    let raw = pre + brPlaceholder + mid;
    const contentsStart = raw.indexOf('<' + placeholder + '>');
    const len1 = contentsStart;
    const off2 = contentsStart + placeholder.length + 2;
    const len2 = raw.length - off2;
    const realBr = `/ByteRange [${String(0).padStart(10, '0')} ${String(len1).padStart(10, '0')} ${String(off2).padStart(10, '0')} ${String(len2).padStart(10, '0')}]`;
    assert.equal(realBr.length, brPlaceholder.length);
    raw = raw.replace(brPlaceholder, realBr);

    const buf = Buffer.from(raw, 'latin1');
    const toHash = Buffer.concat([buf.subarray(0, len1), buf.subarray(off2, off2 + len2)]);
    const docDigest = crypto.createHash('sha256').update(toHash).digest();

    const signedAttrsBody = Buffer.concat([
      derSeq(derOid('1.2.840.113549.1.9.3'), derSet(derOid('1.2.840.113549.1.7.1'))),
      derSeq(derOid('1.2.840.113549.1.9.4'), derSet(derOctet(docDigest))),
    ]);
    const signedAttrsSet = derWrap(0x31, signedAttrsBody);
    const sigBytes = crypto.createSign('RSA-SHA256').update(signedAttrsSet).sign(signer.privateKey);
    const sha256Alg = derSeq(derOid('2.16.840.1.101.3.4.2.1'), derWrap(0x05, Buffer.alloc(0)));
    const rsaAlg = derSeq(derOid('1.2.840.113549.1.1.1'), derWrap(0x05, Buffer.alloc(0)));

    const signerInfo = derSeq(
      derInt(1),
      derSeq(signer.dn, derInt(signer.serial)),
      sha256Alg,
      derWrap(0xa0, signedAttrsBody),
      rsaAlg,
      derOctet(sigBytes)
    );
    const signedData = derSeq(
      derInt(1),
      derSet(sha256Alg),
      derSeq(derOid('1.2.840.113549.1.7.1')),
      derCtx(0, signer.certDer),
      derSet(signerInfo)
    );
    const contentInfo = derSeq(derOid('1.2.840.113549.1.7.2'), derCtx(0, signedData));
    const cmsHex = contentInfo.toString('hex').toUpperCase();
    assert.ok(cmsHex.length <= placeholder.length);
    const paddedHex = cmsHex.padEnd(placeholder.length, '0');
    Buffer.from(paddedHex, 'latin1').copy(buf, contentsStart + 1);
    return buf;
  }

  // Scenario 1: Original-style e-Aadhaar PDF using ToUnicode CMap (<hex> TJ kerning arrays) + FlateDecode raw RGB Image XObject
  const cmapText = [
    '/CIDInit /ProcSet findresource begin',
    'beginbfchar',
    '<0001> <0047>', '<0002> <006F>', '<0003> <0076>', '<0004> <0065>', '<0005> <0072>', '<0006> <006E>', '<0007> <006D>', '<0008> <0074>',
    '<0009> <0020>', '<000A> <0041>', '<000B> <0061>', '<000C> <0064>', '<000D> <0068>', '<000E> <0055>', '<000F> <0049>',
    'endbfchar',
    'end',
  ].join('\n');
  const compressedCmap = zlib.deflateSync(Buffer.from(cmapText, 'latin1'));
  // Encode "Aadhaar" + literal "Unique Identification Authority of India" with split TJ kerning + FlateDecode RGB XObject
  const eAadhaarStream = zlib.deflateSync(Buffer.from(
    'BT [<000A000B000C000D000B000B0005>] TJ [(Government ) -150 (of India)] TJ (Unique Identification Authority of India) Tj (Name: Vihan Kumar) Tj (DOB: 15-05-1995) Tj (XXXX XXXX 9012) Tj ET',
    'latin1'
  ));
  const rawRgbPixels = Buffer.alloc(200 * 140 * 3, 240);
  for (let p = 0; p < 200 * 60; p++) {
    rawRgbPixels[p * 3] = 20;
    rawRgbPixels[p * 3 + 1] = 55;
    rawRgbPixels[p * 3 + 2] = 120;
  }
  const compressedRgb = zlib.deflateSync(rawRgbPixels);
  const complexPdf = Buffer.concat([
    Buffer.from(`%PDF-1.6\n1 0 obj << /Length ${compressedCmap.length} >>\nstream\n`, 'latin1'),
    compressedCmap,
    Buffer.from(`\nendstream\nendobj\n2 0 obj << /Length ${eAadhaarStream.length} >>\nstream\n`, 'latin1'),
    eAadhaarStream,
    Buffer.from(`\nendstream\nendobj\n3 0 obj << /Type /XObject /Subtype /Image /Width 200 /Height 140 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressedRgb.length} >>\nstream\n`, 'latin1'),
    compressedRgb,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);

  const complexRes = await inspectUploadedGovernmentDocument({
    rawBuffer: complexPdf,
    declaredMime: 'application/pdf',
    originalName: 'eaadhaar_tounicode.pdf',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-eaadhaar', name: 'Vihan Kumar' },
  });
  assert.equal(complexRes.accepted, true, 'Unlocked e-Aadhaar PDF with ToUnicode CMap, TJ kerning & FlateDecode XObject must NOT false-reject');
  assert.equal(complexRes.workflowState, 'DOCUMENT_RECOGNIZED');
  assert.equal(complexRes.status, 'DOCUMENT_UPLOADED');
  assert.equal(complexRes.message, 'Your Aadhaar document was recognized, but official authenticity verification is pending.');

  // Scenario 2: Digitally Signed UIDAI-style e-Aadhaar PDF (PKCS#7 / CMS SignedData)
  const uidaiCa = makeTestCaCert('CN=UIDAI Demo Signing CA');
  const validUid12 = makeVerhoeffValid12('99887766554');
  const signedPdf = buildCmsSignedPdf(
    `Government of India Unique Identification Authority of India Aadhaar Vihan Kumar DOB 15-05-1995 ${validUid12}`,
    uidaiCa
  );

  // 2a. Missing UIDAI CA configuration -> valid signature integrity, fails closed as PENDING_CONFIGURATION (never VERIFIED!)
  const origCaPem = config.uidaiPdfCaPem;
  const origOfflinePem = config.uidaiOfflineCertPem;
  config.uidaiPdfCaPem = '';
  config.uidaiOfflineCertPem = '';
  try {
    const unanchoredSig = verifyPdfDigitalSignature(signedPdf, { trustedCaPems: [] });
    assert.equal(unanchoredSig.present, true);
    assert.equal(unanchoredSig.integrityValid, true);
    assert.equal(unanchoredSig.trustedAnchorValid, false);
    assert.equal(unanchoredSig.status, 'PENDING_CONFIGURATION');

    const unanchoredInspect = await inspectUploadedGovernmentDocument({
      rawBuffer: signedPdf,
      declaredMime: 'application/pdf',
      originalName: 'eaadhaar_signed.pdf',
      documentKind: 'AADHAAR_CARD',
      user: { id: 'u-signed', name: 'Vihan Kumar' },
    });
    assert.equal(unanchoredInspect.accepted, true);
    assert.equal(unanchoredInspect.status, 'DOCUMENT_UPLOADED');
    assert.equal(unanchoredInspect.workflowState, 'PENDING_CONFIGURATION');

    // 2b. With trusted UIDAI CA PEM configured -> authenticates cryptographically to VERIFIED!
    config.uidaiPdfCaPem = uidaiCa.certPem;
    const verifiedSig = verifyPdfDigitalSignature(signedPdf, { trustedCaPems: [uidaiCa.certPem] });
    assert.equal(verifiedSig.present, true);
    assert.equal(verifiedSig.integrityValid, true);
    assert.equal(verifiedSig.trustedAnchorValid, true);
    assert.equal(verifiedSig.status, 'VERIFIED');

    const verifiedInspect = await inspectUploadedGovernmentDocument({
      rawBuffer: signedPdf,
      declaredMime: 'application/pdf',
      originalName: 'eaadhaar_signed.pdf',
      documentKind: 'AADHAAR_CARD',
      user: { id: 'u-signed', name: 'Vihan Kumar' },
    });
    assert.equal(verifiedInspect.accepted, true);
    assert.equal(verifiedInspect.status, 'VERIFIED');
    assert.equal(verifiedInspect.workflowState, 'VERIFIED');
    assert.equal(verifiedInspect.cryptographicProof, true);
    assert.equal(verifiedInspect.message, 'Your Aadhaar document has been successfully authenticated.');

    // Scenario 3: Tampered signed PDF (flip 1 char in Aadhaar text after signing) -> REJECTED!
    const tamperedPdf = Buffer.from(signedPdf);
    const hitIdx = tamperedPdf.indexOf(Buffer.from('Vihan Kumar'));
    assert.ok(hitIdx > 0);
    tamperedPdf[hitIdx] = 'X'.charCodeAt(0);
    const tamperedInspect = await inspectUploadedGovernmentDocument({
      rawBuffer: tamperedPdf,
      declaredMime: 'application/pdf',
      originalName: 'tampered_eaadhaar.pdf',
      documentKind: 'AADHAAR_CARD',
      user: { id: 'u-tampered', name: 'Vihan Kumar' },
    });
    assert.equal(tamperedInspect.accepted, false);
    assert.equal(tamperedInspect.reasonCode, 'INVALID_PDF_SIGNATURE');
    assert.equal(tamperedInspect.status, 'REJECTED');

    // Scenario 4: Forged / Invalid CMS signature bytes inside /Contents <hex> -> REJECTED!
    const forgedSigPdf = Buffer.from(signedPdf);
    const sigPos = forgedSigPdf.indexOf(Buffer.from('/Contents <')) + 20;
    forgedSigPdf[sigPos] = forgedSigPdf[sigPos] === 0x41 ? 0x42 : 0x41;
    const forgedInspect = await inspectUploadedGovernmentDocument({
      rawBuffer: forgedSigPdf,
      declaredMime: 'application/pdf',
      originalName: 'forged_sig.pdf',
      documentKind: 'AADHAAR_CARD',
      user: { id: 'u-forged', name: 'Vihan Kumar' },
    });
    assert.equal(forgedInspect.accepted, false);
    assert.equal(forgedInspect.reasonCode, 'INVALID_PDF_SIGNATURE');

    // Scenario 5: Valid vs Modified Secure QR payload embedded or submitted to Aadhaar service
    config.uidaiOfflineCertPem = uidaiCa.certPem;
    const qrFields = Buffer.from(['V2', '3', 'REF1234', 'Vihan Kumar', '15-05-1995', 'M', '', '', '', '', '', '', '', '', '', '', ''].join('\xff'), 'latin1');
    const qrSig = crypto.createSign('RSA-SHA256').update(qrFields).sign(uidaiCa.privateKey);
    const qrCompressed = zlib.deflateSync(Buffer.concat([qrFields, qrSig]));
    const qrNumeric = BigInt(`0x${qrCompressed.toString('hex')}`).toString(10);

    const qrValidRes = await authenticateAadhaar({
      user: { id: 'u-qr', name: 'Vihan Kumar' },
      method: 'SECURE_QR',
      qrPayload: qrNumeric,
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(qrValidRes.status, 'VERIFIED');

    const modifiedQrNumeric = `${qrNumeric.slice(0, -3)}999`;
    const qrTamperedRes = await authenticateAadhaar({
      user: { id: 'u-qr', name: 'Vihan Kumar' },
      method: 'SECURE_QR',
      qrPayload: modifiedQrNumeric,
      consentGiven: true,
      consentVersion: '2026.1',
    });
    assert.equal(qrTamperedRes.status, 'REJECTED');
  } finally {
    config.uidaiPdfCaPem = origCaPem;
    config.uidaiOfflineCertPem = origOfflinePem;
  }

  // Scenario 6: Exact Slot Mismatch & Random PDF Messages in AADHAAR_CARD slot
  const dlPdf = makeTextPdf(['INDIAN UNION DRIVING LICENCE', 'MH12 20201234567', 'Valid Till: 15-05-2035']);
  const dlInAadhaar = await inspectUploadedGovernmentDocument({
    rawBuffer: dlPdf,
    declaredMime: 'application/pdf',
    originalName: 'dl.pdf',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-mis', name: 'Vihan Kumar' },
  });
  assert.equal(dlInAadhaar.accepted, false);
  assert.equal(dlInAadhaar.status, 'INVALID_DOCUMENT_TYPE');
  assert.equal(dlInAadhaar.expectedDocumentType, 'AADHAAR');
  assert.equal(dlInAadhaar.detectedDocumentType, 'DRIVING_LICENCE');
  assert.match(dlInAadhaar.message, /Invalid Document: You uploaded a Driving Licence in the Aadhaar Card field/i);

  const [l1, l2] = makeValidMrzLines({});
  const ppPdf = makeTextPdf(['REPUBLIC OF INDIA PASSPORT', l1, l2]);
  const ppInAadhaar = await inspectUploadedGovernmentDocument({
    rawBuffer: ppPdf,
    declaredMime: 'application/pdf',
    originalName: 'passport.pdf',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-mis', name: 'Vihan Kumar' },
  });
  assert.equal(ppInAadhaar.accepted, false);
  assert.equal(ppInAadhaar.status, 'INVALID_DOCUMENT_TYPE');
  assert.equal(ppInAadhaar.expectedDocumentType, 'AADHAAR');
  assert.equal(ppInAadhaar.detectedDocumentType, 'PASSPORT');
  assert.match(ppInAadhaar.message, /Invalid Document: You uploaded a Passport in the Aadhaar Card field/i);

  const randomPdf = makeTextPdf(['MONTHLY ELECTRICITY BILL', 'Invoice #99123', 'Amount Due: Rs 1450', 'Due Date: 22-12-2026']);
  const randomInAadhaar = await inspectUploadedGovernmentDocument({
    rawBuffer: randomPdf,
    declaredMime: 'application/pdf',
    originalName: 'bill.pdf',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-rand', name: 'Vihan Kumar' },
  });
  assert.equal(randomInAadhaar.accepted, false);
  assert.equal(randomInAadhaar.message, 'The uploaded file is not recognized as an Aadhaar document.');
});

test('Universal Engine: 2-Page PDFs, Front/Back Aadhaar, Cropped Scans, Blurry Rejection, TD1/TD2 MRZ & 9-Layer Decision', async () => {
  const { PNG } = require('pngjs');
  const { computeMrzCheckDigit } = require('../src/services/verification/inspection/ocrEngine.service');

  // 1. Multi-page (2-page) Aadhaar PDF with Front on Page 1 & Back on Page 2
  const s1 = 'BT /F1 12 Tf 40 700 Td (Government of India Aadhaar Vihan Kumar DOB: 15-05-1995 MALE) Tj ET';
  const s2 = 'BT /F1 12 Tf 40 700 Td (Unique Identification Authority of India Address S/O Rajesh Kumar 411001 1947 help@uidai.gov.in) Tj ET';
  const multiPagePdf = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /Contents 5 0 R >> endobj\n` +
      `4 0 obj << /Type /Page /Parent 2 0 R /Contents 6 0 R >> endobj\n` +
      `5 0 obj << /Length ${s1.length} >>\nstream\n${s1}\nendstream\nendobj\n` +
      `6 0 obj << /Length ${s2.length} >>\nstream\n${s2}\nendstream\nendobj\n%%EOF`,
    'latin1'
  );
  const mpRes = await inspectUploadedGovernmentDocument({
    rawBuffer: multiPagePdf,
    declaredMime: 'application/pdf',
    originalName: 'aadhaar_front_back.pdf',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-mp', name: 'Vihan Kumar' },
  });
  assert.equal(mpRes.accepted, true);
  assert.equal(mpRes.extractedIdentityMasked.pageCount, 2);
  assert.equal(mpRes.extractedIdentityMasked.pageSide, 'FRONT_AND_BACK');
  assert.equal(mpRes.extractedIdentityMasked.decisionStatus, 'AUTHENTICITY_PENDING');
  assert.equal(mpRes.extractedIdentityMasked.decisionLayers.layer9Decision, 'AUTHENTICITY_PENDING');

  // 2. Back-side only Aadhaar photograph (contains Address, PIN, 1947, UIDAI, XXXX XXXX 8877)
  const backImg = makePatternPng(640, 400, [242, 240, 236], [30, 45, 75]);
  const backRes = await inspectUploadedGovernmentDocument({
    rawBuffer: backImg,
    declaredMime: 'image/png',
    originalName: 'aadhaar_back.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-back', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'Unique Identification Authority of India\nAddress: S/O Rajesh Kumar, Pune 411001\nhelp@uidai.gov.in 1947\nXXXX XXXX 8877',
      confidence: 80,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(backRes.accepted, true);
  assert.equal(backRes.extractedIdentityMasked.pageSide, 'BACK');
  assert.equal(backRes.status, 'DOCUMENT_UPLOADED');

  // 3. Cropped yet readable Aadhaar image (240x150) -> accepted as recognized, NOT rejected for tight crop
  const croppedImg = makePatternPng(240, 150, [240, 242, 246], [40, 60, 110]);
  const croppedRes = await inspectUploadedGovernmentDocument({
    rawBuffer: croppedImg,
    declaredMime: 'image/png',
    originalName: 'cropped_aadhaar.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-crop', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'Government of India\nAadhaar\nVihan Kumar\nDOB: 15/05/1995\nXXXX XXXX 4321',
      confidence: 78,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(croppedRes.accepted, true);
  assert.equal(croppedRes.extractedIdentityMasked.pageSide, 'FRONT');

  // 4. Blurry out-of-focus photograph (smooth gradient, zero crisp edges, unreadable text) -> DOCUMENT_BLURRY
  const bw = 400;
  const bh = 260;
  const blurryRgba = Buffer.alloc(bw * bh * 4);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const idx = (y * bw + x) * 4;
      const g = Math.round(110 + 95 * (x / bw));
      blurryRgba[idx] = g;
      blurryRgba[idx + 1] = Math.round(g * 0.95);
      blurryRgba[idx + 2] = Math.round(g * 0.9);
      blurryRgba[idx + 3] = 255;
    }
  }
  const blurryPng = PNG.sync.write(Object.assign(new PNG({ width: bw, height: bh }), { data: blurryRgba }));
  const blurryRes = await inspectUploadedGovernmentDocument({
    rawBuffer: blurryPng,
    declaredMime: 'image/png',
    originalName: 'blurry_aadhaar.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-blur', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({ text: 'ab', confidence: 12, engine: 'tesseract.js' }),
  });
  assert.equal(blurryRes.accepted, false);
  assert.equal(blurryRes.reasonCode, 'DOCUMENT_BLURRY');

  // 5. Invalid 12-digit Aadhaar checksum at high OCR confidence -> REJECTED (INVALID_AADHAAR_CHECKSUM)
  const badUid12 = makeVerhoeffValid12('23456789012').slice(0, -1) + ((Number(makeVerhoeffValid12('23456789012').slice(-1)) + 1) % 10);
  const badUidImg = makePatternPng(640, 400, [242, 244, 248], [30, 50, 90]);
  const badUidRes = await inspectUploadedGovernmentDocument({
    rawBuffer: badUidImg,
    declaredMime: 'image/png',
    originalName: 'bad_checksum_aadhaar.png',
    documentKind: 'AADHAAR_CARD',
    user: { id: 'u-baduid', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: `Government of India Aadhaar\nVihan Kumar\nDOB: 15-05-1995\n${badUid12}`,
      confidence: 88,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(badUidRes.accepted, false);
  assert.equal(badUidRes.reasonCode, 'INVALID_AADHAAR_CHECKSUM');

  // 6. International Passport ICAO 9303 TD1 (3x30) & TD2 (2x36) MRZ parsing + validation (NEVER auto-VERIFIED)
  const td1Doc = 'X99887766';
  const td1Dob = '930412';
  const td1Exp = '311025';
  const td1L1 = `P<GBR${td1Doc}${computeMrzCheckDigit(td1Doc)}<<<<<<<<<<<<<<`.slice(0, 30);
  const td1L2 = `${td1Dob}${computeMrzCheckDigit(td1Dob)}M${td1Exp}${computeMrzCheckDigit(td1Exp)}GBR<<<<<<<<<<<2`.slice(0, 30);
  const td1L3 = 'WATSON<<CLAIRE<<<<<<<<<<<<<<<<'.slice(0, 30);
  const td1Pdf = makeTextPdf(['PASSPORT TRAVEL CARD', td1L1, td1L2, td1L3]);
  const td1Res = await inspectUploadedGovernmentDocument({
    rawBuffer: td1Pdf,
    declaredMime: 'application/pdf',
    originalName: 'gbr_td1.pdf',
    documentKind: 'PASSPORT',
    user: { id: 'u-td1', name: 'Claire Watson' },
  });
  assert.equal(td1Res.accepted, true);
  assert.equal(td1Res.status, 'DOCUMENT_UPLOADED', 'Valid TD1 MRZ alone must NEVER set VERIFIED');
  assert.equal(td1Res.extractedIdentityMasked.mrzFormat, 'TD1');
  assert.equal(td1Res.extractedIdentityMasked.mrzValid, true);
  assert.equal(td1Res.extractedIdentityMasked.nationality, 'GBR');

  const td2Doc = 'D77665544';
  const td2Dob = '900119';
  const td2Exp = '320714';
  const td2L1 = 'P<CANMARTIN<<SOPHIE<<<<<<<<<<<<<<<<<'.slice(0, 36);
  const td2L2 = `${td2Doc}${computeMrzCheckDigit(td2Doc)}CAN${td2Dob}${computeMrzCheckDigit(td2Dob)}F${td2Exp}${computeMrzCheckDigit(td2Exp)}<<<<<<<8`.slice(0, 36);
  const td2Pdf = makeTextPdf(['PASSPORT CANADA', td2L1, td2L2]);
  const td2Res = await inspectUploadedGovernmentDocument({
    rawBuffer: td2Pdf,
    declaredMime: 'application/pdf',
    originalName: 'can_td2.pdf',
    documentKind: 'PASSPORT',
    user: { id: 'u-td2', name: 'Sophie Martin' },
  });
  assert.equal(td2Res.accepted, true);
  assert.equal(td2Res.extractedIdentityMasked.mrzFormat, 'TD2');
  assert.equal(td2Res.extractedIdentityMasked.mrzValid, true);
  assert.equal(td2Res.extractedIdentityMasked.nationality, 'CAN');
});

test('Strict Independent Document-Type Classification Matrix, QR Mismatches, Ambiguous NEEDS_REVIEW & Replacement State Recalculation', async () => {
  const QRCode = require('qrcode');
  const u = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const valid12 = makeVerhoeffValid12('23456789012');

  const dlPdf = makeTextPdf([
    'INDIAN UNION DRIVING LICENCE',
    'Transport Department MCWG LMV',
    'DL0120180012345 Valid Till 31/12/2035',
    'Name: Vihan Kumar',
  ]);
  const aadhaarPdf = makeTextPdf([
    'GOVERNMENT OF INDIA',
    'Unique Identification Authority of India',
    'Aadhaar Vihan Kumar DOB 15/05/1995 MALE',
    `${valid12.slice(0, 4)} ${valid12.slice(4, 8)} ${valid12.slice(8, 12)}`,
  ]);
  const panPdf = makeTextPdf([
    'INCOME TAX DEPARTMENT',
    'GOVT. OF INDIA',
    'Permanent Account Number Card',
    'ABCDE1234F',
    'Name: VIHAN KUMAR',
    'DOB: 15/05/1995',
  ]);
  const [mrz1, mrz2] = makeValidMrzLines({ passportNo: 'M908070C', country: 'USA' });
  const passportPdf = makeTextPdf([
    'PASSPORT UNITED STATES OF AMERICA',
    mrz1,
    mrz2,
  ]);
  const voterIdPdf = makeTextPdf([
    'ELECTION COMMISSION OF INDIA',
    'ELECTORS PHOTO IDENTITY CARD',
    'XYZ1234567',
    'Name: Vihan Kumar',
  ]);

  // Helper: upload via HTTP API and assert strict mismatch matrix
  async function uploadToSlot(slot, pdfBuf, fileName) {
    return request(app)
      .post('/api/verification/documents')
      .set('Cookie', u.cookieHeader)
      .set('X-CSRF-Token', u.csrfSecret)
      .send({
        documentKind: slot,
        originalName: fileName,
        mimeType: 'application/pdf',
        base64Data: pdfBuf.toString('base64'),
      });
  }

  // Matrix rows that MUST reject with INVALID_DOCUMENT_TYPE & structured JSON:
  const mismatchMatrix = [
    ['DRIVING_LICENCE_FRONT', aadhaarPdf, 'wrong-aadhaar.pdf', 'DRIVING_LICENCE', 'AADHAAR'],
    ['DRIVING_LICENCE_FRONT', passportPdf, 'wrong-passport.pdf', 'DRIVING_LICENCE', 'PASSPORT'],
    ['DRIVING_LICENCE_FRONT', panPdf, 'wrong-pan.pdf', 'DRIVING_LICENCE', 'PAN'],
    ['DRIVING_LICENCE_FRONT', voterIdPdf, 'wrong-voter.pdf', 'DRIVING_LICENCE', 'OTHER_GOVERNMENT_DOCUMENT'],
    ['AADHAAR_CARD', dlPdf, 'wrong-dl.pdf', 'AADHAAR', 'DRIVING_LICENCE'],
    ['AADHAAR_CARD', passportPdf, 'wrong-pp.pdf', 'AADHAAR', 'PASSPORT'],
    ['AADHAAR_CARD', panPdf, 'wrong-pan2.pdf', 'AADHAAR', 'PAN'],
    ['AADHAAR_CARD', voterIdPdf, 'wrong-voter2.pdf', 'AADHAAR', 'OTHER_GOVERNMENT_DOCUMENT'],
    ['PASSPORT', dlPdf, 'wrong-dl2.pdf', 'PASSPORT', 'DRIVING_LICENCE'],
    ['PASSPORT', aadhaarPdf, 'wrong-aadhaar2.pdf', 'PASSPORT', 'AADHAAR'],
    ['PASSPORT', panPdf, 'wrong-pan3.pdf', 'PASSPORT', 'PAN'],
  ];

  for (const [slot, buf, name, expectedDoc, detectedDoc] of mismatchMatrix) {
    const r = await uploadToSlot(slot, buf, name);
    assert.equal(r.status, 400, `${name} into ${slot} must reject with 400`);
    assert.equal(r.body.success, false);
    assert.equal(r.body.status, 'INVALID_DOCUMENT_TYPE', `${name} status must be INVALID_DOCUMENT_TYPE`);
    assert.equal(r.body.expectedDocumentType, expectedDoc);
    assert.equal(r.body.detectedDocumentType, detectedDoc);
    assert.ok(typeof r.body.classificationConfidence === 'number' && r.body.classificationConfidence > 0);
    assert.ok(Array.isArray(r.body.classificationEvidence));
    assert.ok(typeof r.body.classificationReason === 'string' && r.body.classificationReason.length > 0);
    assert.match(r.body.message, /Invalid Document:/i);
  }

  // Random unrelated image / receipt in Driving Licence & Aadhaar slots -> INVALID_DOCUMENT_TYPE (UNKNOWN)
  const randomBillPdf = makeTextPdf(['ACME COFFEE SHOP', 'Order #422 Cappuccino', 'Paid via Card Rs 220']);
  for (const [slot, expType] of [['DRIVING_LICENCE_FRONT', 'DRIVING_LICENCE'], ['AADHAAR_CARD', 'AADHAAR']]) {
    const rRand = await uploadToSlot(slot, randomBillPdf, `random-${slot.toLowerCase()}.pdf`);
    assert.equal(rRand.status, 400);
    assert.equal(rRand.body.success, false);
    assert.equal(rRand.body.status, 'INVALID_DOCUMENT_TYPE');
    assert.equal(rRand.body.expectedDocumentType, expType);
    assert.equal(rRand.body.detectedDocumentType, 'UNKNOWN');
  }

  // Security: Attempt to spoof expectedDocumentType='AADHAAR' & status='VERIFIED' from frontend -> ignored by backend
  const spoofAttempt = await request(app)
    .post('/api/verification/documents')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      documentKind: 'DRIVING_LICENCE_FRONT',
      expectedDocumentType: 'AADHAAR',
      detectedDocumentType: 'DRIVING_LICENCE',
      status: 'VERIFIED',
      originalName: 'spoof.pdf',
      mimeType: 'application/pdf',
      base64Data: aadhaarPdf.toString('base64'),
    });
  assert.equal(spoofAttempt.status, 400);
  assert.equal(spoofAttempt.body.status, 'INVALID_DOCUMENT_TYPE');
  assert.equal(spoofAttempt.body.expectedDocumentType, 'DRIVING_LICENCE');
  assert.equal(spoofAttempt.body.detectedDocumentType, 'AADHAAR');

  // Genuine QR for Aadhaar uploaded into Driving Licence slot -> MUST reject as INVALID_DOCUMENT_TYPE even if QR itself is valid UIDAI format!
  const fakeUidaiNumeric = '3' + '1'.repeat(139);
  const uidaiQrPng = await QRCode.toBuffer(fakeUidaiNumeric, { type: 'png', width: 280 });
  const rAadhaarQrInDl = await request(app)
    .post('/api/verification/qr')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      documentSlot: 'DRIVING_LICENCE_FRONT',
      consentGiven: true,
      mimeType: 'image/png',
      originalName: 'aadhaar-qr-in-dl.png',
      base64Data: uidaiQrPng.toString('base64'),
    });
  assert.equal(rAadhaarQrInDl.status, 400);
  assert.equal(rAadhaarQrInDl.body.status, 'INVALID_DOCUMENT_TYPE');
  assert.equal(rAadhaarQrInDl.body.expectedDocumentType, 'DRIVING_LICENCE');
  assert.equal(rAadhaarQrInDl.body.detectedDocumentType, 'AADHAAR');

  // Genuine Sarathi DL QR uploaded into AADHAAR_CARD slot -> MUST reject as INVALID_DOCUMENT_TYPE!
  const dlQrPng = await QRCode.toBuffer('https://parivahan.gov.in/rcdlstatus/?dlno=PB1120260002238', { type: 'png', width: 240 });
  const rDlQrInAadhaar = await request(app)
    .post('/api/verification/qr')
    .set('Cookie', u.cookieHeader)
    .set('X-CSRF-Token', u.csrfSecret)
    .send({
      documentSlot: 'AADHAAR_CARD',
      consentGiven: true,
      mimeType: 'image/png',
      originalName: 'dl-qr-in-aadhaar.png',
      base64Data: dlQrPng.toString('base64'),
    });
  assert.equal(rDlQrInAadhaar.status, 400);
  assert.equal(rDlQrInAadhaar.body.status, 'INVALID_DOCUMENT_TYPE');
  assert.equal(rDlQrInAadhaar.body.expectedDocumentType, 'AADHAAR');
  assert.equal(rDlQrInAadhaar.body.detectedDocumentType, 'DRIVING_LICENCE');

  // Ambiguous mixed document signals -> NEEDS_REVIEW (never falsely accepted)
  const ambiguousImg = makePatternPng(640, 400, [245, 245, 248], [20, 40, 80]);
  const ambigRes = await inspectUploadedGovernmentDocument({
    rawBuffer: ambiguousImg,
    declaredMime: 'image/png',
    originalName: 'ambiguous.png',
    documentKind: 'DRIVING_LICENCE_FRONT',
    user: { id: 'u-ambig', name: 'Vihan Kumar' },
    ocrOverrideFn: async () => ({
      text: 'UNIQUE IDENTIFICATION AUTHORITY OF INDIA AADHAAR\nDRIVING LICENCE TRANSPORT DEPARTMENT\nGOVT OF INDIA',
      confidence: 82,
      engine: 'tesseract.js',
    }),
  });
  assert.equal(ambigRes.accepted, false);
  assert.equal(ambigRes.status, 'NEEDS_REVIEW');
  assert.equal(ambigRes.workflowState, 'NEEDS_REVIEW');

  // Correct documents in matching fields persist all required audit DB columns and remain PENDING_VERIFICATION when official auth isn't configured
  const okDl = await uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'valid-dl.pdf');
  assert.equal(okDl.status, 201);
  assert.equal(okDl.body.data.expectedDocumentType, 'DRIVING_LICENCE');
  assert.equal(okDl.body.data.detectedDocumentType, 'DRIVING_LICENCE');
  assert.equal(okDl.body.data.documentStatus, 'PENDING_VERIFICATION');
  assert.equal(okDl.body.data.classificationStatus, 'MATCHED');
  assert.equal(okDl.body.data.authenticityStatus, 'PENDING_VERIFICATION');
  assert.ok(typeof okDl.body.data.classificationConfidence === 'number' && okDl.body.data.classificationConfidence > 0.5);
  assert.ok(Array.isArray(okDl.body.data.classificationEvidence) && okDl.body.data.classificationEvidence.length > 0);
  assert.equal(okDl.body.data.issuerAuthenticationStatus, 'PENDING_VERIFICATION');
  assert.equal(okDl.body.data.isSandboxSimulation, false);
  assert.ok(okDl.body.data.verificationMethod);
  assert.ok(okDl.body.data.verificationTimestamp);

  const okAadhaar = await uploadToSlot('AADHAAR_CARD', aadhaarPdf, 'valid-aadhaar.pdf');
  assert.equal(okAadhaar.status, 201);
  assert.equal(okAadhaar.body.data.expectedDocumentType, 'AADHAAR');
  assert.equal(okAadhaar.body.data.detectedDocumentType, 'AADHAAR');
  assert.equal(okAadhaar.body.data.documentStatus, 'PENDING_VERIFICATION');
  assert.ok(okAadhaar.body.data.maskedDocumentReference);

  const okPassport = await uploadToSlot('PASSPORT', passportPdf, 'valid-passport.pdf');
  assert.equal(okPassport.status, 201);
  assert.equal(okPassport.body.data.expectedDocumentType, 'PASSPORT');
  assert.equal(okPassport.body.data.detectedDocumentType, 'PASSPORT');

  // Concurrent simultaneous uploads to same slot -> both resolve cleanly without corrupted state
  const [conc1, conc2] = await Promise.all([
    uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'concurrent-1.pdf'),
    uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'concurrent-2.pdf'),
  ]);
  assert.equal(conc1.status, 201);
  assert.equal(conc2.status, 201);

  // Prevent stale REJECTED or VERIFIED state on RiderVerification from poisoning replacement uploads!
  state.verifications.set('11111111-1111-4111-8111-111111111111:IDENTITY', {
    id: crypto.randomUUID(),
    userId: '11111111-1111-4111-8111-111111111111',
    kind: 'IDENTITY',
    status: 'REJECTED',
    riderResidency: 'INDIAN',
    reasonCode: 'STALE_REJECTION',
    reviewerNotes: 'Old rejected file',
    updatedAt: new Date(Date.now() - 60000),
  });
  state.verifications.set('11111111-1111-4111-8111-111111111111:DRIVING_LICENCE', {
    id: crypto.randomUUID(),
    userId: '11111111-1111-4111-8111-111111111111',
    kind: 'DRIVING_LICENCE',
    status: 'VERIFIED',
    riderResidency: 'INDIAN',
    reasonCode: 'STALE_VERIFIED',
    updatedAt: new Date(Date.now() - 60000),
  });

  const replaceId = await uploadToSlot('AADHAAR_CARD', aadhaarPdf, 'replacement-aadhaar.pdf');
  assert.equal(replaceId.status, 201);
  assert.equal(
    state.verifications.get('11111111-1111-4111-8111-111111111111:IDENTITY').status,
    'DOCUMENT_RECOGNIZED',
    'Replacing a previously REJECTED Aadhaar must clear stale REJECTED status'
  );

  const replaceDl = await uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'replacement-dl.pdf');
  assert.equal(replaceDl.status, 201);
  assert.equal(
    state.verifications.get('11111111-1111-4111-8111-111111111111:DRIVING_LICENCE').status,
    'DOCUMENT_RECOGNIZED',
    'Uploading a new unverified DL replacement must recalculate stale VERIFIED status'
  );

  // Non-production SANDBOX_MODE demonstration check (strict mismatches still rejected; demo scenarios clearly labeled)
  const origSandbox = config.sandboxMode;
  config.sandboxMode = true;
  try {
    const sbxMismatch = await uploadToSlot('DRIVING_LICENCE_FRONT', aadhaarPdf, 'DEMO_VALID_aadhaar_in_dl.pdf');
    assert.equal(sbxMismatch.status, 400);
    assert.equal(sbxMismatch.body.status, 'INVALID_DOCUMENT_TYPE');

    const sbxValid = await uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'DEMO_VALID_dl.pdf');
    assert.equal(sbxValid.status, 201);
    assert.equal(sbxValid.body.data.documentStatus, 'VERIFIED');
    assert.equal(sbxValid.body.data.isSandboxSimulation, true);
    assert.equal(sbxValid.body.data.demoNotice, 'DEMO MODE — SIMULATED VERIFICATION');

    const sbxExpired = await uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'DEMO_EXPIRED_dl.pdf');
    assert.equal(sbxExpired.status, 201);
    assert.equal(sbxExpired.body.data.documentStatus, 'EXPIRED');
    assert.equal(sbxExpired.body.data.isSandboxSimulation, true);

    const sbxTamper = await uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'DEMO_INVALID_dl.pdf');
    assert.equal(sbxTamper.status, 201);
    assert.equal(sbxTamper.body.data.documentStatus, 'INVALID_DOCUMENT');
    assert.equal(sbxTamper.body.data.isSandboxSimulation, true);

    const sbxTimeout = await uploadToSlot('DRIVING_LICENCE_FRONT', dlPdf, 'DEMO_TIMEOUT_dl.pdf');
    assert.equal(sbxTimeout.status, 201);
    assert.equal(sbxTimeout.body.data.documentStatus, 'SERVICE_ERROR');
    assert.equal(sbxTimeout.body.data.isSandboxSimulation, true);
  } finally {
    config.sandboxMode = origSandbox;
  }
});

test('User-Controlled Verification Workflow (14 Required Scenarios): No Auto-Submit, Independent Inspect, Replace/Delete Reset, 2/2 Gate, Double-Submit Lock, IDOR 403 & Expired/Unavailable States', async () => {
  const u1 = issueCookieAuth('11111111-1111-4111-8111-111111111111');
  const u2 = issueCookieAuth('22222222-2222-4222-8222-222222222222');
  state.users.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Other Rider',
    email: 'other@ryvon.test',
    role: 'RIDER',
    emailVerified: true,
    phoneVerified: true,
    mfaEnabled: false,
    tokenVersion: 0,
    createdAt: new Date(),
  });

  const valid12 = makeVerhoeffValid12('23456789012');
  const dlPdf = makeTextPdf(['INDIAN UNION DRIVING LICENCE', 'Transport Department MCWG LMV', 'DL0120180012345 Valid Till 31/12/2035', 'Name: Vihan Kumar']);
  const expiredDlPdf = makeTextPdf(['INDIAN UNION DRIVING LICENCE', 'Transport Department MCWG LMV', 'DL0120120012345 Valid Till 01/01/2020', 'Name: Vihan Kumar']);
  const aadhaarPdf = makeTextPdf(['GOVERNMENT OF INDIA', 'Unique Identification Authority of India', 'Aadhaar Vihan Kumar DOB 15/05/1995 MALE', `${valid12.slice(0, 4)} ${valid12.slice(4, 8)} ${valid12.slice(8, 12)}`]);

  // TEST 1 & 2 & 14: Upload DL and Aadhaar via /documents/upload when issuer provider unavailable -> NO auto-submission, stays DOCUMENT_RECOGNIZED/UNVERIFIED
  const dlUp = await request(app)
    .post('/api/verification/documents/upload')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'dl.pdf', mimeType: 'application/pdf', base64Data: dlPdf.toString('base64') });
  assert.equal(dlUp.status, 201);
  assert.equal(dlUp.body.data.autoSubmitted, false);
  assert.equal(dlUp.body.data.submissionId, null);
  assert.notEqual(dlUp.body.data.uiStatus, 'VERIFIED');
  assert.equal(state.submissions.size, 0, 'Upload must NEVER automatically create a verification submission');

  const idUp = await request(app)
    .post('/api/verification/documents/upload')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ documentKind: 'AADHAAR_CARD', originalName: 'aadhaar.pdf', mimeType: 'application/pdf', base64Data: aadhaarPdf.toString('base64') });
  assert.equal(idUp.status, 201);
  assert.equal(idUp.body.data.autoSubmitted, false);
  assert.equal(state.submissions.size, 0, 'Uploading both documents must still NEVER automatically submit');

  // TEST 9: Refresh / status endpoint reflects exact persisted state (0/2 verified, readyToSubmit: false, submission: null)
  const st0 = await request(app).get('/api/verification/status').set('Cookie', u1.cookieHeader);
  assert.equal(st0.status, 200);
  assert.equal(st0.body.data.verifiedCount, 0);
  assert.equal(st0.body.data.progressLabel, '0/2 — No documents verified');
  assert.equal(st0.body.data.readyToSubmit, false);
  assert.equal(st0.body.data.submission, null);

  // TEST 11: Submitting directly via API without verified docs MUST be rejected with 400
  const unverifiedSubmit = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentIds: [dlUp.body.data.id, idUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(unverifiedSubmit.status, 400);
  assert.equal(unverifiedSubmit.body.error.code, 'VERIFICATION_INCOMPLETE');
  assert.equal(state.submissions.size, 0);

  // TEST 4: Only Driving Licence verified -> Submit MUST still be rejected (1/2)
  state.documents.get(dlUp.body.data.id).verificationStatus = 'VERIFIED';
  state.documents.get(dlUp.body.data.id).documentStatus = 'VERIFIED';
  const st1 = await request(app).get('/api/verification/status').set('Cookie', u1.cookieHeader);
  assert.equal(st1.body.data.verifiedCount, 1);
  assert.equal(st1.body.data.progressLabel, '1/2 — One document verified');
  assert.equal(st1.body.data.readyToSubmit, false);

  const partialSubmit = await request(app)
    .post('/api/verification/submit')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({
      kind: 'DRIVING_LICENCE',
      submissionMode: 'DOCUMENTS',
      riderResidency: 'INDIAN',
      issuingCountry: 'IN',
      documentIds: [dlUp.body.data.id, idUp.body.data.id],
      consentGiven: true,
    });
  assert.equal(partialSubmit.status, 400);

  // TEST 8: Replace verified Driving Licence -> old verification invalidated until replacement is verified
  const dlReplace = await request(app)
    .post(`/api/verification/documents/${dlUp.body.data.id}/replace`)
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ originalName: 'dl-new.pdf', mimeType: 'application/pdf', base64Data: dlPdf.toString('base64') });
  assert.equal(dlReplace.status, 200);
  assert.notEqual(dlReplace.body.data.id, dlUp.body.data.id);
  assert.notEqual(dlReplace.body.data.uiStatus, 'VERIFIED');
  assert.equal((await request(app).get('/api/verification/status').set('Cookie', u1.cookieHeader)).body.data.verifiedCount, 0);

  // Re-inspect endpoint works and returns structured metadata without submitting
  const reinspectRes = await request(app)
    .post(`/api/verification/documents/${dlReplace.body.data.id}/inspect`)
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({});
  assert.equal(reinspectRes.status, 200);
  assert.equal(reinspectRes.body.data.autoSubmitted, false);

  // TEST 12: Cross-user access (IDOR) to GET /documents/:id, /inspect, /replace -> 403 Access denied
  const idorMeta = await request(app).get(`/api/verification/documents/${dlReplace.body.data.id}`).set('Cookie', u2.cookieHeader);
  assert.equal(idorMeta.status, 403);
  const idorInspect = await request(app)
    .post(`/api/verification/documents/${dlReplace.body.data.id}/inspect`)
    .set('Cookie', u2.cookieHeader)
    .set('X-CSRF-Token', u2.csrfSecret)
    .send({});
  assert.equal(idorInspect.status, 403);

  // GET /documents returns user's active list
  const listRes = await request(app).get('/api/verification/documents').set('Cookie', u1.cookieHeader);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.data.length, 2);

  // TEST 3 & 10: Both documents verified -> readyToSubmit true; double submit creates ONLY ONE submission (200 then 409)
  state.documents.get(dlReplace.body.data.id).verificationStatus = 'VERIFIED';
  state.documents.get(dlReplace.body.data.id).documentStatus = 'VERIFIED';
  state.documents.get(idUp.body.data.id).verificationStatus = 'VERIFIED';
  state.documents.get(idUp.body.data.id).documentStatus = 'VERIFIED';

  const st2 = await request(app).get('/api/verification/status').set('Cookie', u1.cookieHeader);
  assert.equal(st2.body.data.verifiedCount, 2);
  assert.equal(st2.body.data.progressLabel, '2/2 — All documents verified');
  assert.equal(st2.body.data.readyToSubmit, true);

  const [subA, subB] = await Promise.all([
    request(app)
      .post('/api/verification/submit')
      .set('Cookie', u1.cookieHeader)
      .set('X-CSRF-Token', u1.csrfSecret)
      .send({
        kind: 'DRIVING_LICENCE',
        submissionMode: 'DOCUMENTS',
        riderResidency: 'INDIAN',
        issuingCountry: 'IN',
        documentIds: [dlReplace.body.data.id, idUp.body.data.id],
        consentGiven: true,
      }),
    request(app)
      .post('/api/verification/submit')
      .set('Cookie', u1.cookieHeader)
      .set('X-CSRF-Token', u1.csrfSecret)
      .send({
        kind: 'DRIVING_LICENCE',
        submissionMode: 'DOCUMENTS',
        riderResidency: 'INDIAN',
        issuingCountry: 'IN',
        documentIds: [dlReplace.body.data.id, idUp.body.data.id],
        consentGiven: true,
      }),
  ]);
  const statuses = [subA.status, subB.status].sort();
  assert.deepEqual(statuses, [200, 409], 'Double click on Submit for Review must create exactly 1 submission and reject duplicate with 409');
  assert.equal(state.submissions.size, 1);

  // TEST 7: Delete verified Driving Licence -> submission invalidated, status resets, readyToSubmit false
  const delDl = await request(app)
    .delete(`/api/verification/documents/${dlReplace.body.data.id}`)
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret);
  assert.equal(delDl.status, 200);
  const stAfterDel = await request(app).get('/api/verification/status').set('Cookie', u1.cookieHeader);
  assert.equal(stAfterDel.body.data.drivingLicence.status, 'NOT_UPLOADED');
  assert.equal(stAfterDel.body.data.verifiedCount, 1);
  assert.equal(stAfterDel.body.data.readyToSubmit, false);
  assert.equal(stAfterDel.body.data.submission, null);

  // TEST 13: Upload expired Driving Licence -> rejected/EXPIRED, never VERIFIED
  const expDlRes = await request(app)
    .post('/api/verification/documents/upload')
    .set('Cookie', u1.cookieHeader)
    .set('X-CSRF-Token', u1.csrfSecret)
    .send({ documentKind: 'DRIVING_LICENCE_FRONT', originalName: 'expired-dl.pdf', mimeType: 'application/pdf', base64Data: expiredDlPdf.toString('base64') });
  assert.equal(expDlRes.status, 400);
  assert.equal(expDlRes.body.status, 'EXPIRED');
});
