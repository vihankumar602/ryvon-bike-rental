const zlib = require('zlib');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { detectMagicMime, MAX_DOCUMENT_BYTES } = require('../../../adapters/documentStorage');
const { scanRgbaForQrPayloads } = require('./qrDetection.service');

const EDITING_TOOLS_RE = /\b(adobe photoshop|photoshop|gimp|canva|pixlr|coreldraw|affinity photo|photopea|ms paint|mspaint|paint\.net|inkscape)\b/i;
const SCREENSHOT_TOOLS_RE = /\b(snipping tool|snip & sketch|gnome-screenshot|spectacle|sharex|lightshot|greenshot|snagit|screencapture|screenshot)\b/i;

/**
 * Extracts EXIF orientation tag (0x0112) from raw JPEG APP1 before metadata stripping
 * so rotated mobile camera photos can be corrected prior to OCR.
 */
function extractJpegExifOrientation(rawBuffer) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 16 || rawBuffer[0] !== 0xff || rawBuffer[1] !== 0xd8) {
    return 1;
  }
  let pos = 2;
  while (pos + 4 <= rawBuffer.length) {
    if (rawBuffer[pos] !== 0xff) break;
    const marker = rawBuffer[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = rawBuffer.readUInt16BE(pos + 2);
    if (len < 2 || pos + 2 + len > rawBuffer.length) break;

    if (marker === 0xe1 && len >= 14 && rawBuffer.subarray(pos + 4, pos + 10).toString('ascii') === 'Exif\0\0') {
      const tiffStart = pos + 10;
      const endian = rawBuffer.subarray(tiffStart, tiffStart + 2).toString('ascii');
      const le = endian === 'II';
      if (!le && endian !== 'MM') break;
      const readU16 = (off) => (le ? rawBuffer.readUInt16LE(off) : rawBuffer.readUInt16BE(off));
      const readU32 = (off) => (le ? rawBuffer.readUInt32LE(off) : rawBuffer.readUInt32BE(off));
      if (tiffStart + 8 <= rawBuffer.length) {
        const ifdOffset = readU32(tiffStart + 4);
        const ifdStart = tiffStart + ifdOffset;
        if (ifdStart + 2 <= rawBuffer.length) {
          const entryCount = readU16(ifdStart);
          for (let i = 0; i < Math.min(entryCount, 64); i++) {
            const ePos = ifdStart + 2 + i * 12;
            if (ePos + 12 > rawBuffer.length) break;
            if (readU16(ePos) === 0x0112) {
              const orient = readU16(ePos + 8);
              return [1, 3, 6, 8].includes(orient) ? orient : 1;
            }
          }
        }
      }
    }
    pos += 2 + len;
  }
  return 1;
}

/**
 * Rotates an RGBA image buffer by 0, 90, 180, or 270 degrees clockwise.
 */
function rotateRgbaBuffer(decoded, degrees) {
  const { width, height, data } = decoded;
  const deg = ((degrees % 360) + 360) % 360;
  if (deg === 0) return decoded;

  const newW = deg === 90 || deg === 270 ? height : width;
  const newH = deg === 90 || deg === 270 ? width : height;
  const out = Buffer.alloc(newW * newH * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let nx;
      let ny;
      if (deg === 90) {
        nx = height - 1 - y;
        ny = x;
      } else if (deg === 180) {
        nx = width - 1 - x;
        ny = height - 1 - y;
      } else {
        nx = y;
        ny = width - 1 - x;
      }
      const s = (y * width + x) * 4;
      const d = (ny * newW + nx) * 4;
      out[d] = data[s];
      out[d + 1] = data[s + 1];
      out[d + 2] = data[s + 2];
      out[d + 3] = data[s + 3];
    }
  }
  return { width: newW, height: newH, data: out };
}

function scanRawMetadataChunks(rawBuffer, mimeType) {
  const metadataTexts = [];

  if (mimeType === 'image/png') {
    let pos = 8;
    while (pos + 12 <= rawBuffer.length) {
      const length = rawBuffer.readUInt32BE(pos);
      const type = rawBuffer.subarray(pos + 4, pos + 8).toString('ascii');
      const total = 12 + length;
      if (pos + total > rawBuffer.length) break;
      if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt' || type === 'eXIf') {
        const chunkData = rawBuffer.subarray(pos + 8, pos + 8 + length);
        metadataTexts.push(chunkData.toString('latin1'));
      }
      pos += total;
      if (type === 'IEND') break;
    }
  } else if (mimeType === 'image/jpeg') {
    let pos = 2;
    while (pos + 4 <= rawBuffer.length) {
      if (rawBuffer[pos] !== 0xff) break;
      const marker = rawBuffer[pos + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const len = rawBuffer.readUInt16BE(pos + 2);
      if (len < 2 || pos + 2 + len > rawBuffer.length) break;
      if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
        metadataTexts.push(rawBuffer.subarray(pos + 4, pos + 2 + len).toString('latin1'));
      }
      pos += 2 + len;
    }
  } else if (mimeType === 'image/webp' && rawBuffer.length >= 12) {
    let pos = 12;
    while (pos + 8 <= rawBuffer.length) {
      const fourcc = rawBuffer.subarray(pos, pos + 4).toString('ascii');
      const len = rawBuffer.readUInt32LE(pos + 4);
      const total = 8 + len + (len % 2);
      if (pos + total > rawBuffer.length) break;
      if (fourcc === 'EXIF' || fourcc === 'XMP ') {
        metadataTexts.push(rawBuffer.subarray(pos + 8, pos + 8 + len).toString('latin1'));
      }
      pos += total;
    }
  } else if (mimeType === 'application/pdf') {
    const head = rawBuffer.subarray(0, Math.min(rawBuffer.length, 65536)).toString('latin1');
    metadataTexts.push(head);
  }

  const combined = metadataTexts.join('\n').replace(/\0+/g, ' ');
  const editMatch = combined.match(EDITING_TOOLS_RE);
  const screenMatch = combined.match(SCREENSHOT_TOOLS_RE);

  return {
    editingSoftwareDetected: Boolean(editMatch),
    editingToolName: editMatch ? editMatch[1] : null,
    screenshotMetadataDetected: Boolean(screenMatch),
    screenshotToolName: screenMatch ? screenMatch[1] : null,
  };
}

