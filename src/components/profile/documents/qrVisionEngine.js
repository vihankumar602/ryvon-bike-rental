import jsQR from 'jsqr';
import * as zxingNamespace from '@zxing/library';

const DEFAULT_KEY = 'default';
const zxingApi = zxingNamespace?.QRCodeReader ? zxingNamespace : (zxingNamespace?.[DEFAULT_KEY] || {});
const {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  GlobalHistogramBinarizer,
  HybridBinarizer,
  MultiFormatReader,
  QRCodeReader,
  RGBLuminanceSource,
} = zxingApi;

const ZXING_HINTS = (() => {
  const hints = new Map();
  hints.set(DecodeHintType.TRY_HARDER, true);
  hints.set(DecodeHintType.ALSO_INVERTED, true);
  hints.set(DecodeHintType.CHARACTER_SET, 'UTF-8');
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);
  return hints;
})();

/**
 * Adds a crisp white quiet-zone border around an RGBA frame so cropped QRs remain decodable.
 */
export function padQuietZoneRgba(rgba, marginPx = 28) {
  const { width, height, data } = rgba;
  const outW = width + marginPx * 2;
  const outH = height + marginPx * 2;
  const out = new Uint8ClampedArray(outW * outH * 4);
  out.fill(255);
  for (let y = 0; y < height; y += 1) {
    const srcStart = y * width * 4;
    const dstStart = ((y + marginPx) * outW + marginPx) * 4;
    out.set(data.subarray(srcStart, srcStart + width * 4), dstStart);
  }
  return { width: outW, height: outH, data: out };
}

/**
 * Percentile contrast normalization (2nd-98th percentile) so single glare/bezel pixels
 * on laminated cards or phone screens do not suppress overall QR contrast.
 */
export function stretchPercentileLuminanceRgba(rgba, lowPct = 0.02, highPct = 0.98) {
  const { width, height, data } = rgba;
  const total = width * height;
  const lums = new Uint8Array(total);
  const hist = new Uint32Array(256);

  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const l = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
    lums[i] = l;
    hist[l] += 1;
  }

  const lowTarget = Math.floor(total * lowPct);
  const highTarget = Math.ceil(total * highPct);
  let acc = 0;
  let minLum = 0;
  let maxLum = 255;
  for (let v = 0; v < 256; v += 1) {
    acc += hist[v];
    if (acc >= lowTarget) {
      minLum = v;
      break;
    }
  }
  acc = 0;
  for (let v = 255; v >= 0; v -= 1) {
    acc += hist[v];
    if (total - acc <= highTarget) {
      maxLum = v;
      break;
    }
  }

  const span = Math.max(8, maxLum - minLum);
  const out = new Uint8ClampedArray(total * 4);
  for (let i = 0; i < total; i += 1) {
    const v = Math.max(0, Math.min(255, Math.round(((lums[i] - minLum) * 255) / span)));
    const d = i * 4;
    out[d] = v;
    out[d + 1] = v;
    out[d + 2] = v;
    out[d + 3] = 255;
  }
  return { width, height, data: out };
}

/**
 * 3x3 unsharp Laplacian sharpening filter to crisp up soft autofocus/motion-blurred QR edges.
 */
