const { createWorker } = require('tesseract.js');
const { PNG } = require('pngjs');
const config = require('../../../config');
const logger = require('../../../utils/logger');
const { normalizeDateIso } = require('../crypto.utils');
const { rotateRgbaBuffer } = require('./fileIntegrity.service');

let localEngData = null;
try {
  // Optional bundled offline traineddata (avoids CDN fetches during runtime)
  localEngData = require('@tesseract.js-data/eng');
} catch {
  localEngData = null;
}

// ---- UIDAI Verhoeff Checksum Tables for genuine 12-digit Aadhaar detection (in-memory only, masked before return) ----
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

function verifyVerhoeffChecksum(digits12) {
  const s = String(digits12 || '').replace(/\D/g, '');
  if (s.length !== 12 || /^0|^1/.test(s)) return false;
  let c = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = Number(s[s.length - 1 - i]);
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][ch]];
  }
  return c === 0;
}

// ---- ICAO 9303 MRZ 7-3-1 Weighted Check Digit ----
function mrzCharValue(ch) {
  if (ch === '<') return 0;
  if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) - 48;
  if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0) - 55;
  return 0;
}

function computeMrzCheckDigit(field) {
  const weights = [7, 3, 1];
  let sum = 0;
  for (let i = 0; i < field.length; i++) {
    sum += mrzCharValue(field[i]) * weights[i % 3];
  }
  return String(sum % 10);
}

function normalizeMrzDate(yymmdd, isExpiry = false) {
  if (!/^\d{6}$/.test(yymmdd)) return null;
  const yy = Number(yymmdd.slice(0, 2));
  const mm = yymmdd.slice(2, 4);
  const dd = yymmdd.slice(4, 6);
  const currentYY = new Date().getUTCFullYear() % 100;
  const century = isExpiry
    ? (yy <= currentYY + 25 ? 2000 : 1900)
    : (yy > currentYY ? 1900 : 2000);
  return `${century + yy}-${mm}-${dd}`;
}

const MONTH_MAP = {
  JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
  JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12',
};

function normalizeFlexibleDate(raw) {
  const direct = normalizeDateIso(raw);
  if (direct) return direct;
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;

  // Dot-separated DD.MM.YYYY
  const dotMatch = s.match(/\b(\d{2})\.(\d{2})\.(\d{4})\b/);
  if (dotMatch) {
    return `${dotMatch[3]}-${dotMatch[2]}-${dotMatch[1]}`;
  }

  // DD MMM YYYY or DD MMM YY (international passports & EU DLs, e.g. "15 MAY 2029")
  const dmyAlpha = s.match(/\b(\d{1,2})[\s/-]+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[\s/-]+(\d{4})\b/);
  if (dmyAlpha) {
    return `${dmyAlpha[3]}-${MONTH_MAP[dmyAlpha[2]]}-${String(dmyAlpha[1]).padStart(2, '0')}`;
  }

  // MMM DD, YYYY (US licences, e.g. "MAY 15, 2029")
  const mdyAlpha = s.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[\s/-]+(\d{1,2}),?[\s/-]+(\d{4})\b/);
  if (mdyAlpha) {
    return `${mdyAlpha[3]}-${MONTH_MAP[mdyAlpha[1]]}-${String(mdyAlpha[2]).padStart(2, '0')}`;
  }

  return null;
}

/**
 * Resizes phone/smart-card photos cleanly (upscaling small cards so Tesseract reads 8-10pt print,
 * downscaling >1600px captures) & applies adaptive 2nd-98th percentile contrast stretch on luminance.
 * When invert=true, flips dark-mode screen captures; when binarize=true, applies crisp adaptive threshold.
 */
function buildOcrReadyPngBuffer(decodedRgba, invert = false, binarize = false) {
  const { width, height, data } = decodedRgba;
  const maxSrcDim = Math.max(width, height);
  const maxDim = 1600;
  let scale = 1;
  if (maxSrcDim > maxDim) {
    scale = maxDim / maxSrcDim;
  } else if (maxSrcDim < 1100 && maxSrcDim >= 160) {
    // Upscale low-res phone/smart-card thumbnails up to ~1300px (capped at 2.2x) for higher Tesseract accuracy
    scale = Math.min(2.2, 1300 / maxSrcDim);
  }
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));
  const pixelCount = targetW * targetH;
  const lums = new Uint8Array(pixelCount);
  const hist = new Uint32Array(256);

  for (let y = 0; y < targetH; y++) {
    const srcY = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < targetW; x++) {
      const srcX = Math.min(width - 1, Math.floor(x / scale));
      const sIdx = (srcY * width + srcX) * 4;
      const rawLum = Math.round(0.299 * data[sIdx] + 0.587 * data[sIdx + 1] + 0.114 * data[sIdx + 2]);
      const lum = invert ? 255 - rawLum : rawLum;
      lums[y * targetW + x] = lum;
      hist[lum] += 1;
    }
  }

  // Compute 2nd and 98th percentile luminance for gentle contrast stretch on dim/low-contrast camera photos
  let low = 0;
  let high = 255;
  const p2 = Math.floor(pixelCount * 0.02);
  const p98 = Math.floor(pixelCount * 0.98);
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= p2) {
      low = v;
      break;
    }
  }
  acc = 0;
  for (let v = 255; v >= 0; v--) {
    acc += hist[v];
    if (acc >= pixelCount - p98) {
      high = v;
      break;
    }
  }

  const span = high - low;
  const applyStretch = span >= 18 && span < 210;
  const threshold = Math.round((low + high) * 0.5);

  const out = new PNG({ width: targetW, height: targetH });
  for (let i = 0; i < pixelCount; i++) {
    let lum = lums[i];
    if (applyStretch) {
      lum = Math.max(0, Math.min(255, Math.round(((lum - low) * 255) / span)));
    }
    if (binarize) {
      lum = lum < threshold ? 0 : 255;
    }
    const dIdx = i * 4;
    out.data[dIdx] = lum;
    out.data[dIdx + 1] = lum;
    out.data[dIdx + 2] = lum;
    out.data[dIdx + 3] = 255;
  }

  return PNG.sync.write(out);
}

