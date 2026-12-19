import { decodeQrFromRgbaMultiEngine } from './qrVisionEngine.js';

function createOpenCvQrDetectorIfLoaded() {
  try {
    const cv = globalThis?.cv;
    if (!cv || typeof cv.QRCodeDetector !== 'function' || typeof cv.matFromImageData !== 'function') {
      return null;
    }
    return (rgba) => {
      let srcMat = null;
      let detector = null;
      try {
        srcMat = cv.matFromImageData({
          width: rgba.width,
          height: rgba.height,
          data: new Uint8ClampedArray(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength),
        });
        detector = new cv.QRCodeDetector();
        const text = detector.detectAndDecode(srcMat);
        return typeof text === 'string' ? text.trim() : '';
      } finally {
        if (detector && typeof detector.delete === 'function') detector.delete();
        if (srcMat && typeof srcMat.delete === 'function') srcMat.delete();
      }
    };
  } catch {
    return null;
  }
}

globalThis.onmessage = (event) => {
  const { id, width, height, buffer, tryRotations = true } = event?.data || {};
  if (!id || !buffer || !width || !height) return;

  const startedAt = Date.now();
  try {
    const data = new Uint8ClampedArray(buffer);
    const cvDetector = createOpenCvQrDetectorIfLoaded();
    const result = decodeQrFromRgbaMultiEngine(
      { width, height, data },
      { tryRotations, cvDetector }
    );
    globalThis.postMessage({
      id,
      ok: true,
      decodedText: result.decodedText || '',
      finderDetected: Boolean(result.finderDetected),
      exactFinderQuad: Boolean(result.exactFinderQuad),
      candidateBox: result.candidateBox || null,
      engine: result.engine || '',
      strategy: result.strategy || '',
      durationMs: Date.now() - startedAt,
    });
  } catch (err) {
    globalThis.postMessage({
      id,
      ok: false,
      decodedText: '',
      finderDetected: false,
      candidateBox: null,
      error: err?.message || 'QR worker decode failure',
      durationMs: Date.now() - startedAt,
    });
  }
};
