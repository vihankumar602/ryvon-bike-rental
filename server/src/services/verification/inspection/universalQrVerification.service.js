const crypto = require('crypto');
const config = require('../../../config');
const { normalizeDateIso, matchIdentityName, isDateExpired } = require('../crypto.utils');
const { inspectFileIntegrityAsync } = require('./fileIntegrity.service');
const { extractQrDiagnosticsFromIntegrityAsync } = require('./qrDetection.service');
const { inspectExtractedQrPayloads } = require('./qrSignatureVerification.service');
const { resolveUniversalDecision } = require('./verificationDecision.service');
const { toExpectedDocumentType, buildMismatchMessage } = require('./documentClassifier.service');
const aadhaarService = require('../aadhaar/aadhaar.service');
const dlProvider = require('../drivingLicense/drivingLicense.provider');
const digilockerService = require('../digilocker/digilocker.service');

// Short-lived in-memory replay registry for verified cryptographic QR hashes / jti tokens across different users
const VERIFIED_QR_REPLAY_REGISTRY = new Map();

function isAadhaarSlot(slot) {
  return slot === 'AADHAAR_CARD' || slot === 'IDENTITY';
}

function isDlSlot(slot) {
  return (
    slot === 'DRIVING_LICENCE' ||
    slot === 'DRIVING_LICENCE_FRONT' ||
    slot === 'DRIVING_LICENCE_BACK' ||
    slot === 'FOREIGN_DRIVING_LICENCE' ||
    slot === 'IDP'
  );
}

function checkQrReplayForUser(qrRawKey, userId) {
  if (!qrRawKey || !userId) return { replayed: false };
  const owner = VERIFIED_QR_REPLAY_REGISTRY.get(qrRawKey);
  if (owner && owner !== userId) {
    return { replayed: true };
  }
  return { replayed: false };
}

function recordVerifiedQrKey(qrRawKey, userId) {
  if (qrRawKey && userId) {
    if (VERIFIED_QR_REPLAY_REGISTRY.size > 5000) {
      const oldest = VERIFIED_QR_REPLAY_REGISTRY.keys().next().value;
      if (oldest) VERIFIED_QR_REPLAY_REGISTRY.delete(oldest);
    }
    VERIFIED_QR_REPLAY_REGISTRY.set(qrRawKey, userId);
  }
}

/**
 * Unified QR Authentication Engine used identically for:
 * - Live Camera QR scans (qrPayload string)
 * - Cropped / Screenshot / Full-document QR file uploads & PDFs (rawBuffer)
 *
 * Security guarantees:
 * - Detection != Decoding != Authentication (never issues green tick on scan alone)
 * - Protects against forged/invalid signatures, expired credentials, cross-user replay,
 *   private/SSRF URLs, and frontend status spoofing.
 */