export function sharpenRgba(rgba) {
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(width * height * 4);
  const lums = new Uint8Array(width * height);
  for (let i = 0; i < lums.length; i += 1) {
    const p = i * 4;
    lums[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      let val = lums[idx];
      if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
        val = 5 * lums[idx] - lums[idx - 1] - lums[idx + 1] - lums[idx - width] - lums[idx + width];
      }
      const c = Math.max(0, Math.min(255, val));
      const d = idx * 4;
      out[d] = c;
      out[d + 1] = c;
      out[d + 2] = c;
      out[d + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/**
 * O(W*H) integral-image local adaptive thresholding to eliminate uneven desk/camera shadows.
 */
export function adaptiveThresholdRgba(rgba, radius = 11, bias = 6) {
  const { width, height, data } = rgba;
  const out = new Uint8ClampedArray(width * height * 4);
  const integral = new Float64Array((width + 1) * (height + 1));
  const lums = new Uint8Array(width * height);

  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const l = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
      lums[y * width + x] = l;
      rowSum += l;
      integral[(y + 1) * (width + 1) + (x + 1)] = integral[y * (width + 1) + (x + 1)] + rowSum;
    }
  }

  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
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

/**
 * Bilinear crop and scale of an RGBA frame region.
 */
export function cropAndScaleRgba(rgba, x0, y0, cw, ch, scale = 1) {
  const { width, height, data } = rgba;
  const safeX = Math.max(0, Math.min(width - 1, Math.round(x0)));
  const safeY = Math.max(0, Math.min(height - 1, Math.round(y0)));
  const safeW = Math.max(1, Math.min(width - safeX, Math.round(cw)));
  const safeH = Math.max(1, Math.min(height - safeY, Math.round(ch)));
  const outW = Math.max(1, Math.round(safeW * scale));
  const outH = Math.max(1, Math.round(safeH * scale));
  const out = new Uint8ClampedArray(outW * outH * 4);

  for (let y = 0; y < outH; y += 1) {
    const syFloat = safeY + y / scale;
    const yA = Math.min(height - 1, Math.floor(syFloat));
    const yB = Math.min(height - 1, yA + 1);
    const dy = scale !== 1 ? syFloat - yA : 0;

    for (let x = 0; x < outW; x += 1) {
      const sxFloat = safeX + x / scale;
      const xA = Math.min(width - 1, Math.floor(sxFloat));
      const xB = Math.min(width - 1, xA + 1);
      const dx = scale !== 1 ? sxFloat - xA : 0;
      const dIdx = (y * outW + x) * 4;

      if (scale === 1) {
        const sIdx = (yA * width + xA) * 4;
        out[dIdx] = data[sIdx];
        out[dIdx + 1] = data[sIdx + 1];
        out[dIdx + 2] = data[sIdx + 2];
        out[dIdx + 3] = 255;
      } else {
        for (let chIdx = 0; chIdx < 3; chIdx += 1) {
          const c00 = data[(yA * width + xA) * 4 + chIdx];
          const c10 = data[(yA * width + xB) * 4 + chIdx];
          const c01 = data[(yB * width + xA) * 4 + chIdx];
          const c11 = data[(yB * width + xB) * 4 + chIdx];
          out[dIdx + chIdx] = Math.round(
            (c00 * (1 - dx) + c10 * dx) * (1 - dy) + (c01 * (1 - dx) + c11 * dx) * dy
          );
        }
        out[dIdx + 3] = 255;
      }
    }
  }
  return { width: outW, height: outH, data: out };
}

export function rotateRgba90(rgba, deg) {
  const { width, height, data } = rgba;
  const newW = deg === 90 || deg === 270 ? height : width;
  const newH = deg === 90 || deg === 270 ? width : height;
  const out = new Uint8ClampedArray(newW * newH * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const nx = deg === 90 ? height - 1 - y : deg === 180 ? width - 1 - x : y;
      const ny = deg === 90 ? x : deg === 180 ? height - 1 - y : width - 1 - x;
      const s = (y * width + x) * 4;
      const d = (ny * newW + nx) * 4;
      out[d] = data[s];
      out[d + 1] = data[s + 1];
      out[d + 2] = data[s + 2];
      out[d + 3] = 255;
    }
  }
  return { width: newW, height: newH, data: out };
}

/**
 * Solves an 8x8 linear system for projective homography mapping 4 destination corners
 * [(dx, dy)] -> 4 source corners [(sx, sy)].
 */
function solveHomography4Pt(srcPts, dstPts) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i += 1) {
    const { x: X, y: Y } = dstPts[i];
    const { x: u, y: v } = srcPts[i];
    A.push([X, Y, 1, 0, 0, 0, -u * X, -u * Y]);
    b.push(u);
    A.push([0, 0, 0, X, Y, 1, -v * X, -v * Y]);
    b.push(v);
  }

  const n = 8;
  for (let i = 0; i < n; i += 1) {
    let maxRow = i;
    for (let k = i + 1; k < n; k += 1) {
      if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [b[i], b[maxRow]] = [b[maxRow], b[i]];
    const pivot = A[i][i];
    if (Math.abs(pivot) < 1e-10) return null;

    for (let j = i; j < n; j += 1) A[i][j] /= pivot;
    b[i] /= pivot;
    for (let k = 0; k < n; k += 1) {
      if (k !== i) {
        const factor = A[k][i];
        for (let j = i; j < n; j += 1) A[k][j] -= factor * A[i][j];
        b[k] -= factor * b[i];
      }
    }
  }
  return [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1];
}

