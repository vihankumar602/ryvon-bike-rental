const numberSvc = require('../drivingLicense/licenceNumberVerification.service');
const qrSvc = require('../drivingLicense/licenceQrVerification.service');
const imageSvc = require('../drivingLicense/licenceImageVerification.service');
const pdfSvc = require('../drivingLicense/licencePdfVerification.service');
const statusSvc = require('./licenceStatus.service');

/**
 * Unified Driving Licence Authentication Service across Method A (Full Photo/PDF),
 * Method B (QR-Only image/camera), and Method C (Licence Number + DOB).
 * Normalizes outcomes with strict status and rider-safe messages without falsifying verification.
 */
async function authenticateLicenceUnified({ method = 'AUTO', ...params }) {
  const upper = String(method || 'AUTO').toUpperCase().trim();
  let rawOutcome;

  if (upper === 'NUMBER') {
    rawOutcome = await numberSvc.verifyLicenceByNumber(params);
  } else if (upper === 'QR') {
    rawOutcome = await qrSvc.verifyLicenceByQr(params);
  } else if (upper === 'PDF' || (params.declaredMime === 'application/pdf') || /\.pdf$/i.test(params.originalName || '')) {
    rawOutcome = await pdfSvc.verifyLicenceByPdf(params);
  } else {
    rawOutcome = await imageSvc.verifyLicenceByImage(params);
  }

  const canonical = statusSvc.resolveCanonicalLicenceStatus({
    rawStatus: rawOutcome.status,
    reasonCode: rawOutcome.reasonCode,
    cryptographicProof: Boolean(rawOutcome.cryptographicProof),
    issuerAuthenticated: Boolean(rawOutcome.cryptographicProof),
    qrDetected: Boolean(rawOutcome.qrDetails?.diagnostics?.qrDetected || rawOutcome.inspection?.extractedIdentityMasked?.qrVerification?.qrDetected || upper === 'QR'),
    customMessage: rawOutcome.message,
  });

  return {
    ...rawOutcome,
    status: canonical.status,
    badgeText: canonical.badgeText,
    message: canonical.message,
    offerAlternativeMethods: rawOutcome.offerAlternativeMethods || canonical.offerAlternatives || [],
  };
}

module.exports = {
  authenticateLicenceUnified,
  resolveCanonicalLicenceStatus: statusSvc.resolveCanonicalLicenceStatus,
  DL_STATUSES: statusSvc.DL_STATUSES,
  DL_STATUS_MESSAGES: statusSvc.DL_STATUS_MESSAGES,
};