function analyzeRgbaPixels(data, width, height) {
  const totalPixels = width * height;
  if (!data || totalPixels === 0) {
    return {
      meanBrightness: 0,
      colorVariance: 0,
      darkUiRatio: 0,
      nearWhiteRatio: 1,
      distinctColorBuckets: 0,
      sharpnessScore: 0,
    };
  }

  const step = Math.max(1, Math.floor(totalPixels / 15000));
  let count = 0;
  let sumLum = 0;
  let sumLumSq = 0;
  let darkUiCount = 0;
  let nearWhiteCount = 0;
  let edgeSum = 0;
  let edgeCount = 0;
  const buckets = new Set();

  const lumAt = (x, y) => {
    const idx = (y * width + x) * 4;
    return 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
  };

  for (let p = 0; p < totalPixels; p += step) {
    const idx = p * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;

    sumLum += lum;
    sumLumSq += lum * lum;
    count++;

    if (r <= 48 && g <= 54 && b <= 68 && Math.abs(r - g) <= 20) {
      darkUiCount++;
    }
    if (r >= 242 && g >= 242 && b >= 242) {
      nearWhiteCount++;
    }
    buckets.add(((r >> 5) << 10) | ((g >> 5) << 5) | (b >> 5));

    const py = Math.floor(p / width);
    const px = p % width;
    if (px > 1 && px < width - 2 && py > 1 && py < height - 2) {
      const lap = Math.abs(4 * lum - lumAt(px - 1, py) - lumAt(px + 1, py) - lumAt(px, py - 1) - lumAt(px, py + 1));
      edgeSum += lap;
      edgeCount++;
    }
  }

  const mean = sumLum / count;
  const variance = Math.max(0, sumLumSq / count - mean * mean);
  const sharpnessScore = edgeCount > 0 ? Number((edgeSum / edgeCount).toFixed(2)) : 0;

  return {
    meanBrightness: Number(mean.toFixed(1)),
    colorVariance: Number(Math.sqrt(variance).toFixed(1)),
    darkUiRatio: Number((darkUiCount / count).toFixed(3)),
    nearWhiteRatio: Number((nearWhiteCount / count).toFixed(3)),
    distinctColorBuckets: buckets.size,
    sharpnessScore,
  };
}

function unescapePdfLiteral(str) {
  return str
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

function hexCodePointsToStr(hexStr) {
  const clean = String(hexStr || '').replace(/\s+/g, '');
  if (!clean || clean.length % 2 !== 0) return '';
  const buf = Buffer.from(clean, 'hex');
  if (buf.length === 1) return String.fromCharCode(buf[0]);
  let out = '';
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const cp = (buf[i] << 8) | buf[i + 1];
    if (cp >= 32 && cp !== 0xfeff) out += String.fromCharCode(cp);
  }
  return out;
}

/**
 * Parses PDF Type0/Identity-H ToUnicode CMap blocks (beginbfchar / beginbfrange)
 * so real UIDAI e-Aadhaar / Chrome / Acrobat PDFs with subset TrueType fonts decode cleanly.
 */
function parseToUnicodeCMap(cmapText, glyphMap) {
  if (!cmapText.includes('beginbfchar') && !cmapText.includes('beginbfrange')) return;

  const bfCharBlocks = cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g);
  for (const blk of bfCharBlocks) {
    const pairs = blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
    for (const p of pairs) {
      const gid = p[1].toUpperCase();
      const unicode = hexCodePointsToStr(p[2]);
      if (unicode) glyphMap.set(gid, unicode);
    }
  }

  const bfRangeBlocks = cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g);
  for (const blk of bfRangeBlocks) {
    const lines = blk[1].split(/\r?\n/);
    for (const line of lines) {
      const arrMatch = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]+)\]/);
      if (arrMatch) {
        const start = parseInt(arrMatch[1], 16);
        const end = parseInt(arrMatch[2], 16);
        const padLen = arrMatch[1].length;
        const targets = [...arrMatch[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map((m) => m[1]);
        for (let i = 0; start + i <= end && i < targets.length && i < 4096; i++) {
          const gid = (start + i).toString(16).toUpperCase().padStart(padLen, '0');
          const unicode = hexCodePointsToStr(targets[i]);
          if (unicode) glyphMap.set(gid, unicode);
        }
        continue;
      }
      const rangeMatch = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
      if (rangeMatch) {
        const start = parseInt(rangeMatch[1], 16);
        const end = parseInt(rangeMatch[2], 16);
        let dst = parseInt(rangeMatch[3], 16);
        const padLen = rangeMatch[1].length;
        for (let code = start; code <= end && (code - start) < 4096; code++) {
          const gid = code.toString(16).toUpperCase().padStart(padLen, '0');
          if (dst >= 32) glyphMap.set(gid, String.fromCharCode(dst));
          dst++;
        }
      }
    }
  }
}

