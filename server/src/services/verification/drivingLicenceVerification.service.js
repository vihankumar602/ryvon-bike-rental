const { matchIdentityName, normalizeDateIso, isDateExpired } = require('./crypto.utils');
const config = require('../../config');
const dlService = require('./drivingLicense/drivingLicense.service');
const dlProvider = require('./drivingLicense/drivingLicense.provider');
const issuerAdapterSvc = require('./drivingLicense/licenceIssuerAdapter.service');
const { verifyLicenceByNumber } = require('./drivingLicense/licenceNumberVerification.service');
const { verifyLicenceByQr } = require('./drivingLicense/licenceQrVerification.service');
const { verifyLicenceByImage } = require('./drivingLicense/licenceImageVerification.service');
const { verifyLicenceByPdf } = require('./drivingLicense/licencePdfVerification.service');
const { inspectFileIntegrityAsync } = require('./inspection/fileIntegrity.service');
const { extractQrDiagnosticsFromIntegrityAsync } = require('./inspection/qrDetection.service');
const { inspectExtractedQrPayloads } = require('./inspection/qrSignatureVerification.service');
const { verifyPdfDigitalSignature } = require('./aadhaar/pdfSignature.service');
const { inspectUploadedGovernmentDocument } = require('./inspection/documentAuthenticity.service');
const { verifyUniversalQr } = require('./inspection/universalQrVerification.service');
const licenceQrDecoder = require('./drivingLicence/licenceQrDecoder.service');
const licenceOcr = require('./drivingLicence/licenceOcr.service');
const licenceProviderAdapter = require('./drivingLicence/licenceProviderAdapter.service');
const licenceIssuerVerification = require('./drivingLicence/licenceIssuerVerification.service');
const licenceAuthentication = require('./drivingLicence/licenceAuthentication.service');
const licenceStatus = require('./drivingLicence/licenceStatus.service');

const STRICT_DL_STATUSES = Object.freeze({
  VERIFIED: 'VERIFIED',
  DOCUMENT_RECOGNIZED: 'DOCUMENT_RECOGNIZED',
  PENDING_VERIFICATION: 'PENDING_VERIFICATION',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED',
  UNSUPPORTED: 'UNSUPPORTED',
});

/**
 * Adapter 1: Document Recognition Adapter (OCR, country-specific DL regexes, layout recognition)
 */
const recognitionAdapter = {
  getCountryAdapter: issuerAdapterSvc.getLicenceIssuerAdapter,
  listSupportedCountries: () => Object.keys(issuerAdapterSvc.LICENCE_ISSUER_ADAPTERS),
  async recognizeDocument({ rawBuffer, declaredMime, originalName, documentKind = 'DRIVING_LICENCE_FRONT', user, ocrOverrideFn }) {
    return inspectUploadedGovernmentDocument({
      rawBuffer,
      declaredMime,
      originalName,
      documentKind,
      user,
      ocrOverrideFn,
    });
  },
};

/**
 * Adapter 2: QR & Barcode Decoding Adapter (jsQR + ZXing + Lanczos3 + quiet-zone + adaptive thresholding)
 */
const qrDecodingAdapter = {
  async decodeFromBuffer({ rawBuffer, declaredMime, originalName }) {
    const integrity = await inspectFileIntegrityAsync({ rawBuffer, declaredMime, originalName });
    if (!integrity.ok) {
      return { ok: false, reasonCode: integrity.code, message: integrity.message };
    }
    const diagnostics = await extractQrDiagnosticsFromIntegrityAsync(integrity);
    return {
      ok: true,
      boundariesDetected: diagnostics.boundariesDetected,
      payloads: diagnostics.payloads,
      strategiesUsed: diagnostics.strategiesUsed,
      parsed: diagnostics.payloads.length > 0
        ? inspectExtractedQrPayloads({
            qrPayloads: diagnostics.payloads,
            expectedKind: 'DRIVING_LICENCE_FRONT',
            dlPublicKeyPem: config.dlQrPublicKeyPem,
            trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
          })
        : null,
    };
  },
  verifyQrUnified: verifyUniversalQr,
};

