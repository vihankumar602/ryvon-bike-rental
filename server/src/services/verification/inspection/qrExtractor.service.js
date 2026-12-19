// Unified facade exporting detection + signature verification cleanly.
const {
  detectAndDecodeQrFromRgba,
  detectAndDecodeQrFromRgbaAsync,
  extractQrDiagnosticsFromIntegrity,
  extractQrDiagnosticsFromIntegrityAsync,
  scanRgbaForQrPayloads,
  extractQrPayloadsFromIntegrity,
} = require('./qrDetection.service');
const { inspectExtractedQrPayloads, evaluateSingleQrPayload } = require('./qrSignatureVerification.service');

module.exports = {
  detectAndDecodeQrFromRgba,
  detectAndDecodeQrFromRgbaAsync,
  extractQrDiagnosticsFromIntegrity,
  extractQrDiagnosticsFromIntegrityAsync,
  scanRgbaForQrPayloads,
  extractQrPayloadsFromIntegrity,
  inspectExtractedQrPayloads,
  evaluateSingleQrPayload,
};
