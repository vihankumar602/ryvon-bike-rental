const crypto = require('crypto');
const config = require('../../../config');
const logger = require('../../../utils/logger');
const { matchIdentityName, isDateExpired, verifyUidaiSecureQr } = require('../crypto.utils');
const { verifyPdfDigitalSignature } = require('../aadhaar/pdfSignature.service');
const { inspectFileIntegrityAsync } = require('./fileIntegrity.service');
const { extractQrDiagnosticsFromIntegrityAsync, inspectExtractedQrPayloads } = require('./qrExtractor.service');
const { verifyUniversalQr, checkQrReplayForUser, recordVerifiedQrKey } = require('./universalQrVerification.service');
const { resolveUniversalDecision } = require('./verificationDecision.service');
const {
  runDocumentOcr,
  extractAadhaarFields,
  extractDrivingLicenceFields,
  extractPassportFields,
  extractPanCardFields,
  extractOtherGovtIdFields,
} = require('./ocrEngine.service');
const {
  classifyDocument,
  toExpectedDocumentType,
  toCanonicalDocumentType,
} = require('./documentClassifier.service');

/**
 * Runs complete Layer 1 -> Layer 2 -> Layer 3 -> Layer 4 examination on an uploaded document buffer.
 * Returns { accepted, reasonCode, message, status, detectedMime, metadataStrippedHint, inspectionSummary }.
 *
 * Security guarantee:
 * - Never returns or persists unmasked 12-digit Aadhaar numbers.
 * - Never sets verificationStatus to VERIFIED from an image/PDF upload alone.
 */