/**
 * Adapter 3: Cryptographic Signature Verification Adapter (CMS PKCS#7 PDF + JWS/VC QR)
 */
const cryptographicAdapter = {
  verifyPdf(rawBuffer) {
    return verifyPdfDigitalSignature(rawBuffer, {
      trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
    });
  },
  verifyQrPayloads(qrPayloads, ocrFields = null) {
    return inspectExtractedQrPayloads({
      qrPayloads,
      ocrFields,
      expectedKind: 'DRIVING_LICENCE_FRONT',
      dlPublicKeyPem: config.dlQrPublicKeyPem,
      trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
    });
  },
};

/**
 * Adapter 4: Official Issuer Verification Adapter (DigiLocker, Parivahan/Sarathi API, foreign rules)
 */
const officialIssuerAdapter = {
  getConfigStatus: dlProvider.getDlConfigStatus,
  authenticateViaIssuer: dlService.authenticateDrivingLicence,
  normalizeLicenceNumber: issuerAdapterSvc.normalizeDrivingLicenceNumber,
  validateLicenceNumberByIssuer: issuerAdapterSvc.validateDrivingLicenceNumberByIssuer,
  queryOfficialIssuerRecord: issuerAdapterSvc.queryOfficialIssuerRecord,
  async verifyForeignLicence({ countryCode, licenceNumber, dateOfBirth, expiresAt, vehicleClasses = [] }) {
    const adapter = issuerAdapterSvc.getLicenceIssuerAdapter(countryCode);
    const formatCheck = adapter.validateLicenceNumber(licenceNumber);
    if (licenceNumber && !formatCheck.valid) {
      return {
        status: STRICT_DL_STATUSES.REJECTED,
        reasonCode: 'INVALID_FOREIGN_LICENCE_FORMAT',
        message: `Licence number does not match expected format for ${adapter.countryName}.`,
      };
    }
    if (expiresAt && isDateExpired(expiresAt)) {
      return {
        status: STRICT_DL_STATUSES.EXPIRED,
        reasonCode: 'LICENCE_EXPIRED',
        message: `Foreign Driving Licence expired on ${expiresAt}.`,
      };
    }
    return {
      status: STRICT_DL_STATUSES.MANUAL_REVIEW,
      issuerAuthority: adapter.issuingAuthority,
      maskedReference: formatCheck.normalized
        ? `${'*'.repeat(Math.max(4, formatCheck.normalized.length - 4))}${formatCheck.normalized.slice(-4)}`
        : null,
      reasonCode: 'FOREIGN_ISSUER_MANUAL_REVIEW',
      message: `${adapter.countryName} Driving Licence recognized (${adapter.issuingAuthority}). Automated foreign government verification is unavailable; queued for staff review with IDP.`,
      adapterMetadata: {
        countryCode: adapter.countryCode,
        layouts: adapter.layouts,
        motorcycleClasses: adapter.motorcycleClasses,
        scannedClasses: vehicleClasses,
      },
    };
  },
};

/**
 * Unified 10-Stage Driving Licence Decision Pipeline across ALL THREE INDEPENDENT METHODS:
 * 1. Identify verification method (NUMBER | QR | PHOTO | PDF | DIGILOCKER)
 * 2. Validate submitted input
 * 3. Extract available information
 * 4. Identify issuing authority
 * 5. Perform cryptographic verification when applicable
 * 6. Perform authorized official issuer verification
 * 7. Check document validity & expiry
 * 8. Compare extracted details against issuer records
 * 9. Generate strict final status (VERIFIED | EXPIRED | REJECTED | PENDING_VERIFICATION | MANUAL_REVIEW | UNSUPPORTED)
 * 10. Return complete auditable summary payload for storage & response
 */
