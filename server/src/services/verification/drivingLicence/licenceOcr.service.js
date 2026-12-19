const ocrEngine = require('../inspection/ocrEngine.service');
const issuerAdapter = require('../drivingLicense/licenceIssuerAdapter.service');

/**
 * Driving Licence OCR & Normalization wrapper.
 * Reuses shared Tesseract/Cloud OCR workers cleanly and tolerates missing optional fields or OCR homoglyphs.
 */
module.exports = {
  runDocumentOcr: ocrEngine.runDocumentOcr,
  extractDrivingLicenceFields: ocrEngine.extractDrivingLicenceFields,
  validateIndianDlFormat: ocrEngine.validateIndianDlFormat,
  normalizeDrivingLicenceNumber: issuerAdapter.normalizeDrivingLicenceNumber,
  normalizeOcrDigitToken: ocrEngine.normalizeOcrDigitToken,
};