function decodeHexToken(rawHex, glyphMap) {
  const hex = String(rawHex || '').replace(/\s+/g, '').toUpperCase();
  if (hex.length < 2 || hex.length % 2 !== 0) return '';

  // 1. Check 2-byte CID glyph lookup first (ToUnicode CMap)
  if (glyphMap && glyphMap.size > 0 && hex.length >= 4 && hex.length % 4 === 0) {
    let mapped = '';
    let hits = 0;
    const total = hex.length / 4;
    for (let i = 0; i < hex.length; i += 4) {
      const code = hex.slice(i, i + 4);
      const ch = glyphMap.get(code);
      if (ch) {
        mapped += ch;
        hits++;
      } else {
        const cp = parseInt(code, 16);
        if (cp >= 32 && cp <= 126) mapped += String.fromCharCode(cp);
      }
    }
    if (hits > 0 && hits >= Math.ceil(total * 0.4)) {
      return mapped;
    }
  }

  // 2. Try 1-byte CID lookup if glyphs were 2-hex-digit Type0/simple
  if (glyphMap && glyphMap.size > 0 && hex.length >= 2) {
    let mapped1 = '';
    let hits1 = 0;
    for (let i = 0; i < hex.length; i += 2) {
      const code = hex.slice(i, i + 2);
      const ch = glyphMap.get(code);
      if (ch) {
        mapped1 += ch;
        hits1++;
      }
    }
    if (hits1 > 0 && hits1 >= Math.ceil((hex.length / 2) * 0.5)) {
      return mapped1;
    }
  }

  const buf = Buffer.from(hex, 'hex');
  if (buf.length >= 4 && buf[0] === 0xfe && buf[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      const ch = (buf[i] << 8) | buf[i + 1];
      if (ch >= 32 && ch <= 126) s += String.fromCharCode(ch);
    }
    return s;
  }

  // Fallback ASCII / UTF-16BE
  const ascii = buf.toString('latin1').replace(/\0/g, '').replace(/[^\x20-\x7E]/g, ' ').trim();
  return /[A-Za-z0-9]/.test(ascii) ? ascii : '';
}

function decodePdfHexStrings(content, glyphMap = null) {
  const out = [];
  const hexRe = /<([0-9A-Fa-f\s]{4,})>/g;
  let m;
  while ((m = hexRe.exec(content)) !== null) {
    const s = decodeHexToken(m[1], glyphMap).trim();
    if (s.length >= 2) out.push(s);
  }
  return out;
}

/**
 * Extracts coherent PDF lines across TJ kerning arrays and Tj string operators so words and
 * 12-digit / masked Aadhaar numbers aren't torn apart by font kerning adjustments.
 */
function extractTextFromContentStream(content, glyphMap) {
  const lines = [];
  // Match complete TJ arrays `[...] TJ` or standalone `(...) Tj` / `<hex> Tj`
  const opRe = /\[((?:[^[\]]|\([^)]*\))*)\]\s*TJ|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|<([0-9A-Fa-f\s]{2,})>\s*Tj/g;
  let m;
  while ((m = opRe.exec(content)) !== null) {
    if (m[1] !== undefined) {
      // TJ array: parse literals, hex chunks, and numeric kerning gaps
      const itemRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g;
      let im;
      let lineBuf = '';
      while ((im = itemRe.exec(m[1])) !== null) {
        if (im[1] !== undefined) {
          lineBuf += unescapePdfLiteral(im[1]).replace(/[^\x20-\x7E]/g, '');
        } else if (im[2] !== undefined) {
          lineBuf += decodeHexToken(im[2], glyphMap);
        } else if (im[3] !== undefined) {
          const kern = Number(im[3]);
          if (kern <= -120 && lineBuf && !lineBuf.endsWith(' ')) {
            lineBuf += ' ';
          }
        }
      }
      const cleaned = lineBuf.replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 2) lines.push(cleaned);
    } else if (m[2] !== undefined) {
      const cleaned = unescapePdfLiteral(m[2]).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 2) lines.push(cleaned);
    } else if (m[3] !== undefined) {
      const cleaned = decodeHexToken(m[3], glyphMap).replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 2) lines.push(cleaned);
    }
  }
  return lines;
}

function unfilterPngPredictor(raw, rowBytes, height, bpp) {
  const stride = rowBytes + 1;
  if (raw.length < stride * height) return null;
  const out = Buffer.alloc(rowBytes * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    const rowIn = y * stride + 1;
    const rowOut = y * rowBytes;
    const prevOut = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const cur = raw[rowIn + x];
      const left = x >= bpp ? out[rowOut + x - bpp] : 0;
      const up = y > 0 ? out[prevOut + x] : 0;
      const upLeft = y > 0 && x >= bpp ? out[prevOut + x - bpp] : 0;
      let val = cur;
      if (filter === 1) val = (cur + left) & 0xff;
      else if (filter === 2) val = (cur + up) & 0xff;
      else if (filter === 3) val = (cur + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (cur + paeth(left, up, upLeft)) & 0xff;
      out[rowOut + x] = val;
    }
  }
  return out;
}