async function verifyDrivingLicenceUnified({
  user,
  method = 'AUTO',
  licenceNumber = '',
  dateOfBirth = null,
  countryCode = 'IN',
  qrPayload = '',
  rawBuffer = null,
  declaredMime = '',
  originalName = 'dl.png',
  documentKind = 'DRIVING_LICENCE_FRONT',
  consentGiven = true,
  consentVersion = 'dpdp-kyc-v2026.1',
  attemptIssuerLookup = true,
  allowDuplicateRepeat = true,
  ocrOverrideFn = null,
}) {
  const upperMethod = String(method || 'AUTO').toUpperCase().trim();
  const isPdfBuffer = Buffer.isBuffer(rawBuffer) && (declaredMime === 'application/pdf' || /\.pdf$/i.test(originalName || '') || rawBuffer.subarray(0, 4).toString('latin1') === '%PDF');
  const resolvedMethod =
    upperMethod === 'NUMBER'
      ? 'NUMBER'
      : upperMethod === 'QR'
        ? 'QR'
        : upperMethod === 'DIGILOCKER'
          ? 'DIGILOCKER'
          : upperMethod === 'PDF' || (upperMethod === 'PHOTO_PDF' && isPdfBuffer) || (upperMethod === 'AUTO' && isPdfBuffer)
            ? 'PDF'
            : upperMethod === 'PHOTO' || upperMethod === 'PHOTO_PDF' || (upperMethod === 'AUTO' && Buffer.isBuffer(rawBuffer))
              ? 'PHOTO'
              : qrPayload
                ? 'QR'
                : 'NUMBER';

  const adapter = issuerAdapterSvc.getLicenceIssuerAdapter(countryCode);
  let res;

  if (resolvedMethod === 'NUMBER') {
    res = await verifyLicenceByNumber({
      user,
      licenceNumber,
      dateOfBirth,
      countryCode,
      consentGiven,
      allowDuplicateRepeat,
    });
  } else if (resolvedMethod === 'QR') {
    res = await verifyLicenceByQr({
      user,
      qrPayload,
      rawBuffer,
      declaredMime: declaredMime || 'image/png',
      originalName: originalName || 'dl-qr.png',
      dateOfBirth,
      countryCode,
      consentGiven,
    });
  } else if (resolvedMethod === 'DIGILOCKER') {
    const dlOut = await issuerAdapterSvc.queryOfficialIssuerRecord({
      user,
      countryCode: 'IN',
      method: 'DIGILOCKER',
      consentGiven,
    });
    res = {
      method: 'DIGILOCKER',
      status: dlOut.status === 'PENDING_CONFIGURATION' || dlOut.status === 'TEMPORARILY_UNAVAILABLE'
        ? 'PENDING_VERIFICATION'
        : dlOut.status,
      processingStatus: dlOut.reasonCode || dlOut.status,
      providerName: dlOut.providerName || 'digilocker',
      providerRef: dlOut.providerRef || null,
      reasonCode: dlOut.reasonCode,
      message: dlOut.message,
      countryCode: 'IN',
      issuingAuthority: dlOut.issuingAuthority || adapter.issuingAuthority,
      maskedReference: dlOut.maskedReference || null,
      holderName: dlOut.holderName || null,
      holderDob: dlOut.holderDob || null,
      expiresAt: dlOut.expiresAt || null,
      vehicleClasses: dlOut.vehicleClasses || [],
      cryptographicProof: dlOut.status === 'VERIFIED',
    };
  } else if (resolvedMethod === 'PDF') {
    res = await verifyLicenceByPdf({
      user,
      rawBuffer,
      declaredMime: declaredMime || 'application/pdf',
      originalName: originalName || 'dl.pdf',
      documentKind,
      countryCode,
      licenceNumber,
      dateOfBirth,
      consentGiven,
      attemptIssuerLookup,
      ocrOverrideFn,
    });
  } else {
    res = await verifyLicenceByImage({
      user,
      rawBuffer,
      declaredMime: declaredMime || 'image/jpeg',
      originalName: originalName || 'dl-photo.jpg',
      documentKind,
      countryCode,
      licenceNumber,
      dateOfBirth,
      consentGiven,
      attemptIssuerLookup,
      ocrOverrideFn,
    });
  }

  const verifiedAt = new Date().toISOString();
  const stageReport = {
    stage1Method: resolvedMethod,
    stage2InputValidation: res.reasonCode === 'INVALID_LICENCE_FORMAT' || res.reasonCode === 'CONSENT_DENIED' ? 'FAILED' : 'PASSED',
    stage3Extraction: resolvedMethod === 'NUMBER' ? 'NORMALIZED_INPUT' : (res.inspection?.extractedIdentityMasked?.ocrEngine || (resolvedMethod === 'QR' ? 'QR_DECODED' : 'COMPLETED')),
    stage4IssuingAuthority: res.issuingAuthority || adapter.issuingAuthority,
    stage5CryptoSignature: res.cryptographicProof ? 'VERIFIED' : 'NOT_VERIFIED',
    stage6IssuerLookup: res.providerName || 'NONE',
    stage7Expiry: res.status === 'EXPIRED' ? 'EXPIRED' : (res.expiresAt ? 'VALID' : 'UNKNOWN'),
    stage8Consistency: ['NAME_MISMATCH', 'DOB_MISMATCH', 'OCR_ISSUER_NAME_MISMATCH'].includes(res.reasonCode) ? 'MISMATCH' : 'CHECKED',
    stage9Decision: res.status,
    stage10AuditableTimestamp: verifiedAt,
  };

  return {
    ...res,
    verificationMethod: resolvedMethod,
    processingStatus: res.processingStatus || res.reasonCode || res.status,
    issuingAuthority: res.issuingAuthority || adapter.issuingAuthority,
    maskedReference: res.maskedReference || null,
    verificationResult: res.status,
    reason: res.message,
    lastVerificationAt: verifiedAt,
    countryCode: res.countryCode || adapter.countryCode,
    stageReport,
  };
}

