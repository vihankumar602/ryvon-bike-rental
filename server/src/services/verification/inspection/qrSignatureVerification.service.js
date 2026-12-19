const crypto = require('crypto');
const zlib = require('zlib');
const { maskDocumentRef, normalizeDateIso, isDateExpired, matchIdentityName } = require('../crypto.utils');
const { validateIndianDlFormat } = require('./ocrEngine.service');
const { getTrustedIssuerKeys, validateIssuerUrlSafety } = require('./trustedIssuerRegistry.service');
const { parseTrustedCaCerts, verifyCertChainToTrustedCa } = require('../aadhaar/pdfSignature.service');

function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const next = prev[j];
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + cost);
      diag = next;
    }
  }
  return prev[t.length];
}

function dlStringsConsistentForOcr(ocrDlRaw, signedDlNormalized) {
  const a = String(ocrDlRaw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const b = String(signedDlNormalized || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!a || !b) return true;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) >= 8;
  // Matching state + RTO + year prefix (first 8 chars) tolerates adjacent QR-noise tail glitches in OCR
  if (Math.min(a.length, b.length) >= 8 && a.slice(0, 8) === b.slice(0, 8)) return true;
  if (a.slice(0, 2) === b.slice(0, 2) && levenshteinDistance(a, b) <= 3) return true;
  return false;
}

const MAX_INFLATED_BYTES = 65536;

function safeDecompressBase64Candidate(raw) {
  const trimmed = String(raw || '').trim();
  if (!/^[A-Za-z0-9+/_-]{24,}={0,2}$/.test(trimmed)) return null;
  let buf;
  try {
    buf = Buffer.from(trimmed.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  } catch {
    return null;
  }
  if (!buf || buf.length < 16) return null;

  for (const fn of [zlib.inflateSync, zlib.inflateRawSync, zlib.gunzipSync]) {
    try {
      const inflated = fn(buf, { maxOutputLength: MAX_INFLATED_BYTES });
      const txt = inflated.toString('utf8').trim();
      if (txt && txt.length >= 8 && /^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]+$/.test(txt)) {
        return txt;
      }
    } catch {
      // try next compression format
    }
  }
  return null;
}

function extractClaimMetadata(claims) {
  const subject = claims.credentialSubject || claims.vc?.credentialSubject || claims;
  const dlNumRaw =
    subject.dlNumber ||
    subject.dlNo ||
    subject.DLNo ||
    subject.dl_no ||
    subject.dl_number ||
    subject.licenceNumber ||
    subject.licenseNumber ||
    claims.dlNumber ||
    claims.DLNo ||
    claims.doc_id ||
    '';
  const passportNumRaw =
    subject.passportNumber ||
    subject.passportNo ||
    claims.passportNumber ||
    '';
  const aadhaarRefRaw =
    subject.aadhaarMasked ||
    subject.aadhaarRef ||
    subject.vid ||
    claims.aadhaarRef ||
    '';
  const panRaw =
    subject.pan ||
    subject.panNumber ||
    claims.pan ||
    claims.panNumber ||
    '';
  const claimContextStr = JSON.stringify({
    type: claims.type || claims.vc?.type || null,
    doc: subject.documentType || claims.documentType || null,
    title: claims.title || null,
  });

  const dlMeta = validateIndianDlFormat(dlNumRaw);
  const holderName = subject.holderName || subject.fullName || subject.name || claims.holderName || claims.name || null;
  const holderDob = normalizeDateIso(subject.dob || subject.dateOfBirth || claims.dob);
  const validNt = normalizeDateIso(
    subject.validNonTransportTill || subject.validTo || subject.validTill || subject.expiresAt || claims.validNonTransportTill || claims.validTo || claims.validTill || claims.expiresAt
  );
  const validTr = normalizeDateIso(subject.validTransportTill || claims.validTransportTill);
  const expIso = claims.exp
    ? new Date(Number(claims.exp) * 1000).toISOString().slice(0, 10)
    : null;
  const nbfMs = claims.nbf ? Number(claims.nbf) * 1000 : null;
  const expiresAt = validNt || validTr || expIso || null;
  const nationality = subject.nationality || subject.issuingCountry || claims.issuingCountry || null;

  const issuerAuthority =
    claims.issuingAuthority ||
    (typeof claims.issuer === 'string' ? claims.issuer : claims.issuer?.name) ||
    claims.iss ||
    subject.rto ||
    claims.rto ||
    (claims.digilocker ? 'DigiLocker / MoRTH' : 'Trusted Issuer');

  const vehicleClasses = Array.isArray(subject.vehicleClasses || claims.vehicleClasses)
    ? (subject.vehicleClasses || claims.vehicleClasses)
    : typeof (subject.cov || claims.cov) === 'string'
      ? String(subject.cov || claims.cov).split(/[,\s]+/).filter(Boolean)
      : [];

  const isAadhaarQr = Boolean(
    aadhaarRefRaw ||
      /aadhaa?r|uidai/i.test(claimContextStr) ||
      (!dlNumRaw && /uidai/i.test(JSON.stringify(claims)))
  );
  const isPanQr = Boolean(
    /\b[A-Z]{3}[PCFHATBLJG][A-Z]\d{4}[A-Z]\b/i.test(String(panRaw || '')) ||
      /pan_?card|pancer|income\s*tax|permanent\s*account/i.test(claimContextStr)
  );
  const isPassportQr = Boolean(
    passportNumRaw ||
      /passport|icao|mrz/i.test(claimContextStr)
  );
  const isDlQr = Boolean(
    !isAadhaarQr &&
      !isPanQr &&
      !isPassportQr &&
      (dlMeta.valid ||
        dlNumRaw ||
        /parivahan|morth|sarathi|drvlc|driving/i.test(JSON.stringify(claims)) ||
        (claims.digilocker && !aadhaarRefRaw && !panRaw && !passportNumRaw))
  );

  return {
    dlNumRaw,
    dlMeta,
    passportNumRaw,
    aadhaarRefRaw,
    panRaw,
    holderName,
    holderDob,
    validNt,
    validTr,
    expiresAt,
    nbfMs,
    nationality,
    issuerAuthority,
    vehicleClasses,
    jti: claims.jti ? String(claims.jti) : null,
    isAadhaarQr,
    isPanQr,
    isDlQr,
    isPassportQr,
  };
}