function decodeFlateImageXObject(dictStr, inflatedBytes, minDim = 160, minHeight = 100) {
  const wMatch = dictStr.match(/\/Width\s+(\d+)/);
  const hMatch = dictStr.match(/\/Height\s+(\d+)/);
  if (!wMatch || !hMatch) return null;
  const width = Number(wMatch[1]);
  const height = Number(hMatch[1]);
  if (width < minDim || height < minHeight || width > 6000 || height > 6000) return null;

  const bpcMatch = dictStr.match(/\/BitsPerComponent\s+(\d+)/);
  const bpc = bpcMatch ? Number(bpcMatch[1]) : 8;
  const isGray = /\/DeviceGray\b/i.test(dictStr);
  const isRgb = /\/DeviceRGB\b/i.test(dictStr);
  const isCmyk = /\/DeviceCMYK\b/i.test(dictStr);
  const isIcc = /\/ICCBased\b/i.test(dictStr);
  const isIndexed = /\/Indexed\b/i.test(dictStr);
  if (!isGray && !isRgb && !isCmyk && !isIcc && !isIndexed) return null;

  let channels = isCmyk ? 4 : isRgb ? 3 : 1;
  if (isIndexed) {
    channels = 1;
  } else if (isIcc && !isGray && !isRgb && !isCmyk) {
    channels = inflatedBytes.length >= width * height * 4 ? 4 : inflatedBytes.length >= width * height * 3 ? 3 : 1;
  }
  const predictorMatch = dictStr.match(/\/Predictor\s+(\d+)/);
  const predictor = predictorMatch ? Number(predictorMatch[1]) : 1;

  let pixels = inflatedBytes;
  if (bpc === 8) {
    const rowBytes = width * channels;
    if (predictor >= 10) {
      const unfiltered = unfilterPngPredictor(inflatedBytes, rowBytes, height, channels);
      if (!unfiltered) return null;
      pixels = unfiltered;
    } else if (inflatedBytes.length < rowBytes * height) {
      return null;
    }
  } else if (bpc === 1 && (isGray || isIndexed)) {
    const bitRowBytes = Math.ceil(width / 8);
    if (inflatedBytes.length < bitRowBytes * height) return null;
    const invertMask = /\/Decode\s*\[\s*1(?:\.0*)?\s+0(?:\.0*)?\s*\]/.test(dictStr);
    pixels = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byteVal = inflatedBytes[y * bitRowBytes + (x >> 3)];
        const rawBit = (byteVal >> (7 - (x & 7))) & 1;
        const bit = invertMask ? 1 - rawBit : rawBit;
        pixels[y * width + x] = bit ? 255 : 0;
      }
    }
  } else {
    return null;
  }

  // Decode /Indexed palette if present (e.g. [/Indexed /DeviceRGB 1 <FFFFFF000000>] -> map index to RGB luminance)
  let indexedPalette = null;
  if (isIndexed && bpc === 8) {
    const hexPal = dictStr.match(/\/Indexed[\s\S]*?<([0-9A-Fa-f\s]+)>/);
    const litPal = dictStr.match(/\/Indexed[\s\S]*?\(([^)]+)\)/);
    if (hexPal) {
      indexedPalette = Buffer.from(hexPal[1].replace(/\s+/g, ''), 'hex');
    } else if (litPal) {
      indexedPalette = Buffer.from(litPal[1], 'latin1');
    }
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (indexedPalette && indexedPalette.length >= 6) {
      const idx = pixels[i];
      const pOff = idx * 3;
      rgba[i * 4] = pOff < indexedPalette.length ? indexedPalette[pOff] : (idx > 0 ? 255 : 0);
      rgba[i * 4 + 1] = pOff + 1 < indexedPalette.length ? indexedPalette[pOff + 1] : (idx > 0 ? 255 : 0);
      rgba[i * 4 + 2] = pOff + 2 < indexedPalette.length ? indexedPalette[pOff + 2] : (idx > 0 ? 255 : 0);
    } else if (isIndexed && pixels[i] <= 1) {
      const bw = pixels[i] === 0 ? 0 : 255;
      rgba[i * 4] = bw;
      rgba[i * 4 + 1] = bw;
      rgba[i * 4 + 2] = bw;
    } else if (channels === 4) {
      const c = pixels[i * 4] / 255;
      const m = pixels[i * 4 + 1] / 255;
      const y = pixels[i * 4 + 2] / 255;
      const k = pixels[i * 4 + 3] / 255;
      rgba[i * 4] = Math.round(255 * (1 - c) * (1 - k));
      rgba[i * 4 + 1] = Math.round(255 * (1 - m) * (1 - k));
      rgba[i * 4 + 2] = Math.round(255 * (1 - y) * (1 - k));
    } else if (channels === 3) {
      rgba[i * 4] = pixels[i * 3];
      rgba[i * 4 + 1] = pixels[i * 3 + 1];
      rgba[i * 4 + 2] = pixels[i * 3 + 2];
    } else {
      const v = pixels[i];
      rgba[i * 4] = v;
      rgba[i * 4 + 1] = v;
      rgba[i * 4 + 2] = v;
    }
    rgba[i * 4 + 3] = 255;
  }

  const pngOut = new PNG({ width, height });
  pngOut.data = rgba;
  return {
    mimeType: 'image/png',
    buffer: PNG.sync.write(pngOut),
    decodedRgba: { width, height, data: rgba },
    area: width * height,
  };
}

function mulPdfMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyPdfMatrix(ctm, x, y) {
  return {
    x: ctm[0] * x + ctm[2] * y + ctm[4],
    y: ctm[1] * x + ctm[3] * y + ctm[5],
  };
}

