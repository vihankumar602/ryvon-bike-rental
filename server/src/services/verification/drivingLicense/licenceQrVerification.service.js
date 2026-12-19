const { verifyUniversalQr } = require('../inspection/universalQrVerification.service');
const { getLicenceIssuerAdapter } = require('./licenceIssuerAdapter.service');

/**
 * METHOD 2: Independent QR-Code-Only Driving Licence Verification Service.
 * - Accepts live camera QR payload string OR uploaded QR photo / cropped image / PDF buffer.
 * - Never treats QR decoding or plain URLs as authenticity proof.
 * - Separates REJECTED (forged/expired/SSRF/slot-mismatch), UNSUPPORTED (encrypted/unknown format with alternative suggestions),
 *   PENDING_VERIFICATION (recognized unverified URL or missing issuer public key), MANUAL_REVIEW, and VERIFIED (valid signature / issuer lookup).
 */
async function verifyLicenceByQr({
  user,
  qrPayload = '',
  rawBuffer = null,
  declaredMime = 'image/png',
  originalName = 'dl-qr.png',
  dateOfBirth = null,
  countryCode = 'IN',
  consentGiven = true,
}) {
  const isForeign = String(countryCode || 'IN').toUpperCase().trim() !== 'IN';
  const adapter = getLicenceIssuerAdapter(countryCode);
  const slot = isForeign ? 'FOREIGN_DRIVING_LICENCE' : 'DRIVING_LICENCE_FRONT';

  const qrRes = await verifyUniversalQr({
    user,
    qrPayload,
    rawBuffer,
    declaredMime,
    originalName,
    documentSlot: slot,
    dateOfBirth,
    consentGiven,
  });

  if (qrRes.universalDecision === 'VERIFIED') {
    return {
      method: 'QR',
      status: 'VERIFIED',
      processingStatus: 'QR_SIGNATURE_VERIFIED',
      providerName: qrRes.providerName || 'digilocker_signed_qr',
      providerRef: qrRes.providerRef || null,
      reasonCode: qrRes.reasonCode,
      message: qrRes.message,
      countryCode: adapter.countryCode,
      issuingAuthority: qrRes.issuerAuthority || adapter.issuingAuthority,
      maskedReference: qrRes.maskedReference || null,
      holderName: qrRes.holderName || null,
      holderDob: qrRes.holderDob || null,
      vehicleClasses: qrRes.vehicleClasses || [],
      licenceClass: Array.isArray(qrRes.vehicleClasses) ? qrRes.vehicleClasses.join(', ') : null,
      expiresAt: qrRes.expiresAt || null,
      cryptographicProof: true,
      qrDetails: qrRes,
    };
  }

  if (qrRes.universalDecision === 'UNSUPPORTED') {
    return {
      method: 'QR',
      status: 'UNSUPPORTED',
      processingStatus: 'UNSUPPORTED_QR_FORMAT',
      providerName: qrRes.providerName || 'qr_inspector',
      reasonCode: qrRes.reasonCode || 'UNSUPPORTED_QR_FORMAT',
      message: 'QR detected successfully, but this credential format is not currently supported.',
      countryCode: adapter.countryCode,
      issuingAuthority: qrRes.issuerAuthority || adapter.issuingAuthority,
      maskedReference: qrRes.maskedReference || null,
      cryptographicProof: false,
      offerAlternativeMethods: ['NUMBER', 'PHOTO_PDF'],
      qrDetails: qrRes,
    };
  }

  if (qrRes.universalDecision === 'MANUAL_REVIEW') {
    return {
      method: 'QR',
      status: 'MANUAL_REVIEW',
      processingStatus: 'MANUAL_REVIEW_REQUIRED',
      providerName: qrRes.providerName || 'qr_inspector',
      reasonCode: qrRes.reasonCode || 'MANUAL_REVIEW_REQUIRED',
      message: qrRes.message,
      countryCode: adapter.countryCode,
      issuingAuthority: qrRes.issuerAuthority || adapter.issuingAuthority,
      maskedReference: qrRes.maskedReference || null,
      expiresAt: qrRes.expiresAt || null,
      cryptographicProof: false,
      qrDetails: qrRes,
    };
  }

  if (qrRes.universalDecision === 'PENDING') {
    const isProviderDown = qrRes.status === 'PENDING_VERIFICATION' || /PROVIDER|TIMEOUT|UNAVAILABLE/i.test(qrRes.reasonCode || '');
    const isConfigMissing = qrRes.status === 'PENDING_CONFIGURATION';
    return {
      method: 'QR',
      status: 'PENDING_VERIFICATION',
      processingStatus: isConfigMissing ? 'PENDING_CONFIGURATION' : (qrRes.reasonCode || 'UNSIGNED_QR_NOT_PROOF'),
      providerName: qrRes.providerName || 'qr_inspector',
      reasonCode: qrRes.reasonCode || 'UNSIGNED_QR_NOT_PROOF',
      message: isProviderDown
        ? 'Verification service temporarily unavailable. Please retry.'
        : 'QR successfully scanned, but authenticity cannot be independently established.',
      countryCode: adapter.countryCode,
      issuingAuthority: qrRes.issuerAuthority || adapter.issuingAuthority,
      maskedReference: qrRes.maskedReference || null,
      expiresAt: qrRes.expiresAt || null,
      cryptographicProof: false,
      offerAlternativeMethods: ['NUMBER', 'DIGILOCKER', 'PHOTO_PDF'],
      qrDetails: qrRes,
    };
  }

  const finalStatus = qrRes.status === 'EXPIRED'
    ? 'EXPIRED'
    : qrRes.status === 'REVOKED'
      ? 'REVOKED'
      : qrRes.status === 'INVALID_DOCUMENT_TYPE'
        ? 'INVALID_DOCUMENT_TYPE'
        : qrRes.status === 'NEEDS_REVIEW'
          ? 'NEEDS_REVIEW'
          : 'REJECTED';
  return {
    method: 'QR',
    status: finalStatus,
    expectedDocumentType: qrRes.expectedDocumentType || 'DRIVING_LICENCE',
    detectedDocumentType: qrRes.detectedDocumentType || 'UNKNOWN',
    classificationConfidence: qrRes.classificationConfidence,
    classificationEvidence: qrRes.classificationEvidence,
    classificationReason: qrRes.classificationReason,
    processingStatus: qrRes.reasonCode || finalStatus,
    providerName: qrRes.providerName || 'qr_inspector',
    reasonCode: qrRes.reasonCode || 'INVALID_QR_CREDENTIAL',
    message: qrRes.message,
    countryCode: adapter.countryCode,
    issuingAuthority: qrRes.issuerAuthority || adapter.issuingAuthority,
    maskedReference: qrRes.maskedReference || null,
    expiresAt: qrRes.expiresAt || null,
    cryptographicProof: false,
    offerAlternativeMethods: finalStatus === 'REJECTED' ? ['NUMBER', 'PHOTO_PDF'] : [],
    qrDetails: qrRes,
  };
}

module.exports = {
  verifyLicenceByQr,
};
