const CODE_AND_APP_TOKENS = [
  /\bvisual studio code\b/i,
  /\blocalhost:\d+\b/i,
  /\b127\.0\.0\.1:\d+\b/,
  /\b(import|export)\s+(default|const|function|\{|\*)/,
  /\b(const|let|var)\s+[a-zA-Z_$][\w$]*\s*=/,
  /\bfunction\s+[a-zA-Z_$][\w$]*\s*\(/,
  /\bconsole\.(log|error|warn)\b/,
  /\b(useState|useEffect|useCallback|useMemo|useRef|className|onClick|aria-label)\b/,
  /\b(module\.exports|require\s*\(|async\s+function|await\s+)\b/,
  /=>\s*\{?/,
  /<\/?(div|span|button|input|section|main|header|script|style|svg)\b/i,
  /\b(SELECT|INSERT|UPDATE|CREATE TABLE|ALTER TABLE)\s+[A-Z_*]/,
  /\.(jsx|tsx|py|java|cpp|json|css|prisma|sql)\b/i,
  /\b(Explorer|Problems|Debug Console|Source Control|Run and Debug|Extensions)\b/,
  /\b(Drag\s*&\s*drop|Choose File|Upload Required Documents|Verification Stage|Ask Gemini)\b/i,
];

function detectCodeOrUiSignals(text) {
  const src = String(text || '');
  let codeTokenHits = 0;
  for (const re of CODE_AND_APP_TOKENS) {
    if (re.test(src)) codeTokenHits++;
  }

  const bracketLines = (src.match(/[{};]\s*$/gm) || []).length;

  // Require clear multi-signal code/IDE/app-UI evidence so noisy ID-card OCR punctuation never triggers a false rejection
  const isCodeOrUi =
    codeTokenHits >= 2 ||
    (codeTokenHits >= 1 && bracketLines >= 3);

  return {
    isCodeOrUi,
    codeTokenHits,
    bracketLines,
  };
}

function scoreDocumentTypes(ocrText, extracted, qrInspection = null) {
  const t = String(ocrText || '');
  const hasExplicitDlHeader = /\b(ministry of road transport|road transport\s*(?:&|and)\s*highways|morth|parivahan|sarathi|motor\s*dr[i1l]v[i1l]ng\s*l[i1l]cen[csgeo]e|dr[i1l]v[i1l]ng\s*l[i1l]cen[csgeo]e|transport department|licensing authority|powered by digilocker|class of vehicle|non[-\s]?transport|d\.?l\.?\s*no\.?)\b/i.test(t) || Boolean(extracted?.drivingLicence?.licenceNumberRaw) || Boolean(qrInspection?.isDlQr);
  const hasExplicitAadhaarHeader = /\b(unique identification authority|uidai|e-?aadhaa?r|mera aadhaa?r|maadhaa?r|aadhaa?r|ovse)\b/i.test(t);
  const hasExplicitPanHeader = Boolean(extracted?.panCard?.hasIncomeTaxHeader || extracted?.panCard?.panNumberValid || qrInspection?.isPanQr);
  const hasExplicitOtherGovtHeader = Boolean(extracted?.otherGovtId?.hasGovtIdHeader || qrInspection?.isOtherGovtQr);
  const nonAadhaarGovDoc = (hasExplicitDlHeader || hasExplicitPanHeader || hasExplicitOtherGovtHeader) && !hasExplicitAadhaarHeader;

  // Aadhaar signals
  let aadhaarScore = 0;
  if (/\bunique identification authority\b|\buidai\b/i.test(t)) aadhaarScore += 3;
  if (/\b(e-?aadhaa?r|mera aadhaa?r|maadhaa?r|aadhaa?r|ovse)\b/i.test(t)) aadhaarScore += 3;
  if ((/\bgovernment of india\b|\bgovt\.?\s*of india\b/i.test(t)) && !nonAadhaarGovDoc) {
    aadhaarScore += 1.5;
  }
  if (/\b(enrolment|enrollment|year of birth|yob)\b/i.test(t)) aadhaarScore += 1;
  else if (/\b(dob|male|female)\b/i.test(t) && !nonAadhaarGovDoc) aadhaarScore += 1;
  if (extracted?.aadhaar?.maskedReference) aadhaarScore += extracted.aadhaar.verhoeffValid ? 3 : 2;
  if (extracted?.aadhaar?.hasMaskedVid) aadhaarScore += 1.5;
  if (qrInspection?.isAadhaarSecureQr) aadhaarScore += 4.5;

  // Driving Licence signals (Indian & International)
  let dlScore = 0;
  let indianDlSignals = 0;
  let foreignDlSignals = 0;

  if (/\b(motor\s*dr[i1l]v[i1l]ng\s*l[i1l]cen[csgeo]+|dr[i1l]v[i1l]ng\s*l[i1l]cen[csgeo]+|drivinglicen[csg]e|driver'?s?\s*licen[csg]e|international driving permit|permis de conduire|führerschein|fuhrerschein|d\.?l\.?\s*no\.?)\b/i.test(t)) {
    dlScore += 3;
  }
  if (/\b(indian\s*union\s*driving|union\s*of\s*india|transport\s*department|regional\s*transport|licensing\s*authority|registering\s*authority|form\s*[- ]?[67]|rto|dto|arto|sdm|motor vehicles act|authoris[ed]*\s*to\s*drive|authorized\s*to\s*drive|class of vehicle|two[-\s]?wheeler)\b/i.test(t)) {
    dlScore += 2.5;
    indianDlSignals += 2;
  }
  if (/\b(ministry of road transport|road transport\s*(?:&|and)\s*highways|morth|parivahan|sarathi|state motor vehicle|digilocker\s*verified|powered by digilocker|it act,?\s*2000)\b/i.test(t)) {
    dlScore += 2.5;
    indianDlSignals += 2;
  }
  if (qrInspection?.isDlQr) {
    dlScore += 3.5;
    indianDlSignals += 2;
  }
  if (/\b(mcwg|mcwog|m\/cyl|mc with gear|mc without gear|lmv-nt|lmv-tr|lmv|non[-\s]?transport|valid till|valid upto|validity|blood group|cov|invcrg|badge\s*no|issue date|date of issue|s\/w\/d)\b/i.test(t)) {
    dlScore += 2;
    indianDlSignals += 1;
  }
  if (/\b(dvla|dmv|class m|motorcycle|endorsement|idp|license class)\b/i.test(t)) {
    dlScore += 1.5;
    foreignDlSignals += 1.5;
  }
  if (extracted?.drivingLicence?.licenceNumberRaw) {
    dlScore += 3;
    if (extracted.drivingLicence.dlNumberFormatValid) {
      indianDlSignals += 2;
    } else {
      foreignDlSignals += 1;
    }
  }

  // Passport signals (India & all foreign issuing countries)
  let passportScore = 0;
  if (extracted?.passport?.mrzDetected) passportScore += 4;
  if (/\b(passport|passeport|reisepass|pasaporte|passaporto)\b/i.test(t)) passportScore += 3;
  if (/\b(republic of india|united states|united kingdom|european union|commonwealth of australia|nationality|place of issue|place of birth|date of expiry|date of expiration|surname|given names?)\b/i.test(t)) {
    passportScore += 1.5;
  }
  if (/\bp<[a-z0-9<]{3}/i.test(t)) passportScore += 3;
  if (extracted?.passport?.passportNumberRaw) passportScore += 2.5;
  if (qrInspection?.isPassportQr) passportScore += 4;

  // PAN Card signals
  let panScore = 0;
  if (/\bincome\s*tax\s*department\b/i.test(t)) panScore += 3.5;
  if (/\b(permanent\s*account\s*number|p\.?a\.?n\.?\s*card|e-?pan)\b/i.test(t)) panScore += 3.5;
  if (extracted?.panCard?.panNumberValid) panScore += 3.5;
  if (qrInspection?.isPanQr) panScore += 4.5;

  // Other Government ID signals (Voter ID, ABHA, e-Shram, Ration Card)
  let otherGovtScore = 0;
  if (/\b(election\s*commission\s*of\s*india|elector'?s?\s*photo\s*identity|voter\s*id|\bepic\s*(?:no|number)\b)\b/i.test(t)) otherGovtScore += 3.5;
  if (/\b(abha\s*(?:number|address|card)|ayushman\s*bharat\s*health|e-?shram|ration\s*card|national\s*food\s*security)\b/i.test(t)) otherGovtScore += 3.5;
  if (extracted?.otherGovtId?.maskedReference) otherGovtScore += 2.5;
  if (qrInspection?.isOtherGovtQr) otherGovtScore += 4.0;

  return {
    AADHAAR: Number(aadhaarScore.toFixed(1)),
    INDIAN_DRIVING_LICENCE: Number((dlScore + (indianDlSignals >= foreignDlSignals ? 0.5 : 0)).toFixed(1)),
    FOREIGN_DRIVING_LICENCE: Number((dlScore + (foreignDlSignals > indianDlSignals ? 0.5 : 0)).toFixed(1)),
    PASSPORT: Number(passportScore.toFixed(1)),
    PAN: Number(panScore.toFixed(1)),
    OTHER_GOVERNMENT_DOCUMENT: Number(otherGovtScore.toFixed(1)),
  };
}

function toExpectedDocumentType(slot) {
  switch (slot) {
    case 'AADHAAR_CARD':
    case 'IDENTITY':
      return 'AADHAAR';
    case 'DRIVING_LICENCE':
    case 'DRIVING_LICENCE_FRONT':
    case 'DRIVING_LICENCE_BACK':
    case 'FOREIGN_DRIVING_LICENCE':
    case 'IDP':
      return 'DRIVING_LICENCE';
    case 'PASSPORT':
      return 'PASSPORT';
    default:
      return 'GOVERNMENT_DOCUMENT';
  }
}

function toCanonicalDocumentType(docClass) {
  switch (docClass) {
    case 'AADHAAR':
      return 'AADHAAR';
    case 'INDIAN_DRIVING_LICENCE':
    case 'FOREIGN_DRIVING_LICENCE':
    case 'DRIVING_LICENCE':
      return 'DRIVING_LICENCE';
    case 'PASSPORT':
      return 'PASSPORT';
    case 'PAN':
    case 'PAN_CARD':
      return 'PAN';
    case 'OTHER_GOVERNMENT_DOCUMENT':
    case 'OTHER_GOVERNMENT_ID':
      return 'OTHER_GOVERNMENT_DOCUMENT';
    case 'AMBIGUOUS':
      return 'AMBIGUOUS';
    default:
      return 'UNKNOWN';
  }
}

function getExpectedClassesForSlot(slot) {
  switch (slot) {
    case 'AADHAAR_CARD':
      return ['AADHAAR'];
    case 'DRIVING_LICENCE_FRONT':
    case 'DRIVING_LICENCE_BACK':
      return ['INDIAN_DRIVING_LICENCE', 'FOREIGN_DRIVING_LICENCE'];
    case 'FOREIGN_DRIVING_LICENCE':
    case 'IDP':
      return ['FOREIGN_DRIVING_LICENCE', 'INDIAN_DRIVING_LICENCE'];
    case 'PASSPORT':
      return ['PASSPORT'];
    default:
      return ['AADHAAR', 'INDIAN_DRIVING_LICENCE', 'FOREIGN_DRIVING_LICENCE', 'PASSPORT'];
  }
}

function friendlyDocLabel(docClass) {
  switch (docClass) {
    case 'AADHAAR':
      return 'Aadhaar Card';
    case 'INDIAN_DRIVING_LICENCE':
    case 'FOREIGN_DRIVING_LICENCE':
    case 'DRIVING_LICENCE':
      return 'Driving Licence';
    case 'PASSPORT':
      return 'Passport';
    case 'PAN':
    case 'PAN_CARD':
      return 'PAN Card';
    case 'OTHER_GOVERNMENT_DOCUMENT':
    case 'OTHER_GOVERNMENT_ID':
      return 'Other Government Document';
    case 'AMBIGUOUS':
      return 'Ambiguous Document';
    default:
      return 'Government Document';
  }
}

function collectClassificationEvidence({ ocrText, extracted, qrInspection, codeCheck, integrity }) {
  const t = String(ocrText || '');
  const evidence = [];
  if (/\b(unique identification authority|uidai)\b/i.test(t)) evidence.push('heading:uidai');
  if (/\b(e-?aadhaa?r|mera aadhaa?r|maadhaa?r|aadhaa?r)\b/i.test(t)) evidence.push('heading:aadhaar');
  if (extracted?.aadhaar?.maskedReference) {
    evidence.push(extracted.aadhaar.verhoeffValid ? 'pattern:aadhaar_12digit_verhoeff_valid' : 'pattern:aadhaar_masked_or_uid');
  }
  if (qrInspection?.isAadhaarSecureQr) evidence.push(`qr_metadata:${qrInspection.qrFormat || 'UIDAI_QR'}`);

  if (/\b(driving\s*licen[csgeo]+|motor\s*driving\s*licen|international driving permit)\b/i.test(t)) evidence.push('heading:driving_licence');
  if (/\b(ministry of road transport|morth|parivahan|sarathi|transport department|rto)\b/i.test(t)) evidence.push('authority:transport_rto_morth');
  if (extracted?.drivingLicence?.licenceNumberRaw) {
    evidence.push(extracted.drivingLicence.dlNumberFormatValid ? 'pattern:indian_dl_number' : 'pattern:licence_number');
  }
  if (Array.isArray(extracted?.drivingLicence?.vehicleClasses) && extracted.drivingLicence.vehicleClasses.length > 0) {
    evidence.push(`labels:vehicle_classes(${extracted.drivingLicence.vehicleClasses.join(',')})`);
  }
  if (qrInspection?.isDlQr) evidence.push(`qr_metadata:${qrInspection.qrFormat || 'DL_QR'}`);

  if (extracted?.passport?.mrzDetected) {
    evidence.push(extracted.passport.mrzValid ? `structure:mrz_${extracted.passport.mrzFormat}_valid` : 'structure:mrz_detected');
  }
  if (/\b(passport|passeport|reisepass|pasaporte|passaporto)\b/i.test(t)) evidence.push('heading:passport');
  if (extracted?.passport?.passportNumberRaw) evidence.push('pattern:passport_number');
  if (qrInspection?.isPassportQr) evidence.push(`qr_metadata:${qrInspection.qrFormat || 'PASSPORT_QR'}`);

  if (extracted?.panCard?.hasIncomeTaxHeader) evidence.push('heading:income_tax_pan');
  if (extracted?.panCard?.panNumberValid) evidence.push('pattern:pan_10char');
  if (qrInspection?.isPanQr) evidence.push('qr_metadata:PAN_QR');

  if (extracted?.otherGovtId?.subType) evidence.push(`heading:${extracted.otherGovtId.subType.toLowerCase()}`);
  if (qrInspection?.isOtherGovtQr) evidence.push('qr_metadata:OTHER_GOVT_QR');

  if (codeCheck?.isCodeOrUi) evidence.push(`forensics:code_or_ui_hits(${codeCheck.codeTokenHits})`);
  if ((integrity?.pixelStats?.darkUiRatio || 0) >= 0.45) evidence.push('forensics:dark_ui_capture');
  if (integrity?.forensicSignals?.screenshotMetadataDetected) evidence.push('forensics:screenshot_metadata');
  return evidence;
}

function calibrateConfidence({ topScore, hasProof, qrInspection, hasCryptographicMrz }) {
  if (qrInspection?.cryptographicProof || hasCryptographicMrz) {
    return 0.99;
  }
  if (!hasProof && topScore < 2.0) {
    return Math.max(0.05, Number(Math.min(0.42, topScore / 5).toFixed(2)));
  }
  const normalized = Math.min(0.96, 0.35 + (topScore / 11) * 0.61);
  return Number(normalized.toFixed(2));
}

function withArticle(label) {
  return /^[AEIOU]/i.test(label) ? `an ${label}` : `a ${label}`;
}

function buildMismatchMessage(expectedType, detectedType) {
  const expectedLabel = friendlyDocLabel(expectedType);
  const detectedLabel = friendlyDocLabel(detectedType);
  return `Invalid Document: You uploaded ${withArticle(detectedLabel)} in the ${expectedLabel} field instead of ${withArticle(expectedLabel)}. Please upload your ${expectedLabel}.`;
}

function slotSpecificInvalidMessage(expectedSlot, detailPrefix = '', reasonKind = 'generic') {
  const expectedType = toExpectedDocumentType(expectedSlot);
  if (expectedSlot === 'AADHAAR_CARD') {
    if (reasonKind === 'slot_mismatch') {
      return detailPrefix
        ? `Invalid Document: ${detailPrefix} Please upload your genuine Aadhaar Card in the Aadhaar Card field.`
        : 'Invalid document. Please upload your genuine Aadhaar document.';
    }
    if (reasonKind === 'unrecognized') {
      return 'The uploaded file is not recognized as an Aadhaar document.';
    }
    return `${detailPrefix ? `${detailPrefix} ` : ''}The uploaded file could not be authenticated as a valid Aadhaar document. Please upload a supported official document.`;
  }
  if (expectedType === 'DRIVING_LICENCE') {
    if (reasonKind === 'slot_mismatch') {
      return detailPrefix
        ? `Invalid Document: ${detailPrefix} Please upload your genuine Driving Licence in the Driving Licence field.`
        : 'Invalid Document: Please upload a genuine Driving Licence in the Driving Licence field.';
    }
    if (reasonKind === 'unrecognized') {
      return 'Could not recognize this file as a Driving Licence. Upload a clearer photo/PDF, or verify using Licence Number or Scan QR.';
    }
    return `${detailPrefix ? `${detailPrefix} ` : ''}Please upload a genuine Driving Licence for this verification slot.`;
  }
  if (expectedSlot === 'PASSPORT') {
    if (reasonKind === 'slot_mismatch') {
      return detailPrefix
        ? `Invalid Document: ${detailPrefix} Please upload your genuine Passport in the Passport field.`
        : 'Invalid Document: Please upload a genuine Passport in the Passport field.';
    }
    return `${detailPrefix ? `${detailPrefix} ` : ''}Uploaded file could not be recognized as a valid Passport.`;
  }
  return `${detailPrefix ? `${detailPrefix} ` : ''}Your document could not be authenticated. Please upload a valid document.`;
}

function hasStructuralProof(docClass, ocrText, extracted, qrInspection = null) {
  const t = String(ocrText || '');
  if (docClass === 'AADHAAR') {
    const a = extracted?.aadhaar || {};
    return Boolean(
      a.maskedReference ||
        a.hasMaskedVid ||
        qrInspection?.isAadhaarSecureQr ||
        (/\b(uidai|unique identification authority|e-?aadhaa?r|maadhaa?r|aadhaa?r)\b/i.test(t) &&
          (Boolean(a.holderDob || a.birthYear || a.gender || a.holderName) ||
            /\b(enrolment|enrollment|address|government of india|govt\.?\s*of india|resident|help@uidai\.gov\.in|1947|c\/o|s\/o|w\/o|d\/o)\b/i.test(t) ||
            /\b\d{6}\b/.test(t)))
    );
  }
  if (docClass === 'INDIAN_DRIVING_LICENCE' || docClass === 'FOREIGN_DRIVING_LICENCE') {
    const dl = extracted?.drivingLicence || {};
    return Boolean(
      dl.licenceNumberRaw ||
        (qrInspection?.isDlQr &&
          Boolean(
            qrInspection.dlNormalized ||
              qrInspection.holderName ||
              qrInspection.signedFormat ||
              /parivahan|sarathi|digilocker|morth/i.test(qrInspection.issuerAuthority || '')
          )) ||
        (/\b(motor\s*dr[i1l]v[i1l]ng\s*l[i1l]cen[csgeo]e|dr[i1l]v[i1l]ng\s*l[i1l]cen[csgeo]e|drivinglicen[csg]e|driver'?s?\s*licen[csg]e|international driving permit|permis de conduire|führerschein|ministry of road transport|morth|parivahan|sarathi|powered by digilocker)\b/i.test(t) &&
          (Boolean(dl.holderDob) ||
            Boolean(dl.expiresAt) ||
            Boolean(dl.validNonTransportTill) ||
            Boolean(dl.issuedAt) ||
            Boolean(dl.holderName) ||
            Boolean(dl.fatherOrHusbandName) ||
            Boolean(dl.issuingRto) ||
            (Array.isArray(dl.vehicleClasses) && dl.vehicleClasses.length > 0) ||
            /\b[A-Z]{2}[-\s]?\d{2}\b/.test(t) ||
            /\b\d{2}[-/.]\d{2}[-/.]\d{4}\b/.test(t)))
    );
  }
  if (docClass === 'PASSPORT') {
    const pp = extracted?.passport || {};
    const hasPassportKeyword = /\b(passport|passeport|reisepass|pasaporte|passaporto)\b/i.test(t);
    return Boolean(
      pp.mrzDetected ||
        qrInspection?.isPassportQr ||
        (pp.passportNumberRaw && (hasPassportKeyword || Boolean(pp.issuingCountry || pp.nationality || pp.expiresAt))) ||
        (hasPassportKeyword && Boolean(pp.holderDob || pp.expiresAt || pp.issuedAt || pp.holderName || pp.nationality || pp.issuingCountry))
    );
  }
  if (docClass === 'PAN' || docClass === 'PAN_CARD') {
    const pan = extracted?.panCard || {};
    return Boolean(pan.panNumberValid || pan.hasIncomeTaxHeader || qrInspection?.isPanQr);
  }
  if (docClass === 'OTHER_GOVERNMENT_DOCUMENT' || docClass === 'OTHER_GOVERNMENT_ID') {
    const oth = extracted?.otherGovtId || {};
    return Boolean(oth.hasGovtIdHeader || oth.maskedReference || qrInspection?.isOtherGovtQr);
  }
  return false;
}

function detectDocumentSide(docClass, ocrText, pageCount = 1) {
  const t = String(ocrText || '');
  if (docClass === 'AADHAAR') {
    const hasFront = /\b(dob|date of birth|year of birth|yob|male|female|government of india)\b/i.test(t);
    const hasBack = /\b(address|help@uidai\.gov\.in|1947|c\/o|s\/o|w\/o|d\/o)\b/i.test(t) && /\b\d{6}\b/.test(t);
    if ((pageCount >= 2 && (hasFront || hasBack)) || (hasFront && hasBack)) return 'FRONT_AND_BACK';
    if (hasBack && !hasFront) return 'BACK';
    if (hasFront) return 'FRONT';
    return 'SINGLE';
  }
  if (docClass === 'INDIAN_DRIVING_LICENCE' || docClass === 'FOREIGN_DRIVING_LICENCE') {
    const hasFront = /\b(dob|date of birth|issue date|valid till|holder|name)\b/i.test(t);
    const hasBack = /\b(cov|class of vehicle|mcwg|mcwog|lmv|endorsement|emergency)\b/i.test(t);
    if (pageCount >= 2 || (hasFront && hasBack)) return 'FRONT_AND_BACK';
    if (hasBack && !hasFront) return 'BACK';
    return 'FRONT';
  }
  if (docClass === 'PASSPORT') {
    return pageCount >= 2 ? 'MULTI_PAGE' : 'DATA_PAGE';
  }
  return 'SINGLE';
}

/**
 * Layer 2/3: Strict multi-signal document type detection & screenshot/code/blurry/mismatch rejection.
 * Security rule: Code/IDE/UI tokens and unverified dark-UI captures are NEVER bypassed by stray keywords,
 * while genuine phone photos (front, back, rotated, multi-page PDF) are permitted when ID structure is present.
 */
function classifyDocument({ expectedSlot, originalName: _originalName, integrity, ocrText, extracted, qrInspection = null }) {
  const text = String(ocrText || '').trim();
  const alnumCount = text.replace(/[^a-zA-Z0-9]/g, '').length;
  const scores = scoreDocumentTypes(text, extracted, qrInspection);
  const expectedDocumentType = toExpectedDocumentType(expectedSlot);

  const sortedClasses = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topClass, topScore] = sortedClasses[0];
  const codeCheck = detectCodeOrUiSignals(text);
  const hasCryptographicMrz = Boolean(extracted?.passport?.mrzDetected && extracted?.passport?.mrzValid);
  const classificationEvidence = collectClassificationEvidence({
    ocrText: text,
    extracted,
    qrInspection,
    codeCheck,
    integrity,
  });

  // 0. Block unsafe / SSRF / malicious URI schemes embedded in QR codes immediately
  if (qrInspection?.reasonCode === 'SSRF_PRIVATE_OR_LOOPBACK_URL' || qrInspection?.reasonCode === 'UNSAFE_QR_URI_SCHEME') {
    const reason = qrInspection.message || 'Uploaded QR contains an unsafe or disallowed URL.';
    return {
      accepted: false,
      workflowState: 'DOCUMENT_REJECTED',
      expectedDocumentType,
      detectedType: 'UNSAFE_QR_URL',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.1,
      classificationEvidence,
      classificationReason: reason,
      status: 'INVALID_DOCUMENT',
      reasonCode: qrInspection.reasonCode,
      message: reason,
      scores,
    };
  }

  // 1. NEVER allow code editors, terminals, or web-app UI screenshots — even if the code discusses Aadhaar/DL/Passport!
  if (codeCheck.isCodeOrUi && !hasCryptographicMrz) {
    const msg = slotSpecificInvalidMessage(
      expectedSlot,
      'Uploaded file appears to be a code editor, terminal, or website screenshot.'
    );
    return {
      accepted: false,
      workflowState: 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType,
      detectedType: 'CODE_OR_APP_SCREENSHOT',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.1,
      classificationEvidence,
      classificationReason: 'Detected IDE, code syntax, or web application interface elements instead of a government document.',
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'CODE_OR_APP_SCREENSHOT',
      message: msg,
      scores,
      codeCheck,
    };
  }

  // 2. Dark-mode UI / screen capture pixel forensics — allow genuine camera photos on dark desks when ID signals are strong
  const darkRatio = integrity?.pixelStats?.darkUiRatio || 0;
  if (darkRatio >= 0.45 && topScore < 2.5 && !hasCryptographicMrz) {
    const msg = slotSpecificInvalidMessage(
      expectedSlot,
      'Dark-screen captures and UI screenshots cannot be accepted.'
    );
    return {
      accepted: false,
      workflowState: 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType,
      detectedType: 'SCREEN_CAPTURE_DARK_UI',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.12,
      classificationEvidence,
      classificationReason: 'Image matches dark UI screen-capture forensics with insufficient government identity structure.',
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'SCREENSHOT_REJECTED',
      message: msg,
      scores,
    };
  }

  // 3. Blurry or Unreadable / Blank image check -> NEEDS_REVIEW (low-quality image)
  const sharpness = integrity?.pixelStats?.sharpnessScore;
  if (integrity?.detectedMime && integrity.detectedMime !== 'application/pdf' && typeof sharpness === 'number' && sharpness < 1.2 && alnumCount < 20 && topScore < 2.5) {
    return {
      accepted: false,
      needsReview: true,
      workflowState: 'NEEDS_REVIEW',
      expectedDocumentType,
      detectedType: 'BLURRY_OR_UNREADABLE',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.15,
      classificationEvidence: [...classificationEvidence, 'quality:low_sharpness_blurry'],
      classificationReason: 'Image sharpness and readable text yield are too low to classify reliably.',
      status: 'NEEDS_REVIEW',
      reasonCode: 'DOCUMENT_BLURRY',
      message: 'Unable to Read Document: Please upload a clearer, in-focus image.',
      scores,
    };
  }

  // Fallback when uploaded file has a recognizable QR or clear non-blank signals
  if (alnumCount < 12 && topScore < 2 && !(qrInspection?.isDlQr || qrInspection?.isAadhaarSecureQr || qrInspection?.isPassportQr || qrInspection?.isPanQr || qrInspection?.isOtherGovtQr)) {
    return {
      accepted: false,
      workflowState: 'DOCUMENT_REJECTED',
      expectedDocumentType,
      detectedType: 'UNREADABLE_OR_BLANK',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.1,
      classificationEvidence: [...classificationEvidence, 'quality:insufficient_text_and_qr'],
      classificationReason: 'No readable government text or verifiable QR payload could be extracted.',
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'UNREADABLE_OR_BLANK_DOCUMENT',
      message: 'Unable to Read Document: Please upload a clearer scan or photograph.',
      scores,
    };
  }

  // 4. Reject OS/UI screenshot metadata ONLY when file lacks valid structural document fields
  const expectedClasses = getExpectedClassesForSlot(expectedSlot);
  const isDlSlot = expectedClasses.includes('INDIAN_DRIVING_LICENCE') || expectedClasses.includes('FOREIGN_DRIVING_LICENCE');
  const hasAnyDlEvidence =
    Boolean(qrInspection?.isDlQr) ||
    Boolean(extracted?.drivingLicence?.licenceNumberRaw) ||
    ((topClass === 'INDIAN_DRIVING_LICENCE' || topClass === 'FOREIGN_DRIVING_LICENCE') && scores[topClass] >= 2.0);
  if (
    integrity?.forensicSignals?.screenshotMetadataDetected &&
    !(isDlSlot && hasAnyDlEvidence && scores.AADHAAR < 2.5 && scores.PASSPORT < 2.5 && scores.PAN < 2.5) &&
    (!hasStructuralProof(topClass, text, extracted, qrInspection) || topScore < 3)
  ) {
    return {
      accepted: false,
      workflowState: 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType,
      detectedType: 'SCREENSHOT',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.15,
      classificationEvidence,
      classificationReason: 'Screenshot metadata detected without verifiable document structure.',
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'SCREENSHOT_REJECTED',
      message: slotSpecificInvalidMessage(
        expectedSlot,
        'Unrelated screenshots cannot be accepted as identity documents.'
      ),
      scores,
    };
  }

  // 5. Explicit ambiguous multi-document conflict detection -> NEEDS_REVIEW (do NOT auto-accept mixed/conflicting docs)
  const canonicalScores = [
    ['AADHAAR', scores.AADHAAR],
    ['DRIVING_LICENCE', Math.max(scores.INDIAN_DRIVING_LICENCE, scores.FOREIGN_DRIVING_LICENCE)],
    ['PASSPORT', scores.PASSPORT],
    ['PAN', scores.PAN],
    ['OTHER_GOVERNMENT_DOCUMENT', scores.OTHER_GOVERNMENT_DOCUMENT],
  ].sort((a, b) => b[1] - a[1]);
  const [canon1, canonScore1] = canonicalScores[0];
  const [canon2, canonScore2] = canonicalScores[1];
  const hasSingleCryptoPin =
    hasCryptographicMrz ||
    Boolean(qrInspection?.cryptographicProof) ||
    Boolean(qrInspection?.isAadhaarSecureQr && !qrInspection?.isDlQr) ||
    Boolean(qrInspection?.isDlQr && !qrInspection?.isAadhaarSecureQr);

  if (
    (!hasSingleCryptoPin &&
      canonScore1 >= 2.5 &&
      canonScore2 >= 2.5 &&
      ((canonScore1 - canonScore2) <= 1.0 || (canonScore2 / Math.max(1, canonScore1)) >= 0.75)) ||
    (canonScore1 >= 1.5 && canonScore1 < 2.0 && /\b(government|identity|republic|ministry|authority|certificate)\b/i.test(text) && !hasStructuralProof(topClass, text, extracted, qrInspection))
  ) {
    return {
      accepted: false,
      needsReview: true,
      workflowState: 'NEEDS_REVIEW',
      expectedDocumentType,
      detectedType: 'AMBIGUOUS',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: 0.42,
      classificationEvidence,
      classificationReason: `Conflicting or partial classification signals between ${canon1} (${canonScore1}) and ${canon2} (${canonScore2}).`,
      status: 'NEEDS_REVIEW',
      reasonCode: 'AMBIGUOUS_DOCUMENT_NEEDS_REVIEW',
      message: 'Unable to confidently classify this document. Please upload a clearer document.',
      scores,
      canonicalScores,
    };
  }

  // 6. Strict Slot Mismatch Detection BEFORE partial layout shortcuts (so PAN, Aadhaar, Passport, Voter ID in wrong slot ALWAYS fail cleanly)
  if (!expectedClasses.includes(topClass) && (topScore >= 2.0 || hasStructuralProof(topClass, text, extracted, qrInspection))) {
    const detectedDocumentType = toCanonicalDocumentType(topClass);
    const hasProof = hasStructuralProof(topClass, text, extracted, qrInspection);
    return {
      accepted: false,
      workflowState: 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType,
      detectedType: topClass,
      detectedDocumentType,
      classificationConfidence: calibrateConfidence({ topScore, hasProof, qrInspection, hasCryptographicMrz }),
      classificationEvidence,
      classificationReason: `Detected ${friendlyDocLabel(detectedDocumentType)} signals (${classificationEvidence.join(', ') || topClass}), which does not match expected ${expectedDocumentType}.`,
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'DOCUMENT_TYPE_MISMATCH',
      message: buildMismatchMessage(expectedDocumentType, detectedDocumentType),
      scores,
    };
  }

  // 7. Unrecognized / unrelated document (random photo, receipt, invoice, selfie, random PDF)
  const isDlTopWithExpected =
    isDlSlot &&
    (Boolean(qrInspection?.isDlQr) ||
      ((topClass === 'INDIAN_DRIVING_LICENCE' || topClass === 'FOREIGN_DRIVING_LICENCE') &&
        expectedClasses.includes(topClass) &&
        topScore >= 2.0)) &&
    scores.AADHAAR < 2.5 &&
    scores.PASSPORT < 2.5 &&
    scores.PAN < 2.5 &&
    scores.OTHER_GOVERNMENT_DOCUMENT < 2.5;

  const hasProof = hasStructuralProof(topClass, text, extracted, qrInspection);
  if (topScore < 2.0 || (!hasProof && !isDlTopWithExpected)) {
    return {
      accepted: false,
      workflowState: 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType,
      detectedType: 'UNKNOWN',
      detectedDocumentType: 'UNKNOWN',
      classificationConfidence: calibrateConfidence({ topScore, hasProof: false, qrInspection, hasCryptographicMrz }),
      classificationEvidence,
      classificationReason: `Insufficient government document structure for ${expectedDocumentType} (top score ${topScore}).`,
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'UNRECOGNIZED_DOCUMENT',
      message: slotSpecificInvalidMessage(expectedSlot, '', 'unrecognized'),
      scores,
    };
  }

  // 8. Final verification that detected class strictly belongs to the target field
  if (!expectedClasses.includes(topClass)) {
    const detectedDocumentType = toCanonicalDocumentType(topClass);
    return {
      accepted: false,
      workflowState: 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType,
      detectedType: topClass,
      detectedDocumentType,
      classificationConfidence: calibrateConfidence({ topScore, hasProof, qrInspection, hasCryptographicMrz }),
      classificationEvidence,
      classificationReason: `Detected ${detectedDocumentType} instead of expected ${expectedDocumentType}.`,
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'DOCUMENT_TYPE_MISMATCH',
      message: buildMismatchMessage(expectedDocumentType, detectedDocumentType),
      scores,
    };
  }

  const pageSide = detectDocumentSide(topClass, text, integrity?.pageCount || 1);
  const confidence = calibrateConfidence({ topScore, hasProof, qrInspection, hasCryptographicMrz });

  return {
    accepted: true,
    expectedDocumentType,
    detectedType: topClass,
    detectedDocumentType: canon1,
    classificationConfidence: confidence,
    classificationEvidence,
    classificationReason: `Classified as ${canon1} using signals: ${classificationEvidence.join(', ') || topClass}.`,
    pageSide,
    confidenceScore: topScore,
    layoutPartial: !hasProof && isDlTopWithExpected,
    scores,
  };
}

module.exports = {
  classifyDocument,
  detectCodeOrUiSignals,
  detectDocumentSide,
  hasStructuralProof,
  scoreDocumentTypes,
  getExpectedClassesForSlot,
  toExpectedDocumentType,
  toCanonicalDocumentType,
  friendlyDocLabel,
  buildMismatchMessage,
  slotSpecificInvalidMessage,
};
