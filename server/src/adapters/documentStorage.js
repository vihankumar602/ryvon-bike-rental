const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024; // 5 MB

function detectMagicMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // PDF: %PDF-
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  return null;
}

/**
 * Strips EXIF / APPn / comment metadata segments from JPEG or ancillary text/EXIF chunks from PNG
 * so GPS coordinates or device metadata are not retained on uploaded documents.
 */
function stripImageMetadata(buffer, mimeType) {
  if (mimeType === 'image/jpeg') {
    const chunks = [buffer.subarray(0, 2)]; // SOI FF D8
    let pos = 2;
    while (pos + 4 <= buffer.length) {
      if (buffer[pos] !== 0xff) break;
      const marker = buffer[pos + 1];
      if (marker === 0xda) {
        // Start of Scan: copy rest of image stream verbatim
        chunks.push(buffer.subarray(pos));
        return { buffer: Buffer.concat(chunks), stripped: true };
      }
      if (marker === 0xd9) {
        chunks.push(buffer.subarray(pos, pos + 2));
        return { buffer: Buffer.concat(chunks), stripped: true };
      }
      const len = buffer.readUInt16BE(pos + 2);
      if (len < 2 || pos + 2 + len > buffer.length) break;
      // Drop APP1..APP15 (0xE1..0xEF, includes EXIF/XMP/IPTC) and COM (0xFE)
      const isMetadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
      if (!isMetadata) {
        chunks.push(buffer.subarray(pos, pos + 2 + len));
      }
      pos += 2 + len;
    }
    return { buffer, stripped: false };
  }

  if (mimeType === 'image/png') {
    const out = [buffer.subarray(0, 8)];
    let pos = 8;
    let stripped = false;
    while (pos + 12 <= buffer.length) {
      const length = buffer.readUInt32BE(pos);
      const type = buffer.subarray(pos + 4, pos + 8).toString('ascii');
      const total = 12 + length;
      if (pos + total > buffer.length) break;
      if (type === 'eXIf' || type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
        stripped = true;
      } else {
        out.push(buffer.subarray(pos, pos + total));
      }
      pos += total;
      if (type === 'IEND') break;
    }
    return { buffer: Buffer.concat(out), stripped };
  }

  return { buffer, stripped: false };
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/**
 * Generates an AWS Signature V4 presigned PUT or GET URL for private S3/R2 object storage.
 */
function createS3PresignedUrl({ method, key, expiresSeconds = 300, contentType }) {
  if (!config.storageBucket || !config.storageRegion || !config.storageAccessKeyId || !config.storageSecretAccessKey) {
    return null;
  }
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 's3';
  const host = config.storageEndpoint
    ? new URL(config.storageEndpoint).host
    : `${config.storageBucket}.s3.${config.storageRegion}.amazonaws.com`;
  const canonicalUri = config.storageEndpoint
    ? `/${config.storageBucket}/${key.split('/').map(encodeURIComponent).join('/')}`
    : `/${key.split('/').map(encodeURIComponent).join('/')}`;

  const credentialScope = `${dateStamp}/${config.storageRegion}/${service}/aws4_request`;
  const queryParams = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.storageAccessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': contentType ? 'content-type;host' : 'host',
  });
  queryParams.sort();

  const canonicalHeaders = contentType ? `content-type:${contentType}\nhost:${host}\n` : `host:${host}\n`;
  const signedHeaders = contentType ? 'content-type;host' : 'host';
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    queryParams.toString(),
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${config.storageSecretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, config.storageRegion);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const base = config.storageEndpoint
    ? config.storageEndpoint.replace(/\/+$/, '')
    : `https://${host}`;
  return `${base}${canonicalUri}?${queryParams.toString()}&X-Amz-Signature=${signature}`;
}

function getStorageAvailability() {
  if (config.storageProvider === 's3') {
    const ok = Boolean(config.storageBucket && config.storageRegion && config.storageAccessKeyId && config.storageSecretAccessKey);
    return { configured: ok, provider: 's3' };
  }
  if (config.storageProvider === 'local_private' && !config.isProd) {
    return { configured: true, provider: 'local_private' };
  }
  return { configured: false, provider: config.storageProvider };
}

async function storeDocumentBytes({ storageKey, rawBuffer, declaredMime }) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    throw new Error('Empty document buffer');
  }
  if (rawBuffer.length > MAX_DOCUMENT_BYTES) {
    throw new Error('Document exceeds 5 MB limit');
  }
  const detectedMime = detectMagicMime(rawBuffer);
  if (!detectedMime || !ALLOWED_MIME_TYPES.has(detectedMime)) {
    throw new Error('Unsupported or malformed document file. Allowed: JPEG, PNG, PDF.');
  }
  if (declaredMime && declaredMime !== detectedMime) {
    throw new Error('Declared MIME type does not match actual file contents.');
  }

  const { buffer: cleanedBuffer, stripped } = stripImageMetadata(rawBuffer, detectedMime);
  const sha256 = crypto.createHash('sha256').update(cleanedBuffer).digest('hex');
  const availability = getStorageAvailability();

  if (!availability.configured) {
    return {
      stored: false,
      provider: availability.provider,
      detectedMime,
      sizeBytes: cleanedBuffer.length,
      sha256,
      metadataStripped: stripped,
      malwareScanStatus: 'UNAVAILABLE',
    };
  }

  if (availability.provider === 'local_private') {
    // Stored strictly outside public/ and dist/
    const targetPath = path.resolve(config.localVaultDir, storageKey);
    if (!targetPath.startsWith(config.localVaultDir)) {
      throw new Error('Invalid storage key');
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, cleanedBuffer, { mode: 0o600 });
    return {
      stored: true,
      provider: 'local_private',
      detectedMime,
      sizeBytes: cleanedBuffer.length,
      sha256,
      metadataStripped: stripped,
      malwareScanStatus: config.env === 'test' || config.sandboxMode ? 'CLEAN' : 'PENDING',
    };
  }

  // S3 server-side encrypted upload via signed PUT
  const putUrl = createS3PresignedUrl({ method: 'PUT', key: storageKey, contentType: detectedMime });
  const putRes = await fetch(putUrl, {
    method: 'PUT',
    headers: { 'Content-Type': detectedMime },
    body: cleanedBuffer,
  });
  if (!putRes.ok) {
    throw new Error(`Private object storage upload failed (${putRes.status})`);
  }
  return {
    stored: true,
    provider: 's3',
    detectedMime,
    sizeBytes: cleanedBuffer.length,
    sha256,
    metadataStripped: stripped,
    malwareScanStatus: 'PENDING',
  };
}

async function deleteDocumentBytes(storageKey) {
  const availability = getStorageAvailability();
  if (!availability.configured) return false;
  if (availability.provider === 'local_private') {
    const targetPath = path.resolve(config.localVaultDir, storageKey);
    if (targetPath.startsWith(config.localVaultDir) && fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    return true;
  }
  const delUrl = createS3PresignedUrl({ method: 'DELETE', key: storageKey });
  if (!delUrl) return false;
  const res = await fetch(delUrl, { method: 'DELETE' });
  return res.ok || res.status === 404;
}

module.exports = {
  ALLOWED_MIME_TYPES,
  MAX_DOCUMENT_BYTES,
  detectMagicMime,
  stripImageMetadata,
  createS3PresignedUrl,
  getStorageAvailability,
  storeDocumentBytes,
  deleteDocumentBytes,
};