function rasterizeModuleRectList(rects) {
  if (!rects || rects.length < 36) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.w > maxX) maxX = r.x + r.w;
    if (r.y + r.h > maxY) maxY = r.y + r.h;
  }
  const boxW = maxX - minX;
  const boxH = maxY - minY;
  if (boxW <= 10 || boxH <= 10 || Math.max(boxW, boxH) / Math.min(boxW, boxH) > 1.6) return null;

  const minMod = rects.reduce((acc, r) => Math.min(acc, r.w, r.h), Infinity);
  const estModules = minMod > 0 ? Math.min(180, Math.max(21, Math.round(Math.max(boxW, boxH) / minMod))) : 60;
  const modulePx = estModules > 65 ? 7 : 8;
  const margin = 32;
  const drawSpan = Math.min(720, Math.max(280, estModules * modulePx));
  const outSize = drawSpan + margin * 2;
  const scale = drawSpan / Math.max(boxW, boxH);
  const rgba = Buffer.alloc(outSize * outSize * 4, 255);

  for (const r of rects) {
    const x0 = Math.max(0, Math.round(margin + (r.x - minX) * scale));
    const x1 = Math.min(outSize, Math.max(x0 + 1, Math.round(margin + (r.x + r.w - minX) * scale)));
    // PDF Y coordinates grow bottom-up; flip cleanly so QR is upright without expanding dark modules into white neighbors
    const yTop = Math.max(0, Math.round(margin + (maxY - (r.y + r.h)) * scale));
    const yBot = Math.min(outSize, Math.max(yTop + 1, Math.round(margin + (maxY - r.y) * scale)));
    for (let py = yTop; py < yBot; py++) {
      for (let px = x0; px < x1; px++) {
        const idx = (py * outSize + px) * 4;
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 255;
      }
    }
  }

  const pngOut = new PNG({ width: outSize, height: outSize });
  pngOut.data = rgba;
  return {
    mimeType: 'image/png',
    buffer: PNG.sync.write(pngOut),
    decodedRgba: { width: outSize, height: outSize, data: rgba },
    area: outSize * outSize,
    isQrHint: true,
  };
}

/**
 * Pure-JS PDF vector path rasterizer for vector-drawn QR codes (`re` rectangles and `m/l/f` quads),
 * honoring graphics state `q / Q / cm` transformation matrices used by PDFKit/DigiLocker/ReportLab.
 */
function rasterizeVectorQrContentStream(content) {
  const tokenRe = /\bq\b|\bQ\b|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+cm\b|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+re(?:\s+(?:f|F|B|b)\*?)?|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+m\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+l\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+l\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+l\s+(?:h\s+)?(?:f|F|B|b)\*?/g;
  const rects = [];
  const ctmStack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let m;

  while ((m = tokenRe.exec(content)) !== null) {
    const tok = m[0];
    if (tok === 'q') {
      if (ctmStack.length < 32) ctmStack.push([...ctm]);
      continue;
    }
    if (tok === 'Q') {
      if (ctmStack.length > 0) ctm = ctmStack.pop();
      continue;
    }
    if (m[1] !== undefined) {
      const next = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
      if (next.every(Number.isFinite)) ctm = mulPdfMatrix(ctm, next);
      continue;
    }

    let rx;
    let ry;
    let rw;
    let rh;
    if (m[7] !== undefined) {
      const p1 = applyPdfMatrix(ctm, Number(m[7]), Number(m[8]));
      const p2 = applyPdfMatrix(ctm, Number(m[7]) + Number(m[9]), Number(m[8]) + Number(m[10]));
      rx = Math.min(p1.x, p2.x);
      ry = Math.min(p1.y, p2.y);
      rw = Math.abs(p2.x - p1.x);
      rh = Math.abs(p2.y - p1.y);
    } else if (m[11] !== undefined) {
      const pts = [
        applyPdfMatrix(ctm, Number(m[11]), Number(m[12])),
        applyPdfMatrix(ctm, Number(m[13]), Number(m[14])),
        applyPdfMatrix(ctm, Number(m[15]), Number(m[16])),
        applyPdfMatrix(ctm, Number(m[17]), Number(m[18])),
      ];
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      rx = Math.min(...xs);
      ry = Math.min(...ys);
      rw = Math.max(...xs) - rx;
      rh = Math.max(...ys) - ry;
    } else {
      continue;
    }

    if (!Number.isFinite(rx) || !Number.isFinite(ry) || rw <= 0.4 || rh <= 0.4) continue;
    // Focus on compact square/module rectangles typical of vector QR grids in PDF user space
    if (rw > 45 || rh > 45 || Math.max(rw, rh) / Math.min(rw, rh) > 3.5) continue;
    rects.push({ x: rx, y: ry, w: rw, h: rh });
  }

  const direct = rasterizeModuleRectList(rects);
  if (direct) return direct;

  // Fallback when decorative UI borders/checkboxes share the content stream: cluster tight small square modules
  if (rects.length >= 36) {
    const tightSquares = rects.filter((r) => r.w <= 16 && r.h <= 16 && Math.max(r.w, r.h) / Math.min(r.w, r.h) <= 1.8);
    if (tightSquares.length >= 36) {
      return rasterizeModuleRectList(tightSquares);
    }
  }
  return null;
}

function inflatePdfStreamSafe(rawStream) {
  const candidates = [rawStream];
  // Trim accidental CR/LF right before endstream
  if (rawStream.length > 0 && rawStream[rawStream.length - 1] === 0x0d) {
    candidates.push(rawStream.subarray(0, rawStream.length - 1));
  }
  for (const c of candidates) {
    try {
      return zlib.inflateSync(c);
    } catch {
      // try next slice or uncompressed
    }
  }
  return null;
}

/**
 * Extracts text across single/multi-page PDFs (TJ kerning arrays, literal + ToUnicode CMap hex strings,
 * ObjStm object streams) and decodes largest embedded JPEG, PNG, and FlateDecode Image XObjects.
 */
