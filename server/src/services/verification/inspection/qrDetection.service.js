const jsQR = require('jsqr');
const zxing = require('@zxing/library');
const FinderPatternFinder = require('@zxing/library/cjs/core/qrcode/detector/FinderPatternFinder').default;
const logger = require('../../../utils/logger');

const zxingHints = new Map();
zxingHints.set(zxing.DecodeHintType.TRY_HARDER, true);
zxingHints.set(zxing.DecodeHintType.ALSO_INVERTED, true);
zxingHints.set(zxing.DecodeHintType.CHARACTER_SET, 'UTF-8');
zxingHints.set(zxing.DecodeHintType.POSSIBLE_FORMATS, [zxing.BarcodeFormat.QR_CODE]);

/**
 * Adds a clean white quiet-zone border around tightly cropped QR images so jsQR and ZXing
 * finder detectors do not fail on clipped edges.
 */
function padQuietZoneRgba(rgba, marginPx = 28) {
  const { width, height, data } = rgba;
  const outW = width + marginPx * 2;
  const outH = height + marginPx * 2;
  const out = new Uint8ClampedArray(outW * outH * 4);
  out.fill(255);
  for (let y = 0; y < height; y++) {
    const srcStart = y * width * 4;
    const dstStart = ((y + marginPx) * outW + marginPx) * 4;
    out.set(data.subarray(srcStart, srcStart + width * 4), dstStart);
  }
  return { width: outW, height: outH, data: out };
}

/**
 * Applies a fast 3x3 unsharp sharpening kernel on luminance to rescue mildly blurry QR captures.
 */
function sharpenRgba(rgba) {
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(width * height * 4);
  const lum = new Uint8Array(width * height);
  for (let i = 0; i < lum.length; i++) {
    const p = i * 4;
    lum[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      let val = lum[i];
      if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
        val = 5 * lum[i] - lum[i - 1] - lum[i + 1] - lum[i - width] - lum[i + width];
      }
      const clamped = Math.max(0, Math.min(255, val));
      const d = i * 4;
      out[d] = clamped;
      out[d + 1] = clamped;
      out[d + 2] = clamped;
      out[d + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/**
 * Fast O(W*H) integral-image local adaptive thresholding to handle uneven mobile camera shadows/glare.
 */
function adaptiveThresholdRgba(rgba, radius = 9, bias = 6) {
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(width * height * 4);
  const integral = new Float64Array((width + 1) * (height + 1));
  const lums = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const l = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
      lums[y * width + x] = l;
      rowSum += l;
      integral[(y + 1) * (width + 1) + (x + 1)] = integral[y * (width + 1) + (x + 1)] + rowSum;
    }
  }

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * (width + 1) + (x1 + 1)] -
        integral[y0 * (width + 1) + (x1 + 1)] -
        integral[(y1 + 1) * (width + 1) + x0] +
        integral[y0 * (width + 1) + x0];
      const v = lums[y * width + x] < sum / area - bias ? 0 : 255;
      const d = (y * width + x) * 4;
      out[d] = v;
      out[d + 1] = v;
      out[d + 2] = v;
      out[d + 3] = 255;
    }
  }
  return { width, height, data: out };
}

