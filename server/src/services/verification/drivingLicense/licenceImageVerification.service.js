const { inspectUploadedGovernmentDocument } = require('../inspection/documentAuthenticity.service');
const { queryOfficialIssuerRecord, getLicenceIssuerAdapter } = require('./licenceIssuerAdapter.service');
const { crossCheckDocumentWithIssuerRecord } = require('../drivingLicence/licenceIssuerVerification.service');
const digilockerService = require('../digilocker/digilocker.service');

/**
 * METHOD 3A: Driving Licence Photograph Verification Service (JPG, JPEG, PNG, WEBP).
 * Supports photos WITH or WITHOUT QR codes, rotated captures, front & back cards, and diverse state/international layouts.
 * Never rejects a genuine photo just because it has no QR code or OCR struggled on custom layout;
 * never upgrades OCR text alone to VERIFIED without official issuer / cryptographic authentication.
 */
async function verifyLicenceByImage({
  user,
  rawBuffer,
  declaredMime = 'image/jpeg',
  originalName = 'dl-photo.jpg',
  documentKind = 'DRIVING_LICENCE_FRONT',
  countryCode = 'IN',
  licenceNumber = '',
  dateOfBirth = null,
  consentGiven = true,
  attemptIssuerLookup = true,
  ocrOverrideFn = null,
}) {
  const isForeign = String(countryCode || 'IN').toUpperCase().trim() !== 'IN' || documentKind === 'FOREIGN_DRIVING_LICENCE';
  const resolvedSlot = isForeign ? 'FOREIGN_DRIVING_LICENCE' : documentKind;
  const adapter = getLicenceIssuerAdapter(countryCode);

  const insp = await inspectUploadedGovernmentDocument({
    rawBuffer,
    declaredMime,
    originalName,
    documentKind: resolvedSlot,
    user,
    ocrOverrideFn,
  });

  if (!insp.accepted) {
    const finalStatus = insp.status === 'EXPIRED'
      ? 'EXPIRED'
      : insp.status === 'INVALID_DOCUMENT_TYPE'
        ? 'INVALID_DOCUMENT_TYPE'
        : 'REJECTED';
    return {
      method: 'PHOTO',
      status: finalStatus,
      expectedDocumentType: insp.expectedDocumentType || 'DRIVING_LICENCE',
      detectedDocumentType: insp.detectedDocumentType || 'UNKNOWN',
      classificationConfidence: insp.classificationConfidence,
      classificationEvidence: insp.classificationEvidence,
      classificationReason: insp.classificationReason,
      processingStatus: insp.reasonCode || finalStatus,
      reasonCode: insp.reasonCode,
      message: insp.message,
      countryCode: adapter.countryCode,
      issuingAuthority: adapter.issuingAuthority,
      cryptographicProof: false,
      inspection: insp,
    };
  }

  // Signed QR inside photo already passed cryptographic validation and profile/OCR consistency
  if (insp.cryptographicProof && insp.status === 'VERIFIED') {
    return {
      method: 'PHOTO',
      status: 'VERIFIED',
      processingStatus: 'CRYPTOGRAPHIC_QR_VERIFIED',
      providerName: insp.providerName || 'digilocker_signed_qr',
      providerRef: insp.providerRef || null,
      reasonCode: 'DIGILOCKER_SIGNED_QR_VERIFIED',
      message: insp.message,
      countryCode: adapter.countryCode,
      issuingAuthority: insp.extractedIdentityMasked?.qrVerification?.issuerAuthority || insp.extractedIdentityMasked?.issuingRto || adapter.issuingAuthority,
      maskedReference: insp.extractedIdentityMasked?.maskedReference || null,
      holderName: insp.extractedIdentityMasked?.holderName || null,
      holderDob: insp.extractedIdentityMasked?.holderDob || null,
      expiresAt: insp.extractedIdentityMasked?.expiresAt || null,
      vehicleClasses: insp.extractedIdentityMasked?.vehicleClasses || [],
      cryptographicProof: true,
      inspection: insp,
    };
  }

  // Photograph WITHOUT QR (or with unsigned QR) -> attempt official issuer verification or connected DigiLocker
  const candidateDl = String(licenceNumber || insp.ephemeralForProviderCheck?.licenceNumber || '').trim();
  const candidateDob = dateOfBirth || insp.ephemeralForProviderCheck?.dob || null;
  const hasDigilocker = user?.id
    ? await digilockerService.getConnectionStatus(user.id).then((c) => Boolean(c?.connected)).catch(() => false)
    : false;

  if (attemptIssuerLookup && (candidateDl || hasDigilocker)) {
    let rawIssuerRes = candidateDl
      ? await queryOfficialIssuerRecord({
          user,
          countryCode: adapter.countryCode,
          licenceNumber: candidateDl,
          dateOfBirth: candidateDob,
          method: 'PROVIDER',
          consentGiven,
        })
      : { status: 'PENDING_CONFIGURATION' };

    if ((rawIssuerRes.status === 'PENDING_CONFIGURATION' || !candidateDl) && hasDigilocker && !isForeign) {
      rawIssuerRes = await queryOfficialIssuerRecord({
        user,
        countryCode: adapter.countryCode,
        licenceNumber: candidateDl,
        dateOfBirth: candidateDob,
        method: 'DIGILOCKER',
        consentGiven,
      });
    }

    const issuerRes = crossCheckDocumentWithIssuerRecord({
      issuerOutcome: rawIssuerRes,
      docFields: {
        licenceNumber: candidateDl,
        holderName: insp.extractedIdentityMasked?.holderName,
        dob: candidateDob,
        vehicleClasses: insp.extractedIdentityMasked?.vehicleClasses,
      },
      user,
    }) || rawIssuerRes;

    if (issuerRes.status === 'VERIFIED') {
      return {
        method: 'PHOTO',
        status: 'VERIFIED',
        processingStatus: 'ISSUER_AUTHENTICATED',
        providerName: issuerRes.providerName,
        providerRef: issuerRes.providerRef || null,
        reasonCode: issuerRes.reasonCode || 'DL_PROVIDER_VERIFIED',
        message: '✓ Driving Licence Successfully Verified.',
        countryCode: adapter.countryCode,
        issuingAuthority: issuerRes.issuingAuthority || adapter.issuingAuthority,
        maskedReference: issuerRes.maskedReference || insp.extractedIdentityMasked?.maskedReference || null,
        holderName: issuerRes.holderName || insp.extractedIdentityMasked?.holderName || null,
        holderDob: issuerRes.holderDob || candidateDob || null,
        expiresAt: issuerRes.expiresAt || insp.extractedIdentityMasked?.expiresAt || null,
        vehicleClasses: issuerRes.vehicleClasses || insp.extractedIdentityMasked?.vehicleClasses || [],
        cryptographicProof: true,
        inspection: insp,
      };
    }

    if (issuerRes.status === 'MANUAL_REVIEW') {
      return {
        method: 'PHOTO',
        status: 'MANUAL_REVIEW',
        processingStatus: issuerRes.reasonCode || 'MANUAL_REVIEW_REQUIRED',
        providerName: issuerRes.providerName,
        reasonCode: issuerRes.reasonCode,
        message: issuerRes.message,
        countryCode: adapter.countryCode,
        issuingAuthority: issuerRes.issuingAuthority || adapter.issuingAuthority,
        maskedReference: issuerRes.maskedReference || insp.extractedIdentityMasked?.maskedReference || null,
        cryptographicProof: false,
        inspection: insp,
      };
    }

    if (issuerRes.status === 'EXPIRED' || issuerRes.status === 'REJECTED' || issuerRes.status === 'REVOKED') {
      return {
        method: 'PHOTO',
        status: issuerRes.status,
        processingStatus: issuerRes.reasonCode || issuerRes.status,
        providerName: issuerRes.providerName,
        reasonCode: issuerRes.reasonCode,
        message: issuerRes.message,
        countryCode: adapter.countryCode,
        issuingAuthority: issuerRes.issuingAuthority || adapter.issuingAuthority,
        maskedReference: issuerRes.maskedReference || insp.extractedIdentityMasked?.maskedReference || null,
        expiresAt: issuerRes.expiresAt || insp.extractedIdentityMasked?.expiresAt || null,
        cryptographicProof: false,
        inspection: insp,
      };
    }

    if (issuerRes.status === 'PENDING_CONFIGURATION' || issuerRes.status === 'TEMPORARILY_UNAVAILABLE') {
      return {
        method: 'PHOTO',
        status: 'PENDING_VERIFICATION',
        processingStatus: issuerRes.reasonCode || 'OFFICIAL_VERIFICATION_UNAVAILABLE_CONFIG_REQUIRED',
        providerName: issuerRes.providerName || 'ocr_and_issuer_pending',
        reasonCode: issuerRes.reasonCode || 'OFFICIAL_VERIFICATION_PENDING',
        message: issuerRes.status === 'PENDING_CONFIGURATION'
          ? 'Driving Licence photograph recognized. Official verification unavailable – configuration required.'
          : issuerRes.message,
        countryCode: adapter.countryCode,
        issuingAuthority: insp.extractedIdentityMasked?.issuingRto || adapter.issuingAuthority,
        maskedReference: insp.extractedIdentityMasked?.maskedReference || null,
        expiresAt: insp.extractedIdentityMasked?.expiresAt || null,
        cryptographicProof: false,
        inspection: insp,
      };
    }
  }

  const flaggedReview =
    insp.workflowState === 'PENDING_MANUAL_REVIEW' ||
    insp.universalDecision === 'MANUAL_REVIEW' ||
    isForeign;

  return {
    method: 'PHOTO',
    status: flaggedReview ? 'MANUAL_REVIEW' : 'PENDING_VERIFICATION',
    processingStatus: flaggedReview ? 'MANUAL_REVIEW_REQUIRED' : 'OFFICIAL_VERIFICATION_PENDING',
    providerName: insp.extractedIdentityMasked?.ocrEngine || 'tesseract.js',
    reasonCode: flaggedReview ? 'MANUAL_REVIEW_REQUIRED' : 'OFFICIAL_VERIFICATION_PENDING',
    message: insp.message || 'Driving Licence photograph recognized. Official issuer verification is pending.',
    countryCode: adapter.countryCode,
    issuingAuthority: insp.extractedIdentityMasked?.issuingRto || adapter.issuingAuthority,
    maskedReference: insp.extractedIdentityMasked?.maskedReference || null,
    holderName: insp.extractedIdentityMasked?.holderName || null,
    holderDob: insp.extractedIdentityMasked?.holderDob || null,
    expiresAt: insp.extractedIdentityMasked?.expiresAt || null,
    vehicleClasses: insp.extractedIdentityMasked?.vehicleClasses || [],
    cryptographicProof: false,
    inspection: insp,
  };
}

module.exports = {
  verifyLicenceByImage,
};