function extractTextAndImagesFromPdf(rawBuffer) {
  const latin = rawBuffer.toString('latin1');

  if (!latin.startsWith('%PDF-')) {
    return { error: { code: 'CORRUPTED_DOCUMENT', message: 'Invalid PDF header.' } };
  }
  const tail = latin.slice(Math.max(0, latin.length - 8192));
  if (!tail.includes('%%EOF')) {
    return { error: { code: 'CORRUPTED_DOCUMENT', message: 'PDF file appears truncated or corrupted (missing EOF marker).' } };
  }
  if (/\/Encrypt\b/.test(latin)) {
    return {
      error: {
        code: 'ENCRYPTED_DOCUMENT_UNSUPPORTED',
        message: 'Password-protected PDF detected. Original UIDAI e-Aadhaar PDFs use a password (first 4 letters of your name in CAPITALS + birth year) — please unlock/save without a password before uploading, or use Official DigiLocker / UIDAI Offline XML.',
      },
    };
  }
  if (/\/(JavaScript|JS|Launch|OpenAction|RichMedia|EmbeddedFile)\b/.test(latin)) {
    return { error: { code: 'MALICIOUS_DOCUMENT', message: 'Uploaded PDF contains embedded scripts or active actions and was rejected for security.' } };
  }

  const candidateImages = [];
  const qrCandidateImages = [];
  const glyphMap = new Map();
  const decodedContentStreams = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\n?endstream/g;
  let match;

  while ((match = streamRe.exec(latin)) !== null) {
    const startOffset = match.index + match[0].indexOf(match[1]);
    const rawStream = rawBuffer.subarray(startOffset, startOffset + match[1].length);
    const rawDictWindow = latin.slice(Math.max(0, match.index - 2048), match.index);
    const objBoundary = Math.max(rawDictWindow.lastIndexOf('endobj'), rawDictWindow.lastIndexOf('endstream'), 0);
    const scopedObj = rawDictWindow.slice(objBoundary);
    const firstDictStart = scopedObj.indexOf('<<');
    const precedingDict = firstDictStart >= 0 ? scopedObj.slice(firstDictStart) : scopedObj;

    // 1. Check embedded JPEG image stream (DCTDecode / raw FF D8 FF)
    const jpgStart = rawStream.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
    if (jpgStart >= 0 && rawStream.length > 512) {
      const slice = rawStream.subarray(jpgStart);
      try {
        const dec = jpeg.decode(slice, { useTArray: true, tolerantDecoding: true });
        if (dec.width >= 48 && dec.height >= 48) {
          const imgObj = {
            mimeType: 'image/jpeg',
            buffer: slice,
            decodedRgba: { width: dec.width, height: dec.height, data: dec.data },
            area: dec.width * dec.height,
          };
          qrCandidateImages.push(imgObj);
          if (dec.width >= 160 && dec.height >= 100) {
            candidateImages.push(imgObj);
          }
        }
        continue;
      } catch {
        // Not a standalone JPEG image stream
      }
    }

    // 2. Check embedded PNG stream
    const pngStart = rawStream.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    if (pngStart >= 0 && rawStream.length > 256) {
      const slice = rawStream.subarray(pngStart);
      try {
        const dec = PNG.sync.read(slice);
        if (dec.width >= 48 && dec.height >= 48) {
          const imgObj = {
            mimeType: 'image/png',
            buffer: slice,
            decodedRgba: dec,
            area: dec.width * dec.height,
          };
          qrCandidateImages.push(imgObj);
          if (dec.width >= 160 && dec.height >= 100) {
            candidateImages.push(imgObj);
          }
        }
        continue;
      } catch {
        // Not a standalone PNG stream
      }
    }

    const inflated = inflatePdfStreamSafe(rawStream);
    const streamBytes = inflated || rawStream;

    // 3. Check compressed FlateDecode Image XObjects (including double-encoded Flate+DCT/PNG and raw CMYK/RGB/Gray/Indexed)
    if (/\/Subtype\s*\/Image\b/i.test(precedingDict) && inflated) {
      const infJpg = inflated.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
      if (infJpg >= 0 && inflated.length > 512) {
        try {
          const slice = inflated.subarray(infJpg);
          const dec = jpeg.decode(slice, { useTArray: true, tolerantDecoding: true });
          if (dec.width >= 48 && dec.height >= 48) {
            const imgObj = {
              mimeType: 'image/jpeg',
              buffer: slice,
              decodedRgba: { width: dec.width, height: dec.height, data: dec.data },
              area: dec.width * dec.height,
            };
            qrCandidateImages.push(imgObj);
            if (dec.width >= 160 && dec.height >= 100) candidateImages.push(imgObj);
            continue;
          }
        } catch {
          // fall through to raw Flate image decoder
        }
      }
      const imgObj = decodeFlateImageXObject(precedingDict, inflated, 48, 48);
      if (imgObj) {
        qrCandidateImages.push(imgObj);
        if (imgObj.decodedRgba.width >= 160 && imgObj.decodedRgba.height >= 100) {
          candidateImages.push(imgObj);
        }
      }
      continue;
    }

    const content = streamBytes.toString('latin1');
    if (content.includes('beginbfchar') || content.includes('beginbfrange')) {
      parseToUnicodeCMap(content, glyphMap);
    }

    decodedContentStreams.push(content);
    const vecQr = rasterizeVectorQrContentStream(content);
    if (vecQr) {
      qrCandidateImages.push(vecQr);
    }
  }

  // Pass 2: Extract text AFTER all ToUnicode CMaps have been collected across the PDF
  const textSegments = [];
  for (const content of decodedContentStreams) {
    const structuredLines = extractTextFromContentStream(content, glyphMap);
    if (structuredLines.length > 0) {
      textSegments.push(...structuredLines);
      continue;
    }

    const literalRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let tMatch;
    while ((tMatch = literalRe.exec(content)) !== null) {
      const s = unescapePdfLiteral(tMatch[1]).replace(/[^\x20-\x7E\n]/g, ' ').trim();
      if (s.length >= 2) textSegments.push(s);
    }

    if (content.includes('<') && (content.includes('Tj') || content.includes('TJ'))) {
      textSegments.push(...decodePdfHexStrings(content, glyphMap));
    }

    if (content.includes('BT') && content.includes('ET') && textSegments.length === 0) {
      const words = content.match(/[A-Za-z0-9:/.-]{4,}/g);
      if (words) textSegments.push(words.join(' '));
    }
  }

  if (textSegments.length === 0 && candidateImages.length === 0) {
    const literalRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let tMatch;
    while ((tMatch = literalRe.exec(latin)) !== null) {
      const s = unescapePdfLiteral(tMatch[1]).replace(/[^\x20-\x7E\n]/g, ' ').trim();
      if (s.length >= 3) textSegments.push(s);
    }
  }

  // Prioritize largest embedded document images across up to 6 pages for OCR, while prioritizing vector/square QR XObjects across up to 24 PDF images
  candidateImages.sort((a, b) => b.area - a.area);
  qrCandidateImages.sort((a, b) => {
    const score = (img) => {
      if (img.isQrHint) return 2;
      const w = img.decodedRgba?.width || 0;
      const h = img.decodedRgba?.height || 1;
      const ratio = Math.max(w, h) / Math.max(1, Math.min(w, h));
      return ratio <= 1.35 ? 1 : 0;
    };
    return score(b) - score(a);
  });
  const embeddedImages = candidateImages.slice(0, 6);
  const qrImages = qrCandidateImages.slice(0, 24);
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = Math.max(1, pageMatches ? pageMatches.length : 1, embeddedImages.length);

  return {
    error: null,
    pdfText: textSegments.join('\n').replace(/[ \t]+/g, ' ').trim(),
    embeddedImages,
    qrImages,
    pageCount,
  };
}

