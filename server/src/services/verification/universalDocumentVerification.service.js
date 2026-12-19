const { inspectUploadedGovernmentDocument } = require('./inspection/documentAuthenticity.service');
const { verifyUniversalQr } = require('./inspection/universalQrVerification.service');
const { resolveUniversalDecision } = require('./inspection/verificationDecision.service');
const aadhaarService = require('./aadhaar/aadhaar.service');
const drivingLicenceService = require('./drivingLicense/drivingLicense.service');
const passportService = require('./passport/passport.service');
const digilockerService = require('./digilocker/digilocker.service');

/**
 * Central Universal Government Document Verification entry point orchestrating:
 * 1) Full document inspection (PDF/JPG/JPEG/PNG + OCR + PDF CMS signatures + pixel QRs)
 * 2) Direct QR-only authentication (uploaded QR image OR camera scanner string)
 * 3) Official issuer APIs (UIDAI Offline XML/QR, DigiLocker OAuth/PKCE, Parivahan/Sarathi, Passport APIs)
 */
async function verifyUniversalDocument({ mode = 'DOCUMENT_UPLOAD', ...params }) {
  if (mode === 'QR_ONLY' || mode === 'CAMERA_QR_SCAN') {
    return verifyUniversalQr(params);
  }
  if (mode === 'AADHAAR_ISSUER') {
    return aadhaarService.authenticateAadhaar(params);
  }
  if (mode === 'DL_ISSUER') {
    return drivingLicenceService.authenticateDrivingLicence(params);
  }
  if (mode === 'PASSPORT_ISSUER') {
    return passportService.authenticatePassport(params);
  }
  return inspectUploadedGovernmentDocument(params);
}

module.exports = {
  verifyUniversalDocument,
  inspectUploadedGovernmentDocument,
  verifyUniversalQr,
  resolveUniversalDecision,
  aadhaarService,
  drivingLicenceService,
  passportService,
  digilockerService,
};
