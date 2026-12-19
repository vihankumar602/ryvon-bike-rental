const crypto = require('crypto');
const zlib = require('zlib');

function deriveKey(secret) {
  return crypto.createHash('sha256').update(String(secret || '')).digest();
}

/**
 * Encrypts sensitive strings (OAuth tokens, PKCE code_verifiers) at rest using AES-256-GCM.
 */
function encryptText(plaintext, secret) {
  if (!plaintext) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(secret), iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

function decryptText(payload, secret) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split('.');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const enc = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val || '')).digest('hex');
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

function maskDocumentRef(ref) {
  const s = String(ref || '').trim();
  if (!s) return '****';
  if (s.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`;
}

function containsRawAadhaarNumber(value) {
  const compact = String(value || '').replace(/[\s-]+/g, '');
  return /^\d{12}$/.test(compact);
}

function normalizeNameTokens(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function levenshteinOneMax(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      diffs++;
      if (diffs > 1) return false;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else {
        i++;
        j++;
      }
    }
  }
  return diffs + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Compares profile name with document holder name using token overlap and 1-char OCR typo tolerance.
 * Returns { matched: boolean, exact: boolean, score: number }.
 */
function matchIdentityName(profileName, documentName) {
  const a = normalizeNameTokens(profileName);
  const b = normalizeNameTokens(documentName);
  if (a.length === 0 || b.length === 0) return { matched: false, exact: false, score: 0 };
  const setB = new Set(b);
  let exactHits = 0;
  let fuzzyHits = 0;
  for (const t of a) {
    if (setB.has(t)) {
      exactHits++;
      fuzzyHits++;
    } else if (t.length >= 5 && b.some((bt) => bt.length >= 5 && levenshteinOneMax(t, bt))) {
      fuzzyHits++;
    }
  }
  const minRequired = Math.min(a.length, b.length) === 1 ? 1 : Math.ceil(Math.min(a.length, b.length) * 0.6);
  const score = fuzzyHits / Math.max(a.length, b.length);
  return {
    matched: fuzzyHits >= minRequired,
    exact: exactHits >= minRequired,
    score: Number(score.toFixed(2)),
  };
}

function normalizeDateIso(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // DD-MM-YYYY or DD/MM/YYYY
  const dmy = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  // DDMMYYYY (DigiLocker)
  const compact = s.match(/^(\d{2})(\d{2})(\d{4})$/);
  if (compact) return `${compact[3]}-${compact[2]}-${compact[1]}`;
  return null;
}

function isDateExpired(isoDateStr, now = new Date()) {
  const iso = normalizeDateIso(isoDateStr);
  if (!iso) return false;
  const exp = new Date(`${iso}T23:59:59.999Z`);
  return !Number.isNaN(exp.getTime()) && exp.getTime() < now.getTime();
}

function extractXmlAttr(xml, attr) {
  const re = new RegExp(`${attr}\\s*=\\s*["']([^"']*)["']`, 'i');
  const m = xml.match(re);
  return m ? m[1] : null;
}

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}

/**
 * Verifies a UIDAI Offline Paperless e-KYC XML document and its XMLDSig signature against
 * the configured UIDAI X.509 public certificate PEM.
 */
function verifyUidaiOfflineXmlSignature(xmlText, uidaiCertPem) {
  if (!xmlText || typeof xmlText !== 'string' || !xmlText.includes('<OfflinePaperlessKyc')) {
    return { valid: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Not a valid UIDAI Offline Paperless e-KYC XML payload.' };
  }
  if (!uidaiCertPem || !uidaiCertPem.includes('BEGIN CERTIFICATE')) {
    return {
      valid: false,
      reasonCode: 'PENDING_CONFIGURATION',
      pendingConfig: true,
      message: 'UIDAI X.509 public certificate (UIDAI_OFFLINE_CERT_PEM) is not configured on this server.',
    };
  }

  const sigValRaw = extractXmlTag(xmlText, 'SignatureValue');
  const signedInfoMatch = xmlText.match(/<SignedInfo[^>]*>[\s\S]*?<\/SignedInfo>/i);
  const digestValRaw = extractXmlTag(xmlText, 'DigestValue');
  if (!sigValRaw || !signedInfoMatch) {
    return { valid: false, reasonCode: 'INVALID_SIGNATURE', message: 'Missing XML digital signature block.' };
  }

  // Verify embedded SHA-256 DigestValue of document without <Signature> element if present
  if (digestValRaw) {
    const unsignedXml = xmlText.replace(/<Signature[\s\S]*?<\/Signature>/i, '');
    const computedDigest = crypto.createHash('sha256').update(unsignedXml, 'utf8').digest('base64');
    const canonicalUnsigned = unsignedXml.replace(/>\s+</g, '><').trim();
    const computedCanonicalDigest = crypto.createHash('sha256').update(canonicalUnsigned, 'utf8').digest('base64');
    const digestClean = digestValRaw.replace(/\s+/g, '');
    if (computedDigest !== digestClean && computedCanonicalDigest !== digestClean) {
      return { valid: false, reasonCode: 'INVALID_SIGNATURE', message: 'Aadhaar Offline XML digest verification failed (document may be altered).' };
    }
  }

  const sigBuf = Buffer.from(sigValRaw.replace(/\s+/g, ''), 'base64');
  const signedInfoStr = signedInfoMatch[0];
  const signedInfoCanonical = signedInfoStr.replace(/>\s+</g, '><').trim();

  let verified = false;
  for (const candidate of [signedInfoStr, signedInfoCanonical]) {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(candidate, 'utf8');
    if (verifier.verify(uidaiCertPem, sigBuf)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    return { valid: false, reasonCode: 'INVALID_SIGNATURE', message: 'UIDAI digital signature verification failed.' };
  }

  const referenceId = extractXmlAttr(xmlText, 'referenceId') || '';
  const poiMatch = xmlText.match(/<Poi\b[^>]*>/i);
  const poiXml = poiMatch ? poiMatch[0] : '';
  const name = extractXmlAttr(poiXml, 'name') || '';
  const dob = normalizeDateIso(extractXmlAttr(poiXml, 'dob'));
  const gender = extractXmlAttr(poiXml, 'gender') || '';

  return {
    valid: true,
    referenceLast4: referenceId.slice(0, 4) || '****',
    name,
    dob,
    gender,
  };
}

/**
 * Decodes and cryptographically verifies UIDAI Secure QR Code (base-10 integer string -> zlib -> 0xFF-delimited fields + 256-byte RSA signature).
 */
function verifyUidaiSecureQr(qrNumericString, uidaiCertPem) {
  const clean = String(qrNumericString || '').trim();
  if (!/^\d{20,}$/.test(clean)) {
    return { valid: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Invalid UIDAI Secure QR numeric payload.' };
  }
  if (!uidaiCertPem || !uidaiCertPem.includes('BEGIN CERTIFICATE')) {
    return {
      valid: false,
      reasonCode: 'PENDING_CONFIGURATION',
      pendingConfig: true,
      message: 'UIDAI X.509 public certificate (UIDAI_OFFLINE_CERT_PEM) is not configured on this server.',
    };
  }

  let decompressed;
  try {
    let hex = BigInt(clean).toString(16);
    if (hex.length % 2 !== 0) hex = `0${hex}`;
    const compressedBytes = Buffer.from(hex, 'hex');
    decompressed = zlib.inflateSync(compressedBytes);
  } catch {
    return { valid: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Unable to decompress UIDAI Secure QR payload.' };
  }

  if (decompressed.length <= 260) {
    return { valid: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'UIDAI Secure QR payload is truncated or invalid.' };
  }

  const signatureBytes = decompressed.subarray(decompressed.length - 256);
  const dataBytes = decompressed.subarray(0, decompressed.length - 256);

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(dataBytes);
  if (!verifier.verify(uidaiCertPem, signatureBytes)) {
    return { valid: false, reasonCode: 'INVALID_SIGNATURE', message: 'UIDAI Secure QR digital signature is invalid.' };
  }

  // Split first 16 delimiter (0xFF) segments per UIDAI Secure QR specification
  const fields = [];
  let start = 0;
  for (let i = 0; i < dataBytes.length && fields.length < 16; i++) {
    if (dataBytes[i] === 0xff) {
      fields.push(dataBytes.subarray(start, i).toString('latin1'));
      start = i + 1;
    }
  }
  const version = fields[0] || '';
  const hasV2Header = /^V\d+/i.test(version);
  const offset = hasV2Header ? 1 : 0;
  const referenceId = fields[offset + 1] || '';
  const name = fields[offset + 2] || '';
  const dob = normalizeDateIso(fields[offset + 3]);
  const gender = fields[offset + 4] || '';

  return {
    valid: true,
    referenceLast4: referenceId.slice(0, 4) || '****',
    name,
    dob,
    gender,
  };
}

module.exports = {
  encryptText,
  decryptText,
  sha256Hex,
  generatePkcePair,
  maskDocumentRef,
  containsRawAadhaarNumber,
  matchIdentityName,
  normalizeDateIso,
  isDateExpired,
  verifyUidaiOfflineXmlSignature,
  verifyUidaiSecureQr,
};