function verifyJwsToken(jwsToken, activeKeys, rejectedKeys, ocrFields) {
  const parts = String(jwsToken || '').split('.');
  const is3Part = parts.length === 3;
  const is2Part = parts.length === 2 && /^[A-Za-z0-9_-]{12,}$/.test(parts[0]) && /^[A-Za-z0-9_-]{16,}$/.test(parts[1]);
  // Handle JWE 5-part encrypted token cleanly without misreading as invalid JWS
  if (parts.length === 5 && parts.every((seg) => /^[A-Za-z0-9_-]*$/.test(seg))) {
    return {
      qrDetected: true,
      payloadType: 'ENCRYPTED_CREDENTIAL',
      qrFormat: 'JWE_ENCRYPTED',
      signedFormat: false,
      signaturePresent: false,
      signatureVerified: false,
      isDlQr: false,
      cryptographicProof: false,
      status: 'UNSUPPORTED',
      reasonCode: 'UNSUPPORTED_QR_FORMAT',
      issuerAuthority: 'Encrypted QR Credential',
      message: 'QR contains an encrypted (JWE) payload whose decryption key is unavailable on this server.',
      priority: 25,
    };
  }
  if (!is3Part && !is2Part) return null;

  let header;
  let claims;
  let sigBuf;
  let signingInput;
  try {
    header = is3Part ? JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) : { alg: 'RS256' };
    claims = JSON.parse(Buffer.from(is3Part ? parts[1] : parts[0], 'base64url').toString('utf8'));
    sigBuf = Buffer.from(is3Part ? parts[2] : parts[1], 'base64url');
    signingInput = is3Part ? Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8') : Buffer.from(parts[0], 'base64url');
  } catch {
    return null;
  }

  const meta = extractClaimMetadata(claims);
  const algUpper = String(header.alg || 'RS256').toUpperCase();
  if (algUpper === 'NONE') {
    return {
      qrDetected: true,
      payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
      qrFormat: 'JWS_ALG_NONE_REJECTED',
      signedFormat: true,
      signaturePresent: false,
      signatureVerified: false,
      isDlQr: meta.isDlQr,
      isPassportQr: meta.isPassportQr,
      cryptographicProof: false,
      status: 'REJECTED',
      reasonCode: 'INVALID_SIGNATURE',
      issuerAuthority: meta.issuerAuthority,
      message: 'Unprotected JWS ("alg: none") QR credentials are rejected.',
    };
  }

  const algMap = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512', ES256: 'SHA256', ES384: 'SHA384' };
  const nodeAlg = algMap[algUpper] || 'RSA-SHA256';

  let ocrConsistent = true;
  if (ocrFields?.licenceNumberRaw && meta.dlMeta.normalized && !dlStringsConsistentForOcr(ocrFields.licenceNumberRaw, meta.dlMeta.normalized)) {
    ocrConsistent = false;
  }
  if (ocrFields?.holderName && meta.holderName && !matchIdentityName(ocrFields.holderName, meta.holderName).matched) {
    ocrConsistent = false;
  }

  if (activeKeys.length === 0) {
    const expiredIssuerCert = rejectedKeys.some((k) => k.reasonCode === 'ISSUER_CERT_EXPIRED');
    return {
      qrDetected: true,
      payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
      qrFormat: meta.isDlQr ? 'DIGILOCKER_DL_SIGNED_QR' : 'SIGNED_JWS_QR',
      signedFormat: true,
      signaturePresent: true,
      signatureVerified: false,
      isAadhaarSecureQr: Boolean(meta.isAadhaarQr),
      isPanQr: Boolean(meta.isPanQr),
      isDlQr: meta.isDlQr,
      isPassportQr: meta.isPassportQr,
      cryptographicProof: false,
      status: expiredIssuerCert ? 'REJECTED' : 'PENDING_CONFIGURATION',
      reasonCode: expiredIssuerCert ? 'ISSUER_CERT_EXPIRED' : 'DL_QR_KEY_NOT_CONFIGURED',
      issuerAuthority: meta.issuerAuthority,
      maskedReference: meta.dlNumRaw
        ? maskDocumentRef(meta.dlMeta.normalized || meta.dlNumRaw)
        : (meta.passportNumRaw ? maskDocumentRef(meta.passportNumRaw) : null),
      dlNormalized: meta.dlMeta.normalized || null,
      dlNumberRaw: meta.dlMeta.normalized || meta.dlNumRaw || null,
      dlFormatValid: meta.dlMeta.valid,
      issuingStateCode: meta.dlMeta.stateCode || null,
      issuingStateName: meta.dlMeta.stateName || null,
      issuingRto: meta.dlMeta.rtoCode || null,
      holderName: meta.holderName,
      holderDob: meta.holderDob,
      expiresAt: meta.expiresAt,
      validNonTransportTill: meta.validNt,
      validTransportTill: meta.validTr,
      vehicleClasses: meta.vehicleClasses,
      nationality: meta.nationality,
      ocrConsistent,
      message: expiredIssuerCert
        ? 'Configured issuer certificate for this QR has expired.'
        : 'Signed QR credential recognized, but official issuer public key is not configured on this server.',
    };
  }

  let sigValid = false;
  // Support embedded X.509 certificate chain (`x5c`) chained to configured trusted issuer CAs
  if (Array.isArray(header.x5c) && header.x5c.length > 0 && activeKeys.length > 0) {
    try {
      const caCerts = parseTrustedCaCerts(activeKeys.map((k) => k.pem));
      const embeddedCerts = header.x5c.map((b64) => {
        const lines = String(b64).replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') || '';
        return new crypto.X509Certificate(`-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----`);
      });
      const leaf = embeddedCerts[0];
      const nowMs = Date.now();
      const leafValidTime = nowMs >= new Date(leaf.validFrom).getTime() && nowMs <= new Date(leaf.validTo).getTime();
      if (!leafValidTime) {
        return {
          qrDetected: true,
          payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
          qrFormat: meta.isDlQr ? 'DIGILOCKER_DL_SIGNED_QR' : 'SIGNED_JWS_QR',
          signedFormat: true,
          signaturePresent: true,
          signatureVerified: false,
          isDlQr: meta.isDlQr,
          cryptographicProof: false,
          status: 'REJECTED',
          reasonCode: 'ISSUER_CERT_EXPIRED',
          issuerAuthority: meta.issuerAuthority,
          message: 'QR issuer signing certificate has expired or is not yet valid.',
        };
      }
      const chainRes = verifyCertChainToTrustedCa(leaf, embeddedCerts, caCerts);
      if (chainRes.anchored && crypto.createVerify(nodeAlg).update(signingInput).verify(leaf.publicKey, sigBuf)) {
        sigValid = true;
      }
    } catch {
      // fall through to direct key check
    }
  }

  if (!sigValid) {
    for (const keyObj of activeKeys) {
      try {
        if (algUpper === 'EDDSA') {
          if (crypto.verify(null, signingInput, keyObj.pem, sigBuf)) {
            sigValid = true;
            break;
          }
        } else if (crypto.createVerify(nodeAlg).update(signingInput).verify(keyObj.pem, sigBuf)) {
          sigValid = true;
          break;
        }
      } catch {
        // try next key
      }
    }
  }

  if (!sigValid) {
    return {
      qrDetected: true,
      payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
      qrFormat: meta.isDlQr ? 'DIGILOCKER_DL_SIGNED_QR' : 'SIGNED_JWS_QR',
      signedFormat: true,
      signaturePresent: true,
      signatureVerified: false,
      isAadhaarSecureQr: Boolean(meta.isAadhaarQr),
      isPanQr: Boolean(meta.isPanQr),
      isDlQr: meta.isDlQr,
      isPassportQr: meta.isPassportQr,
      cryptographicProof: false,
      status: 'REJECTED',
      reasonCode: 'INVALID_SIGNATURE',
      issuerAuthority: meta.issuerAuthority,
      message: 'QR cryptographic signature verification failed. Payload may be forged or altered.',
    };
  }

  if (meta.nbfMs && !Number.isNaN(meta.nbfMs) && meta.nbfMs > Date.now() + 60000) {
    return {
      qrDetected: true,
      payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
      qrFormat: meta.isDlQr ? 'DIGILOCKER_DL_SIGNED_QR' : 'SIGNED_JWS_QR',
      signedFormat: true,
      signaturePresent: true,
      signatureVerified: true,
      isDlQr: meta.isDlQr,
      isPassportQr: meta.isPassportQr,
      cryptographicProof: false,
      status: 'REJECTED',
      reasonCode: 'CREDENTIAL_NOT_YET_VALID',
      issuerAuthority: meta.issuerAuthority,
      message: 'QR credential activation timestamp is in the future.',
    };
  }

  if (meta.expiresAt && isDateExpired(meta.expiresAt)) {
    return {
      qrDetected: true,
      payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
      qrFormat: meta.isDlQr ? 'DIGILOCKER_DL_SIGNED_QR' : 'SIGNED_JWS_QR',
      signedFormat: true,
      signaturePresent: true,
      signatureVerified: true,
      isDlQr: meta.isDlQr,
      isPassportQr: meta.isPassportQr,
      cryptographicProof: true,
      status: 'EXPIRED',
      reasonCode: meta.isPassportQr ? 'PASSPORT_EXPIRED' : 'LICENCE_EXPIRED',
      issuerAuthority: meta.issuerAuthority,
      maskedReference: meta.dlNumRaw
        ? maskDocumentRef(meta.dlMeta.normalized || meta.dlNumRaw)
        : (meta.passportNumRaw ? maskDocumentRef(meta.passportNumRaw) : null),
      expiresAt: meta.expiresAt,
      message: `Signed QR credential expired on ${meta.expiresAt}.`,
    };
  }

  const refRaw = meta.dlNumRaw ? (meta.dlMeta.normalized || meta.dlNumRaw) : (meta.passportNumRaw || meta.aadhaarRefRaw || '');
  return {
    qrDetected: true,
    payloadType: is3Part ? 'JWS_COMPACT' : 'DETACHED_SIGNED_TOKEN',
    qrFormat: meta.isDlQr ? 'DIGILOCKER_DL_SIGNED_QR' : 'SIGNED_JWS_QR',
    signedFormat: true,
    signaturePresent: true,
    signatureVerified: true,
    isAadhaarSecureQr: Boolean(meta.isAadhaarQr),
    isPanQr: Boolean(meta.isPanQr),
    isDlQr: meta.isDlQr,
    isPassportQr: meta.isPassportQr,
    cryptographicProof: true,
    status: 'VERIFIED',
    reasonCode: meta.isPassportQr ? 'PASSPORT_VC_VERIFIED' : 'DL_QR_SIGNATURE_VERIFIED',
    issuerAuthority: meta.issuerAuthority,
    jti: meta.jti,
    maskedReference: refRaw ? maskDocumentRef(refRaw) : null,
    dlNormalized: meta.dlMeta.normalized || null,
    dlNumberRaw: meta.dlMeta.normalized || meta.dlNumRaw || null,
    dlFormatValid: meta.dlMeta.valid,
    issuingStateCode: meta.dlMeta.stateCode || null,
    issuingStateName: meta.dlMeta.stateName || null,
    issuingRto: meta.dlMeta.rtoCode || null,
    holderName: meta.holderName,
    holderDob: meta.holderDob,
    expiresAt: meta.expiresAt,
    validNonTransportTill: meta.validNt,
    validTransportTill: meta.validTr,
    vehicleClasses: meta.vehicleClasses,
    nationality: meta.nationality,
    ocrConsistent,
    message: 'QR digital signature and issuer trust chain verified.',
  };
}

