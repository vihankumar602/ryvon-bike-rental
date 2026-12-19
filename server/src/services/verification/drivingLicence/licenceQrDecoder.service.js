const { inspectFileIntegrityAsync } = require('../inspection/fileIntegrity.service');
const { extractQrDiagnosticsFromIntegrityAsync } = require('../inspection/qrDetection.service');
const { inspectExtractedQrPayloads } = require('../inspection/qrSignatureVerification.service');
const config = require('../../../config');

/**
 * Driving Licence QR Decoder & Cryptographic Structure Inspector.
 * Decodes QR pixels (PNG/JPG/JPEG/WEBP/PDF across pages) and classifies Sarathi pipe-delimited QRs,
 * official Parivahan URLs, W3C VC JSON, XMLDSig XML, compact JWS, and compressed credentials.
 */
async function decodeDrivingLicenceQr({ rawBuffer = null, declaredMime = 'image/png', originalName = 'dl-qr.png', qrPayload = '', ocrFields = null } = {}) {
  let payloads = [];
  let diagnostics = { boundariesDetected: false, strategiesUsed: [] };

  if (Buffer.isBuffer(rawBuffer) && rawBuffer.length > 0) {
    const integrity = await inspectFileIntegrityAsync({ rawBuffer, declaredMime, originalName });
    if (!integrity.ok) {
      return {
        ok: false,
        reasonCode: integrity.code,
        message: integrity.message,
        payloads: [],
        boundariesDetected: false,
      };
    }
    diagnostics = await extractQrDiagnosticsFromIntegrityAsync(integrity);
    payloads = diagnostics.payloads || [];
  } else if (typeof qrPayload === 'string' && qrPayload.trim().length > 0) {
    payloads = [qrPayload.trim()];
    diagnostics = { boundariesDetected: true, strategiesUsed: ['camera_or_text_qr'] };
  }

  const parsed = payloads.length > 0
    ? inspectExtractedQrPayloads({
        qrPayloads: payloads,
        ocrFields,
        expectedKind: 'DRIVING_LICENCE_FRONT',
        dlPublicKeyPem: config.dlQrPublicKeyPem,
        trustedCaPems: [config.digilockerCaPem, config.uidaiPdfCaPem, config.uidaiOfflineCertPem],
      })
    : null;

  return {
    ok: payloads.length > 0,
    payloads,
    boundariesDetected: diagnostics.boundariesDetected,
    strategiesUsed: diagnostics.strategiesUsed,
    parsed,
  };
}

module.exports = {
  decodeDrivingLicenceQr,
  inspectExtractedQrPayloads,
};