async function inspectUploadedGovernmentDocument({
  rawBuffer,
  declaredMime,
  originalName,
  documentKind,
  user,
  ocrOverrideFn = null,
}) {
  // LAYER 1: File signature, resolution, corruption, malware & metadata forensics (supports PDF, JPG, PNG, WEBP)
  const integrity = await inspectFileIntegrityAsync({
    rawBuffer,
    declaredMime,
    originalName,
  });

  if (!integrity.ok) {
    return {
      accepted: false,
      layerFailed: 1,
      workflowState: 'DOCUMENT_REJECTED',
      reasonCode: integrity.code,
      message: integrity.message,
      status: 'DOCUMENT_REJECTED',
    };
  }

  // LAYER 3 (Text / Field Extraction runs alongside Layer 2 Classification)
  let ocrResult;
  try {
    ocrResult = typeof ocrOverrideFn === 'function'
      ? await ocrOverrideFn({ integrity, rawBuffer, documentKind })
      : await runDocumentOcr({ integrity, rawBuffer });
  } catch (err) {
    if (integrity.pdfText) {
      ocrResult = { text: integrity.pdfText, confidence: 75, engine: 'pdf_text_fallback' };
    } else {
      return {
        accepted: false,
        httpStatus: 503,
        layerFailed: 3,
        workflowState: 'PROVIDER_UNAVAILABLE',
        reasonCode: 'OCR_UNAVAILABLE',
        message: 'Document authenticity verification is temporarily unavailable.',
        status: 'PROVIDER_UNAVAILABLE',
        details: { error: err?.message || 'OCR engine error' },
      };
    }
  }

  const isForeignDlSlot = documentKind === 'FOREIGN_DRIVING_LICENCE' || documentKind === 'IDP';
  const expectedDocumentType = toExpectedDocumentType(documentKind);
  const extracted = {
    aadhaar: extractAadhaarFields(ocrResult.text),
    drivingLicence: extractDrivingLicenceFields(ocrResult.text, isForeignDlSlot),
    passport: extractPassportFields(ocrResult.text),
    panCard: extractPanCardFields(ocrResult.text),
    otherGovtId: extractOtherGovtIdFields(ocrResult.text),
  };

  // Extract QR diagnostics (boundaries vs decoded payloads) including Lanczos3 lossy WEBP/JPEG recovery
  const qrDiagnostics = await extractQrDiagnosticsFromIntegrityAsync(integrity);
  const pixelQrPayloads = qrDiagnostics.payloads;
  const textNumericQr = String(ocrResult.text || '').match(/\b(\d{120,})\b/)?.[1];
  const allQrPayloads = textNumericQr && !pixelQrPayloads.includes(textNumericQr)
    ? [...pixelQrPayloads, textNumericQr]
    : pixelQrPayloads;

  const ocrAlnumCount = String(ocrResult.text || '').replace(/[^A-Za-z0-9]/g, '').length;
  const dims = integrity?.dimensions || null;
  const isRectangularCardPhoto = Boolean(dims && dims.width >= 420 && dims.height >= 260 && dims.width / Math.max(1, dims.height) >= 1.25);
  const isMultiLineDocumentPdf = integrity?.detectedMime === 'application/pdf' && ((integrity.pageCount || 1) > 1 || ocrAlnumCount >= 35);
  const hasExtractedDocFields = Boolean(
    extracted.drivingLicence?.licenceNumberRaw ||
      extracted.aadhaar?.maskedReference ||
      extracted.passport?.passportNumberRaw ||
      extracted.passport?.mrzDetected
  );

  // Separate detection vs decoding failure: NEVER reject a full document photograph/PDF as fake solely because an embedded QR failed to decode
  const qrDecodeWarning = qrDiagnostics.boundariesDetected && allQrPayloads.length === 0
    ? 'QR pattern was spotted on the document, but could not be decoded cleanly; proceeding with document inspection.'
    : null;

  // QR-only upload: detected pixel QR on a compact/square capture with no coherent ID document text
  const hasCoherentIdWords = /\b(government|india|driving|licen[cs]e|transport|parivahan|sarathi|aadhaa?r|uidai|passport|nationality|valid|birth|address|digilocker|department|authoris[ed]*|union)\b/i.test(ocrResult.text || '');
  const coherentLongWords = (String(ocrResult.text || '').match(/\b[A-Za-z]{4,}\b/g) || []).length;
  const isQrOnlyUpload =
    pixelQrPayloads.length > 0 &&
    !hasCoherentIdWords &&
    !hasExtractedDocFields &&
    !isMultiLineDocumentPdf &&
    !(isRectangularCardPhoto && ocrAlnumCount >= 22) &&
    (ocrAlnumCount < 30 || coherentLongWords < 3 || Number(ocrResult.confidence || 0) < 70);
  if (isQrOnlyUpload) {
    const qrOut = await verifyUniversalQr({
      user,
      rawBuffer: null,
      declaredMime: integrity.detectedMime,
      originalName,
      documentSlot: documentKind,
      consentGiven: true,
      preDecodedPayloads: allQrPayloads,
      preDiagnostics: qrDiagnostics,
    });

    if (!qrOut.accepted) {
      const isMismatch = qrOut.status === 'INVALID_DOCUMENT_TYPE' || qrOut.status === 'DOCUMENT_TYPE_MISMATCH' || qrOut.reasonCode === 'DOCUMENT_TYPE_MISMATCH';
      const detectedDocType = qrOut.detectedDocumentType || 'UNKNOWN';
      return {
        accepted: false,
        universalDecision: 'INVALID',
        layerFailed: isMismatch ? 2 : 4,
        workflowState: isMismatch ? 'DOCUMENT_TYPE_MISMATCH' : 'DOCUMENT_REJECTED',
        expectedDocumentType: qrOut.expectedDocumentType || expectedDocumentType,
        detectedDocumentType: detectedDocType,
        reasonCode: qrOut.reasonCode,
        message: qrOut.message,
        status: isMismatch ? 'INVALID_DOCUMENT_TYPE' : (qrOut.status || 'REJECTED'),
        details: {
          expectedDocumentType: qrOut.expectedDocumentType || expectedDocumentType,
          detectedDocumentType: detectedDocType,
          detectedType: detectedDocType,
          status: isMismatch ? 'INVALID_DOCUMENT_TYPE' : (qrOut.status || 'REJECTED'),
          workflowState: isMismatch ? 'DOCUMENT_TYPE_MISMATCH' : 'DOCUMENT_REJECTED',
          qrOnlyUpload: true,
          diagnostics: qrOut.diagnostics,
        },
      };
    }

    const mappedWorkflow =
      qrOut.universalDecision === 'UNSUPPORTED'
        ? 'UNSUPPORTED_QR_FORMAT'
        : qrOut.universalDecision === 'VERIFIED'
          ? 'VERIFIED'
          : qrOut.status === 'PENDING_CONFIGURATION'
            ? 'PENDING_CONFIGURATION'
            : qrOut.universalDecision === 'MANUAL_REVIEW'
              ? 'PENDING_MANUAL_REVIEW'
              : 'DOCUMENT_RECOGNIZED';

    const cryptoVerified = qrOut.universalDecision === 'VERIFIED';
    const canonicalQrDocType = toCanonicalDocumentType(qrOut.documentType?.includes('AADHAAR') ? 'AADHAAR' : qrOut.documentType?.includes('PASSPORT') ? 'PASSPORT' : 'DRIVING_LICENCE');
    return {
      accepted: true,
      universalDecision: qrOut.universalDecision,
      expectedDocumentType,
      detectedDocumentType: canonicalQrDocType,
      classificationConfidence: qrOut.classificationConfidence ?? (cryptoVerified ? 0.99 : 0.85),
      classificationEvidence: qrOut.classificationEvidence || ['qr_only_payload'],
      classificationReason: qrOut.classificationReason || `Classified QR credential as ${canonicalQrDocType}.`,
      status: cryptoVerified ? 'VERIFIED' : 'DOCUMENT_UPLOADED',
      workflowState: mappedWorkflow,
      cryptographicProof: cryptoVerified,
      providerName: cryptoVerified ? qrOut.providerName : null,
      providerRef: cryptoVerified ? qrOut.providerRef : null,
      message: cryptoVerified ? qrOut.message : 'Document Recognized: Official verification pending.',
      detectedMime: integrity.detectedMime,
      extractedIdentityMasked: {
        inspectorVersion: 3,
        rejected: false,
        qrOnlyUpload: true,
        universalDecision: qrOut.universalDecision,
        workflowState: mappedWorkflow,
        decisionStatus: qrOut.universalDecision,
        verificationMethod: cryptoVerified ? 'DIGILOCKER_SIGNED_QR' : 'QR_ONLY_INSPECTION',
        expectedDocumentType,
        detectedType: qrOut.documentType || documentKind,
        detectedDocumentType: canonicalQrDocType,
        maskedReference: qrOut.maskedReference || null,
        holderName: qrOut.holderName || null,
        holderDob: qrOut.holderDob || null,
        expiresAt: qrOut.expiresAt || null,
        issuingState: qrOut.issuingState || undefined,
        vehicleClasses: qrOut.vehicleClasses || undefined,
        qrCryptographicVerified: cryptoVerified,
        qrVerification: {
          qrDetected: true,
          isDlQr: !qrOut.documentType?.includes('AADHAAR') && !qrOut.documentType?.includes('PASSPORT'),
          isAadhaarSecureQr: Boolean(qrOut.documentType?.includes('AADHAAR')),
          issuerAuthority: qrOut.issuerAuthority || null,
          status: qrOut.status,
          diagnostics: qrOut.diagnostics,
        },
        cryptographicProof: cryptoVerified,
        warnings: qrOut.universalDecision === 'MANUAL_REVIEW' ? [qrOut.message] : [],
        dimensions: integrity.dimensions || null,
        inspectedAt: new Date().toISOString(),
      },
      ephemeralForProviderCheck: {
        licenceNumber: null,
        passportNumber: null,
        nationality: null,
        dob: qrOut.holderDob || null,
        expiresAt: qrOut.expiresAt || null,
      },
    };
  }

  const qrInspection = allQrPayloads.length > 0
    ? inspectExtractedQrPayloads({
        qrPayloads: allQrPayloads,
        ocrFields: extracted.drivingLicence,
        expectedKind: documentKind,
        dlPublicKeyPem: config.dlQrPublicKeyPem || config.digilockerCaPem,
        trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
      })
    : null;

  // Enrich missing Driving Licence OCR fields from decoded QR payload (WITHOUT elevating to verified!)
  if (qrInspection?.isDlQr) {
    if (!extracted.drivingLicence.licenceNumberRaw && qrInspection.dlNormalized) {
      extracted.drivingLicence.licenceNumberRaw = qrInspection.dlNormalized;
      extracted.drivingLicence.maskedReference = qrInspection.maskedReference;
      extracted.drivingLicence.dlNumberFormatValid = qrInspection.dlFormatValid;
      extracted.drivingLicence.issuingStateCode = qrInspection.issuingStateCode || extracted.drivingLicence.issuingStateCode;
      extracted.drivingLicence.issuingStateName = qrInspection.issuingStateName || extracted.drivingLicence.issuingStateName;
      extracted.drivingLicence.issuingRto = qrInspection.issuingRto || extracted.drivingLicence.issuingRto;
    }
    if (!extracted.drivingLicence.holderName && qrInspection.holderName) {
      extracted.drivingLicence.holderName = qrInspection.holderName;
    }
    if (!extracted.drivingLicence.holderDob && qrInspection.holderDob) {
      extracted.drivingLicence.holderDob = qrInspection.holderDob;
    }
    if (!extracted.drivingLicence.validNonTransportTill && qrInspection.validNonTransportTill) {
      extracted.drivingLicence.validNonTransportTill = qrInspection.validNonTransportTill;
    }
    if (!extracted.drivingLicence.expiresAt && qrInspection.expiresAt) {
      extracted.drivingLicence.expiresAt = qrInspection.expiresAt;
    }
    if ((!extracted.drivingLicence.vehicleClasses || extracted.drivingLicence.vehicleClasses.length === 0) && Array.isArray(qrInspection.vehicleClasses)) {
      extracted.drivingLicence.vehicleClasses = qrInspection.vehicleClasses;
    }
  }

  // LAYER 2: Document type classification & screenshot/unrelated/mismatch rejection
  const classification = classifyDocument({
    expectedSlot: documentKind,
    originalName,
    integrity,
    ocrText: ocrResult.text,
    extracted,
    qrInspection,
  });

  if (!classification.accepted) {
    const outStatus = classification.status || classification.workflowState || 'DOCUMENT_REJECTED';
    const detectedCanonical = classification.detectedDocumentType || toCanonicalDocumentType(classification.detectedType);
    return {
      accepted: false,
      needsReview: Boolean(classification.needsReview),
      layerFailed: 2,
      workflowState: classification.workflowState || 'DOCUMENT_TYPE_MISMATCH',
      expectedDocumentType: classification.expectedDocumentType || expectedDocumentType,
      detectedDocumentType: detectedCanonical,
      classificationConfidence: classification.classificationConfidence ?? 0.2,
      classificationEvidence: classification.classificationEvidence || [],
      classificationReason: classification.classificationReason || classification.message,
      reasonCode: classification.reasonCode,
      message: classification.message,
      status: outStatus,
      details: {
        expectedDocumentType: classification.expectedDocumentType || expectedDocumentType,
        detectedDocumentType: detectedCanonical,
        detectedType: classification.detectedType,
        classificationConfidence: classification.classificationConfidence ?? 0.2,
        classificationEvidence: classification.classificationEvidence || [],
        classificationReason: classification.classificationReason || classification.message,
        status: outStatus,
        workflowState: classification.workflowState || 'DOCUMENT_TYPE_MISMATCH',
        ocrEngine: ocrResult.engine,
        scores: classification.scores,
      },
    };
  }

  // LAYER 4: Structural authenticity, cryptographic signatures, expiry, checksums, tampering & identity checks
  const warnings = [];
  if (qrDecodeWarning) {
    warnings.push(qrDecodeWarning);
  }
  if (classification.layoutPartial) {
    warnings.push('Driving Licence layout was only partially readable by OCR; queued for official issuer lookup or manual verification.');
  }
  let selectedFields = {};
  let pdfSignatureResult = null;
  let qrSignatureResult = null;
  let cryptographicProof = false;
  let authProviderName = null;
  let authProviderRef = null;
  let pendingCryptoConfig = false;
  let unsupportedQrFormat = false;

  if (classification.detectedType === 'AADHAAR') {
    selectedFields = extracted.aadhaar;
    if (selectedFields.verhoeffValid === false) {
      if (selectedFields.verhoeffRawDigitsExact && ocrResult.confidence >= 68) {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: 'INVALID_AADHAAR_CHECKSUM',
          message: 'Aadhaar number checksum validation failed. Ensure the uploaded Aadhaar card is genuine and clearly readable.',
          status: 'REJECTED',
        };
      }
      warnings.push('Aadhaar digits extracted from mobile/low-contrast scan require official UIDAI Offline XML/QR or manual review.');
    }

    // 4A. Check if PDF carries a cryptographic PKCS#7 / CAdES digital signature (/Type /Sig, /ByteRange, /Contents)
    if (integrity.detectedMime === 'application/pdf') {
      pdfSignatureResult = verifyPdfDigitalSignature(rawBuffer, {
        trustedCaPems: [config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
      });
      if (pdfSignatureResult.status === 'INVALID_SIGNATURE') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: pdfSignatureResult.reasonCode || 'INVALID_PDF_SIGNATURE',
          message: pdfSignatureResult.message,
          status: 'REJECTED',
          details: { pdfSignaturePresent: true, integrityValid: pdfSignatureResult.integrityValid },
        };
      }
      if (pdfSignatureResult.status === 'VERIFIED') {
        cryptographicProof = true;
        authProviderName = 'uidai_pdf_signature';
        authProviderRef = `pdf-${String(pdfSignatureResult.signerFingerprint || '').slice(0, 16) || 'verified'}`;
      } else if (pdfSignatureResult.status === 'PENDING_CONFIGURATION') {
        pendingCryptoConfig = true;
      }
    }

    // 4B. Check if uploaded Aadhaar contains an embedded or pixel-decoded UIDAI Secure QR numeric payload
    const aadhaarQrNumeric = (qrInspection?.isAadhaarSecureQr && qrInspection?.rawNumericPayload)
      || String(ocrResult.text || '').match(/\b(\d{120,})\b/)?.[1]
      || null;
    if (aadhaarQrNumeric) {
      qrSignatureResult = verifyUidaiSecureQr(aadhaarQrNumeric, config.uidaiOfflineCertPem);
      if (!qrSignatureResult.valid) {
        if (qrSignatureResult.pendingConfig) {
          pendingCryptoConfig = true;
        } else {
          return {
            accepted: false,
            layerFailed: 4,
            reasonCode: qrSignatureResult.reasonCode || 'INVALID_SIGNATURE',
            message: qrSignatureResult.message,
            status: 'REJECTED',
          };
        }
      } else {
        cryptographicProof = true;
        authProviderName = authProviderName || 'uidai_secure_qr';
        authProviderRef = authProviderRef || `qr-****${qrSignatureResult.referenceLast4}`;
        selectedFields.holderName = qrSignatureResult.name || selectedFields.holderName;
        selectedFields.holderDob = qrSignatureResult.dob || selectedFields.holderDob;
        if (qrSignatureResult.referenceLast4 && qrSignatureResult.referenceLast4 !== '****') {
          selectedFields.maskedReference = `XXXX-XXXX-${qrSignatureResult.referenceLast4}`;
        }
      }
    }
  } else if (classification.detectedType === 'PASSPORT') {
    selectedFields = extracted.passport;
    if (selectedFields.mrzDetected && selectedFields.mrzValid === false) {
      return {
        accepted: false,
        layerFailed: 4,
        reasonCode: 'INVALID_MRZ_CHECKSUM',
        message: 'Passport Machine Readable Zone (MRZ) check digits failed verification. Document may be altered or misread — upload a crisp full-page scan.',
        status: 'REJECTED',
      };
    }
    if (selectedFields.expiresAt && isDateExpired(selectedFields.expiresAt)) {
      return {
        accepted: false,
        layerFailed: 4,
        reasonCode: 'PASSPORT_EXPIRED',
        message: `Uploaded Passport expired on ${selectedFields.expiresAt}. Please upload a valid unexpired passport.`,
        status: 'EXPIRED',
        details: { expiresAt: selectedFields.expiresAt },
      };
    }
    if (integrity.detectedMime === 'application/pdf') {
      pdfSignatureResult = verifyPdfDigitalSignature(rawBuffer, {
        trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
      });
      if (pdfSignatureResult.status === 'INVALID_SIGNATURE') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: pdfSignatureResult.reasonCode || 'INVALID_PDF_SIGNATURE',
          message: pdfSignatureResult.message,
          status: 'REJECTED',
          details: { pdfSignaturePresent: true, integrityValid: pdfSignatureResult.integrityValid },
        };
      }
      if (pdfSignatureResult.status === 'VERIFIED') {
        cryptographicProof = true;
        authProviderName = 'passport_pdf_signature';
        authProviderRef = `pp-pdf-${String(pdfSignatureResult.signerFingerprint || '').slice(0, 16) || 'verified'}`;
      } else if (pdfSignatureResult.status === 'PENDING_CONFIGURATION') {
        pendingCryptoConfig = true;
      }
    }
    if (qrInspection?.qrDetected && qrInspection?.isPassportQr) {
      qrSignatureResult = {
        valid: qrInspection.cryptographicProof === true,
        reasonCode: qrInspection.reasonCode,
        issuerAuthority: qrInspection.issuerAuthority || null,
      };
      if (qrInspection.status === 'REJECTED') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: qrInspection.reasonCode || 'INVALID_SIGNATURE',
          message: qrInspection.message || 'Passport QR signature verification failed.',
          status: 'REJECTED',
        };
      }
      if (qrInspection.status === 'EXPIRED') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: 'PASSPORT_EXPIRED',
          message: qrInspection.message || 'Passport credential has expired.',
          status: 'EXPIRED',
        };
      }
      if (qrInspection.status === 'VERIFIED' && qrInspection.cryptographicProof) {
        cryptographicProof = true;
        authProviderName = authProviderName || 'passport_signed_vc_qr';
        authProviderRef = authProviderRef || `pp-qr-${String(selectedFields.maskedReference || qrInspection.maskedReference || 'verified').slice(-6)}`;
        selectedFields.holderName = selectedFields.holderName || qrInspection.holderName;
        selectedFields.maskedReference = selectedFields.maskedReference || qrInspection.maskedReference;
        selectedFields.nationality = selectedFields.nationality || qrInspection.nationality;
      } else if (qrInspection.status === 'PENDING_CONFIGURATION') {
        pendingCryptoConfig = true;
      }
    }
  } else {
    selectedFields = extracted.drivingLicence;
    const ntDate = selectedFields.validNonTransportTill;
    const trDate = selectedFields.validTransportTill;
    const effectiveExp = ntDate || selectedFields.expiresAt;

    if (effectiveExp && isDateExpired(effectiveExp)) {
      return {
        accepted: false,
        layerFailed: 4,
        reasonCode: 'LICENCE_EXPIRED',
        message: `Uploaded Driving Licence expired on ${effectiveExp}. Please upload a current, valid driving licence.`,
        status: 'EXPIRED',
        details: { expiresAt: effectiveExp },
      };
    }

    if (trDate && ntDate && isDateExpired(trDate) && !isDateExpired(ntDate)) {
      // Transport validity expired, but Non-Transport validity is valid for motorcycle rentals — do NOT reject!
      warnings.push(`Transport endorsement validity expired on ${trDate}; Non-Transport validity (${ntDate}) remains active.`);
    }

    if (
      classification.detectedType === 'INDIAN_DRIVING_LICENCE' &&
      selectedFields.licenceNumberRaw &&
      selectedFields.dlNumberFormatValid === false &&
      ocrResult.confidence >= 80 &&
      !qrInspection?.isDlQr
    ) {
      const hasValidIndianState = Boolean(selectedFields.issuingStateCode && selectedFields.issuingStateName);
      const explicitTwoLetterPrefix = /^[A-Z]{2}\d/.test(selectedFields.licenceNumberRaw);
      if ((!hasValidIndianState && explicitTwoLetterPrefix) || (selectedFields.licenceNumberRaw.length < 9 && explicitTwoLetterPrefix)) {
        return {
          accepted: false,
          layerFailed: 5,
          reasonCode: 'INVALID_LICENCE_FORMAT',
          message: 'Invalid Indian Driving Licence number format detected. Please upload a valid licence.',
          status: 'REJECTED',
        };
      }
      warnings.push('Driving Licence number format could not be fully confirmed by OCR and requires official issuer verification.');
    }

    // 4C. Verify DigiLocker / MoRTH CMS PDF digital signature when DL is uploaded as a signed PDF
    if (integrity.detectedMime === 'application/pdf') {
      pdfSignatureResult = verifyPdfDigitalSignature(rawBuffer, {
        trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
      });
      if (pdfSignatureResult.status === 'INVALID_SIGNATURE') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: pdfSignatureResult.reasonCode || 'INVALID_PDF_SIGNATURE',
          message: pdfSignatureResult.message,
          status: 'REJECTED',
          details: { pdfSignaturePresent: true, integrityValid: pdfSignatureResult.integrityValid },
        };
      }
      if (pdfSignatureResult.status === 'VERIFIED') {
        cryptographicProof = true;
        authProviderName = 'digilocker_pdf_signature';
        authProviderRef = `dl-pdf-${String(pdfSignatureResult.signerFingerprint || '').slice(0, 16) || 'verified'}`;
      } else if (pdfSignatureResult.status === 'PENDING_CONFIGURATION') {
        pendingCryptoConfig = true;
      }
    }

    // 4D. Inspect extracted QR payload (signed DigiLocker JWS QR or unsigned Parivahan/Sarathi URL QR)
    if (qrInspection?.qrDetected) {
      qrSignatureResult = {
        valid: qrInspection.cryptographicProof === true,
        reasonCode: qrInspection.reasonCode,
        issuerAuthority: qrInspection.issuerAuthority || null,
        signedFormat: qrInspection.signedFormat || null,
        ocrConsistent: qrInspection.ocrConsistent ?? null,
      };
      if (qrInspection.status === 'REJECTED') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: qrInspection.reasonCode || 'INVALID_QR_SIGNATURE',
          message: qrInspection.message || 'Driving Licence QR cryptographic verification failed.',
          status: 'REJECTED',
        };
      }
      if (qrInspection.status === 'EXPIRED') {
        return {
          accepted: false,
          layerFailed: 4,
          reasonCode: 'LICENCE_EXPIRED',
          message: qrInspection.message || `Uploaded Driving Licence expired on ${qrInspection.expiresAt}. Please upload a current, valid driving licence.`,
          status: 'EXPIRED',
          details: { expiresAt: qrInspection.expiresAt },
        };
      }
      if (qrInspection.status === 'VERIFIED' && qrInspection.cryptographicProof) {
        if (qrInspection.ocrConsistent === false) {
          warnings.push('Signed Driving Licence QR details differ from OCR-extracted text and require manual review.');
        } else {
          const replayId = qrInspection.jti
            ? `jti:${qrInspection.jti}`
            : `sha:${crypto.createHash('sha256').update(allQrPayloads[0]).digest('hex')}`;
          if (user?.id && checkQrReplayForUser(replayId, user.id).replayed) {
            return {
              accepted: false,
              layerFailed: 4,
              reasonCode: 'REPLAYED_QR_CREDENTIAL',
              message: 'This Driving Licence QR credential was already authenticated by another RYVON account.',
              status: 'REJECTED',
            };
          }
          if (user?.id) recordVerifiedQrKey(replayId, user.id);
          cryptographicProof = true;
          authProviderName = authProviderName || 'digilocker_signed_qr';
          authProviderRef = authProviderRef || `dl-qr-${String(selectedFields.maskedReference || 'verified').slice(-6)}`;
        }
      } else if (qrInspection.status === 'PENDING_CONFIGURATION') {
        pendingCryptoConfig = true;
      } else if (qrInspection.status === 'UNSUPPORTED') {
        unsupportedQrFormat = true;
      } else if (qrInspection.status === 'MANUAL_REVIEW_REQUIRED') {
        warnings.push(qrInspection.message || 'QR payload conflicts with printed document details and requires manual review.');
      }
    }
  }

  if (integrity.forensicSignals?.editingSoftwareDetected) {
    warnings.push(`Editing software metadata detected (${integrity.forensicSignals.editingToolName}); requires strict manual review.`);
  }

  let nameMatch = null;
  if (selectedFields.holderName && user?.name) {
    nameMatch = matchIdentityName(user.name, selectedFields.holderName);
    if (!nameMatch.matched) {
      warnings.push('Extracted holder name differs from your RYVON profile name and will be flagged for review.');
    }
  }

  const verifiedCryptographically = cryptographicProof && warnings.length === 0;
  const nextWorkflowState = verifiedCryptographically
    ? 'VERIFIED'
    : unsupportedQrFormat
      ? 'UNSUPPORTED_QR_FORMAT'
      : warnings.length > 0
        ? 'PENDING_MANUAL_REVIEW'
        : (pendingCryptoConfig ? 'PENDING_CONFIGURATION' : 'DOCUMENT_RECOGNIZED');

  const decisionStatus = verifiedCryptographically
    ? 'VERIFIED'
    : unsupportedQrFormat
      ? 'UNSUPPORTED'
      : warnings.length > 0
        ? 'MANUAL_REVIEW_REQUIRED'
        : 'AUTHENTICITY_PENDING';

  const verificationMethod = verifiedCryptographically
    ? (
        authProviderName === 'uidai_pdf_signature'
          ? 'UIDAI_PDF_CMS_SIGNATURE'
          : authProviderName === 'digilocker_pdf_signature'
            ? 'DIGILOCKER_PDF_CMS_SIGNATURE'
            : authProviderName === 'digilocker_signed_qr'
              ? 'DIGILOCKER_SIGNED_QR'
              : 'UIDAI_SECURE_QR'
      )
    : (classification.detectedType === 'PASSPORT' && selectedFields.mrzDetected)
      ? `ICAO_${selectedFields.mrzFormat || 'TD3'}_MRZ_OCR`
      : classification.detectedType === 'INDIAN_DRIVING_LICENCE'
        ? (qrInspection?.isDlQr ? 'INDIAN_DL_QR_AND_OCR_INSPECTION' : 'INDIAN_DL_OCR_AND_FORMAT_INSPECTION')
        : 'OCR_AND_STRUCTURAL_INSPECTION';

  const recognitionMessage = verifiedCryptographically
    ? (
        classification.detectedType === 'AADHAAR'
          ? 'Your Aadhaar document has been successfully authenticated.'
          : classification.detectedType === 'INDIAN_DRIVING_LICENCE' || classification.detectedType === 'FOREIGN_DRIVING_LICENCE'
            ? '✓ Driving Licence Verified Successfully.'
            : '✓ Passport Verified Successfully.'
      )
    : unsupportedQrFormat
      ? 'QR Detected, but Issuer Authentication Is Not Supported.'
      : warnings.length > 0
        ? 'Document Recognized: Additional verification is required.'
        : classification.detectedType === 'AADHAAR'
          ? 'Your Aadhaar document was recognized, but official authenticity verification is pending.'
          : pendingCryptoConfig
            ? 'Document Recognized: Official verification pending server issuer certificates.'
            : 'Document Recognized: Official verification pending.';

  const universalDecision = resolveUniversalDecision({
    accepted: true,
    cryptographicProof: verifiedCryptographically,
    status: verifiedCryptographically ? 'VERIFIED' : 'DOCUMENT_UPLOADED',
    workflowState: nextWorkflowState,
    warnings,
  });

  const verificationTrace = {
    fileReceived: String(originalName || 'document').slice(0, 80),
    documentKind,
    fileTypeDetected: integrity.detectedMime,
    processingResult: 'PASSED',
    pagesProcessed: integrity.pageCount || 1,
    ocrExtractionResult: {
      engine: ocrResult.engine,
      confidence: ocrResult.confidence,
      detectedType: classification.detectedType,
      maskedReference: selectedFields.maskedReference || null,
    },
    qrDetectionResult: Boolean(qrDiagnostics.boundariesDetected || allQrPayloads.length > 0),
    qrDecodingResult: allQrPayloads.length > 0 ? `DECODED (${allQrPayloads.length})` : (qrDiagnostics.boundariesDetected ? 'DETECTED_NOT_DECODED' : 'NONE'),
    issuerIdentified: qrInspection?.issuerAuthority || selectedFields.issuingRto || pdfSignatureResult?.signerSubject || null,
    signatureValidationResult: verifiedCryptographically
      ? 'VALID'
      : (pendingCryptoConfig ? 'PENDING_ISSUER_KEY_CONFIG' : (qrInspection?.signaturePresent || pdfSignatureResult?.present ? 'UNVERIFIED' : 'NOT_SIGNED')),
    officialApiResponse: verifiedCryptographically ? authProviderName : 'PENDING_OR_NOT_CALLED',
    finalDecision: verifiedCryptographically ? 'VERIFIED' : (unsupportedQrFormat ? 'UNSUPPORTED' : 'UNVERIFIED'),
    failureReason: warnings.length > 0 ? warnings[0] : null,
  };
  logger.info('verification.document_inspected', verificationTrace);

  // Build strict privacy-safe masked metadata (NO raw Aadhaar numbers, NO raw full DL/Passport numbers unless hashed/masked)
  const extractedIdentityMasked = {
    inspectorVersion: 3,
    rejected: false,
    universalDecision,
    workflowState: nextWorkflowState,
    decisionStatus,
    verificationMethod,
    expectedDocumentType,
    detectedType: classification.detectedType,
    detectedDocumentType: classification.detectedDocumentType || toCanonicalDocumentType(classification.detectedType),
    classificationConfidence: classification.classificationConfidence,
    classificationEvidence: classification.classificationEvidence,
    classificationReason: classification.classificationReason,
    pageSide: classification.pageSide || 'SINGLE',
    pageCount: integrity.pageCount || 1,
    mrzFormat: selectedFields.mrzFormat || undefined,
    confidenceScore: classification.confidenceScore,
    ocrEngine: ocrResult.engine,
    ocrConfidence: ocrResult.confidence,
    sharpnessScore: integrity.pixelStats?.sharpnessScore ?? undefined,
    orientationCorrectedDeg: ocrResult.orientationDeg || integrity.exifOrientationDeg || 0,
    maskedReference: selectedFields.maskedReference || null,
    holderName: selectedFields.holderName || null,
    holderDob: selectedFields.holderDob || null,
    expiresAt: selectedFields.expiresAt || null,
    validNonTransportTill: selectedFields.validNonTransportTill || undefined,
    validTransportTill: selectedFields.validTransportTill || undefined,
    issuingState: selectedFields.issuingStateCode || undefined,
    issuingStateName: selectedFields.issuingStateName || undefined,
    issuingRto: selectedFields.issuingRto || undefined,
    dlNumberFormatValid: selectedFields.dlNumberFormatValid ?? undefined,
    nationality: selectedFields.nationality || null,
    vehicleClasses: selectedFields.vehicleClasses || undefined,
    verhoeffValid: selectedFields.verhoeffValid ?? undefined,
    mrzValid: selectedFields.mrzValid ?? undefined,
    pdfSignature: pdfSignatureResult
      ? {
          present: Boolean(pdfSignatureResult.present),
          integrityValid: Boolean(pdfSignatureResult.integrityValid),
          trustedAnchorValid: Boolean(pdfSignatureResult.trustedAnchorValid),
          reasonCode: pdfSignatureResult.reasonCode,
          signerSubject: pdfSignatureResult.signerSubject || null,
        }
      : undefined,
    qrCryptographicVerified: qrSignatureResult ? Boolean(qrSignatureResult.valid) : undefined,
    qrVerification: qrInspection
      ? {
          qrDetected: Boolean(qrInspection.qrDetected),
          isDlQr: Boolean(qrInspection.isDlQr),
          isAadhaarSecureQr: Boolean(qrInspection.isAadhaarSecureQr),
          issuerAuthority: qrInspection.issuerAuthority || null,
          signedFormat: qrInspection.signedFormat || null,
          status: qrInspection.status || null,
          ocrConsistent: qrInspection.ocrConsistent ?? null,
        }
      : undefined,
    cryptographicProof: verifiedCryptographically,
    ocrIsNotProofOfAuthenticity: true,
    mrzIsNotProofOfAuthenticity: classification.detectedType === 'PASSPORT' ? true : undefined,
    nameMatch: nameMatch ? nameMatch.matched : null,
    editingSoftwareDetected: Boolean(integrity.forensicSignals?.editingSoftwareDetected),
    warnings,
    dimensions: integrity.dimensions || null,
    decisionLayers: {
      layer1FileSecurity: 'PASSED',
      layer2Preprocessing: 'PASSED',
      layer3Classification: classification.detectedType,
      layer4OcrExtraction: ocrResult.engine,
      layer5FormatChecksum: selectedFields.verhoeffValid === false || selectedFields.mrzValid === false ? 'WARNING' : 'PASSED',
      layer6CryptographicAuth: verifiedCryptographically ? 'VERIFIED' : (pendingCryptoConfig ? 'PENDING_CONFIGURATION' : 'NOT_PRESENT'),
      layer7IssuerApi: verifiedCryptographically ? authProviderName : 'PENDING',
      layer8ConsistencyExpiry: warnings.length > 0 ? 'FLAGGED' : 'PASSED',
      layer9Decision: decisionStatus,
    },
    pipelineSteps: [
      { key: 'UPLOADED', label: 'Document Uploaded', status: 'PASSED' },
      { key: 'TYPE_IDENTIFIED', label: 'Document Type Identified', status: 'PASSED', detail: classification.detectedType },
      { key: 'EXTRACTED', label: 'Information Extracted', status: ocrResult.confidence > 0 ? 'PASSED' : 'WARNING', detail: ocrResult.engine },
      {
        key: 'QR_SIGNATURE',
        label: 'QR / Signature Authentication',
        status: verifiedCryptographically
          ? 'PASSED'
          : pendingCryptoConfig
            ? 'PENDING'
            : (qrInspection?.qrDetected || pdfSignatureResult?.present)
              ? 'UNVERIFIED'
              : 'NOT_AVAILABLE',
      },
      {
        key: 'OFFICIAL_VERIFICATION',
        label: 'Official Verification',
        status: verifiedCryptographically ? 'PASSED' : 'PENDING',
      },
      {
        key: 'FINAL_RESULT',
        label: 'Final Result',
        status: verifiedCryptographically ? 'AUTHENTICATED' : warnings.length > 0 ? 'MANUAL_REVIEW_REQUIRED' : 'PENDING_OFFICIAL_VERIFICATION',
      },
    ],
    inspectedAt: new Date().toISOString(),
  };

  return {
    accepted: true,
    universalDecision,
    expectedDocumentType,
    detectedDocumentType: classification.detectedDocumentType || toCanonicalDocumentType(classification.detectedType),
    classificationConfidence: classification.classificationConfidence,
    classificationEvidence: classification.classificationEvidence,
    classificationReason: classification.classificationReason,
    status: verifiedCryptographically ? 'VERIFIED' : 'DOCUMENT_UPLOADED', // Only cryptographic proof yields VERIFIED
    workflowState: nextWorkflowState,
    cryptographicProof: verifiedCryptographically,
    providerName: verifiedCryptographically ? authProviderName : null,
    providerRef: verifiedCryptographically ? authProviderRef : null,
    message: recognitionMessage,
    detectedMime: integrity.detectedMime,
    extractedIdentityMasked,
    // Ephemeral in-memory normalized values used ONLY if caller immediately triggers provider API cross-check
    ephemeralForProviderCheck: {
      licenceNumber: extracted.drivingLicence?.licenceNumberRaw || null,
      passportNumber: extracted.passport?.passportNumberRaw || null,
      nationality: extracted.passport?.nationality || null,
      dob: selectedFields.holderDob || null,
      expiresAt: selectedFields.expiresAt || null,
    },
  };
}

module.exports = {
  inspectUploadedGovernmentDocument,
};