/**
 * Backward-compatible 9-Stage entry point used by existing tests & modules.
 */
async function verifyNineStagePipeline(params) {
  const isQrRaw = !params?.rawBuffer && Boolean(params?.qrPayload);
  const unified = await verifyDrivingLicenceUnified({
    ...params,
    method: isQrRaw ? 'QR' : 'AUTO',
  });
  return {
    status: unified.status,
    reasonCode: unified.reasonCode,
    message: unified.message,
    countryCode: unified.countryCode,
    issuingAuthority: unified.issuingAuthority,
    maskedReference: unified.maskedReference || null,
    expiresAt: unified.expiresAt || null,
    cryptographicProof: Boolean(unified.cryptographicProof),
    stageReport: unified.stageReport,
    qrDetails: unified.qrDetails,
    inspection: unified.inspection,
  };
}

module.exports = {
  // Backward-compatible exports matching existing drivingLicense.service.js consumers
  authenticateDrivingLicence: dlService.authenticateDrivingLicence,
  getDlConfigStatus: dlService.getDlConfigStatus,
  // Dedicated unified 10-stage DrivingLicenceVerificationService & 5 sub-modules
  DrivingLicenceVerificationService: {
    recognitionAdapter,
    qrDecodingAdapter,
    cryptographicAdapter,
    officialIssuerAdapter,
    verifyUnified: verifyDrivingLicenceUnified,
    verifyNineStagePipeline,
    verifyByNumber: verifyLicenceByNumber,
    verifyByQr: verifyLicenceByQr,
    verifyByImage: verifyLicenceByImage,
    verifyByPdf: verifyLicenceByPdf,
    issuerAdapter: issuerAdapterSvc,
    getLicenceIssuerAdapter: issuerAdapterSvc.getLicenceIssuerAdapter,
    licenceQrDecoder,
    licenceOcr,
    licenceProviderAdapter,
    licenceIssuerVerification,
    licenceAuthentication,
    licenceStatus,
    STRICT_DL_STATUSES,
  },
};