function evaluateSingleQrPayload(payload, { activeKeys, rejectedKeys, ocrFields }) {
  const trimmed = String(payload || '').trim();
  if (!trimmed) return null;

  // 1. UIDAI Secure QR numeric payload
  if (/^\d{80,}$/.test(trimmed)) {
    return {
      qrDetected: true,
      payloadType: 'NUMERIC_UIDAI_QR',
      qrFormat: 'UIDAI_SECURE_QR',
      signedFormat: true,
      signaturePresent: true,
      signatureVerified: false,
      isAadhaarSecureQr: true,
      rawNumericPayload: trimmed,
      issuerAuthority: 'UIDAI',
      cryptographicProof: false,
      priority: 95,
    };
  }

  // 2. Compressed credential (zlib/deflate/gzip Base64)
  const inflated = safeDecompressBase64Candidate(trimmed);
  if (inflated && inflated !== trimmed) {
    const inner = evaluateSingleQrPayload(inflated, { activeKeys, rejectedKeys, ocrFields });
    if (inner) return { ...inner, compressedPayload: true, payloadType: inner.payloadType || 'COMPRESSED_CREDENTIAL' };
  }

  // 3. Compact JWS / Detached Signed Token / Encrypted JWE
  const jwsResult = verifyJwsToken(trimmed, activeKeys, rejectedKeys, ocrFields);
  if (jwsResult) {
    return {
      ...jwsResult,
      priority:
        jwsResult.status === 'VERIFIED'
          ? 100
          : jwsResult.status === 'REJECTED'
            ? 92
            : jwsResult.status === 'UNSUPPORTED'
              ? 25
              : 85,
    };
  }

  // 4. JSON / Signed W3C Verifiable Credential / Encrypted JSON Envelope
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.ciphertext || obj?.encryptedData || (obj?.iv && obj?.enc)) {
        return {
          qrDetected: true,
          payloadType: 'ENCRYPTED_CREDENTIAL',
          qrFormat: 'ENCRYPTED_JSON_QR',
          signedFormat: false,
          signaturePresent: false,
          signatureVerified: false,
          isDlQr: /digilocker|parivahan|dl|drvlc/i.test(trimmed),
          cryptographicProof: false,
          status: 'UNSUPPORTED',
          reasonCode: 'UNSUPPORTED_QR_FORMAT',
          issuerAuthority: 'Encrypted JSON QR',
          message: 'QR contains encrypted payload data whose decryption key is unavailable on this server.',
          priority: 25,
        };
      }
      if (obj?.proof?.jws && typeof obj.proof.jws === 'string') {
        const innerJws = obj.proof.jws.includes('..')
          ? `${obj.proof.jws.split('..')[0]}.${Buffer.from(JSON.stringify(obj.credentialSubject || obj.vc || obj)).toString('base64url')}.${obj.proof.jws.split('..')[1]}`
          : obj.proof.jws;
        const vcRes = verifyJwsToken(innerJws, activeKeys, rejectedKeys, ocrFields);
        if (vcRes) {
          return {
            ...vcRes,
            payloadType: 'W3C_VERIFIABLE_CREDENTIAL',
            qrFormat: 'W3C_VC_SIGNED_QR',
            priority: vcRes.status === 'VERIFIED' ? 100 : 88,
          };
        }
      }
      const meta = extractClaimMetadata(obj);
      return {
        qrDetected: true,
        payloadType: 'JSON',
        qrFormat: meta.isDlQr ? 'UNSIGNED_JSON_DL_QR' : 'UNSIGNED_JSON_QR',
        signedFormat: false,
        signaturePresent: false,
        signatureVerified: false,
        isAadhaarSecureQr: meta.isAadhaarQr,
        isPanQr: meta.isPanQr,
        isDlQr: meta.isDlQr,
        isPassportQr: meta.isPassportQr,
        cryptographicProof: false,
        status: meta.isDlQr || meta.isPassportQr ? 'AUTHENTICITY_PENDING' : 'UNSUPPORTED',
        reasonCode: meta.isDlQr || meta.isPassportQr ? 'UNSIGNED_QR_NOT_PROOF' : (meta.isPanQr ? 'PAN_QR_NOT_ACCEPTED' : 'UNSUPPORTED_QR_FORMAT'),
        issuerAuthority: meta.isPanQr ? 'Income Tax Department (PAN QR)' : (meta.issuerAuthority || 'Unsigned JSON QR'),
        maskedReference: meta.dlNumRaw ? maskDocumentRef(meta.dlMeta.normalized || meta.dlNumRaw) : null,
        dlNormalized: meta.dlMeta.normalized || null,
        dlNumberRaw: meta.dlMeta.normalized || meta.dlNumRaw || null,
        dlFormatValid: meta.dlMeta.valid ?? null,
        holderName: meta.holderName,
        holderDob: meta.holderDob,
        expiresAt: meta.expiresAt,
        ocrConsistent: true,
        message: meta.isDlQr
          ? 'Structured DL QR data extracted, but lacks a cryptographic signature.'
          : 'Structured JSON QR detected, but does not represent a verifiable Driving Licence credential.',
        priority: meta.isDlQr ? 40 : 12,
      };
    } catch {
      // fall through
    }
  }

  // 5. XML payload (<OfflinePaperlessKyc> / <Certificate> / <DRVLC> / <Signature>)
  if (trimmed.startsWith('<') && trimmed.includes('>')) {
    const isOfflineXml = /<OfflinePaperlessKyc/i.test(trimmed);
    const isAadhaarBarcodeXml = /<PrintLetterBarcodeData/i.test(trimmed);
    const isDlXml = /DRVLC|DrivingLicen[cs]e|DLNo|<Certificate\b/i.test(trimmed);
    const hasXmlSig = /<(?:\w+:)?Signature\b/i.test(trimmed);
    const dlNoFromXml =
      trimmed.match(/(?:dlNo|dlno|DLNo|number)=["']([^"']+)["']/i)?.[1] ||
      trimmed.match(/<DLNo>([^<]+)<\/DLNo>/i)?.[1] ||
      null;
    const dlMeta = dlNoFromXml ? validateIndianDlFormat(dlNoFromXml) : null;
    const xmlName =
      trimmed.match(/<(?:Holder|Person|Driver)[^>]*name=["']([^"']+)["']/i)?.[1] ||
      trimmed.match(/<Name>([^<]+)<\/Name>/i)?.[1] ||
      null;
    const xmlDob = normalizeDateIso(
      trimmed.match(/dob=["']([^"']+)["']/i)?.[1] ||
      trimmed.match(/<DOB>([^<]+)<\/DOB>/i)?.[1]
    );
    const xmlExp = normalizeDateIso(
      trimmed.match(/(?:validityNonTransport|validNonTransportTill|validTo|nonTransportValidTo)=["']([^"']+)["']/i)?.[1] ||
      trimmed.match(/<ValidTo>([^<]+)<\/ValidTo>/i)?.[1]
    );
    const xmlClasses = [...trimmed.matchAll(/<Category[^>]*code=["']([^"']+)["']/gi)].map((m) => m[1].toUpperCase());

    if (isDlXml && hasXmlSig && !isOfflineXml && !isAadhaarBarcodeXml) {
      const sigValMatch = trimmed.match(/<(?:\w+:)?SignatureValue[^>]*>([\s\S]*?)<\/(?:\w+:)?SignatureValue>/i);
      const signedInfoMatch = trimmed.match(/<(?:\w+:)?SignedInfo[\s\S]*?<\/(?:\w+:)?SignedInfo>/i);
      const digestMatch = trimmed.match(/<(?:\w+:)?DigestValue[^>]*>([\s\S]*?)<\/(?:\w+:)?DigestValue>/i);
      const certDataMatch = trimmed.match(/<CertificateData[\s\S]*?<\/CertificateData>/i);

      if (activeKeys.length === 0) {
        return {
          qrDetected: true,
          payloadType: 'XML',
          qrFormat: 'DIGILOCKER_XML_SIGNED_QR',
          signedFormat: true,
          signaturePresent: true,
          signatureVerified: false,
          isDlQr: true,
          dlNormalized: dlMeta?.normalized || null,
          dlNumberRaw: dlMeta?.normalized || dlNoFromXml || null,
          dlFormatValid: dlMeta?.valid ?? null,
          maskedReference: dlNoFromXml ? maskDocumentRef(dlMeta?.normalized || dlNoFromXml) : null,
          holderName: xmlName,
          holderDob: xmlDob,
          expiresAt: xmlExp,
          vehicleClasses: xmlClasses,
          cryptographicProof: false,
          status: 'PENDING_CONFIGURATION',
          reasonCode: 'DL_QR_KEY_NOT_CONFIGURED',
          issuerAuthority: 'DigiLocker / MoRTH Signed XML QR',
          message: 'QR code detected, but its authenticity could not be independently verified without configured issuer public certificates.',
          priority: 72,
        };
      }

      if (sigValMatch && signedInfoMatch) {
        const cleanSigB64 = sigValMatch[1].replace(/\s+/g, '');
        let sigValid = false;
        let digestValid = true;
        let leafCertExpired = false;
        if (digestMatch && certDataMatch) {
          const calcDigest = crypto.createHash('sha256').update(certDataMatch[0].trim(), 'utf8').digest('base64');
          const stripWsCert = certDataMatch[0].replace(/>\s+</g, '><').trim();
          const calcStripDigest = crypto.createHash('sha256').update(stripWsCert, 'utf8').digest('base64');
          const expectedDigest = digestMatch[1].replace(/\s+/g, '');
          digestValid = calcDigest === expectedDigest || calcStripDigest === expectedDigest;
        }
        const x509Match = trimmed.match(/<(?:\w+:)?X509Certificate[^>]*>([\s\S]*?)<\/(?:\w+:)?X509Certificate>/i);
        if (digestValid && x509Match) {
          try {
            const b64Cert = x509Match[1].replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') || '';
            const leafCert = new crypto.X509Certificate(`-----BEGIN CERTIFICATE-----\n${b64Cert}\n-----END CERTIFICATE-----`);
            const nowMs = Date.now();
            if (nowMs < new Date(leafCert.validFrom).getTime() || nowMs > new Date(leafCert.validTo).getTime()) {
              leafCertExpired = true;
            } else {
              const caCerts = parseTrustedCaCerts(activeKeys.map((k) => k.pem));
              const chainRes = verifyCertChainToTrustedCa(leafCert, [leafCert], caCerts);
              if (chainRes.anchored && crypto.createVerify('RSA-SHA256').update(signedInfoMatch[0], 'utf8').verify(leafCert.publicKey, cleanSigB64, 'base64')) {
                sigValid = true;
              }
            }
          } catch {
            // fallback to direct activeKeys check below
          }
        }
        if (leafCertExpired) {
          return {
            qrDetected: true,
            payloadType: 'XML',
            qrFormat: 'DIGILOCKER_XML_SIGNED_QR',
            signedFormat: true,
            signaturePresent: true,
            signatureVerified: false,
            isDlQr: true,
            cryptographicProof: false,
            status: 'REJECTED',
            reasonCode: 'ISSUER_CERT_EXPIRED',
            issuerAuthority: 'DigiLocker / MoRTH XML QR',
            message: 'Embedded XML signing certificate has expired or is not yet valid.',
            priority: 92,
          };
        }
        if (digestValid && !sigValid) {
          for (const keyObj of activeKeys) {
            try {
              if (crypto.createVerify('RSA-SHA256').update(signedInfoMatch[0], 'utf8').verify(keyObj.pem, cleanSigB64, 'base64')) {
                sigValid = true;
                break;
              }
            } catch {
              // try next key
            }
          }
        }
        if (!sigValid || !digestValid) {
          return {
            qrDetected: true,
            payloadType: 'XML',
            qrFormat: 'DIGILOCKER_XML_SIGNED_QR',
            signedFormat: true,
            signaturePresent: true,
            signatureVerified: false,
            isDlQr: true,
            cryptographicProof: false,
            status: 'REJECTED',
            reasonCode: 'INVALID_SIGNATURE',
            issuerAuthority: 'DigiLocker / MoRTH XML QR',
            message: 'XML QR cryptographic signature verification failed. Document may be altered.',
            priority: 92,
          };
        }
        if (xmlExp && isDateExpired(xmlExp)) {
          return {
            qrDetected: true,
            payloadType: 'XML',
            qrFormat: 'DIGILOCKER_XML_SIGNED_QR',
            signedFormat: true,
            signaturePresent: true,
            signatureVerified: true,
            isDlQr: true,
            cryptographicProof: true,
            status: 'EXPIRED',
            reasonCode: 'LICENCE_EXPIRED',
            maskedReference: dlNoFromXml ? maskDocumentRef(dlMeta?.normalized || dlNoFromXml) : null,
            expiresAt: xmlExp,
            issuerAuthority: 'DigiLocker / MoRTH',
            message: 'Authentic Driving Licence, but it has expired.',
            priority: 98,
          };
        }
        return {
          qrDetected: true,
          payloadType: 'XML',
          qrFormat: 'DIGILOCKER_XML_SIGNED_QR',
          signedFormat: true,
          signaturePresent: true,
          signatureVerified: true,
          isDlQr: true,
          cryptographicProof: true,
          status: 'VERIFIED',
          reasonCode: 'DL_XML_SIGNATURE_VERIFIED',
          issuerAuthority: 'DigiLocker / MoRTH',
          maskedReference: dlNoFromXml ? maskDocumentRef(dlMeta?.normalized || dlNoFromXml) : null,
          dlNormalized: dlMeta?.normalized || null,
          dlNumberRaw: dlMeta?.normalized || dlNoFromXml || null,
          dlFormatValid: dlMeta?.valid ?? null,
          holderName: xmlName,
          holderDob: xmlDob,
          expiresAt: xmlExp,
          vehicleClasses: xmlClasses,
          ocrConsistent: dlStringsConsistentForOcr(ocrFields?.licenceNumberRaw, dlMeta?.normalized),
          message: 'Driving Licence successfully verified.',
          priority: 100,
        };
      }
    }

    return {
      qrDetected: true,
      payloadType: 'XML',
      qrFormat: isOfflineXml ? 'UIDAI_OFFLINE_XML' : isDlXml ? 'DIGILOCKER_XML_QR' : 'XML_QR',
      signedFormat: hasXmlSig,
      signaturePresent: hasXmlSig,
      signatureVerified: false,
      isAadhaarSecureQr: isOfflineXml || isAadhaarBarcodeXml,
      isDlQr: isDlXml || Boolean(dlMeta?.valid),
      rawXmlPayload: isOfflineXml ? trimmed : undefined,
      dlNormalized: dlMeta?.normalized || null,
      dlNumberRaw: dlMeta?.normalized || dlNoFromXml || null,
      maskedReference: dlMeta?.normalized ? maskDocumentRef(dlMeta.normalized) : null,
      holderName: xmlName,
      holderDob: xmlDob,
      expiresAt: xmlExp,
      cryptographicProof: false,
      status: hasXmlSig ? 'PENDING_CONFIGURATION' : isDlXml ? 'AUTHENTICITY_PENDING' : 'UNSUPPORTED',
      reasonCode: hasXmlSig ? 'XML_QR_REQUIRES_SIGNATURE_CHECK' : isDlXml ? 'UNSIGNED_QR_NOT_PROOF' : 'UNSUPPORTED_QR_FORMAT',
      issuerAuthority: isOfflineXml || isAadhaarBarcodeXml ? 'UIDAI XML QR' : isDlXml ? 'DigiLocker / Transport XML QR' : 'XML QR Payload',
      message: isAadhaarBarcodeXml
        ? 'Legacy Aadhaar barcode XML QR is unsigned and cannot establish Aadhaar authenticity.'
        : 'QR code detected, but its authenticity could not be independently verified.',
      priority: hasXmlSig ? 60 : isDlXml ? 42 : 15,
    };
  }

  // 6. URL / Reference QR -> allowlist + SSRF protection
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
    const urlCheck = validateIssuerUrlSafety(trimmed);
    if (urlCheck.maliciousOrSsrf) {
      return {
        qrDetected: true,
        payloadType: 'DOCUMENT_REFERENCE_URL',
        qrFormat: 'MALICIOUS_OR_SSRF_URL',
        signedFormat: false,
        signaturePresent: false,
        signatureVerified: false,
        isDlQr: false,
        cryptographicProof: false,
        status: 'REJECTED',
        reasonCode: urlCheck.reasonCode,
        issuerAuthority: 'Untrusted / Unsafe QR URL',
        message: 'QR contains an unsafe, private-network, or suspicious URL and was rejected.',
        priority: 90,
      };
    }
    const dlMatch = trimmed.match(/([A-Za-z]{2}[-\s/]?\d{2}[A-Za-z]{0,2}[-\s/]?\d{5,14})/);
    const parsedDl = dlMatch ? validateIndianDlFormat(dlMatch[1].toUpperCase()) : null;
    const isTrustedPortal = urlCheck.trustedGovernmentHost;
    const isAadhaarPortal = /uidai\.gov\.in|myaadhaar|eaadhaar|resident\.uidai/i.test(trimmed);
    const isPanPortal = /incometax|incometaxindia|nsdl|utiitsl|protean/i.test(trimmed) || /\b[A-Z]{3}[PCFHATBLJG][A-Z]\d{4}[A-Z]\b/i.test(trimmed);
    const isPassportPortal = /passportindia\.gov\.in|e-?passport/i.test(trimmed);
    const isOtherGovtPortal = /voters\.eci\.gov\.in|nvsp\.in|abha\.abdm\.gov\.in|eshram\.gov\.in/i.test(trimmed);
    const looksDl = Boolean(
      !isAadhaarPortal &&
        !isPanPortal &&
        !isPassportPortal &&
        !isOtherGovtPortal &&
        (parsedDl?.valid || (isTrustedPortal && /parivahan|sarathi|digilocker|meripehchaan|drvlc/i.test(trimmed)))
    );

    return {
      qrDetected: true,
      payloadType: 'DOCUMENT_REFERENCE_URL',
      qrFormat: isTrustedPortal ? 'OFFICIAL_PORTAL_REFERENCE_URL' : 'EXTERNAL_UNTRUSTED_URL',
      signedFormat: false,
      signaturePresent: false,
      signatureVerified: false,
      isAadhaarSecureQr: isAadhaarPortal,
      isPanQr: isPanPortal,
      isPassportQr: isPassportPortal,
      isOtherGovtQr: isOtherGovtPortal,
      isDlQr: looksDl,
      cryptographicProof: false,
      status: isTrustedPortal ? (looksDl ? 'AUTHENTICITY_PENDING' : 'UNSUPPORTED') : 'UNSUPPORTED',
      reasonCode: looksDl ? 'UNSIGNED_QR_NOT_PROOF' : 'UNSUPPORTED_QR_FORMAT',
      issuerAuthority: isPanPortal
        ? 'Income Tax Department (PAN QR)'
        : isAadhaarPortal
          ? 'UIDAI Portal Reference (Unsigned URL)'
          : isOtherGovtPortal
            ? 'Government Portal Reference QR'
            : /digilocker|meripehchaan/i.test(trimmed)
              ? 'DigiLocker Portal Reference (Unsigned URL)'
              : isTrustedPortal
                ? 'Parivahan / Sarathi Reference QR'
                : `External QR (${urlCheck.host || 'untrusted'})`,
      maskedReference: parsedDl?.normalized ? maskDocumentRef(parsedDl.normalized) : null,
      dlNormalized: parsedDl?.normalized || null,
      dlNumberRaw: parsedDl?.normalized || null,
      dlFormatValid: parsedDl?.valid ?? null,
      issuingStateCode: parsedDl?.stateCode || null,
      issuingStateName: parsedDl?.stateName || null,
      ocrConsistent: dlStringsConsistentForOcr(ocrFields?.licenceNumberRaw, parsedDl?.normalized),
      message: isTrustedPortal
        ? 'QR code detected, but its authenticity could not be independently verified.'
        : 'QR detected, but this format cannot currently be authenticated.',
      priority: isTrustedPortal ? 52 : 10,
    };
  }

  // 7. Sarathi pipe-delimited (`|`) smart-card QR or Key-Value text QR vs Opaque Unsupported QR
  const dlMatch = trimmed.match(/([A-Za-z]{2}[-\s/]?\d{2}[A-Za-z]{0,2}[-\s/]?\d{5,14})/);
  const parsedDl = dlMatch ? validateIndianDlFormat(dlMatch[1].toUpperCase()) : null;

  // Parse Sarathi pipe-delimited payload (e.g. DL-1420190012345|NAME|FATHER|DOB|BLOOD|ADDR|LMV,MCWG|ISSUE|EXP|RTO)
  let pipeName = null;
  let pipeDob = null;
  let pipeExp = null;
  let pipeClasses = [];
  let isSarathiPipe = false;
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|').map((s) => s.trim());
    if (parts.length >= 4 && parsedDl?.valid) {
      isSarathiPipe = true;
      const alphaFields = parts.slice(1).filter((p) => /^[A-Za-z\s.]{3,50}$/.test(p) && !/^(MCWG|MCWOG|LMV|TRANS|HMV)$/i.test(p));
      if (alphaFields.length > 0) pipeName = alphaFields[0];
      const dateVals = parts
        .map((p) => normalizeDateIso(p))
        .filter(Boolean)
        .sort(); // earliest date is typically DOB, latest date is NT/TR validity
      if (dateVals.length >= 2) {
        pipeDob = dateVals[0];
        pipeExp = dateVals[dateVals.length - 1];
      } else if (dateVals.length === 1 && Number(dateVals[0].slice(0, 4)) < 2010) {
        pipeDob = dateVals[0];
      }
      const covToken = parts.find((p) => /\b(MCWG|MCWOG|LMV|M\/CYL|2W|TRANS|HMV)\b/i.test(p));
      if (covToken) {
        pipeClasses = covToken.split(/[,\s/]+/).map((c) => c.trim().toUpperCase()).filter(Boolean);
      }
    }
  }

  const kvName = pipeName || trimmed.match(/(?:Name|Holder)\s*[:=]\s*([^\n,;|]+)/i)?.[1]?.trim() || null;
  const kvDob = pipeDob || normalizeDateIso(trimmed.match(/(?:DOB|Date of Birth)\s*[:=]\s*([^\n,;|]+)/i)?.[1]?.trim());
  const kvExp = pipeExp || normalizeDateIso(trimmed.match(/(?:Valid\s*Till|ValidTo|Expiry|NT)\s*[:=]\s*([^\n,;|]+)/i)?.[1]?.trim());
  const isPanTextQr = Boolean(!parsedDl?.valid && (/\b[A-Z]{3}[PCFHATBLJG][A-Z]\d{4}[A-Z]\b/.test(trimmed.toUpperCase()) || /\b(income\s*tax|permanent\s*account\s*number|pan\s*card|nsdl|utiitsl)\b/i.test(trimmed)));
  const isAadhaarTextQr = Boolean(/\b(uidai|e-?aadhaa?r|aadhaa?r)\b/i.test(trimmed) && !parsedDl?.valid && !/parivahan|sarathi|driving/i.test(trimmed));
  const isOtherGovtTextQr = Boolean(/\b(election\s*commission|voter\s*id|\bepic\b|\babha\b|e-?shram|ration\s*card)\b/i.test(trimmed));
  const looksDl = Boolean(!isPanTextQr && !isAadhaarTextQr && !isOtherGovtTextQr && (parsedDl?.valid || isSarathiPipe || /parivahan|sarathi|morth|drvlc|driving|mcwg|lmv/i.test(trimmed)));
  const isKeyValue = Boolean(isSarathiPipe || kvName || kvDob || kvExp);

  // If readable Sarathi / key-value DL text -> AUTHENTICITY_PENDING (triggers official lookup or offers alternatives); otherwise opaque -> UNSUPPORTED
  return {
    qrDetected: true,
    payloadType: isSarathiPipe ? 'SARATHI_PIPE_DELIMITED' : isKeyValue ? 'KEY_VALUE_TEXT' : trimmed.length > 60 && !/\s/.test(trimmed) ? 'OPAQUE_BINARY_OR_ENCRYPTED' : 'PLAIN_TEXT',
    qrFormat: isSarathiPipe ? 'SARATHI_CARD_QR' : isPanTextQr ? 'PAN_TEXT_QR' : isAadhaarTextQr ? 'AADHAAR_TEXT_QR' : looksDl ? 'UNSIGNED_DL_TEXT_QR' : 'UNSUPPORTED_QR_FORMAT',
    signedFormat: false,
    signaturePresent: false,
    signatureVerified: false,
    isAadhaarSecureQr: isAadhaarTextQr,
    isPanQr: isPanTextQr,
    isOtherGovtQr: isOtherGovtTextQr,
    isDlQr: looksDl,
    cryptographicProof: false,
    status: looksDl ? 'AUTHENTICITY_PENDING' : 'UNSUPPORTED',
    reasonCode: looksDl ? 'UNSIGNED_QR_NOT_PROOF' : 'UNSUPPORTED_QR_FORMAT',
    issuerAuthority: isSarathiPipe
      ? `Sarathi / Parivahan Card QR (${parsedDl?.rtoCode || 'RTO'})`
      : looksDl
        ? (/digilocker/i.test(trimmed) ? 'DigiLocker QR (Unsigned)' : 'Driving Licence QR (Unsigned Text)')
        : 'Unsupported QR Format',
    maskedReference: parsedDl?.normalized ? maskDocumentRef(parsedDl.normalized) : null,
    dlNormalized: parsedDl?.normalized || null,
    dlNumberRaw: parsedDl?.normalized || null,
    dlFormatValid: parsedDl?.valid ?? null,
    issuingStateCode: parsedDl?.stateCode || null,
    issuingStateName: parsedDl?.stateName || null,
    issuingRto: parsedDl?.rtoCode || null,
    holderName: kvName,
    holderDob: kvDob,
    expiresAt: kvExp,
    vehicleClasses: pipeClasses.length ? pipeClasses : undefined,
    ocrConsistent: dlStringsConsistentForOcr(ocrFields?.licenceNumberRaw, parsedDl?.normalized),
    message: looksDl
      ? 'QR code detected, but its authenticity could not be independently verified.'
      : 'QR detected, but this format cannot currently be authenticated.',
    priority: looksDl ? 44 : 5,
  };
}