let cachedWorkerPromise = null;
let idleShutdownTimer = null;

async function getOcrWorker() {
  if (idleShutdownTimer) {
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }
  if (!cachedWorkerPromise) {
    const opts = {
      logger: () => {},
      cacheMethod: 'none',
    };
    if (localEngData?.langPath) {
      opts.langPath = localEngData.langPath;
      opts.gzip = Boolean(localEngData.gzip);
    }
    cachedWorkerPromise = createWorker('eng', 1, opts);
  }
  return cachedWorkerPromise;
}

function scheduleWorkerIdleShutdown() {
  if (idleShutdownTimer) clearTimeout(idleShutdownTimer);
  idleShutdownTimer = setTimeout(() => {
    shutdownOcrEngine().catch(() => {});
  }, 1500);
  if (typeof idleShutdownTimer.unref === 'function') {
    idleShutdownTimer.unref();
  }
}

async function shutdownOcrEngine() {
  if (idleShutdownTimer) {
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }
  const wp = cachedWorkerPromise;
  cachedWorkerPromise = null;
  if (wp) {
    try {
      const worker = await wp;
      await worker.terminate();
    } catch {
      // ignore termination failure
    }
  }
}

async function recognizeBufferWithTesseract(imageBuffer) {
  const worker = await getOcrWorker();
  try {
    const result = await Promise.race([
      worker.recognize(imageBuffer),
      new Promise((_, reject) => setTimeout(() => reject(new Error('OCR_TIMEOUT')), 15000)),
    ]);
    return {
      text: String(result?.data?.text || '').trim(),
      confidence: Number(result?.data?.confidence || 0),
    };
  } finally {
    scheduleWorkerIdleShutdown();
  }
}