function cropRgbaRegion(rgba, x0, y0, cw, ch, scale = 1, enhanceContrast = false, binarize = false) {
  const { width, height, data } = rgba;
  const safeX = Math.max(0, Math.min(width - 1, x0));
  const safeY = Math.max(0, Math.min(height - 1, y0));
  const safeW = Math.max(1, Math.min(width - safeX, cw));
  const safeH = Math.max(1, Math.min(height - safeY, ch));
  const outW = Math.max(1, Math.round(safeW * scale));
  const outH = Math.max(1, Math.round(safeH * scale));
  const out = new Uint8ClampedArray(outW * outH * 4);

  let minLum = 255;
  let maxLum = 0;
  const lums = enhanceContrast || binarize ? new Uint8Array(outW * outH) : null;
  const lumAt = (x, y) => {
    const idx = (y * width + x) * 4;
    return 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
  };

  for (let y = 0; y < outH; y++) {
    const syFloat = safeY + y / scale;
    const y0 = Math.min(height - 1, Math.floor(syFloat));
    const y1 = Math.min(height - 1, y0 + 1);
    const dy = scale > 1 ? syFloat - y0 : 0;

    for (let x = 0; x < outW; x++) {
      const sxFloat = safeX + x / scale;
      const x0 = Math.min(width - 1, Math.floor(sxFloat));
      const x1 = Math.min(width - 1, x0 + 1);
      const dx = scale > 1 ? sxFloat - x0 : 0;
      const dIdx = (y * outW + x) * 4;

      if (lums) {
        const lum = scale > 1
          ? Math.round(
              (lumAt(x0, y0) * (1 - dx) + lumAt(x1, y0) * dx) * (1 - dy) +
              (lumAt(x0, y1) * (1 - dx) + lumAt(x1, y1) * dx) * dy
            )
          : Math.round(lumAt(x0, y0));
        lums[y * outW + x] = lum;
        if (lum < minLum) minLum = lum;
        if (lum > maxLum) maxLum = lum;
      } else if (scale > 1) {
        for (let ch = 0; ch < 3; ch += 1) {
          const c00 = data[(y0 * width + x0) * 4 + ch];
          const c10 = data[(y0 * width + x1) * 4 + ch];
          const c01 = data[(y1 * width + x0) * 4 + ch];
          const c11 = data[(y1 * width + x1) * 4 + ch];
          out[dIdx + ch] = Math.round((c00 * (1 - dx) + c10 * dx) * (1 - dy) + (c01 * (1 - dx) + c11 * dx) * dy);
        }
        out[dIdx + 3] = 255;
      } else {
        const sIdx = (y0 * width + x0) * 4;
        out[dIdx] = data[sIdx];
        out[dIdx + 1] = data[sIdx + 1];
        out[dIdx + 2] = data[sIdx + 2];
        out[dIdx + 3] = 255;
      }
    }
  }

  if (lums) {
    let effMin = minLum;
    let effMax = maxLum;
    if (enhanceContrast) {
      const hist = new Uint32Array(256);
      for (let i = 0; i < lums.length; i += 1) hist[lums[i]] += 1;
      const lowTarget = Math.floor(lums.length * 0.02);
      const highTarget = Math.ceil(lums.length * 0.98);
      let acc = 0;
      for (let v = 0; v < 256; v += 1) {
        acc += hist[v];
        if (acc >= lowTarget) { effMin = v; break; }
      }
      acc = 0;
      for (let v = 255; v >= 0; v -= 1) {
        acc += hist[v];
        if (lums.length - acc <= highTarget) { effMax = v; break; }
      }
    }
    const span = Math.max(8, effMax - effMin);
    const mid = Math.round((effMin + effMax) * 0.5);
    for (let i = 0; i < lums.length; i++) {
      let lum = lums[i];
      if (enhanceContrast && maxLum - minLum >= 16) {
        lum = Math.max(0, Math.min(255, Math.round(((lum - effMin) * 255) / span)));
      }
      if (binarize) {
        lum = lums[i] < mid ? 0 : 255;
      }
      const dIdx = i * 4;
      out[dIdx] = lum;
      out[dIdx + 1] = lum;
      out[dIdx + 2] = lum;
      out[dIdx + 3] = 255;
    }
  }

  return { width: outW, height: outH, data: out };
}

function rotateRgbaSimple(rgba, deg) {
  const { width, height, data } = rgba;
  const newW = deg === 90 || deg === 270 ? height : width;
  const newH = deg === 90 || deg === 270 ? width : height;
  const out = new Uint8ClampedArray(newW * newH * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = deg === 90 ? height - 1 - y : deg === 180 ? width - 1 - x : y;
      const ny = deg === 90 ? x : deg === 180 ? height - 1 - y : width - 1 - x;
      const s = (y * width + x) * 4;
      const d = (ny * newW + nx) * 4;
      out[d] = data[s]; out[d + 1] = data[s + 1]; out[d + 2] = data[s + 2]; out[d + 3] = 255;
    }
  }
  return { width: newW, height: newH, data: out };
}

function toZxingLuminance(rgba) {
  const lums = new Uint8ClampedArray(rgba.width * rgba.height);
  const { data } = rgba;
  for (let i = 0; i < lums.length; i++) {
    const p = i * 4;
    lums[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }
  return new zxing.RGBLuminanceSource(lums, rgba.width, rgba.height);
}

function decodeWithJsQr(rgba) {
  try {
    const clamped = new Uint8ClampedArray(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength);
    const res = jsQR(clamped, rgba.width, rgba.height, { inversionAttempts: 'attemptBoth' });
    if (res && res.data && res.data.trim()) {
      return { decoded: res.data.trim(), boundariesDetected: true, engine: 'jsqr' };
    }
  } catch {
    // ignore
  }
  return null;
}

function toGrayscaleRgba(rgba) {
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    const lum = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
    out[p] = lum;
    out[p + 1] = lum;
    out[p + 2] = lum;
    out[p + 3] = 255;
  }
  return { width, height, data: out };
}

function invertRgba(rgba) {
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    const lum = 255 - Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
    out[p] = lum;
    out[p + 1] = lum;
    out[p + 2] = lum;
    out[p + 3] = 255;
  }
  return { width, height, data: out };
}

function decodeMultiQuiet(multiReader, bmp) {
  const originalWarn = console.warn;
  console.warn = (...args) => {
    if (typeof args[0] === 'string' && args[0].includes('MultiFormatReader: non-ReaderException')) {
      return;
    }
    originalWarn.apply(console, args);
  };
  try {
    return multiReader.decodeWithState(bmp);
  } finally {
    console.warn = originalWarn;
  }
}