/**
 * Layer 1: Deep file integrity, EXIF orientation correction, malware, resolution & blank-frame check.
 */
function inspectFileIntegrity({ rawBuffer, declaredMime, originalName, decodedWebpRgba = null }) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_DOCUMENT',
      message: 'Uploaded file is empty or unreadable.',
    };
  }
  if (rawBuffer.length > MAX_DOCUMENT_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: 'Document exceeds the 5 MB file size limit.',
    };
  }

  const lowerName = String(originalName || '').toLowerCase();
  if (!/\.(pdf|jpe?g|png|webp)$/.test(lowerName)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_EXTENSION',
      message: 'Unsupported file extension. Only PDF, JPG, JPEG, PNG, or WEBP files are allowed.',
    };
  }

  const detectedMime = detectMagicMime(rawBuffer);
  if (!detectedMime || detectedMime !== declaredMime) {
    return {
      ok: false,
      code: 'INVALID_FILE_SIGNATURE',
      message: 'File signature does not match the declared document format. Possible spoofed or corrupted file.',
    };
  }

  const forensicSignals = scanRawMetadataChunks(rawBuffer, detectedMime);

  if (detectedMime === 'image/webp') {
    if (decodedWebpRgba) {
      const width = decodedWebpRgba.width || 0;
      const height = decodedWebpRgba.height || 0;
      const pixelStats = analyzeRgbaPixels(decodedWebpRgba.data, width, height);
      return {
        ok: true,
        detectedMime,
        forensicSignals,
        exifOrientationDeg: 0,
        pageCount: 1,
        dimensions: { width, height },
        pixelStats,
        decodedRgba: decodedWebpRgba,
        pdfText: '',
        embeddedImages: [],
      };
    }
    return {
      ok: false,
      code: 'CORRUPTED_DOCUMENT',
      message: 'Uploaded WEBP document could not be decoded cleanly.',
    };
  }

  if (detectedMime === 'application/pdf') {
    const pdfRes = extractTextAndImagesFromPdf(rawBuffer);
    if (pdfRes.error) {
      return { ok: false, code: pdfRes.error.code, message: pdfRes.error.message };
    }
    if (!pdfRes.pdfText && pdfRes.embeddedImages.length === 0 && (!pdfRes.qrImages || pdfRes.qrImages.length === 0)) {
      return {
        ok: false,
        code: 'BLANK_OR_UNREADABLE_DOCUMENT',
        message: 'We could not read the document clearly. Please upload a higher-quality scan or unlocked PDF.',
      };
    }

    let primaryImageStats = null;
    if (pdfRes.embeddedImages.length > 0 && pdfRes.embeddedImages[0].decodedRgba) {
      const dec = pdfRes.embeddedImages[0].decodedRgba;
      primaryImageStats = {
        width: dec.width,
        height: dec.height,
        ...analyzeRgbaPixels(dec.data, dec.width, dec.height),
      };
    }

    return {
      ok: true,
      detectedMime,
      forensicSignals,
      pdfText: pdfRes.pdfText,
      embeddedImages: pdfRes.embeddedImages,
      qrImages: pdfRes.qrImages || pdfRes.embeddedImages,
      pageCount: pdfRes.pageCount || 1,
      dimensions: primaryImageStats ? { width: primaryImageStats.width, height: primaryImageStats.height } : null,
      pixelStats: primaryImageStats,
    };
  }

  // Image path (PNG / JPEG) with tolerant decode and EXIF rotation auto-correction
  let decoded;
  let exifOrientationDeg = 0;
  try {
    if (detectedMime === 'image/png') {
      decoded = PNG.sync.read(rawBuffer);
    } else {
      decoded = jpeg.decode(rawBuffer, { useTArray: true, tolerantDecoding: true });
      const exifOrientation = extractJpegExifOrientation(rawBuffer);
      exifOrientationDeg = exifOrientation === 6 ? 90 : exifOrientation === 3 ? 180 : exifOrientation === 8 ? 270 : 0;
      if (exifOrientationDeg !== 0) {
        decoded = rotateRgbaBuffer(decoded, exifOrientationDeg);
      }
    }
  } catch {
    return {
      ok: false,
      code: 'CORRUPTED_DOCUMENT',
      message: 'Uploaded image file is corrupted, truncated, or malformed and cannot be decoded.',
    };
  }

  const width = decoded?.width || 0;
  const height = decoded?.height || 0;
  if (width < 180 || height < 110) {
    const hasValidCompactQr = width >= 96 && height >= 96 && scanRgbaForQrPayloads(decoded).length > 0;
    if (!hasValidCompactQr) {
      return {
        ok: false,
        code: 'IMAGE_RESOLUTION_TOO_LOW',
        message: `Image resolution (${width}x${height}) is too low for document inspection. Please upload a higher-quality scan or photograph.`,
      };
    }
  }

  const pixelStats = analyzeRgbaPixels(decoded.data, width, height);
  if (
    pixelStats.colorVariance < 10 ||
    pixelStats.nearWhiteRatio > 0.99 ||
    (pixelStats.distinctColorBuckets < 4 && pixelStats.colorVariance < 45)
  ) {
    const hasContrastQr = pixelStats.colorVariance >= 12 && pixelStats.nearWhiteRatio < 0.98 && scanRgbaForQrPayloads(decoded).length > 0;
    if (!hasContrastQr) {
      return {
        ok: false,
        code: 'BLANK_OR_UNREADABLE_DOCUMENT',
        message: 'We could not read the document clearly. Please upload a higher-quality scan or photograph.',
      };
    }
  }

  return {
    ok: true,
    detectedMime,
    forensicSignals,
    exifOrientationDeg,
    pageCount: 1,
    dimensions: { width, height },
    pixelStats,
    decodedRgba: decoded,
    pdfText: '',
    embeddedImages: [],
  };
}