async function verifyUniversalQr({
  user,
  qrPayload = '',
  rawBuffer = null,
  declaredMime = '',
  originalName = 'qr-scan.png',
  documentSlot = 'AUTO',
  dateOfBirth = null,
  consentGiven = false,
  preDecodedPayloads = null,
  preDiagnostics = null,
}) {
  if (!consentGiven) {
    return {
      accepted: false,
      universalDecision: 'INVALID',
      status: 'REJECTED',
      reasonCode: 'CONSENT_REQUIRED',
      message: 'Explicit user consent is mandatory for QR identity authentication.',
    };
  }

  let sourceMode = 'CAMERA_QR_SCAN';
  let candidatePayloads = [];
  let qrDiagnostics = { boundariesDetected: false, strategiesUsed: [] };

  if (Array.isArray(preDecodedPayloads) && preDecodedPayloads.length > 0) {
    sourceMode = 'QR_FILE_UPLOAD';
    candidatePayloads = preDecodedPayloads.filter((p) => typeof p === 'string' && p.trim().length > 0);
    qrDiagnostics = preDiagnostics || { boundariesDetected: true, strategiesUsed: ['pre_decoded'] };
  } else if (Buffer.isBuffer(rawBuffer) && rawBuffer.length > 0) {
    sourceMode = 'QR_FILE_UPLOAD';
    const integrity = await inspectFileIntegrityAsync({ rawBuffer, declaredMime, originalName });
    if (!integrity.ok) {
      return {
        accepted: false,
        universalDecision: 'INVALID',
        status: 'DOCUMENT_REJECTED',
        reasonCode: integrity.code,
        message: integrity.message,
        sourceMode,
        diagnostics: { qrDetected: false, boundariesDetected: false, decodingSucceeded: false },
      };
    }

    qrDiagnostics = await extractQrDiagnosticsFromIntegrityAsync(integrity);
    const fromPixels = qrDiagnostics.payloads;
    const pdfNumeric = String(integrity.pdfText || '').match(/\b(\d{120,})\b/)?.[1];
    candidatePayloads = pdfNumeric && !fromPixels.includes(pdfNumeric) ? [...fromPixels, pdfNumeric] : fromPixels;
  } else if (typeof qrPayload === 'string' && qrPayload.trim().length > 0) {
    candidatePayloads = [qrPayload.trim()];
    qrDiagnostics = { boundariesDetected: true, strategiesUsed: ['camera_frame'] };
  } else {
    return {
      accepted: false,
      universalDecision: 'INVALID',
      status: 'REJECTED',
      reasonCode: 'MISSING_QR_INPUT',
      message: 'Provide either a scanned QR payload or upload an image/PDF containing a QR code.',
    };
  }

  if (candidatePayloads.length === 0) {
    const detectedUnreadable = Boolean(qrDiagnostics.boundariesDetected);
    return {
      accepted: false,
      universalDecision: detectedUnreadable ? 'UNREADABLE' : 'INVALID',
      status: detectedUnreadable ? 'UNREADABLE' : 'REJECTED',
      reasonCode: detectedUnreadable ? 'QR_UNREADABLE' : 'NO_QR_CODE_FOUND',
      message: detectedUnreadable
        ? 'QR was detected, but could not be decoded cleanly. Adjust camera angle, lighting, or upload a sharper full card photo.'
        : 'No readable QR code was detected. Upload a sharper QR image or align the camera cleanly.',
      sourceMode,
      diagnostics: {
        qrDetected: detectedUnreadable,
        boundariesDetected: detectedUnreadable,
        decodingSucceeded: false,
        decodeStrategies: qrDiagnostics.strategiesUsed || [],
        strategiesAttempted: qrDiagnostics.strategiesAttempted || [],
      },
    };
  }

  const qrInspection = inspectExtractedQrPayloads({
    qrPayloads: candidatePayloads,
    expectedKind: documentSlot,
    dlPublicKeyPem: config.dlQrPublicKeyPem,
    trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
  });

  const baseDiagnostics = {
    qrDetected: true,
    boundariesDetected: true,
    decodingSucceeded: true,
    decodeStrategies: qrDiagnostics.strategiesUsed || [],
    payloadsDetected: qrInspection.payloadsCount || candidatePayloads.length,
    payloadType: qrInspection.payloadType || 'UNKNOWN',
    qrFormat: qrInspection.qrFormat || 'UNKNOWN',
    issuerIdentified: Boolean(qrInspection.issuerAuthority && !/Unsupported|Untrusted|Plain/i.test(qrInspection.issuerAuthority)),
    issuerAuthority: qrInspection.issuerAuthority || null,
    signaturePresent: Boolean(qrInspection.signaturePresent),
    signatureVerified: Boolean(qrInspection.signatureVerified),
    issuerVerificationAvailable: Boolean(
      dlProvider.getDlConfigStatus().configured ||
        config.dlQrPublicKeyPem ||
        config.digilockerCaPem ||
        config.uidaiOfflineCertPem
    ),
  };

  // Strict slot mismatch guard when user targets a specific slot (AADHAAR, DRIVING_LICENCE, PASSPORT vs AADHAAR, DL, PASSPORT, PAN_CARD, OTHER_GOVERNMENT_ID)
  const expectedDocType = documentSlot && documentSlot !== 'AUTO' ? toExpectedDocumentType(documentSlot) : null;
  const qrDetectedDocType = qrInspection.isPanQr
    ? 'PAN'
    : qrInspection.isOtherGovtQr
      ? 'OTHER_GOVERNMENT_DOCUMENT'
      : qrInspection.isAadhaarSecureQr
        ? 'AADHAAR'
        : qrInspection.isPassportQr
          ? 'PASSPORT'
          : qrInspection.isDlQr
            ? 'DRIVING_LICENCE'
            : 'UNKNOWN';

  if (expectedDocType && expectedDocType !== 'GOVERNMENT_DOCUMENT' && qrDetectedDocType !== 'UNKNOWN' && qrDetectedDocType !== expectedDocType) {
    return {
      accepted: false,
      universalDecision: 'INVALID',
      expectedDocumentType: expectedDocType,
      detectedDocumentType: qrDetectedDocType,
      classificationConfidence: qrInspection.cryptographicProof ? 0.98 : 0.86,
      classificationEvidence: [`qr_payload:${qrInspection.qrFormat || qrDetectedDocType}`],
      classificationReason: `Decoded QR metadata belongs to ${qrDetectedDocType}, which does not match expected slot ${expectedDocType}.`,
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'DOCUMENT_TYPE_MISMATCH',
      message: buildMismatchMessage(expectedDocType, qrDetectedDocType),
      sourceMode,
      diagnostics: baseDiagnostics,
    };
  }
  if (isAadhaarSlot(documentSlot) && !qrInspection.isAadhaarSecureQr && qrInspection.isDlQr) {
    return {
      accepted: false,
      universalDecision: 'INVALID',
      expectedDocumentType: 'AADHAAR',
      detectedDocumentType: 'DRIVING_LICENCE',
      classificationConfidence: 0.88,
      classificationEvidence: [`qr_payload:${qrInspection.qrFormat || 'DL_QR'}`],
      classificationReason: 'Decoded QR metadata belongs to a Driving Licence, not an Aadhaar Card.',
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'DOCUMENT_TYPE_MISMATCH',
      message: buildMismatchMessage('AADHAAR', 'DRIVING_LICENCE'),
      sourceMode,
      diagnostics: baseDiagnostics,
    };
  }
  if (isDlSlot(documentSlot) && qrInspection.isAadhaarSecureQr && !qrInspection.isDlQr) {
    return {
      accepted: false,
      universalDecision: 'INVALID',
      expectedDocumentType: 'DRIVING_LICENCE',
      detectedDocumentType: 'AADHAAR',
      classificationConfidence: 0.92,
      classificationEvidence: [`qr_payload:${qrInspection.qrFormat || 'UIDAI_QR'}`],
      classificationReason: 'Decoded QR metadata belongs to an Aadhaar Card, not a Driving Licence.',
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'DOCUMENT_TYPE_MISMATCH',
      message: buildMismatchMessage('DRIVING_LICENCE', 'AADHAAR'),
      sourceMode,
      diagnostics: baseDiagnostics,
    };
  }
  if (documentSlot === 'PASSPORT' && !qrInspection.isPassportQr && (qrInspection.isAadhaarSecureQr || qrInspection.isDlQr)) {
    const det = qrInspection.isAadhaarSecureQr ? 'AADHAAR' : 'DRIVING_LICENCE';
    return {
      accepted: false,
      universalDecision: 'INVALID',
      expectedDocumentType: 'PASSPORT',
      detectedDocumentType: det,
      classificationConfidence: 0.88,
      classificationEvidence: [`qr_payload:${qrInspection.qrFormat || det}`],
      classificationReason: `Decoded QR metadata belongs to ${det}, not a Passport.`,
      status: 'INVALID_DOCUMENT_TYPE',
      reasonCode: 'DOCUMENT_TYPE_MISMATCH',
      message: buildMismatchMessage('PASSPORT', det),
      sourceMode,
      diagnostics: baseDiagnostics,
    };
  }

  // Delegate UIDAI Secure QR to audited aadhaar.service without duplication
  if (qrInspection.isAadhaarSecureQr && qrInspection.rawNumericPayload) {
    const aadhaarOutcome = await aadhaarService.authenticateAadhaar({
      user,
      method: 'SECURE_QR',
      consentGiven: true,
      qrPayload: qrInspection.rawNumericPayload,
      expectedDob: dateOfBirth,
    });
    const accepted = !['REJECTED', 'DOCUMENT_REJECTED', 'EXPIRED', 'DOCUMENT_TYPE_MISMATCH'].includes(aadhaarOutcome.status);
    const cryptoVerified = aadhaarOutcome.status === 'VERIFIED';
    return {
      accepted,
      universalDecision: resolveUniversalDecision({
        accepted,
        cryptographicProof: cryptoVerified,
        status: aadhaarOutcome.status,
      }),
      cryptographicProof: cryptoVerified,
      verificationKind: 'IDENTITY',
      documentType: 'AADHAAR_SECURE_QR',
      status: aadhaarOutcome.status,
      providerName: aadhaarOutcome.providerName || 'uidai_secure_qr',
      providerRef: aadhaarOutcome.providerRef || null,
      maskedReference: aadhaarOutcome.maskedReference || null,
      holderName: aadhaarOutcome.holderName || null,
      holderDob: aadhaarOutcome.holderDob || null,
      issuerAuthority: 'UIDAI',
      reasonCode: aadhaarOutcome.reasonCode,
      message: aadhaarOutcome.message,
      payloadsDetected: baseDiagnostics.payloadsDetected,
      sourceMode,
      diagnostics: { ...baseDiagnostics, signatureVerified: cryptoVerified },
    };
  }

  // Reject unsafe URLs, forged signatures, invalid timestamps, or expired credentials
  if (qrInspection.status === 'REJECTED' || qrInspection.status === 'EXPIRED') {
    return {
      accepted: false,
      universalDecision: 'INVALID',
      cryptographicProof: false,
      verificationKind: qrInspection.isPassportQr ? 'IDENTITY' : 'DRIVING_LICENCE',
      documentType: qrInspection.isPassportQr ? 'PASSPORT_QR' : 'DRIVING_LICENCE_QR',
      status: qrInspection.status,
      providerName: qrInspection.signedFormat ? 'digilocker_signed_qr' : 'qr_inspector',
      maskedReference: qrInspection.maskedReference || null,
      expiresAt: qrInspection.expiresAt || null,
      issuerAuthority: qrInspection.issuerAuthority || null,
      reasonCode: qrInspection.reasonCode,
      message: qrInspection.message,
      payloadsDetected: baseDiagnostics.payloadsDetected,
      sourceMode,
      diagnostics: baseDiagnostics,
    };
  }

  const verificationKind = qrInspection.isPassportQr ? 'IDENTITY' : 'DRIVING_LICENCE';
  const documentType = qrInspection.isPassportQr ? 'PASSPORT_VC_QR' : 'INDIAN_DRIVING_LICENCE_QR';

  if (qrInspection.status === 'VERIFIED' && qrInspection.cryptographicProof) {
    // Anti-replay check across accounts (hashed, never logging raw QR content)
    const replayId = qrInspection.jti
      ? `jti:${qrInspection.jti}`
      : `sha:${crypto.createHash('sha256').update(candidatePayloads[0]).digest('hex')}`;
    if (checkQrReplayForUser(replayId, user?.id).replayed) {
      return {
        accepted: false,
        universalDecision: 'INVALID',
        cryptographicProof: false,
        verificationKind,
        documentType,
        status: 'REJECTED',
        providerName: 'digilocker_signed_qr',
        maskedReference: qrInspection.maskedReference || null,
        issuerAuthority: qrInspection.issuerAuthority || null,
        reasonCode: 'REPLAYED_QR_CREDENTIAL',
        message: 'This QR credential was already authenticated by another RYVON account and cannot be replayed.',
        payloadsDetected: baseDiagnostics.payloadsDetected,
        sourceMode,
        diagnostics: baseDiagnostics,
      };
    }

    if (user?.name && qrInspection.holderName && !matchIdentityName(user.name, qrInspection.holderName).matched) {
      return {
        accepted: true,
        universalDecision: 'MANUAL_REVIEW',
        cryptographicProof: false,
        verificationKind,
        documentType,
        status: 'PENDING_MANUAL_REVIEW',
        providerName: 'digilocker_signed_qr',
        maskedReference: qrInspection.maskedReference || null,
        holderName: qrInspection.holderName || null,
        holderDob: qrInspection.holderDob || null,
        expiresAt: qrInspection.expiresAt || null,
        issuerAuthority: qrInspection.issuerAuthority || null,
        reasonCode: 'HOLDER_NAME_MISMATCH',
        message: 'Cryptographic QR is authentic, but the holder name does not match your RYVON account name; flagged for manual review.',
        payloadsDetected: baseDiagnostics.payloadsDetected,
        sourceMode,
        diagnostics: baseDiagnostics,
      };
    }

    if (dateOfBirth && qrInspection.holderDob && normalizeDateIso(dateOfBirth) !== normalizeDateIso(qrInspection.holderDob)) {
      return {
        accepted: true,
        universalDecision: 'MANUAL_REVIEW',
        cryptographicProof: false,
        verificationKind,
        documentType,
        status: 'PENDING_MANUAL_REVIEW',
        providerName: 'digilocker_signed_qr',
        maskedReference: qrInspection.maskedReference || null,
        holderName: qrInspection.holderName || null,
        holderDob: qrInspection.holderDob || null,
        expiresAt: qrInspection.expiresAt || null,
        issuerAuthority: qrInspection.issuerAuthority || null,
        reasonCode: 'DOB_MISMATCH',
        message: 'Date of birth in the signed QR differs from the provided date of birth; flagged for manual review.',
        payloadsDetected: baseDiagnostics.payloadsDetected,
        sourceMode,
        diagnostics: baseDiagnostics,
      };
    }

    recordVerifiedQrKey(replayId, user?.id);

    return {
      accepted: true,
      universalDecision: 'VERIFIED',
      cryptographicProof: true,
      verificationKind,
      documentType,
      status: 'VERIFIED',
      providerName: qrInspection.isPassportQr ? 'passport_signed_vc_qr' : 'digilocker_signed_qr',
      providerRef: `qr-${String(qrInspection.maskedReference || 'verified').slice(-6)}`,
      maskedReference: qrInspection.maskedReference || null,
      holderName: qrInspection.holderName || null,
      holderDob: qrInspection.holderDob || null,
      expiresAt: qrInspection.expiresAt || null,
      validNonTransportTill: qrInspection.validNonTransportTill || null,
      validTransportTill: qrInspection.validTransportTill || null,
      vehicleClasses: qrInspection.vehicleClasses || [],
      issuingState: qrInspection.issuingStateCode || null,
      issuingAuthority: qrInspection.issuerAuthority || null,
      reasonCode: qrInspection.reasonCode,
      message: qrInspection.message || 'QR digital signature verified against trusted issuer.',
      payloadsDetected: baseDiagnostics.payloadsDetected,
      sourceMode,
      diagnostics: baseDiagnostics,
    };
  }

  // Unsigned reference QR + configured authorized issuer API (Parivahan or DigiLocker session)
  if (!qrInspection.isPassportQr && qrInspection.isDlQr && qrInspection.status === 'AUTHENTICITY_PENDING') {
    const dlConfig = dlProvider.getDlConfigStatus();
    const dobForLookup = dateOfBirth || qrInspection.holderDob;

    if (dlConfig.providerReady && qrInspection.dlNumberRaw) {
      const apiRes = await dlProvider.verifyViaAuthorizedProvider({
        licenceNumber: qrInspection.dlNumberRaw,
        dateOfBirth: dobForLookup || undefined,
        holderName: user?.name || '',
        userEmail: user?.email || '',
        userPhone: user?.phone || '',
      });
      if (apiRes.status === 'VERIFIED') {
        if (apiRes.expiresAt && isDateExpired(apiRes.expiresAt)) {
          return {
            accepted: false,
            universalDecision: 'INVALID',
            cryptographicProof: false,
            verificationKind: 'DRIVING_LICENCE',
            documentType: 'INDIAN_DRIVING_LICENCE_QR',
            status: 'EXPIRED',
            providerName: apiRes.providerName,
            maskedReference: apiRes.maskedReference,
            expiresAt: apiRes.expiresAt,
            issuerAuthority: apiRes.issuingAuthority || qrInspection.issuerAuthority,
            reasonCode: 'LICENCE_EXPIRED',
            message: `Driving Licence expired on ${apiRes.expiresAt}.`,
            payloadsDetected: baseDiagnostics.payloadsDetected,
            sourceMode,
            diagnostics: baseDiagnostics,
          };
        }
        return {
          accepted: true,
          universalDecision: 'VERIFIED',
          cryptographicProof: true,
          verificationKind: 'DRIVING_LICENCE',
          documentType: 'INDIAN_DRIVING_LICENCE_QR',
          status: 'VERIFIED',
          providerName: apiRes.providerName,
          providerRef: apiRes.providerRef || null,
          maskedReference: apiRes.maskedReference,
          holderName: apiRes.holderName || qrInspection.holderName || null,
          holderDob: apiRes.holderDob || qrInspection.holderDob || null,
          expiresAt: apiRes.expiresAt || null,
          vehicleClasses: apiRes.vehicleClasses || [],
          issuingAuthority: apiRes.issuingAuthority || qrInspection.issuerAuthority,
          reasonCode: 'DL_QR_ISSUER_VERIFIED',
          message: 'Driving Licence QR verified via authorized Parivahan/transport record issuer.',
          payloadsDetected: baseDiagnostics.payloadsDetected,
          sourceMode,
          diagnostics: { ...baseDiagnostics, issuerVerificationAvailable: true },
        };
      }
      if (apiRes.status === 'REJECTED' || apiRes.status === 'EXPIRED' || apiRes.status === 'REVOKED') {
        return {
          accepted: false,
          universalDecision: 'INVALID',
          cryptographicProof: false,
          verificationKind: 'DRIVING_LICENCE',
          documentType: 'INDIAN_DRIVING_LICENCE_QR',
          status: apiRes.status,
          providerName: apiRes.providerName,
          maskedReference: apiRes.maskedReference || qrInspection.maskedReference || null,
          issuerAuthority: qrInspection.issuerAuthority || null,
          reasonCode: apiRes.reasonCode,
          message: apiRes.status === 'EXPIRED'
            ? 'Driving Licence Verified, but Expired'
            : apiRes.status === 'REVOKED'
              ? 'Driving Licence has been revoked by the issuing transport authority.'
              : '✕ Driving Licence Authentication Failed',
          payloadsDetected: baseDiagnostics.payloadsDetected,
          sourceMode,
          diagnostics: baseDiagnostics,
        };
      }
      if (apiRes.status === 'TEMPORARILY_UNAVAILABLE') {
        return {
          accepted: true,
          universalDecision: 'PENDING',
          cryptographicProof: false,
          verificationKind: 'DRIVING_LICENCE',
          documentType: 'INDIAN_DRIVING_LICENCE_QR',
          status: 'PENDING_VERIFICATION',
          providerName: apiRes.providerName,
          maskedReference: apiRes.maskedReference || qrInspection.maskedReference || null,
          issuerAuthority: qrInspection.issuerAuthority || null,
          reasonCode: apiRes.reasonCode || 'PROVIDER_UNAVAILABLE',
          message: 'Verification service temporarily unavailable. Please retry.',
          payloadsDetected: baseDiagnostics.payloadsDetected,
          sourceMode,
          diagnostics: baseDiagnostics,
        };
      }
      if (apiRes.status === 'PENDING_CONFIGURATION') {
        return {
          accepted: true,
          universalDecision: 'PENDING',
          cryptographicProof: false,
          verificationKind: 'DRIVING_LICENCE',
          documentType: 'INDIAN_DRIVING_LICENCE_QR',
          status: 'PENDING_CONFIGURATION',
          providerName: apiRes.providerName,
          maskedReference: apiRes.maskedReference || qrInspection.maskedReference || null,
          issuerAuthority: qrInspection.issuerAuthority || null,
          reasonCode: apiRes.reasonCode || 'INVALID_PROVIDER_CREDENTIALS',
          message: 'Official issuer credentials were rejected or missing.',
          payloadsDetected: baseDiagnostics.payloadsDetected,
          sourceMode,
          diagnostics: baseDiagnostics,
        };
      }
    } else if (user?.id && await digilockerService.getConnectionStatus(user.id).then((c) => Boolean(c?.connected)).catch(() => false)) {
      const digiRes = await dlProvider.verifyViaDigilocker({ userId: user.id });
      if (digiRes.status === 'VERIFIED') {
        return {
          accepted: true,
          universalDecision: 'VERIFIED',
          cryptographicProof: true,
          verificationKind: 'DRIVING_LICENCE',
          documentType: 'INDIAN_DRIVING_LICENCE_QR',
          status: 'VERIFIED',
          providerName: 'digilocker',
          providerRef: digiRes.providerRef || null,
          maskedReference: digiRes.maskedReference,
          holderName: digiRes.holderName || qrInspection.holderName || null,
          holderDob: digiRes.holderDob || qrInspection.holderDob || null,
          expiresAt: digiRes.expiresAt || null,
          vehicleClasses: digiRes.vehicleClasses || [],
          issuingAuthority: digiRes.issuingAuthority || qrInspection.issuerAuthority,
          reasonCode: 'DIGILOCKER_DL_VERIFIED',
          message: digiRes.message,
          payloadsDetected: baseDiagnostics.payloadsDetected,
          sourceMode,
          diagnostics: { ...baseDiagnostics, issuerVerificationAvailable: true },
        };
      }
    }
  }

  // Unsupported format -> GREY UNSUPPORTED; Recognized credential lacking key/API -> AMBER PENDING
  const finalStatus =
    qrInspection.status === 'UNSUPPORTED'
      ? 'UNSUPPORTED'
      : qrInspection.status === 'PENDING_CONFIGURATION'
        ? 'PENDING_CONFIGURATION'
        : 'AUTHENTICITY_PENDING';

  const universalDecision = resolveUniversalDecision({
    accepted: true,
    cryptographicProof: false,
    status: finalStatus,
  });

  return {
    accepted: true,
    universalDecision,
    cryptographicProof: false,
    verificationKind,
    documentType,
    status: finalStatus,
    providerName: qrInspection.signedFormat ? 'digilocker_signed_qr' : 'qr_inspector',
    maskedReference: qrInspection.maskedReference || null,
    holderName: qrInspection.holderName || null,
    holderDob: qrInspection.holderDob || null,
    expiresAt: qrInspection.expiresAt || null,
    issuingState: qrInspection.issuingStateCode || null,
    issuerAuthority: qrInspection.issuerAuthority || null,
    reasonCode: qrInspection.reasonCode || 'UNSIGNED_QR_NOT_PROOF',
    message: finalStatus === 'UNSUPPORTED'
      ? 'QR detected successfully, but this credential format is not currently supported.'
      : 'QR successfully scanned, but authenticity cannot be independently established.',
    payloadsDetected: baseDiagnostics.payloadsDetected,
    sourceMode,
    diagnostics: baseDiagnostics,
  };
}