function decodeWithZxing(rgba) {
  try {
    const qrReader = new zxing.QRCodeReader();
    const multiReader = new zxing.MultiFormatReader();
    multiReader.setHints(zxingHints);
    const src = toZxingLuminance(rgba);
    const sources = [src, src.invert()];
    for (const s of sources) {
      for (const Binarizer of [zxing.HybridBinarizer, zxing.GlobalHistogramBinarizer]) {
        const bmp = new zxing.BinaryBitmap(new Binarizer(s));
        try {
          const res = qrReader.decode(bmp, zxingHints);
          const txt = res && typeof res.getText === 'function' ? res.getText().trim() : '';
          if (txt) {
            return { decoded: txt, boundariesDetected: true, engine: 'zxing' };
          }
        } catch {
          // try MultiFormatReader on same bitmap
        }
        try {
          const resMulti = decodeMultiQuiet(multiReader, bmp);
          const txt = resMulti && typeof resMulti.getText === 'function' ? resMulti.getText().trim() : '';
          if (txt) {
            return { decoded: txt, boundariesDetected: true, engine: 'zxing_multiformat' };
          }
        } catch {
          // try next binarizer/polarity
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function solveHomography4Pt(srcPts, dstPts) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const { x: X, y: Y } = dstPts[i];
    const { x: u, y: v } = srcPts[i];
    A.push([X, Y, 1, 0, 0, 0, -u * X, -u * Y]);
    b.push(u);
    A.push([0, 0, 0, X, Y, 1, -v * X, -v * Y]);
    b.push(v);
  }
  const n = 8;
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [b[i], b[maxRow]] = [b[maxRow], b[i]];
    const pivot = A[i][i];
    if (Math.abs(pivot) < 1e-10) return null;
    for (let j = i; j < n; j++) A[i][j] /= pivot;
    b[i] /= pivot;
    for (let k = 0; k < n; k++) {
      if (k !== i) {
        const factor = A[k][i];
        for (let j = i; j < n; j++) A[k][j] -= factor * A[i][j];
        b[k] -= factor * b[i];
      }
    }
  }
  return [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1];
}

function warpPerspectiveRgba(rgba, srcQuad, outSize = 360) {
  const dstQuad = [
    { x: 0, y: 0 },
    { x: outSize - 1, y: 0 },
    { x: outSize - 1, y: outSize - 1 },
    { x: 0, y: outSize - 1 },
  ];
  const h = solveHomography4Pt(srcQuad, dstQuad);
  if (!h) return null;
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(outSize * outSize * 4);
  out.fill(255);
  for (let y = 0; y < outSize; y++) {
    for (let x = 0; x < outSize; x++) {
      const denom = h[6] * x + h[7] * y + h[8];
      if (Math.abs(denom) < 1e-6) continue;
      const sx = (h[0] * x + h[1] * y + h[2]) / denom;
      const sy = (h[3] * x + h[4] * y + h[5]) / denom;
      if (sx < 0 || sy < 0 || sx >= width - 1 || sy >= height - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 + 1;
      const y1 = y0 + 1;
      const dx = sx - x0;
      const dy = sy - y0;
      const dIdx = (y * outSize + x) * 4;
      for (let c = 0; c < 3; c++) {
        const c00 = data[(y0 * width + x0) * 4 + c];
        const c10 = data[(y0 * width + x1) * 4 + c];
        const c01 = data[(y1 * width + x0) * 4 + c];
        const c11 = data[(y1 * width + x1) * 4 + c];
        out[dIdx + c] = Math.round((c00 * (1 - dx) + c10 * dx) * (1 - dy) + (c01 * (1 - dx) + c11 * dx) * dy);
      }
      out[dIdx + 3] = 255;
    }
  }
  return { width: outSize, height: outSize, data: out };
}

function localizeQrQuadWithFinder(rgba) {
  try {
    if (!FinderPatternFinder) return null;
    const src = toZxingLuminance(rgba);
    for (const Binarizer of [zxing.HybridBinarizer, zxing.GlobalHistogramBinarizer]) {
      try {
        const bmp = new zxing.BinaryBitmap(new Binarizer(src));
        const matrix = bmp.getBlackMatrix();
        const info = new FinderPatternFinder(matrix).find(zxingHints);
        const tl = info?.getTopLeft?.();
        const tr = info?.getTopRight?.();
        const bl = info?.getBottomLeft?.();
        if (tl && tr && bl) {
          const pTL = { x: tl.getX(), y: tl.getY() };
          const pTR = { x: tr.getX(), y: tr.getY() };
          const pBL = { x: bl.getX(), y: bl.getY() };
          const pBR = { x: pTR.x + pBL.x - pTL.x, y: pTR.y + pBL.y - pTL.y };
          const mod = Math.max(4, tl.getEstimatedModuleSize?.() || 6);
          const padModules = mod * 5.2;
          const cx = (pTL.x + pTR.x + pBL.x + pBR.x) / 4;
          const cy = (pTL.y + pTR.y + pBL.y + pBR.y) / 4;
          const expand = (pt) => {
            const dx = pt.x - cx;
            const dy = pt.y - cy;
            const len = Math.max(1, Math.hypot(dx, dy));
            const scale = (len + padModules * 1.45) / len;
            return { x: cx + dx * scale, y: cy + dy * scale };
          };
          return { found: true, quad: [expand(pTL), expand(pTR), expand(pBR), expand(pBL)] };
        }
      } catch {
        // continue
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function match11311At(runs, idx) {
  if (idx + 4 >= runs.length) return 0;
  if (!runs[idx].dark || runs[idx + 1].dark || !runs[idx + 2].dark || runs[idx + 3].dark || !runs[idx + 4].dark) return 0;
  const total = runs[idx].len + runs[idx + 1].len + runs[idx + 2].len + runs[idx + 3].len + runs[idx + 4].len;
  if (total < 7) return 0;
  const unit = total / 7;
  const tol = unit * 0.55;
  if (
    Math.abs(runs[idx].len - unit) < tol &&
    Math.abs(runs[idx + 1].len - unit) < tol &&
    Math.abs(runs[idx + 2].len - 3 * unit) < 1.65 * tol &&
    Math.abs(runs[idx + 3].len - unit) < tol &&
    Math.abs(runs[idx + 4].len - unit) < tol
  ) {
    return unit;
  }
  return 0;
}

function locateQrQuad11311(rgba) {
  const { width, height, data } = rgba;
  const lums = new Uint8Array(width * height);
  for (let i = 0; i < lums.length; i += 1) {
    const p = i * 4;
    lums[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }
  const clusters = [];
  const stepY = Math.max(2, Math.floor(height / 180));
  for (let y = stepY; y < height - stepY; y += stepY) {
    let minL = 255;
    let maxL = 0;
    const rowOff = y * width;
    for (let x = 0; x < width; x += 2) {
      const l = lums[rowOff + x];
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
    }
    if (maxL - minL < 32) continue;
    const thresh = (minL + maxL) * 0.5;
    const runs = [];
    let isDark = lums[rowOff] < thresh;
    let runStart = 0;
    let len = 0;
    for (let x = 0; x < width; x += 1) {
      const dark = lums[rowOff + x] < thresh;
      if (dark === isDark) { len += 1; } else {
        runs.push({ dark: isDark, start: runStart, len });
        isDark = dark; runStart = x; len = 1;
      }
    }
    runs.push({ dark: isDark, start: runStart, len });
    for (let i = 0; i <= runs.length - 5; i += 1) {
      const unit = match11311At(runs, i);
      if (unit <= 0) continue;
      const cx = Math.round(runs[i + 2].start + runs[i + 2].len * 0.5);
      const vMinY = Math.max(0, y - Math.round(unit * 5));
      const vMaxY = Math.min(height - 1, y + Math.round(unit * 5));
      const vRuns = [];
      let vDark = lums[vMinY * width + cx] < thresh;
      let vStart = vMinY;
      let vLen = 0;
      for (let vy = vMinY; vy <= vMaxY; vy += 1) {
        const d = lums[vy * width + cx] < thresh;
        if (d === vDark) { vLen += 1; } else {
          vRuns.push({ dark: vDark, start: vStart, len: vLen });
          vDark = d; vStart = vy; vLen = 1;
        }
      }
      vRuns.push({ dark: vDark, start: vStart, len: vLen });
      let vMatched = false;
      let cy = y;
      for (let k = 0; k <= vRuns.length - 5; k += 1) {
        const vu = match11311At(vRuns, k);
        if (vu > 0 && Math.abs(vu - unit) < Math.max(unit, vu) * 0.5) {
          cy = Math.round(vRuns[k + 2].start + vRuns[k + 2].len * 0.5);
          vMatched = true;
          break;
        }
      }
      if (!vMatched) continue;
      let merged = false;
      for (const c of clusters) {
        if (Math.hypot(c.x - cx, c.y - cy) < Math.max(c.unit, unit) * 4.5) {
          c.x = (c.x * c.count + cx) / (c.count + 1);
          c.y = (c.y * c.count + cy) / (c.count + 1);
          c.unit = (c.unit * c.count + unit) / (c.count + 1);
          c.count += 1;
          merged = true;
          break;
        }
      }
      if (!merged) clusters.push({ x: cx, y: cy, unit, count: 1 });
    }
  }
  const strong = clusters.filter((c) => c.count >= 2).sort((a, b) => b.count - a.count).slice(0, 10);
  if (strong.length < 3) return null;
  let bestTri = null;
  let bestScore = -1;
  for (let i = 0; i < strong.length; i += 1) {
    for (let j = i + 1; j < strong.length; j += 1) {
      for (let k = j + 1; k < strong.length; k += 1) {
        const pts = [strong[i], strong[j], strong[k]];
        const maxU = Math.max(pts[0].unit, pts[1].unit, pts[2].unit);
        const minU = Math.min(pts[0].unit, pts[1].unit, pts[2].unit);
        if (maxU > minU * 2.2) continue;
        const d01 = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const d12 = Math.hypot(pts[1].x - pts[2].x, pts[1].y - pts[2].y);
        const d02 = Math.hypot(pts[0].x - pts[2].x, pts[0].y - pts[2].y);
        const sorted = [
          { hyp: d12, legA: d01, legB: d02, apex: pts[0], p1: pts[1], p2: pts[2] },
          { hyp: d02, legA: d01, legB: d12, apex: pts[1], p1: pts[0], p2: pts[2] },
          { hyp: d01, legA: d02, legB: d12, apex: pts[2], p1: pts[0], p2: pts[1] },
        ].sort((a, b) => b.hyp - a.hyp)[0];
        if (Math.min(sorted.legA, sorted.legB) < 28) continue;
        const legRatio = Math.min(sorted.legA, sorted.legB) / Math.max(sorted.legA, sorted.legB);
        if (legRatio < 0.6) continue;
        const expectedHyp = Math.hypot(sorted.legA, sorted.legB);
        if (Math.abs(sorted.hyp - expectedHyp) / expectedHyp > 0.35) continue;
        const score = (pts[0].count + pts[1].count + pts[2].count) * legRatio;
        if (score > bestScore) { bestScore = score; bestTri = sorted; }
      }
    }
  }
  if (!bestTri) return null;
  const pTL = bestTri.apex;
  const cross = (bestTri.p1.x - pTL.x) * (bestTri.p2.y - pTL.y) - (bestTri.p1.y - pTL.y) * (bestTri.p2.x - pTL.x);
  const pTR = cross >= 0 ? bestTri.p1 : bestTri.p2;
  const pBL = cross >= 0 ? bestTri.p2 : bestTri.p1;
  const pBR = { x: pTR.x + pBL.x - pTL.x, y: pTR.y + pBL.y - pTL.y };
  const mod = Math.max(3, (pTL.unit + pTR.unit + pBL.unit) / 3);
  const padModules = mod * 5.2;
  const cx = (pTL.x + pTR.x + pBL.x + pBR.x) / 4;
  const cy = (pTL.y + pTR.y + pBL.y + pBR.y) / 4;
  const expand = (pt) => {
    const dx = pt.x - cx;
    const dy = pt.y - cy;
    const len = Math.max(1, Math.hypot(dx, dy));
    const scale = (len + padModules * 1.45) / len;
    return { x: cx + dx * scale, y: cy + dy * scale };
  };
  return { found: true, quad: [expand(pTL), expand(pTR), expand(pBR), expand(pBL)] };
}

function checkZxingFinderBoundaries(rgba) {
  return Boolean(localizeQrQuadWithFinder(rgba) || locateQrQuad11311(rgba));
}

/**
 * Separately performs QR boundary detection and multi-engine QR decoding (jsQR + ZXing)
 * with quiet-zone preservation, sharpening, contrast normalization, adaptive thresholding,
 * rotation checks, and corner/mid-region cropping across multiple QRs.
 */
function detectAndDecodeQrFromRgba(rgba) {
  if (!rgba || !rgba.data || rgba.width < 40 || rgba.height < 40) {
    return { payloads: [], boundariesDetected: false, strategiesUsed: [] };
  }

  const found = new Set();
  const strategies = new Set();
  let boundariesDetected = false;

  const tryFrame = (frame, label) => {
    let hit = false;
    const j = decodeWithJsQr(frame);
    if (j) {
      found.add(j.decoded);
      strategies.add(`${label}:jsqr`);
      boundariesDetected = true;
      hit = true;
    }
    if (!hit) {
      const z = decodeWithZxing(frame);
      if (z) {
        found.add(z.decoded);
        strategies.add(`${label}:zxing`);
        boundariesDetected = true;
        hit = true;
      }
    }
    return hit;
  };

  // Pass 1: Raw frame, grayscale frame & quiet-zone padded frame
  tryFrame(rgba, 'raw');
  const padded = padQuietZoneRgba(rgba, 28);
  if (found.size === 0) {
    tryFrame(padded, 'quiet_padded');
  }
  if (found.size === 0) {
    tryFrame(toGrayscaleRgba(padded), 'grayscale');
  }

  // Pass 2: Pure bilinear 2x upscale -> contrast stretch -> global binary -> sharpen -> adaptive -> inverted
  const fullScale = Math.max(rgba.width, rgba.height) < 420 ? 2 : 1;
  let contrast = null;
  let sharpened = null;
  if (found.size === 0 && fullScale > 1) {
    const pureUpscale = padQuietZoneRgba(cropRgbaRegion(rgba, 0, 0, rgba.width, rgba.height, fullScale, false, false), 28);
    tryFrame(pureUpscale, 'bilinear_upscale');
  }
  if (found.size === 0) {
    contrast = padQuietZoneRgba(cropRgbaRegion(rgba, 0, 0, rgba.width, rgba.height, fullScale, true, false), 28);
    if (!tryFrame(contrast, 'contrast_upscale')) {
      const binary = padQuietZoneRgba(cropRgbaRegion(rgba, 0, 0, rgba.width, rgba.height, fullScale, true, true), 28);
      if (!tryFrame(binary, 'global_binary')) {
        sharpened = sharpenRgba(contrast);
        if (!tryFrame(sharpened, 'unsharp_sharpened')) {
          const adapted = adaptiveThresholdRgba(sharpened);
          if (!tryFrame(adapted, 'adaptive_threshold')) {
            tryFrame(invertRgba(contrast), 'inverted');
          }
        }
      }
    }
  }

  // Pass 3: Overlapping 66% corner quadrants + center + right-mid portrait strip + rotated orientations
  if (Math.max(rgba.width, rgba.height) >= 340 || found.size === 0) {
    const qw = Math.max(40, Math.round(rgba.width * 0.66));
    const qh = Math.max(40, Math.round(rgba.height * 0.66));
    const cw = Math.max(40, Math.round(rgba.width * 0.7));
    const ch = Math.max(40, Math.round(rgba.height * 0.7));
    const scale = Math.max(qw, qh) < 520 ? 2 : 1;

    const regions = [
      [rgba.width - qw, rgba.height - qh, qw, qh],
      [rgba.width - qw, 0, qw, qh],
      [0, rgba.height - qh, qw, qh],
      [0, 0, qw, qh],
      [Math.round((rgba.width - cw) / 2), Math.round((rgba.height - ch) / 2), cw, ch],
      [Math.round(rgba.width * 0.35), Math.round(rgba.height * 0.2), Math.round(rgba.width * 0.65), Math.round(rgba.height * 0.55)],
    ];

    for (const [rx, ry, rw, rh] of regions) {
      const crop = padQuietZoneRgba(cropRgbaRegion(rgba, rx, ry, rw, rh, scale, false, false), 16);
      if (!tryFrame(crop, 'region_crop')) {
        const enhScale = rw <= 1100 && rh <= 1100 ? Math.max(scale, 2) : scale;
        const enhCrop = padQuietZoneRgba(cropRgbaRegion(rgba, rx, ry, rw, rh, enhScale, true, true), 16);
        tryFrame(enhCrop, 'region_enhanced');
      }
    }
  }

  // Pass 3b: Finder-pattern projective perspective rectification (ZXing Finder + 1:1:3:1:1 L-triangle localizer)
  if (found.size === 0) {
    const loc =
      localizeQrQuadWithFinder(rgba) ||
      localizeQrQuadWithFinder(adaptiveThresholdRgba(rgba, 9, 5)) ||
      locateQrQuad11311(rgba) ||
      locateQrQuad11311(adaptiveThresholdRgba(rgba, 9, 5));
    if (loc?.quad) {
      boundariesDetected = true;
      const warped = warpPerspectiveRgba(rgba, loc.quad, 360);
      if (warped) {
        const wPad = padQuietZoneRgba(warped, 24);
        if (!tryFrame(wPad, 'perspective_warp')) {
          const wSharp = sharpenRgba(cropRgbaRegion(wPad, 0, 0, wPad.width, wPad.height, 1, true, false));
          if (!tryFrame(wSharp, 'perspective_sharpened')) {
            tryFrame(adaptiveThresholdRgba(wSharp, 11, 6), 'perspective_adaptive');
          }
        }
      }
    }
  }

  // Pass 4: Explicit 90 / 180 / 270 rotation recovery across raw AND sharpened/adaptive frames
  if (found.size === 0) {
    const rotBase = sharpened || contrast || padded;
    for (const deg of [90, 270, 180]) {
      const rot = padQuietZoneRgba(rotateRgbaSimple(rgba, deg), 20);
      if (tryFrame(rot, `rotated_${deg}`)) break;
      const rotEnh = padQuietZoneRgba(rotateRgbaSimple(rotBase, deg), 20);
      if (tryFrame(rotEnh, `rotated_${deg}_enhanced`) || tryFrame(adaptiveThresholdRgba(rotEnh, 11, 6), `rotated_${deg}_adaptive`)) break;
    }
  }

  // Separate detection vs decoding check: report whether genuine 1:1:3:1:1 QR finder patterns exist on unpadded frame
  if (found.size === 0 && !boundariesDetected) {
    boundariesDetected = checkZxingFinderBoundaries(rgba);
  }

  return {
    payloads: [...found],
    boundariesDetected,
    strategiesUsed: [...strategies],
  };
}

function scanRgbaForQrPayloads(rgba) {
  return detectAndDecodeQrFromRgba(rgba).payloads;
}

function extractQrDiagnosticsFromIntegrity(integrity) {
  const payloads = new Set();
  const strategies = new Set();
  let boundariesDetected = false;

  if (integrity?.decodedRgba) {
    const res = detectAndDecodeQrFromRgba(integrity.decodedRgba);
    res.payloads.forEach((p) => payloads.add(p));
    res.strategiesUsed.forEach((s) => strategies.add(s));
    if (res.boundariesDetected) boundariesDetected = true;
  }
  const embList = Array.isArray(integrity?.qrImages) && integrity.qrImages.length > 0
    ? integrity.qrImages
    : (Array.isArray(integrity?.embeddedImages) ? integrity.embeddedImages : []);
  if (embList.length > 0) {
    for (const emb of embList.slice(0, 24)) {
      if (emb?.decodedRgba) {
        const res = detectAndDecodeQrFromRgba(emb.decodedRgba);
        res.payloads.forEach((p) => payloads.add(p));
        res.strategiesUsed.forEach((s) => strategies.add(s));
        if (res.boundariesDetected) boundariesDetected = true;
      }
    }
  }

  return {
    payloads: [...payloads],
    boundariesDetected,
    strategiesUsed: [...strategies],
  };
}

function extractQrPayloadsFromIntegrity(integrity) {
  return extractQrDiagnosticsFromIntegrity(integrity).payloads;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function detectAndDecodeQrFromRgbaAsync(rgba) {
  const syncRes = detectAndDecodeQrFromRgba(rgba);
  if (syncRes.payloads.length > 0 || !rgba || !rgba.data || rgba.width < 40 || rgba.height < 40) {
    return syncRes;
  }

  let sharp;
  try {
    sharp = require('sharp');
  } catch {
    return syncRes;
  }

  // Lanczos3 + median denoise (removes laminated card halftone/JPEG ringing) + sharpening + multi-tile + rotated recovery
  const found = new Set();
  const strategies = new Set(syncRes.strategiesUsed);
  const strategiesAttempted = [
    'raw', 'quiet_padded', 'grayscale', 'bilinear_upscale', 'contrast_upscale', 'global_binary',
    'unsharp_sharpened', 'adaptive_threshold', 'inverted', 'region_crop', 'perspective_warp', 'rotated_90_180_270',
  ];
  const asyncBudgetMs = 11000;
  const startedAt = Date.now();
  const hasBudget = () => Date.now() - startedAt < asyncBudgetMs;

  try {
    const rawBuf = Buffer.from(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength);
    const scaleFactor = rgba.width < 520 ? 2.5 : rgba.width < 950 ? 1.8 : 1.3;
    const targetW = Math.min(1550, Math.round(rgba.width * scaleFactor));
    const targetH = Math.min(1550, Math.round(rgba.height * scaleFactor));
    for (const thresh of [0, 122, 148]) {
      if (!hasBudget()) break;
      await yieldToEventLoop();
      strategiesAttempted.push(`sharp_lanczos3_t${thresh}`);
      let pipeline = sharp(rawBuf, { raw: { width: rgba.width, height: rgba.height, channels: 4 } })
        .resize(targetW, targetH, { kernel: 'lanczos3' })
        .greyscale()
        .median(3)
        .normalise()
        .sharpen({ sigma: 1.25 })
        .toColorspace('srgb')
        .ensureAlpha();
      if (thresh > 0) pipeline = pipeline.threshold(thresh);
      const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
      const padded = padQuietZoneRgba({ width: info.width, height: info.height, data }, 24);
      const hit = decodeWithJsQr(padded) || decodeWithZxing(padded) || decodeWithJsQr(adaptiveThresholdRgba(padded, 11, 6));
      if (hit) {
        found.add(hit.decoded);
        strategies.add(`lanczos3_t${thresh}:${hit.engine}`);
        break;
      }
    }

    // Try 90 / 180 / 270 degree rotated sharp passes while within wall-clock budget
    if (found.size === 0 && hasBudget()) {
      for (const deg of [90, 270, 180]) {
        if (!hasBudget()) break;
        await yieldToEventLoop();
        strategiesAttempted.push(`sharp_rot_${deg}`);
        const { data, info } = await sharp(rawBuf, { raw: { width: rgba.width, height: rgba.height, channels: 4 } })
          .rotate(deg)
          .resize(Math.min(1500, Math.round((deg === 180 ? rgba.width : rgba.height) * scaleFactor)))
          .greyscale()
          .normalise()
          .sharpen({ sigma: 1.2 })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const padded = padQuietZoneRgba({ width: info.width, height: info.height, data }, 22);
        const hit = decodeWithJsQr(padded) || decodeWithZxing(padded) || decodeWithJsQr(adaptiveThresholdRgba(padded, 11, 6));
        if (hit) {
          found.add(hit.decoded);
          strategies.add(`lanczos3_rot${deg}:${hit.engine}`);
          break;
        }
      }
    }

    // Crop right/bottom-right/top-right/center/left card tiles with 2x Lanczos3 + sharpen if still empty
    if (found.size === 0 && Math.max(rgba.width, rgba.height) >= 400 && hasBudget()) {
      const rw = Math.round(rgba.width * 0.52);
      const rh = Math.round(rgba.height * 0.58);
      const extractTiles = [
        { left: Math.max(0, rgba.width - rw), top: Math.round(rgba.height * 0.16), width: rw, height: rh, name: 'right' },
        { left: Math.max(0, rgba.width - rw), top: Math.max(0, rgba.height - rh), width: rw, height: rh, name: 'bottom_right' },
        { left: Math.max(0, rgba.width - rw), top: 0, width: rw, height: rh, name: 'top_right' },
        { left: Math.round((rgba.width - rw) / 2), top: Math.round((rgba.height - rh) / 2), width: rw, height: rh, name: 'center' },
        { left: 0, top: Math.round(rgba.height * 0.16), width: rw, height: rh, name: 'left' },
      ];
      for (const tile of extractTiles) {
        if (!hasBudget()) break;
        if (tile.width < 60 || tile.height < 60) continue;
        await yieldToEventLoop();
        const { data, info } = await sharp(rawBuf, { raw: { width: rgba.width, height: rgba.height, channels: 4 } })
          .extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height })
          .resize(Math.min(1300, tile.width * 2), Math.min(1300, tile.height * 2), { kernel: 'lanczos3' })
          .normalise()
          .sharpen({ sigma: 1.2 })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const padded = padQuietZoneRgba({ width: info.width, height: info.height, data }, 18);
        const hit = decodeWithJsQr(padded) || decodeWithZxing(padded) || decodeWithJsQr(adaptiveThresholdRgba(padded, 11, 6));
        if (hit) {
          found.add(hit.decoded);
          strategies.add(`lanczos3_tile_${tile.name}:${hit.engine}`);
          break;
        }
      }
    }
  } catch {
    // fallback safely to sync result
  }

  if (found.size === 0 && syncRes.boundariesDetected) {
    logger.warn('qr.decode_failed_after_multi_engine', {
      width: rgba.width,
      height: rgba.height,
      boundariesDetected: true,
      strategiesAttempted,
      reason: 'QR_UNREADABLE',
    });
  }

  return {
    payloads: [...found],
    boundariesDetected: syncRes.boundariesDetected || found.size > 0,
    strategiesUsed: [...strategies],
    strategiesAttempted,
  };
}

async function extractQrDiagnosticsFromIntegrityAsync(integrity) {
  const syncRes = extractQrDiagnosticsFromIntegrity(integrity);
  if (syncRes.payloads.length > 0) return syncRes;

  const payloads = new Set();
  const strategies = new Set(syncRes.strategiesUsed);
  const strategiesAttempted = new Set();
  let boundariesDetected = syncRes.boundariesDetected;

  if (integrity?.decodedRgba) {
    const res = await detectAndDecodeQrFromRgbaAsync(integrity.decodedRgba);
    res.payloads.forEach((p) => payloads.add(p));
    res.strategiesUsed.forEach((s) => strategies.add(s));
    (res.strategiesAttempted || []).forEach((s) => strategiesAttempted.add(s));
    if (res.boundariesDetected) boundariesDetected = true;
  }
  const embList = Array.isArray(integrity?.qrImages) && integrity.qrImages.length > 0
    ? integrity.qrImages
    : (Array.isArray(integrity?.embeddedImages) ? integrity.embeddedImages : []);
  if (embList.length > 0) {
    for (const emb of embList.slice(0, 24)) {
      if (emb?.decodedRgba) {
        const res = await detectAndDecodeQrFromRgbaAsync(emb.decodedRgba);
        res.payloads.forEach((p) => payloads.add(p));
        res.strategiesUsed.forEach((s) => strategies.add(s));
        (res.strategiesAttempted || []).forEach((s) => strategiesAttempted.add(s));
        if (res.boundariesDetected) boundariesDetected = true;
      }
    }
  }

  return {
    payloads: [...payloads],
    boundariesDetected,
    strategiesUsed: [...strategies],
    strategiesAttempted: [...strategiesAttempted],
  };
}

module.exports = {
  detectAndDecodeQrFromRgba,
  detectAndDecodeQrFromRgbaAsync,
  extractQrDiagnosticsFromIntegrity,
  extractQrDiagnosticsFromIntegrityAsync,
  scanRgbaForQrPayloads,
  extractQrPayloadsFromIntegrity,
  padQuietZoneRgba,
  sharpenRgba,
  adaptiveThresholdRgba,
};