/**
 * Perspective-rectifies a tilted/skewed quadrilateral QR region onto a crisp upright square image.
 */
export function warpPerspectiveRgba(rgba, srcQuad, outSize = 360) {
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

  for (let y = 0; y < outSize; y += 1) {
    for (let x = 0; x < outSize; x += 1) {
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

      for (let c = 0; c < 3; c += 1) {
        const c00 = data[(y0 * width + x0) * 4 + c];
        const c10 = data[(y0 * width + x1) * 4 + c];
        const c01 = data[(y1 * width + x0) * 4 + c];
        const c11 = data[(y1 * width + x1) * 4 + c];
        out[dIdx + c] = Math.round(
          (c00 * (1 - dx) + c10 * dx) * (1 - dy) + (c01 * (1 - dx) + c11 * dx) * dy
        );
      }
      out[dIdx + 3] = 255;
    }
  }
  return { width: outSize, height: outSize, data: out };
}

function toZxingLuminance(rgba) {
  const lums = new Uint8ClampedArray(rgba.width * rgba.height);
  const { data } = rgba;
  for (let i = 0; i < lums.length; i += 1) {
    const p = i * 4;
    lums[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }
  return new RGBLuminanceSource(lums, rgba.width, rgba.height);
}

function tryDecodeJsQr(rgba) {
  try {
    const clamped = new Uint8ClampedArray(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength);
    const res = jsQR(clamped, rgba.width, rgba.height, { inversionAttempts: 'attemptBoth' });
    if (res?.data?.trim()) {
      return { decodedText: res.data.trim(), engine: 'jsqr', location: res.location || null };
    }
  } catch {
    // ignore malformed buffer
  }
  return null;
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

function tryDecodeZxing(rgba) {
  try {
    const reader = new QRCodeReader();
    const multiReader = MultiFormatReader ? new MultiFormatReader() : null;
    if (multiReader) multiReader.setHints(ZXING_HINTS);
    const src = toZxingLuminance(rgba);
    for (const lumSrc of [src, src.invert()]) {
      for (const Binarizer of [HybridBinarizer, GlobalHistogramBinarizer]) {
        const bmp = new BinaryBitmap(new Binarizer(lumSrc));
        try {
          const res = reader.decode(bmp, ZXING_HINTS);
          const txt = res && typeof res.getText === 'function' ? res.getText().trim() : '';
          if (txt) {
            return { decodedText: txt, engine: 'zxing' };
          }
        } catch {
          // try MultiFormatReader on same bitmap
        }
        if (multiReader) {
          try {
            const resMulti = decodeMultiQuiet(multiReader, bmp);
            const txt = resMulti && typeof resMulti.getText === 'function' ? resMulti.getText().trim() : '';
            if (txt) {
              return { decodedText: txt, engine: 'zxing_multiformat' };
            }
          } catch {
            // try next binarizer/polarity
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Checks whether ZXing FinderPatternFinder detects 3 QR finder targets in the image and computes
 * both a padded bounding box and a 4-point parallelogram quad for perspective rectification.
 */
function match11311At(runs, idx) {
  if (idx + 4 >= runs.length) return 0;
  if (!runs[idx].dark || runs[idx + 1].dark || !runs[idx + 2].dark || runs[idx + 3].dark || !runs[idx + 4].dark) {
    return 0;
  }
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

/**
 * Pure-JS 1:1:3:1:1 finder pattern localizer (horizontal + cross-verified vertical sweeps).
 * Returns top-3 clustered finder centers ordered as [TL, TR, BL] plus inferred 4-point quad
 * and bounding box for perspective rectification. Works identically in Worker & Node ESM.
 */
export function locateQrFinderPatterns(rgba) {
  const tryLocate = (frame) => {
    const { width, height, data } = frame;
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
        if (dark === isDark) {
          len += 1;
        } else {
          runs.push({ dark: isDark, start: runStart, len });
          isDark = dark;
          runStart = x;
          len = 1;
        }
      }
      runs.push({ dark: isDark, start: runStart, len });

      for (let i = 0; i <= runs.length - 5; i += 1) {
        const unit = match11311At(runs, i);
        if (unit <= 0) continue;
        const cx = Math.round(runs[i + 2].start + runs[i + 2].len * 0.5);
        // Cross-check vertically around cx
        const vMinY = Math.max(0, y - Math.round(unit * 5));
        const vMaxY = Math.min(height - 1, y + Math.round(unit * 5));
        const vRuns = [];
        let vDark = lums[vMinY * width + cx] < thresh;
        let vStart = vMinY;
        let vLen = 0;
        for (let vy = vMinY; vy <= vMaxY; vy += 1) {
          const d = lums[vy * width + cx] < thresh;
          if (d === vDark) {
            vLen += 1;
          } else {
            vRuns.push({ dark: vDark, start: vStart, len: vLen });
            vDark = d;
            vStart = vy;
            vLen = 1;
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

    // Pick best geometrically valid 3-corner L-triangle of comparable module sizes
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
          if (score > bestScore) {
            bestScore = score;
            bestTri = sorted;
          }
        }
      }
    }
    if (!bestTri) return null;

    const pTL = bestTri.apex;
    const pA = bestTri.p1;
    const pB = bestTri.p2;
    const cross = (pA.x - pTL.x) * (pB.y - pTL.y) - (pA.y - pTL.y) * (pB.x - pTL.x);
    const pTR = cross >= 0 ? pA : pB;
    const pBL = cross >= 0 ? pB : pA;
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
    const quad = [expand(pTL), expand(pTR), expand(pBR), expand(pBL)];
    const xs = quad.map((p) => p.x);
    const ys = quad.map((p) => p.y);
    const minX = Math.max(0, Math.floor(Math.min(...xs)));
    const minY = Math.max(0, Math.floor(Math.min(...ys)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(...xs)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(...ys)));
    return {
      found: true,
      quad,
      box: { x: minX, y: minY, width: Math.max(40, maxX - minX), height: Math.max(40, maxY - minY) },
    };
  };

  return tryLocate(rgba) || tryLocate(adaptiveThresholdRgba(rgba, 9, 5));
}

/**
 * Fast 1:1:3:1:1 scanline ratio detector for candidate QR regions when angled/partially blurred.
 */
function has11311FinderSignature(rgba) {
  const { width, height, data } = rgba;
  const stepY = Math.max(6, Math.floor(height / 48));
  let bestRow = -1;
  let bestCol = -1;
  let hits = 0;

  for (let y = stepY; y < height - stepY; y += stepY) {
    let minL = 255;
    let maxL = 0;
    for (let x = 0; x < width; x += 2) {
      const p = (y * width + x) * 4;
      const l = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
    }
    if (maxL - minL < 35) continue;
    const thresh = (minL + maxL) * 0.5;

    const runs = [];
    const starts = [];
    let isDark = (0.299 * data[y * width * 4] + 0.587 * data[y * width * 4 + 1] + 0.114 * data[y * width * 4 + 2]) < thresh;
    let len = 0;
    let runStart = 0;
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const dark = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) < thresh;
      if (dark === isDark) {
        len += 1;
      } else {
        runs.push({ dark: isDark, len });
        starts.push(runStart);
        isDark = dark;
        runStart = x;
        len = 1;
      }
    }
    runs.push({ dark: isDark, len });
    starts.push(runStart);

    for (let i = 0; i <= runs.length - 5; i += 1) {
      if (!runs[i].dark || runs[i + 1].dark || !runs[i + 2].dark || runs[i + 3].dark || !runs[i + 4].dark) continue;
      const unit = (runs[i].len + runs[i + 1].len + runs[i + 2].len + runs[i + 3].len + runs[i + 4].len) / 7;
      if (unit < 1.8) continue;
      const tol = unit * 0.65;
      if (
        Math.abs(runs[i].len - unit) < tol &&
        Math.abs(runs[i + 1].len - unit) < tol &&
        Math.abs(runs[i + 2].len - 3 * unit) < 1.7 * tol &&
        Math.abs(runs[i + 3].len - unit) < tol &&
        Math.abs(runs[i + 4].len - unit) < tol
      ) {
        hits += 1;
        bestRow = y;
        bestCol = starts[i] + Math.round(3.5 * unit);
      }
    }
  }

  return hits >= 2
    ? {
        found: true,
        box: {
          x: Math.max(0, bestCol - Math.round(width * 0.25)),
          y: Math.max(0, bestRow - Math.round(height * 0.28)),
          width: Math.min(width, Math.round(width * 0.55)),
          height: Math.min(height, Math.round(height * 0.58)),
        },
      }
    : null;
}

/**
 * Unified multi-engine, perspective-rectified, multi-scale QR decoder:
 * 1. Optional runtime OpenCV cv.QRCodeDetector hook (if present)
 * 2. jsQR (raw & quiet-zone padded)
 * 3. @zxing/library QRCodeReader (HybridBinarizer + GlobalHistogramBinarizer, normal + inverted)
 * 4. FinderPatternFinder + 4-point Perspective Homography Warp + 2x Upscale + Unsharp + Adaptive Threshold
 * 5. Multi-zone full-frame & overlapping quadrant scanning + 90/180/270 rotations
 */
export function decodeQrFromRgbaMultiEngine(rgba, { tryRotations = true, cvDetector = null } = {}) {
  if (!rgba || !rgba.data || rgba.width < 40 || rgba.height < 40) {
    return { decodedText: '', finderDetected: false, candidateBox: null, engine: '', strategy: '' };
  }

  const runPair = (frame, strategy) => {
    if (cvDetector && typeof cvDetector === 'function') {
      try {
        const cvTxt = String(cvDetector(frame) || '').trim();
        if (cvTxt) return { decodedText: cvTxt, engine: 'opencv_qr', strategy, finderDetected: true, candidateBox: null };
      } catch {
        // fallback seamlessly to jsQR / ZXing
      }
    }
    const j = tryDecodeJsQr(frame);
    if (j) return { decodedText: j.decodedText, engine: 'jsqr', strategy, finderDetected: true, candidateBox: null };
    const z = tryDecodeZxing(frame);
    if (z) return { decodedText: z.decodedText, engine: 'zxing', strategy, finderDetected: true, candidateBox: null };
    return null;
  };

  // Pass 1: Raw frame + quiet-zone padding
  const rawHit = runPair(rgba, 'raw');
  if (rawHit) return rawHit;

  const padded = padQuietZoneRgba(rgba, 24);
  const padHit = runPair(padded, 'quiet_padded');
  if (padHit) return padHit;

  // Pass 2: Percentile contrast normalization + unsharp sharpening + adaptive thresholding
  const stretched = stretchPercentileLuminanceRgba(padded);
  const stretchHit = runPair(stretched, 'percentile_contrast');
  if (stretchHit) return stretchHit;

  const sharpened = sharpenRgba(stretched);
  const sharpHit = runPair(sharpened, 'unsharp_sharpened');
  if (sharpHit) return sharpHit;

  const adaptive = adaptiveThresholdRgba(sharpened, 11, 6);
  const adaptHit = runPair(adaptive, 'adaptive_threshold');
  if (adaptHit) return adaptHit;

  // Pass 3: Finder-pattern localization -> Perspective Rectification + Upscaled Crop
  const finderLoc = locateQrFinderPatterns(rgba) || locateQrFinderPatterns(stretched);
  let candidateBox = finderLoc?.box || null;

  if (finderLoc?.quad) {
    const warped = warpPerspectiveRgba(rgba, finderLoc.quad, 360);
    if (warped) {
      const warpedPad = padQuietZoneRgba(warped, 24);
      const wSharp = sharpenRgba(stretchPercentileLuminanceRgba(warpedPad));
      const wHit =
        runPair(warpedPad, 'perspective_warp') ||
        runPair(wSharp, 'perspective_sharpened') ||
        runPair(adaptiveThresholdRgba(wSharp, 11, 6), 'perspective_adaptive');
      if (wHit) return { ...wHit, candidateBox };
    }
  }

  if (finderLoc?.box) {
    const b = finderLoc.box;
    const scale = Math.max(b.width, b.height) < 320 ? 2 : 1;
    const crop = padQuietZoneRgba(cropAndScaleRgba(rgba, b.x, b.y, b.width, b.height, scale), 24);
    const cropSharp = sharpenRgba(stretchPercentileLuminanceRgba(crop));
    const cropHit =
      runPair(crop, 'finder_crop') ||
      runPair(cropSharp, 'finder_crop_sharpened') ||
      runPair(adaptiveThresholdRgba(cropSharp, 11, 6), 'finder_crop_adaptive');
    if (cropHit) return { ...cropHit, candidateBox };
  }

  // Pass 4: Multi-zone frame tiles (never restricted to a tiny box) + 2x upscaling
  const w = rgba.width;
  const h = rgba.height;
  const tileSpecs = [
    [Math.round(w * 0.14), Math.round(h * 0.14), Math.round(w * 0.72), Math.round(h * 0.72), 'center_72'],
    [Math.round(w * 0.42), Math.round(h * 0.12), Math.round(w * 0.56), Math.round(h * 0.76), 'right_card'],
    [Math.round(w * 0.02), Math.round(h * 0.12), Math.round(w * 0.56), Math.round(h * 0.76), 'left_card'],
    [Math.round(w * 0.35), Math.round(h * 0.35), Math.round(w * 0.62), Math.round(h * 0.62), 'bottom_right'],
    [Math.round(w * 0.35), 0, Math.round(w * 0.62), Math.round(h * 0.62), 'top_right'],
  ];

  for (const [rx, ry, rw, rh, name] of tileSpecs) {
    if (rw < 64 || rh < 64) continue;
    const scale = Math.max(rw, rh) <= 520 ? 2 : 1.5;
    const roi = padQuietZoneRgba(cropAndScaleRgba(rgba, rx, ry, rw, rh, scale), 18);
    const roiSharp = sharpenRgba(stretchPercentileLuminanceRgba(roi));
    const hit =
      runPair(roi, `tile_${name}`) ||
      runPair(roiSharp, `tile_${name}_sharp`) ||
      runPair(adaptiveThresholdRgba(roiSharp, 11, 6), `tile_${name}_adapt`);
    if (hit) return { ...hit, candidateBox };
  }

  // Pass 5: Rotations (90 / 270 / 180) on contrast-normalized frame
  if (tryRotations) {
    for (const deg of [90, 270, 180]) {
      const rot = rotateRgba90(stretched, deg);
      const hit = runPair(rot, `rotated_${deg}`);
      if (hit) return { ...hit, candidateBox };
    }
  }

  if (!candidateBox) {
    const sig = has11311FinderSignature(stretched);
    if (sig?.found) {
      candidateBox = sig.box;
    }
  }

  return {
    decodedText: '',
    finderDetected: Boolean(finderLoc?.found),
    exactFinderQuad: Boolean(finderLoc?.quad),
    candidateBox,
    engine: '',
    strategy: '',
  };
}
