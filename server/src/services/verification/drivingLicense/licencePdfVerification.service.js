const { inspectUploadedGovernmentDocument } = require('../inspection/documentAuthenticity.service');
const { queryOfficialIssuerRecord, getLicenceIssuerAdapter } = require('./licenceIssuerAdapter.service');
const { crossCheckDocumentWithIssuerRecord } = require('../drivingLicence/licenceIssuerVerification.service');
const digilockerService = require('../digilocker/digilocker.service');

/**
 * METHOD 3B: Driving Licence PDF Verification Service.
 * Supports scanned PDFs, digitally generated PDFs, multi-page PDFs, and DigiLocker CMS-signed PDFs.
 * Validates CMS PKCS#7 signatures, QR codes on embedded pages, OCR on scanned images, and expiry rules.
 */
async function verifyLicenceByPdf({
  user,
  rawBuffer,
  declaredMime = 'application/pdf',
  originalName = 'dl.pdf',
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
      method: 'PDF',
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

  // DigiLocker CMS PDF signature or signed QR inside PDF passed cryptographic trust chain
  if (insp.cryptographicProof && insp.status === 'VERIFIED') {
    return {
      method: 'PDF',
      status: 'VERIFIED',
      processingStatus: insp.providerName === 'digilocker_pdf_signature' ? 'PDF_CMS_SIGNATURE_VERIFIED' : 'QR_SIGNATURE_VERIFIED',
      providerName: insp.providerName || 'digilocker_pdf_signature',
      providerRef: insp.providerRef || null,
      reasonCode: insp.providerName === 'digilocker_pdf_signature' ? 'DIGILOCKER_PDF_SIGNATURE_VERIFIED' : 'DIGILOCKER_SIGNED_QR_VERIFIED',
      message: insp.message,
      countryCode: adapter.countryCode,
      issuingAuthority: insp.extractedIdentityMasked?.pdfSignature?.signerSubject || insp.extractedIdentityMasked?.issuingRto || adapter.issuingAuthority,
      maskedReference: insp.extractedIdentityMasked?.maskedReference || null,
      holderName: insp.extractedIdentityMasked?.holderName || null,
      holderDob: insp.extractedIdentityMasked?.holderDob || null,
      expiresAt: insp.extractedIdentityMasked?.expiresAt || null,
      vehicleClasses: insp.extractedIdentityMasked?.vehicleClasses || [],
      cryptographicProof: true,
      inspection: insp,
    };
  }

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
        method: 'PDF',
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
        method: 'PDF',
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
        method: 'PDF',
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
        method: 'PDF',
        status: 'PENDING_VERIFICATION',
        processingStatus: issuerRes.reasonCode || 'OFFICIAL_VERIFICATION_UNAVAILABLE_CONFIG_REQUIRED',
        providerName: issuerRes.providerName || 'pdf_text_and_issuer_pending',
        reasonCode: issuerRes.reasonCode || 'OFFICIAL_VERIFICATION_PENDING',
        message: issuerRes.status === 'PENDING_CONFIGURATION'
          ? 'Driving Licence PDF recognized. Official verification unavailable – configuration required.'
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

  const needsReview =
    insp.workflowState === 'PENDING_MANUAL_REVIEW' ||
    insp.universalDecision === 'MANUAL_REVIEW' ||
    isForeign;

  return {
    method: 'PDF',
    status: needsReview ? 'MANUAL_REVIEW' : 'PENDING_VERIFICATION',
    processingStatus: needsReview ? 'MANUAL_REVIEW_REQUIRED' : 'OFFICIAL_VERIFICATION_PENDING',
    providerName: insp.extractedIdentityMasked?.ocrEngine || 'pdf_text_extractor',
    reasonCode: needsReview ? 'MANUAL_REVIEW_REQUIRED' : 'UNSIGNED_PDF_REQUIRES_ISSUER_CHECK',
    message: insp.message || 'Driving Licence PDF recognized, but an unsigned PDF requires official issuer verification.',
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
  verifyLicenceByPdf,
};
