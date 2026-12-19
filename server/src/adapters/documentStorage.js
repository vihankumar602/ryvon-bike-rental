const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');

const VAULT_ENC_MAGIC = Buffer.from('RYVON_ENC_V1:');

function getVaultCipherKey() {
  const secret = config.kycEncryptionKey || config.jwtSecret || 'ryvon-dev-fallback-vault-key';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptVaultBytes(plainBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getVaultCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([VAULT_ENC_MAGIC, iv, tag, encrypted]);
}

function decryptVaultBytes(storedBuf) {
  if (!Buffer.isBuffer(storedBuf)) return null;
  if (!storedBuf.subarray(0, VAULT_ENC_MAGIC.length).equals(VAULT_ENC_MAGIC)) {
    // Legacy unencrypted file compatibility
    return storedBuf;
  }
  const offset = VAULT_ENC_MAGIC.length;
  if (storedBuf.length < offset + 28) {
    throw new Error('Encrypted vault object is truncated');
  }
  const iv = storedBuf.subarray(offset, offset + 12);
  const tag = storedBuf.subarray(offset + 12, offset + 28);
  const ciphertext = storedBuf.subarray(offset + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getVaultCipherKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function getCandidateLocalVaultRoots() {
  const roots = [
    path.resolve(config.localVaultDir),
    path.resolve(__dirname, '..', '..', '..', '.private_vault'),
    path.resolve(__dirname, '..', '..', '.private_vault'),
  ];
  return Array.from(new Set(roots));
}

function readLocalVaultBytes(storageKey) {
  if (!storageKey || typeof storageKey !== 'string') return null;
  for (const root of getCandidateLocalVaultRoots()) {
    const targetPath = path.resolve(root, storageKey);
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (!targetPath.startsWith(rootPrefix)) continue;
    if (!fs.existsSync(targetPath)) continue;
    const diskBuf = fs.readFileSync(targetPath);
    return decryptVaultBytes(diskBuf);
  }
  return null;
}

async function readDocumentBytes(storageKey) {
  const availability = getStorageAvailability();
  if (availability.provider === 'local_private') {
    return readLocalVaultBytes(storageKey);
  }
  if (availability.provider === 's3') {
    const getUrl = createS3PresignedUrl({ method: 'GET', key: storageKey, expiresSeconds: 120 });
    if (!getUrl) return null;
    const res = await fetch(getUrl, { method: 'GET' });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    return Buffer.from(arr);
  }
  return null;
}

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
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
  // WEBP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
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

  if (mimeType === 'image/webp' && buffer.length >= 12) {
    const chunks = [];
    let pos = 12;
    let stripped = false;
    while (pos + 8 <= buffer.length) {
      const fourcc = buffer.subarray(pos, pos + 4).toString('ascii');
      const len = buffer.readUInt32LE(pos + 4);
      const paddedLen = len + (len % 2);
      const total = 8 + paddedLen;
      if (pos + total > buffer.length) break;
      if (fourcc === 'EXIF' || fourcc === 'XMP ') {
        stripped = true;
      } else {
        chunks.push(buffer.subarray(pos, pos + total));
      }
      pos += total;
    }
    if (!stripped) return { buffer, stripped: false };
    const body = Buffer.concat(chunks);
    const hdr = Buffer.alloc(12);
    hdr.write('RIFF', 0, 'ascii');
    hdr.writeUInt32LE(4 + body.length, 4);
    hdr.write('WEBP', 8, 'ascii');
    return { buffer: Buffer.concat([hdr, body]), stripped: true };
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
    const atRestBytes = encryptVaultBytes(cleanedBuffer);
    fs.writeFileSync(targetPath, atRestBytes, { mode: 0o600 });
    return {
      stored: true,
      provider: 'local_private',
      encryptedAtRest: true,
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
  readLocalVaultBytes,
  readDocumentBytes,
  encryptVaultBytes,
  decryptVaultBytes,
};