/**
 * Asynchronous wrapper supporting native WEBP decoding via sharp alongside synchronous JPEG/PNG/PDF inspection.
 */
async function inspectFileIntegrityAsync({ rawBuffer, declaredMime, originalName = 'document' }) {
  if (Buffer.isBuffer(rawBuffer) && rawBuffer.length > 0 && rawBuffer.length <= MAX_DOCUMENT_BYTES) {
    const detected = detectMagicMime(rawBuffer);
    if (detected === 'image/webp' && declaredMime === 'image/webp' && /\.(webp)$/i.test(String(originalName || ''))) {
      let sharp;
      try {
        sharp = require('sharp');
      } catch {
        return {
          ok: false,
          code: 'UNSUPPORTED_EXTENSION',
          message: 'WEBP decoder is unavailable on this host. Upload PNG, JPG, or PDF instead.',
        };
      }
      try {
        const { data, info } = await sharp(rawBuffer).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const webpRgba = { width: info.width, height: info.height, data };
        const baseRes = inspectFileIntegrity({
          rawBuffer,
          declaredMime,
          originalName,
          decodedWebpRgba: webpRgba,
        });
        if (!baseRes.ok) return baseRes;
        // Enforce standard resolution & blank gates using the PNG gate seamlessly
        const { width, height, pixelStats } = baseRes;
        if (width < 180 || height < 110) {
          const hasCompactQr = width >= 96 && height >= 96 && scanRgbaForQrPayloads(webpRgba).length > 0;
          if (!hasCompactQr) {
            return {
              ok: false,
              code: 'IMAGE_RESOLUTION_TOO_LOW',
              message: `Image resolution (${width}x${height}) is too low for document inspection. Please upload a higher-quality scan or photograph.`,
            };
          }
        }
        if (pixelStats.colorVariance < 10 || pixelStats.nearWhiteRatio > 0.99 || (pixelStats.distinctColorBuckets < 4 && pixelStats.colorVariance < 45)) {
          const hasQr = pixelStats.colorVariance >= 12 && pixelStats.nearWhiteRatio < 0.98 && scanRgbaForQrPayloads(webpRgba).length > 0;
          if (!hasQr) {
            return {
              ok: false,
              code: 'BLANK_OR_UNREADABLE_DOCUMENT',
              message: 'We could not read the document clearly. Please upload a higher-quality scan or photograph.',
            };
          }
        }
        return baseRes;
      } catch {
        return {
          ok: false,
          code: 'CORRUPTED_DOCUMENT',
          message: 'Uploaded WEBP image is corrupted or malformed and cannot be decoded.',
        };
      }
    }
  }
  return inspectFileIntegrity({ rawBuffer, declaredMime, originalName });
}

module.exports = {
  inspectFileIntegrity,
  inspectFileIntegrityAsync,
  analyzeRgbaPixels,
  rotateRgbaBuffer,
  extractJpegExifOrientation,
};