function inspectExtractedQrPayloads({
  qrPayloads = [],
  ocrFields = null,
  expectedKind = 'DRIVING_LICENCE',
  dlPublicKeyPem = '',
  trustedCaPems = [],
}) {
  if (!Array.isArray(qrPayloads) || qrPayloads.length === 0) {
    return { qrDetected: false, payloadsCount: 0, cryptographicProof: false };
  }

  const { activeKeys, rejectedKeys } = getTrustedIssuerKeys({ dlPublicKeyPem, trustedCaPems });
  const evaluated = qrPayloads
    .map((p) => evaluateSingleQrPayload(p, { activeKeys, rejectedKeys, ocrFields }))
    .filter(Boolean);

  if (evaluated.length === 0) {
    return { qrDetected: false, payloadsCount: 0, cryptographicProof: false };
  }

  evaluated.sort((a, b) => {
    const boostA = (expectedKind === 'AADHAAR_CARD' && a.isAadhaarSecureQr) || (expectedKind.includes('DRIVING_LICENCE') && a.isDlQr) ? 8 : 0;
    const boostB = (expectedKind === 'AADHAAR_CARD' && b.isAadhaarSecureQr) || (expectedKind.includes('DRIVING_LICENCE') && b.isDlQr) ? 8 : 0;
    return (b.priority + boostB) - (a.priority + boostA);
  });

  const best = evaluated[0];
  return {
    ...best,
    payloadsCount: evaluated.length,
  };
}

module.exports = {
  inspectExtractedQrPayloads,
  evaluateSingleQrPayload,
  extractClaimMetadata,
};