function buildStructuredQrAuthSummary(out = {}) {
  const rawStatus = String(out.status || '').toUpperCase();
  const decision = String(out.universalDecision || '').toUpperCase();
  let verificationStatus = 'PENDING';
  if (rawStatus === 'INVALID_DOCUMENT_TYPE' || rawStatus === 'DOCUMENT_TYPE_MISMATCH') verificationStatus = 'INVALID_DOCUMENT_TYPE';
  else if (rawStatus === 'NEEDS_REVIEW') verificationStatus = 'NEEDS_REVIEW';
  else if (rawStatus === 'VERIFIED' || decision === 'VERIFIED') verificationStatus = 'VERIFIED';
  else if (rawStatus === 'EXPIRED') verificationStatus = 'EXPIRED';
  else if (rawStatus === 'REVOKED') verificationStatus = 'REVOKED';
  else if (rawStatus === 'UNREADABLE' || decision === 'UNREADABLE') verificationStatus = 'UNREADABLE';
  else if (rawStatus === 'UNSUPPORTED' || decision === 'UNSUPPORTED') verificationStatus = 'UNSUPPORTED';
  else if (rawStatus === 'UNVERIFIED' || decision === 'UNVERIFIED') verificationStatus = 'UNVERIFIED';
  else if (['SERVICE_ERROR', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE'].includes(rawStatus)) verificationStatus = 'SERVICE_ERROR';
  else if (decision === 'INVALID' || ['REJECTED', 'INVALID', 'DOCUMENT_REJECTED'].includes(rawStatus)) {
    verificationStatus = 'INVALID';
  }

  let licenceStatus = 'UNKNOWN';
  if (verificationStatus === 'VERIFIED') licenceStatus = 'ACTIVE';
  else if (verificationStatus === 'EXPIRED') licenceStatus = 'EXPIRED';
  else if (verificationStatus === 'REVOKED') licenceStatus = 'REVOKED';
  else if (verificationStatus === 'INVALID' || verificationStatus === 'INVALID_DOCUMENT_TYPE') licenceStatus = 'INVALID';

  const qrDetected = Boolean(out.diagnostics?.qrDetected ?? out.qrDetails?.diagnostics?.qrDetected ?? (out.payloadsDetected > 0));
  const qrDecoded = Boolean(out.diagnostics?.decodingSucceeded ?? out.qrDetails?.diagnostics?.decodingSucceeded ?? (out.payloadsDetected > 0));
  const signatureValid = Boolean(out.diagnostics?.signatureVerified || (out.cryptographicProof && (out.diagnostics?.signaturePresent || out.providerName?.includes('qr'))));
  const issuerAuthenticated = Boolean(verificationStatus === 'VERIFIED' || out.cryptographicProof);
  const rawDocType = String(out.detectedDocumentType || out.documentType || 'DRIVING_LICENCE').toUpperCase();
  const normalizedDocType = rawDocType.includes('PAN') ? 'PAN' : rawDocType.includes('OTHER_GOVERNMENT') ? 'OTHER_GOVERNMENT_DOCUMENT' : rawDocType.includes('AADHAAR') ? 'AADHAAR' : rawDocType.includes('PASSPORT') ? 'PASSPORT' : 'DRIVING_LICENCE';

  return {
    success: verificationStatus === 'VERIFIED',
    status: verificationStatus,
    expectedDocumentType: out.expectedDocumentType || null,
    detectedDocumentType: out.detectedDocumentType || normalizedDocType,
    documentType: normalizedDocType,
    verificationStatus,
    qrDetected,
    qrDecoded,
    issuer: out.issuerAuthority || out.issuingAuthority || null,
    signatureValid,
    issuerAuthenticated,
    licenceStatus,
    holderName: out.holderName || null,
    licenceNumber: out.maskedReference || null,
    expiryDate: out.expiresAt || null,
    message: out.message || null,
    verificationMethod: out.verificationMethod || out.sourceMode || out.providerName || 'QR_INSPECTOR',
    verificationTimestamp: new Date().toISOString(),
    failureReason: verificationStatus === 'VERIFIED' ? null : (out.reasonCode || out.message || null),
    decodeStrategies: out.diagnostics?.decodeStrategies || [],
  };
}

module.exports = {
  verifyUniversalQr,
  buildStructuredQrAuthSummary,
  VERIFIED_QR_REPLAY_REGISTRY,
  checkQrReplayForUser,
  recordVerifiedQrKey,
};