async function recognizeWithCloudOcr(imageBuffer, mimeType) {
  const provider = String(config.ocrProvider || 'tesseract').toLowerCase();
  if (provider === 'google_vision' && config.googleVisionApiKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(config.googleVisionApiKey)}`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requests: [{
            image: { content: imageBuffer.toString('base64') },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
          }],
        }),
      });
      const json = await res.json().catch(() => ({}));
      const fullText = json?.responses?.[0]?.fullTextAnnotation?.text || json?.responses?.[0]?.textAnnotations?.[0]?.description || '';
      if (res.ok && fullText) {
        return { text: fullText.trim(), confidence: 92, engine: 'google_vision' };
      }
    } catch (err) {
      logger.warn('ocr.cloud_fallback', { provider, message: err.message });
    } finally {
      clearTimeout(timer);
    }
  }

  const localRes = await recognizeBufferWithTesseract(imageBuffer);
  return { ...localRes, engine: 'tesseract.js', mimeType };
}

function cleanCandidateName(line) {
  if (!line) return null;
  const cleaned = line
    .replace(/^(name|holder|surname|given names?|s\/o|d\/o|w\/o|father'?s? name)\s*[:\-]?\s*/i, '')
    .replace(/[^A-Za-z\s.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 3 || cleaned.length > 60) return null;
  if (/\b(government|india|republic|driving|licence|license|passport|aadhaar|unique|authority|transport|dob|birth|male|female)\b/i.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function normalizeOcrDigitToken(token) {
  return String(token || '')
    .replace(/[OoQq]/g, '0')
    .replace(/[Il|!]/g, '1')
    .replace(/[Zz]/g, '2')
    .replace(/[Ss]/g, '5')
    .replace(/[Bb]/g, '8');
}

function extractAadhaarFields(text) {
  const normalized = String(text || '');
  const digitsMatches = [...normalized.matchAll(/\b([2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4})\b/g)];
  let maskedNumber = null;
  let verhoeffValid = null;
  let verhoeffRawDigitsExact = false;

  for (const m of digitsMatches) {
    const compact = m[1].replace(/\D/g, '');
    if (compact.length === 12) {
      verhoeffValid = verifyVerhoeffChecksum(compact);
      verhoeffRawDigitsExact = true;
      maskedNumber = `XXXX-XXXX-${compact.slice(-4)}`;
      if (verhoeffValid) break;
    }
  }

  // Fallback for noisy OCR reading e.g. "5432 O198 7654" in a 4-4-4 Aadhaar block
  if (!maskedNumber) {
    const fuzzyMatches = [...normalized.matchAll(/\b([2-9OIlSBZ][0-9OIlSBZ]{3}[\s-][0-9OIlSBZ]{4}[\s-][0-9OIlSBZ]{4})\b/g)];
    for (const fm of fuzzyMatches) {
      const compact = normalizeOcrDigitToken(fm[1]).replace(/\D/g, '');
      if (compact.length === 12 && /^[2-9]/.test(compact)) {
        const fuzzyVerhoeff = verifyVerhoeffChecksum(compact);
        maskedNumber = `XXXX-XXXX-${compact.slice(-4)}`;
        verhoeffValid = fuzzyVerhoeff;
        verhoeffRawDigitsExact = false;
        if (fuzzyVerhoeff) break;
      }
    }
  }

  if (!maskedNumber) {
    const maskedMatch = normalized.match(/\b(?:XXXX|X{4}|\*{4}|xxxx)[\s-]?(?:XXXX|X{4}|\*{4}|xxxx)[\s-]?(\d{4})\b/i);
    if (maskedMatch) {
      maskedNumber = `XXXX-XXXX-${maskedMatch[1]}`;
    }
  }

  const vidMatch = normalized.match(/\bVID\s*[:\-]?\s*(\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4})\b/i);
  const dobMatch = normalized.match(/(?:DOB|Date of Birth|D\.O\.B|Birth)\s*[:\-]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{4})/i);
  const yobMatch = normalized.match(/(?:Year of Birth|YOB)\s*[:\-]?\s*((?:19|20)\d{2})/i);
  const genderMatch = normalized.match(/\b(MALE|FEMALE|TRANSGENDER)\b/i);

  const lines = normalized.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let holderName = null;
  for (let i = 0; i < lines.length; i++) {
    if (/\b(?:DOB|Year of Birth|YOB)\b/i.test(lines[i]) && i > 0) {
      holderName = cleanCandidateName(lines[i - 1]);
      if (holderName) break;
    }
    if (/^To\b/i.test(lines[i]) && i + 1 < lines.length) {
      holderName = cleanCandidateName(lines[i + 1]);
      if (holderName) break;
    }
  }

  return {
    documentType: 'AADHAAR',
    maskedReference: maskedNumber,
    hasMaskedVid: Boolean(vidMatch),
    verhoeffValid,
    verhoeffRawDigitsExact,
    holderName,
    holderDob: dobMatch ? normalizeFlexibleDate(dobMatch[1]) : null,
    birthYear: yobMatch ? yobMatch[1] : null,
    gender: genderMatch ? genderMatch[1].toUpperCase() : null,
  };
}

const INDIAN_STATE_NAMES = {
  AN: 'Andaman and Nicobar Islands', AP: 'Andhra Pradesh', AR: 'Arunachal Pradesh', AS: 'Assam',
  BR: 'Bihar', CG: 'Chhattisgarh', CH: 'Chandigarh', DD: 'Dadra and Nagar Haveli and Daman and Diu',
  DL: 'Delhi', DN: 'Dadra and Nagar Haveli', GA: 'Goa', GJ: 'Gujarat', HP: 'Himachal Pradesh',
  HR: 'Haryana', JH: 'Jharkhand', JK: 'Jammu and Kashmir', KA: 'Karnataka', KL: 'Kerala',
  LA: 'Ladakh', LD: 'Lakshadweep', MH: 'Maharashtra', ML: 'Meghalaya', MN: 'Manipur',
  MP: 'Madhya Pradesh', MZ: 'Mizoram', NL: 'Nagaland', OD: 'Odisha', OR: 'Odisha',
  PB: 'Punjab', PY: 'Puducherry', RJ: 'Rajasthan', SK: 'Sikkim', TN: 'Tamil Nadu',
  TR: 'Tripura', TS: 'Telangana', UK: 'Uttarakhand', UA: 'Uttarakhand', UP: 'Uttar Pradesh',
  WB: 'West Bengal',
};

function normalizeIndianDlCandidate(raw) {
  const rawTrimmed = String(raw || '').trim().toUpperCase();
  const hasExplicitSingleRtoSep = /^[A-Z]{2}[-\s/]+\d[-\s/]/.test(rawTrimmed);
  const cleaned = rawTrimmed.replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 9 || cleaned.length > 18) return cleaned;
  // Keep 2-letter state prefix intact, normalize OCR digit homoglyphs in RTO + year + serial portion
  const state = cleaned.slice(0, 2);
  let rest = cleaned.slice(2);
  // Allow 1-2 digit RTO followed by 1 sub-zone letter (e.g. DL10C..., DL-4C..., TN01Z...)
  const subZoneMatch = rest.match(/^([0-9OIlSBZ]{1,2})([A-Z])([0-9OIlSBZ]{6,14})$/);
  if (subZoneMatch) {
    const rtoNorm = normalizeOcrDigitToken(subZoneMatch[1]);
    const rtoNum = hasExplicitSingleRtoSep ? rtoNorm.padStart(2, '0') : rtoNorm;
    return `${state}${rtoNum}${subZoneMatch[2]}${normalizeOcrDigitToken(subZoneMatch[3])}`;
  }
  rest = normalizeOcrDigitToken(rest);
  // Only zero-pad single-digit RTO when explicitly delimited (e.g. "KL-7/2018/001234" -> "KL072018001234")
  if (hasExplicitSingleRtoSep) {
    const singleRtoYear = rest.match(/^(\d)((?:19|20)\d{2})(\d{4,8})$/);
    if (singleRtoYear) {
      return `${state}0${singleRtoYear[1]}${singleRtoYear[2]}${singleRtoYear[3]}`;
    }
  }
  return `${state}${rest}`;
}

function validateIndianDlFormat(normalizedDl) {
  const clean = normalizeIndianDlCandidate(normalizedDl);
  const stateCode = clean.slice(0, 2);
  if (!INDIAN_STATE_NAMES[stateCode]) {
    return { valid: false, normalized: clean, stateCode, stateName: null, rtoCode: null };
  }
  // Matches: SS RR [C/Z/D] YYYY NNNN..NNNNNNNN (4-8 serial digits) OR legacy SS RR YY NNNN..NNNNNNN
  const std = clean.match(/^([A-Z]{2})(\d{2}[A-Z]?)((?:19|20)\d{2})(\d{4,8})$/);
  if (std) {
    return {
      valid: true,
      normalized: clean,
      stateCode: std[1],
      stateName: INDIAN_STATE_NAMES[std[1]],
      rtoCode: `${std[1]}${std[2]}`,
      issueYear: Number(std[3]),
    };
  }
  const legacy = clean.match(/^([A-Z]{2})(\d{2}[A-Z]?)(\d{2})(\d{4,8})$/);
  if (legacy) {
    const yy = Number(legacy[3]);
    return {
      valid: true,
      normalized: clean,
      stateCode: legacy[1],
      stateName: INDIAN_STATE_NAMES[legacy[1]],
      rtoCode: `${legacy[1]}${legacy[2]}`,
      issueYear: yy >= 50 ? 1900 + yy : 2000 + yy,
    };
  }
  const noYearLegacy = clean.match(/^([A-Z]{2})(\d{1,2}[A-Z]{0,2})(\d{5,12})$/);
  if (noYearLegacy) {
    return {
      valid: true,
      normalized: clean,
      stateCode: noYearLegacy[1],
      stateName: INDIAN_STATE_NAMES[noYearLegacy[1]],
      rtoCode: `${noYearLegacy[1]}${noYearLegacy[2].padStart(2, '0')}`,
      issueYear: null,
    };
  }
  return { valid: false, normalized: clean, stateCode, stateName: INDIAN_STATE_NAMES[stateCode], rtoCode: clean.slice(0, 4) };
}

function extractDrivingLicenceFields(text, isForeign = false) {
  const normalized = String(text || '');

  // Match diverse Indian DL formats across smart-cards, old laminated licences, Form-7, and DigiLocker/Sarathi PDFs
  // Supports optional spaces/slashes/hyphens, 1-2 digit legacy RTOs (KL-7, DL-4C), multi-part serial digits & OCR homoglyphs
  const indianCandidateRe = /\b([A-Za-z]{2}[-\s/]?[0-9OIlSBZ]{1,2}(?:[-\s/]?[A-Za-z])?[-\s/]?(?:(?:19|20)[0-9OIlSBZ]{2}|[0-9OIlSBZ]{2})[-\s/]?[0-9OIlSBZ]{2,5}[-\s/]?[0-9OIlSBZ]{2,6}|[A-Za-z]{2}[-\s/]?[0-9OIlSBZ]{1,2}[-\s/]?[0-9OIlSBZ]{6,13})\b/gi;
  let indianNormalized = null;
  let dlFormatMeta = null;

  for (const m of normalized.matchAll(indianCandidateRe)) {
    const meta = validateIndianDlFormat(m[1].toUpperCase());
    if (meta.valid) {
      indianNormalized = meta.normalized;
      dlFormatMeta = meta;
      break;
    }
    if (!dlFormatMeta && INDIAN_STATE_NAMES[meta.stateCode]) {
      indianNormalized = meta.normalized;
      dlFormatMeta = meta;
    }
  }

  // Also check explicit "DL No" / "Licence No" / "Card No" label, requiring a letter+digit structure or 10+ digits (never capture bare 6-digit PINs)
  const labelledDlMatch = normalized.match(/\b(?:DL(?:\s*No\.?)?|D\.L\.?\s*No\.?|Driving\s*Lic(?:ence|ense)\s*(?:No\.?|Number)|Lic(?:ence|ense)\s*(?:No\.?|Number)|Card\s*No\.?|4d\.)[\s:\-]{0,8}([A-Z0-9][A-Z0-9 \t/-]{4,24})/i);
  const rawLabelled = labelledDlMatch ? labelledDlMatch[1].trim().replace(/[ \t/-]+/g, '').toUpperCase() : null;
  const cleanedLabelled = rawLabelled && /^(?:[A-Z][A-Z0-9]{5,}|\d{10,})$/.test(rawLabelled) && /(?:\D*\d){4,}/.test(rawLabelled)
    ? rawLabelled
    : null;

  if (!indianNormalized && cleanedLabelled && !isForeign) {
    const meta = validateIndianDlFormat(cleanedLabelled);
    indianNormalized = meta.normalized || cleanedLabelled;
    dlFormatMeta = meta;
  }

  const rawDlNumber = indianNormalized || cleanedLabelled || null;
  const maskedReference = rawDlNumber
    ? `${'*'.repeat(Math.max(4, rawDlNumber.length - 4))}${rawDlNumber.slice(-4)}`
    : null;

  const classMatches = [
    ...normalized.matchAll(
      /\b(MCWG|MCWOG|MC WITH GEAR|MC WITHOUT GEAR|M\/CYL(?:\.WG)?|LMV-NT|LMV-TR|LMV|TRANS|HMV|HTV|2W|3W|INVCRG|CAT(?:EGORY)?\s*A[12M]?|CLASS\s*[A-Z0-9]{1,3}|M1|M2|RE|MOTORCYCLE)\b/gi
    ),
  ].map((m) => m[1].toUpperCase());

  const datePat = '(\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}|\\d{4}[-/.]\\d{2}[-/.]\\d{2}|\\d{1,2}[\\s/-]+(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[\\s/-]+\\d{4}|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[\\s/-]+\\d{1,2},?[\\s/-]+\\d{4})';
  const dobMatch = normalized.match(new RegExp(`(?:DOB|D0B|0OB|Date of Birth|D\\.O\\.B|3\\.)\\s*[:\\-]?\\s*${datePat}`, 'i'));
  const issueMatch = normalized.match(new RegExp(`(?:Issue\\s*Date|Date of Issue|DOI|4a\\.)\\s*[:\\-]?\\s*${datePat}`, 'i'));

  // Extract Non-Transport (NT) & Transport (TR) validity separately so expired TR does not invalidate valid NT motorcycle licences
  const ntExpiryMatch = normalized.match(new RegExp(`(?:Validity\\s*\\(?NT\\)?|NT\\s*Va[l1][i1l]d\\s*(?:Till|Upto|To)|Non[-\\s]?Transport(?:\\s*Va[l1][i1l]d(?:\\s*Till|\\s*Upto)?)?|Va[l1][i1l]d\\s*(?:Till|Upto)\\s*\\(?NT\\)?)\\s*[:\\-]?\\s*${datePat}`, 'i'));
  const trExpiryMatch = normalized.match(new RegExp(`(?:Validity\\s*\\(?TR\\)?|TR\\s*Va[l1][i1l]d\\s*(?:Till|Upto|To)|Transport(?:\\s*Va[l1][i1l]d(?:\\s*Till|\\s*Upto)?)?|Va[l1][i1l]d\\s*(?:Till|Upto)\\s*\\(?TR\\)?)\\s*[:\\-]?\\s*${datePat}`, 'i'));
  const genericExpiryMatch = normalized.match(new RegExp(`(?:Va[l1][i1l]d\\s*(?:Till|Upto|To)|Validity|Expiry|Expires|EXP|4b\\.)\\s*[:\\-]?\\s*${datePat}`, 'i'));

  const validNonTransportTill = ntExpiryMatch ? normalizeFlexibleDate(ntExpiryMatch[1]) : null;
  const validTransportTill = trExpiryMatch ? normalizeFlexibleDate(trExpiryMatch[1]) : null;
  const genericExpiresAt = genericExpiryMatch ? normalizeFlexibleDate(genericExpiryMatch[1]) : null;
  const effectiveExpiresAt = validNonTransportTill || genericExpiresAt || validTransportTill || null;

  const nameLineMatch = normalized.match(/(?:Name|Holder|1\.\s*Surname|2\.\s*Given Names?)\s*[:\-]?\s*([A-Za-z][A-Za-z\s.]{2,50})/i);
  const relationMatch = normalized.match(/(?:S\/W\/D\s*of|Father'?s?\s*Name|Husband'?s?\s*Name|S\/O|W\/O|D\/O)\s*[:\-]?\s*([A-Za-z][A-Za-z\s.]{2,50})/i);
  const rtoLineMatch = normalized.match(/\b(?:Issuing\s*Authority|Licensing\s*Authority|RTO|DTO|ARTO|Registering\s*Authority)\s*[:\-]?\s*([A-Za-z0-9\s,.-]{3,45})/i);

  return {
    documentType: isForeign ? 'FOREIGN_DRIVING_LICENCE' : 'INDIAN_DRIVING_LICENCE',
    licenceNumberRaw: rawDlNumber,
    maskedReference,
    dlNumberFormatValid: dlFormatMeta ? dlFormatMeta.valid : null,
    issuingStateCode: dlFormatMeta?.stateCode || null,
    issuingStateName: dlFormatMeta?.stateName || null,
    issuingRto: (rtoLineMatch && rtoLineMatch[1].trim()) || dlFormatMeta?.rtoCode || null,
    vehicleClasses: [...new Set(classMatches)],
    holderName: nameLineMatch ? cleanCandidateName(nameLineMatch[1]) : null,
    fatherOrHusbandName: relationMatch ? cleanCandidateName(relationMatch[1]) : null,
    holderDob: dobMatch ? normalizeFlexibleDate(dobMatch[1]) : null,
    issuedAt: issueMatch ? normalizeFlexibleDate(issueMatch[1]) : null,
    validNonTransportTill,
    validTransportTill,
    expiresAt: effectiveExpiresAt,
  };
}

function extractPassportFields(text) {
  const normalized = String(text || '');
  const lines = normalized.split(/\r?\n/).map((l) => l.replace(/\s+/g, '').toUpperCase()).filter(Boolean);

  // 1. Try ICAO 9303 TD1 (3 lines x 30 chars - Passport Card / National Travel ID)
  for (let i = 0; i < lines.length - 2; i++) {
    const l1 = lines[i];
    const l2 = lines[i + 1];
    const l3 = lines[i + 2];
    if (
      /^[PIACV][A-Z<][A-Z<]{3}[A-Z0-9<]{10,}$/.test(l1) &&
      l1.length >= 26 && l1.length <= 34 &&
      /^\d{6}[0-9<][MFX<]\d{6}[0-9<][A-Z<]{3}/.test(l2) &&
      l2.length >= 26 && l2.length <= 34 &&
      l3.includes('<<') && l3.length >= 16 && l3.length <= 34
    ) {
      const p1 = l1.padEnd(30, '<').slice(0, 30);
      const p2 = l2.padEnd(30, '<').slice(0, 30);
      const p3 = l3.padEnd(30, '<').slice(0, 30);

      const issuingCountry = p1.slice(2, 5).replace(/</g, '');
      const docNumField = p1.slice(5, 14);
      const docNumCheck = p1[14];
      const dobField = p2.slice(0, 6);
      const dobCheck = p2[6];
      const expField = p2.slice(8, 14);
      const expCheck = p2[14];
      const nationality = p2.slice(15, 18).replace(/</g, '');

      const namesRaw = p3.split('<<');
      const surname = (namesRaw[0] || '').replace(/</g, ' ').trim();
      const givenNames = (namesRaw[1] || '').replace(/</g, ' ').trim();
      const holderName = [givenNames, surname].filter(Boolean).join(' ') || null;

      const docCdValid = computeMrzCheckDigit(docNumField) === docNumCheck;
      const dobCdValid = computeMrzCheckDigit(dobField) === dobCheck;
      const expCdValid = computeMrzCheckDigit(expField) === expCheck;
      const mrzValid = docCdValid && dobCdValid && expCdValid;
      const passportNumber = docNumField.replace(/</g, '');

      return {
        documentType: 'PASSPORT',
        mrzDetected: true,
        mrzFormat: 'TD1',
        mrzValid,
        passportNumberRaw: passportNumber,
        maskedReference: passportNumber ? `${'*'.repeat(Math.max(4, passportNumber.length - 4))}${passportNumber.slice(-4)}` : null,
        nationality: nationality || issuingCountry || null,
        issuingCountry: issuingCountry || null,
        holderName,
        holderDob: normalizeMrzDate(dobField, false),
        expiresAt: normalizeMrzDate(expField, true),
      };
    }
  }

  // 2. Try ICAO 9303 TD3 (2x44) and TD2 (2x36) across ALL issuing countries
  let mrzLine1 = null;
  let mrzLine2 = null;
  let mrzFormat = 'TD3';
  for (let i = 0; i < lines.length - 1; i++) {
    const l1 = lines[i];
    if (/^[PIACV][<A-Z][A-Z<]{2,}/.test(l1) && l1.includes('<<') && l1.length >= 28) {
      // Allow up to 1 stray noise line between MRZ line 1 and line 2 from camera glare
      for (let j = i + 1; j <= Math.min(i + 2, lines.length - 1); j++) {
        const l2 = lines[j];
        if (l2.length >= 28 && /^[A-Z0-9<]{28,}$/.test(l2) && /\d{6}/.test(l2)) {
          const isTd2 = l1.length <= 38 && l2.length <= 38;
          mrzFormat = isTd2 ? 'TD2' : 'TD3';
          const padWidth = isTd2 ? 36 : 44;
          mrzLine1 = l1.padEnd(padWidth, '<').slice(0, padWidth);
          mrzLine2 = l2.padEnd(padWidth, '<').slice(0, padWidth);
          break;
        }
      }
      if (mrzLine1 && mrzLine2) break;
    }
  }

  if (mrzLine1 && mrzLine2) {
    const issuingCountry = mrzLine1.slice(2, 5).replace(/</g, '');
    const namesRaw = mrzLine1.slice(5).split('<<');
    const surname = (namesRaw[0] || '').replace(/</g, ' ').trim();
    const givenNames = (namesRaw[1] || '').replace(/</g, ' ').trim();
    const holderName = [givenNames, surname].filter(Boolean).join(' ') || null;

    const docNumField = mrzLine2.slice(0, 9);
    const docNumCheck = mrzLine2[9];
    const nationality = mrzLine2.slice(10, 13).replace(/</g, '');
    const dobField = mrzLine2.slice(13, 19);
    const dobCheck = mrzLine2[19];
    const expField = mrzLine2.slice(21, 27);
    const expCheck = mrzLine2[27];

    const docCdValid = computeMrzCheckDigit(docNumField) === docNumCheck;
    const dobCdValid = computeMrzCheckDigit(dobField) === dobCheck;
    const expCdValid = computeMrzCheckDigit(expField) === expCheck;
    const mrzValid = docCdValid && dobCdValid && expCdValid;

    const passportNumber = docNumField.replace(/</g, '');
    return {
      documentType: 'PASSPORT',
      mrzDetected: true,
      mrzFormat,
      mrzValid,
      passportNumberRaw: passportNumber,
      maskedReference: passportNumber ? `${'*'.repeat(Math.max(4, passportNumber.length - 4))}${passportNumber.slice(-4)}` : null,
      nationality: nationality || issuingCountry || null,
      issuingCountry: issuingCountry || null,
      holderName,
      holderDob: normalizeMrzDate(dobField, false),
      expiresAt: normalizeMrzDate(expField, true),
    };
  }

  // Fallback printed Passport VIZ extraction (supports all international passport date & country styles)
  const datePat = '(\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}|\\d{4}[-/.]\\d{2}[-/.]\\d{2}|\\d{1,2}[\\s/-]+(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[\\s/-]+\\d{4}|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[\\s/-]+\\d{1,2},?[\\s/-]+\\d{4})';
  const ppNoMatch = normalized.match(/(?:Passport\s*(?:No\.?|Number)|Document\s*(?:No\.?|Number)|Pass\.?\s*No\.?)\s*[:\-]?\s*([A-Z0-9]{6,12})/i);
  const dobMatch = normalized.match(new RegExp(`(?:Date of Birth|Birth\\s*Date|DOB)\\s*[:\\-]?\\s*${datePat}`, 'i'));
  const expMatch = normalized.match(new RegExp(`(?:Date of Expiry|Expiry\\s*Date|Expiration|Valid\\s*Until|EXP)\\s*[:\\-]?\\s*${datePat}`, 'i'));
  const issueMatch = normalized.match(new RegExp(`(?:Date of Issue|Issue\\s*Date)\\s*[:\\-]?\\s*${datePat}`, 'i'));
  const natMatch = normalized.match(/(?:Nationality|Country(?:\s*Code)?|Issuing\s*State)\s*[:\-]?\s*([A-Z]{2,20})/i);
  const nameMatch = normalized.match(/(?:Given Names?|Full Name|Surname|Name)\s*[:\-]\s*([A-Za-z][A-Za-z\s.]{2,50})/i);

  let inferredCountry = natMatch ? natMatch[1].toUpperCase() : null;
  if (!inferredCountry) {
    if (/REPUBLIC OF INDIA/i.test(normalized)) inferredCountry = 'IND';
    else if (/UNITED STATES OF AMERICA/i.test(normalized)) inferredCountry = 'USA';
    else if (/UNITED KINGDOM|GREAT BRITAIN/i.test(normalized)) inferredCountry = 'GBR';
    else if (/FEDERAL REPUBLIC OF GERMANY|BUNDESREPUBLIK DEUTSCHLAND|REISEPASS/i.test(normalized)) inferredCountry = 'DEU';
    else if (/COMMONWEALTH OF AUSTRALIA/i.test(normalized)) inferredCountry = 'AUS';
    else if (/JAPAN\s+PASSPORT/i.test(normalized)) inferredCountry = 'JPN';
    else if (/CANADA/i.test(normalized)) inferredCountry = 'CAN';
  }

  const rawPp = ppNoMatch ? ppNoMatch[1].toUpperCase() : null;
  return {
    documentType: 'PASSPORT',
    mrzDetected: false,
    mrzFormat: null,
    mrzValid: null,
    passportNumberRaw: rawPp,
    maskedReference: rawPp ? `${'*'.repeat(Math.max(4, rawPp.length - 4))}${rawPp.slice(-4)}` : null,
    nationality: inferredCountry,
    issuingCountry: inferredCountry,
    holderName: nameMatch ? cleanCandidateName(nameMatch[1]) : null,
    holderDob: dobMatch ? normalizeFlexibleDate(dobMatch[1]) : null,
    issuedAt: issueMatch ? normalizeFlexibleDate(issueMatch[1]) : null,
    expiresAt: expMatch ? normalizeFlexibleDate(expMatch[1]) : null,
  };
}

function extractPanCardFields(text) {
  const normalized = String(text || '');
  const upper = normalized.toUpperCase();
  const hasIncomeTaxHeader = /\b(income\s*tax\s*department|permanent\s*account\s*number|p\.?a\.?n\.?\s*card|e-?pan)\b/i.test(normalized);
  const strictPanMatch = upper.match(/\b([A-Z]{3}[PCFHATBLJG][A-Z]\d{4}[A-Z])\b/);
  const relaxedPanMatch = !strictPanMatch && hasIncomeTaxHeader ? upper.match(/\b([A-Z]{5}\d{4}[A-Z])\b/) : null;
  const panRaw = strictPanMatch?.[1] || relaxedPanMatch?.[1] || null;
  const dobMatch = normalized.match(/(?:DOB|Date of Birth|Birth)\s*[:\-]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{4})/i);
  const nameMatch = normalized.match(/(?:Name)\s*[:\-]\s*([A-Za-z][A-Za-z\s.]{2,50})/i);

  return {
    documentType: 'PAN',
    panNumberValid: Boolean(panRaw),
    hasIncomeTaxHeader,
    maskedReference: panRaw ? `${'*'.repeat(6)}${panRaw.slice(-4)}` : null,
    holderName: nameMatch ? cleanCandidateName(nameMatch[1]) : null,
    holderDob: dobMatch ? normalizeFlexibleDate(dobMatch[1]) : null,
  };
}

function extractOtherGovtIdFields(text) {
  const normalized = String(text || '');
  const upper = normalized.toUpperCase();
  const isVoterId = /\b(election\s*commission\s*of\s*india|elector'?s?\s*photo\s*identity|voter\s*id|\bepic\s*(?:no|number)?\b)\b/i.test(normalized);
  const isAbha = /\b(abha\s*(?:number|address|card)|ayushman\s*bharat\s*health|national\s*health\s*authority)\b/i.test(normalized);
  const isEshram = /\b(e-?shram|ministry\s*of\s*labour)\b/i.test(normalized);
  const isRationCard = /\b(ration\s*card|national\s*food\s*security|public\s*distribution)\b/i.test(normalized);

  const epicMatch = isVoterId ? upper.match(/\b([A-Z]{3}\d{7})\b/) : null;
  let subType = null;
  if (isVoterId) subType = 'VOTER_ID';
  else if (isAbha) subType = 'ABHA_HEALTH_ID';
  else if (isEshram) subType = 'E_SHRAM_CARD';
  else if (isRationCard) subType = 'RATION_CARD';

  const rawRef = epicMatch?.[1] || null;
  return {
    documentType: 'OTHER_GOVERNMENT_DOCUMENT',
    subType,
    hasGovtIdHeader: Boolean(subType),
    maskedReference: rawRef ? `${'*'.repeat(Math.max(4, rawRef.length - 4))}${rawRef.slice(-4)}` : null,
  };
}

/**
 * Scores OCR yield for government identity document text to pick the true upright orientation
 * without letting garbled sideways OCR dilute keyword matching.
 */
function scoreOcrYield(text, confidence = 0) {
  const s = String(text || '');
  const alnum = s.replace(/[^A-Za-z0-9]/g, '').length;
  let score = Math.min(alnum / 40, 2.5) + Number(confidence || 0) / 40;
  if (/(aadhaar|uidai|unique identification|government of india|driving licen|transport|parivahan|passport|republic|nationality|valid till|expiry|date of birth|dob|mcwg|lmv)/i.test(s)) {
    score += 4;
  }
  if (/P<[A-Z<]{3,}|[A-Z]{2}[-\s]?\d{2}[-\s]?(?:19|20)\d{2}|\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/i.test(s)) {
    score += 4;
  }
  return score;
}

async function recognizeRgbaWithOrientationRetry(decodedRgba, pixelStats = null) {
  const basePng = buildOcrReadyPngBuffer(decodedRgba, false);
  const baseRes = await recognizeWithCloudOcr(basePng, 'image/png');
  let best = {
    text: baseRes.text || '',
    confidence: Number(baseRes.confidence || 0),
    engine: baseRes.engine || 'tesseract.js',
    orientationDeg: 0,
    yieldScore: scoreOcrYield(baseRes.text, baseRes.confidence),
  };

  // Run dark-mode inversion pass alongside 0deg when dark theme UI / low-brightness banner detected
  let darkInvText = '';
  if (pixelStats?.darkUiRatio >= 0.12 || pixelStats?.meanBrightness < 110) {
    const invPng = buildOcrReadyPngBuffer(decodedRgba, true);
    const invRes = await recognizeWithCloudOcr(invPng, 'image/png');
    if (invRes.text) {
      darkInvText = invRes.text;
      best.confidence = Math.max(best.confidence, Number(invRes.confidence || 0));
      const invYield = scoreOcrYield(invRes.text, invRes.confidence);
      if (invYield > best.yieldScore) {
        best.yieldScore = invYield;
      }
    }
  }

  // Only skip orientation trials when 0deg already produced high-yield readable text
  const baseAlnum = best.text.replace(/[^A-Za-z0-9]/g, '').length;
  const darkAlnum = darkInvText.replace(/[^A-Za-z0-9]/g, '').length;
  if (best.yieldScore < 5.0 || (baseAlnum < 30 && darkAlnum < 30)) {
    for (const deg of [90, 270, 180]) {
      const rotated = rotateRgbaBuffer(decodedRgba, deg);
      const rotPng = buildOcrReadyPngBuffer(rotated, false);
      const rotRes = await recognizeWithCloudOcr(rotPng, 'image/png');
      const rotScore = scoreOcrYield(rotRes.text, rotRes.confidence);
      if (rotScore > best.yieldScore) {
        best = {
          text: rotRes.text || '',
          confidence: Number(rotRes.confidence || 0),
          engine: rotRes.engine || best.engine,
          orientationDeg: deg,
          yieldScore: rotScore,
        };
      }
    }
  }

  // Try binarized pass if yield low OR if no explicit document heading/identifier extracted yet (e.g. colored DigiLocker header/watermark)
  const hasExplicitDocHeading = /(dr[i1l]v[i1l]ng\s*l[i1l]cen|aadhaa?r|uidai|passport|p<[a-z]{3}|[A-Za-z]{2}[-\s]?\d{2}[-\s]?(?:19|20)\d{2})/i.test(best.text);
  let binExtraText = '';
  if (best.yieldScore < 4.5 || !hasExplicitDocHeading) {
    const targetRgba = best.orientationDeg ? rotateRgbaBuffer(decodedRgba, best.orientationDeg) : decodedRgba;
    const binPng = buildOcrReadyPngBuffer(targetRgba, false, true);
    const binRes = await recognizeWithCloudOcr(binPng, 'image/png');
    const binScore = scoreOcrYield(binRes.text, binRes.confidence);
    if (binRes.text) binExtraText = binRes.text;
    if (binScore > best.yieldScore) {
      best = {
        ...best,
        text: binRes.text || best.text,
        confidence: Math.max(best.confidence, Number(binRes.confidence || 0)),
        yieldScore: binScore,
      };
    }
  }

  // Include dark inverted / binarized text when it uncovered colored headers/numbers missed on Pass 0
  const mergedText = best.orientationDeg === 0
    ? [...new Set([best.text, darkInvText, binExtraText].filter(Boolean))].join('\n')
    : [best.text, binExtraText].filter(Boolean).join('\n');

  return {
    text: mergedText,
    confidence: best.confidence,
    engine: best.engine,
    orientationDeg: best.orientationDeg,
  };
}

/**
 * Layer 3: Runs OCR on uploaded images / embedded PDF images and merges with PDF text layer.
 * Runs OCR on embedded PDF images whenever text layer does not already contain clear structured ID text.
 */
async function runDocumentOcr({ integrity, rawBuffer }) {
  const texts = [];
  let maxConfidence = 0;
  let engineUsed = 'pdf_text_extractor';
  let orientationDeg = 0;

  if (integrity.pdfText) {
    texts.push(integrity.pdfText);
    maxConfidence = 90;
  }

  const pdfYield = integrity.pdfText ? scoreOcrYield(integrity.pdfText, 90) : 0;

  const pdfHasCoreIdText = /\b(?:[A-Z]{2}[-\s]?\d{2}[-\s]?(?:19|20)\d{2}[-\s]?\d{5,8}|\d{4}\s?\d{4}\s?\d{4})\b/i.test(
    integrity.pdfText || ''
  );

  if (integrity.decodedRgba) {
    const imgRes = await recognizeRgbaWithOrientationRetry(integrity.decodedRgba, integrity.pixelStats);
    if (imgRes.text) texts.push(imgRes.text);
    maxConfidence = Math.max(maxConfidence, imgRes.confidence || 0);
    engineUsed = imgRes.engine || 'tesseract.js';
    orientationDeg = imgRes.orientationDeg || 0;
  } else if (
    Array.isArray(integrity.embeddedImages) &&
    integrity.embeddedImages.length > 0 &&
    (pdfYield < 7.0 || !pdfHasCoreIdText)
  ) {
    // Scanned / Sarathi / hybrid multi-page PDF: run OCR across up to 3 largest embedded images
    for (const emb of integrity.embeddedImages.slice(0, 3)) {
      const res = emb.decodedRgba
        ? await recognizeRgbaWithOrientationRetry(emb.decodedRgba, null)
        : await recognizeWithCloudOcr(emb.buffer, emb.mimeType);
      if (res.text) texts.push(res.text);
      maxConfidence = Math.max(maxConfidence, res.confidence || 0);
      engineUsed = res.engine || 'tesseract.js';
      if (res.orientationDeg) orientationDeg = res.orientationDeg;
    }
  } else if (!integrity.pdfText && rawBuffer) {
    const res = await recognizeWithCloudOcr(rawBuffer, integrity.detectedMime);
    if (res.text) texts.push(res.text);
    maxConfidence = Math.max(maxConfidence, res.confidence || 0);
    engineUsed = res.engine || 'tesseract.js';
  }

  const combinedText = texts.join('\n').trim();
  return {
    text: combinedText,
    confidence: Number(maxConfidence.toFixed(1)),
    engine: engineUsed,
    orientationDeg,
  };
}

module.exports = {
  verifyVerhoeffChecksum,
  computeMrzCheckDigit,
  normalizeOcrDigitToken,
  runDocumentOcr,
  extractAadhaarFields,
  extractDrivingLicenceFields,
  extractPassportFields,
  extractPanCardFields,
  extractOtherGovtIdFields,
  validateIndianDlFormat,
  INDIAN_STATE_NAMES,
  shutdownOcrEngine,
};
