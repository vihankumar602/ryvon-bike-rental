import { decodeQrFromRgbaMultiEngine } from '../components/profile/documents/qrVisionEngine';

export function canvasToBlobAsync(canvas, mime = 'image/jpeg', quality = 0.88) {
  return new Promise((resolve, reject) => {
    if (!canvas || typeof canvas.toBlob !== 'function') {
      reject(new Error('Canvas blob export is unavailable in this environment.'));
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode image canvas.'));
      },
      mime,
      quality
    );
  });
}

/**
 * Crops only the detected QR bounding region (or scales full capture down safely),
 * adds a crisp white quiet zone, and encodes as compact binary JPEG (~30-160 KB)
 * instead of multi-MB lossless PNGs.
 */
export async function compressCameraCaptureToBlob(sourceCanvas, candidateBox = null, maxEdge = 1152, quality = 0.93) {
  if (!sourceCanvas) throw new Error('Missing camera canvas.');
  let sx = 0;
  let sy = 0;
  let sw = sourceCanvas.width;
  let sh = sourceCanvas.height;

  if (candidateBox && candidateBox.width >= 48 && candidateBox.height >= 48) {
    const pad = Math.round(Math.max(candidateBox.width, candidateBox.height) * 0.48);
    sx = Math.max(0, Math.floor(candidateBox.x - pad));
    sy = Math.max(0, Math.floor(candidateBox.y - pad));
    sw = Math.min(sourceCanvas.width - sx, Math.ceil(candidateBox.width + pad * 2));
    sh = Math.min(sourceCanvas.height - sy, Math.ceil(candidateBox.height + pad * 2));
  }

  const longest = Math.max(sw, sh);
  const scale = longest > maxEdge ? maxEdge / longest : (candidateBox && longest < 420 ? Math.min(2, 600 / longest) : 1);
  const drawW = Math.max(64, Math.round(sw * scale));
  const drawH = Math.max(64, Math.round(sh * scale));
  const margin = 24;

  const out = document.createElement('canvas');
  out.width = drawW + margin * 2;
  out.height = drawH + margin * 2;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('Unable to acquire 2D context for image compression.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, margin, margin, drawW, drawH);

  let blob = await canvasToBlobAsync(out, 'image/jpeg', quality);
  if (blob.size > 1400 * 1024) {
    blob = await canvasToBlobAsync(out, 'image/jpeg', 0.82);
  }
  return { blob, mimeType: 'image/jpeg', width: out.width, height: out.height };
}

function loadImageElementFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Unable to read image file for optimization.'));
    };
    img.src = url;
  });
}

/**
 * Prepares an image or PDF for server upload:
 * - Attempts client-side multi-engine QR decode on images when `extractQrFirst` is true (avoids uploading MBs entirely!).
 * - Resizes oversized smartphone photos (> maxDim or > targetMaxBytes) and compresses cleanly into a binary Blob.
 * - Eliminates base64 JSON inflation when sent via FormData (multipart/form-data).
 */
export async function prepareUploadPayloadFromFile(
  file,
  {
    extractQrFirst = false,
    maxDimension = 1800,
    targetMaxBytes = 2.4 * 1024 * 1024,
  } = {}
) {
  const ext = String(file?.name || '').split('.').pop()?.toLowerCase() || '';
  const mime =
    file?.type ||
    (ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');

  if (mime === 'application/pdf') {
    return { kind: 'file', blob: file, mimeType: 'application/pdf', originalName: file.name || 'document.pdf', qrPayload: '' };
  }

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return { kind: 'file', blob: file, mimeType: mime, originalName: file.name || 'document.jpg', qrPayload: '' };
  }

  const img = await loadImageElementFromFile(file);
  const longest = Math.max(img.width || 1, img.height || 1);

  if (extractQrFirst) {
    const decodeMax = 1280;
    const dScale = longest > decodeMax ? decodeMax / longest : 1;
    const dw = Math.max(64, Math.round(img.width * dScale));
    const dh = Math.max(64, Math.round(img.height * dScale));
    const dCanvas = document.createElement('canvas');
    dCanvas.width = dw;
    dCanvas.height = dh;
    const dCtx = dCanvas.getContext('2d', { willReadFrequently: true });
    if (dCtx) {
      dCtx.drawImage(img, 0, 0, dw, dh);
      const rgba = dCtx.getImageData(0, 0, dw, dh);
      const decoded = decodeQrFromRgbaMultiEngine({ width: dw, height: dh, data: rgba.data }, { tryRotations: true });
      if (decoded?.decodedText) {
        return {
          kind: 'qr_text',
          qrPayload: decoded.decodedText,
          engine: decoded.engine,
          originalName: file.name || 'qr-image.jpg',
          mimeType: mime,
        };
      }
      // Preserve full image resolution for server-side Sharp lanczos3 / MultiFormatReader decoding rather than destructively cropping
    }
  }

  const needsResize = longest > maxDimension || file.size > targetMaxBytes;
  if (!needsResize) {
    return { kind: 'file', blob: file, mimeType: mime, originalName: file.name || 'document.jpg', qrPayload: '' };
  }

  const scale = longest > maxDimension ? maxDimension / longest : 1;
  const outW = Math.max(64, Math.round(img.width * scale));
  const outH = Math.max(64, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { kind: 'file', blob: file, mimeType: mime, originalName: file.name || 'document.jpg', qrPayload: '' };
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, 0, 0, outW, outH);

  let blob = await canvasToBlobAsync(canvas, 'image/jpeg', 0.88);
  if (blob.size > targetMaxBytes) {
    blob = await canvasToBlobAsync(canvas, 'image/jpeg', 0.76);
  }
  return {
    kind: 'file',
    blob,
    mimeType: 'image/jpeg',
    originalName: `${String(file.name || 'document').replace(/\.\w+$/, '')}.jpg`,
    qrPayload: '',
  };
}
