const zlib = require('zlib');

const MAX_ZIP_BYTES = 2 * 1024 * 1024; // 2 MB compressed ZIP max
const MAX_XML_BYTES = 5 * 1024 * 1024; // 5 MB extracted XML max (zip-bomb defense)
const MAX_ZIP_ENTRIES = 5;

// Standard IEEE CRC-32 table used by ZIP & PKWARE ZipCrypto
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function mul32(a, b) {
  return Math.imul(a, b) >>> 0;
}

function decryptZipCryptoBuffer(encryptedBuf, password, checkBytePrimary, checkByteAlt) {
  let k0 = 0x12345678;
  let k1 = 0x23456789;
  let k2 = 0x34567890;

  const updateKeys = (byteVal) => {
    k0 = (CRC32_TABLE[(k0 ^ byteVal) & 0xff] ^ (k0 >>> 8)) >>> 0;
    k1 = (k1 + (k0 & 0xff)) >>> 0;
    k1 = (mul32(k1, 134775813) + 1) >>> 0;
    k2 = (CRC32_TABLE[(k2 ^ (k1 >>> 24)) & 0xff] ^ (k2 >>> 8)) >>> 0;
  };

  const decryptByte = () => {
    const temp = ((k2 & 0xffff) | 2) >>> 0;
    return (((temp * (temp ^ 1)) >>> 8) & 0xff);
  };

  const pwdBytes = Buffer.from(String(password), 'utf8');
  for (let i = 0; i < pwdBytes.length; i++) {
    updateKeys(pwdBytes[i]);
  }

  if (encryptedBuf.length < 12) {
    return { ok: false, code: 'CORRUPTED_ZIP' };
  }

  const headerOut = Buffer.alloc(12);
  for (let i = 0; i < 12; i++) {
    const ch = encryptedBuf[i] ^ decryptByte();
    headerOut[i] = ch;
    updateKeys(ch);
  }

  const lastCheck = headerOut[11];
  if (lastCheck !== checkBytePrimary && lastCheck !== checkByteAlt) {
    return { ok: false, code: 'INCORRECT_SHARE_CODE' };
  }

  const plain = Buffer.alloc(encryptedBuf.length - 12);
  for (let i = 12; i < encryptedBuf.length; i++) {
    const ch = encryptedBuf[i] ^ decryptByte();
    plain[i - 12] = ch;
    updateKeys(ch);
  }

  return { ok: true, data: plain };
}

/**
 * Pure-JS in-memory ZIP helper supporting unencrypted Store/Deflate and PKWARE ZipCrypto (UIDAI Share Code).
 * Also writes ZipCrypto ZIP archives in tests without shell dependencies.
 */
function encryptZipCryptoBuffer(plainBuf, password, crcVal) {
  let k0 = 0x12345678;
  let k1 = 0x23456789;
  let k2 = 0x34567890;

  const updateKeys = (byteVal) => {
    k0 = (CRC32_TABLE[(k0 ^ byteVal) & 0xff] ^ (k0 >>> 8)) >>> 0;
    k1 = (k1 + (k0 & 0xff)) >>> 0;
    k1 = (mul32(k1, 134775813) + 1) >>> 0;
    k2 = (CRC32_TABLE[(k2 ^ (k1 >>> 24)) & 0xff] ^ (k2 >>> 8)) >>> 0;
  };

  const decryptByte = () => {
    const temp = ((k2 & 0xffff) | 2) >>> 0;
    return (((temp * (temp ^ 1)) >>> 8) & 0xff);
  };

  const pwdBytes = Buffer.from(String(password), 'utf8');
  for (let i = 0; i < pwdBytes.length; i++) {
    updateKeys(pwdBytes[i]);
  }

  const out = Buffer.alloc(12 + plainBuf.length);
  for (let i = 0; i < 11; i++) {
    const r = (i * 37 + 19) & 0xff;
    out[i] = r ^ decryptByte();
    updateKeys(r);
  }
  const check = (crcVal >>> 24) & 0xff;
  out[11] = check ^ decryptByte();
  updateKeys(check);

  for (let i = 0; i < plainBuf.length; i++) {
    const p = plainBuf[i];
    out[12 + i] = p ^ decryptByte();
    updateKeys(p);
  }
  return out;
}

function createSingleEntryZip(fileName, contentBuf, { shareCode = null } = {}) {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const rawCrc = crc32(contentBuf);
  const compressed = zlib.deflateRawSync(contentBuf);
  const payload = shareCode ? encryptZipCryptoBuffer(compressed, shareCode, rawCrc) : compressed;
  const flags = shareCode ? 0x01 : 0x00;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(flags, 6);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(rawCrc, 14);
  localHeader.writeUInt32LE(payload.length, 18);
  localHeader.writeUInt32LE(contentBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(flags, 8);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(rawCrc, 16);
  centralHeader.writeUInt32LE(payload.length, 20);
  centralHeader.writeUInt32LE(contentBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const cdOffset = localHeader.length + payload.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, payload, centralHeader, eocd]);
}

/**
 * Safely parses and extracts UIDAI Offline e-KYC XML from a password-protected ZIP in-memory.
 * Protects against path traversal, zip bombs, executables, corrupted archives, and bad Share Codes.
 */
function extractUidaiXmlFromZip(zipBase64, shareCode) {
  const cleanB64 = String(zipBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanB64) {
    return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Missing Aadhaar Offline XML ZIP archive.' };
  }

  let zipBuf;
  try {
    zipBuf = Buffer.from(cleanB64, 'base64');
  } catch {
    return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Malformed ZIP base64 payload.' };
  }

  if (zipBuf.length < 30 || zipBuf.length > MAX_ZIP_BYTES || zipBuf.readUInt32LE(0) !== 0x04034b50) {
    return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Invalid or corrupted Aadhaar Offline e-KYC ZIP file.' };
  }

  // Locate End of Central Directory (EOCD)
  let eocdPos = -1;
  const minScan = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minScan; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Corrupted ZIP archive (missing end of central directory).' };
  }

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuf.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);

  if (totalEntries < 1 || totalEntries > MAX_ZIP_ENTRIES || cdOffset + cdSize > eocdPos) {
    return { ok: false, reasonCode: 'MALICIOUS_ARCHIVE', message: 'Archive rejected due to suspicious or excessive file entries.' };
  }

  let pos = cdOffset;
  let xmlEntry = null;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Corrupted ZIP central directory entry.' };
    }
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const modTime = zipBuf.readUInt16LE(pos + 12);
    const entryCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);

    const entryName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    // Path traversal & executable guard
    if (entryName.includes('..') || entryName.startsWith('/') || entryName.includes('\\')) {
      return { ok: false, reasonCode: 'MALICIOUS_ARCHIVE', message: 'Malicious archive path detected and rejected.' };
    }
    if (/\.(exe|bat|cmd|ps1|sh|js|vbs|dll|scr)$/i.test(entryName)) {
      return { ok: false, reasonCode: 'MALICIOUS_ARCHIVE', message: 'Archive contains disallowed executable files and was rejected.' };
    }
    if (uncompSize > MAX_XML_BYTES || compSize > MAX_ZIP_BYTES) {
      return { ok: false, reasonCode: 'MALICIOUS_ARCHIVE', message: 'Extracted XML exceeds safe size limit.' };
    }

    if (/\.xml$/i.test(entryName) && !xmlEntry) {
      xmlEntry = { flags, method, modTime, entryCrc, compSize, uncompSize, localHeaderOffset, entryName };
    }
  }

  if (!xmlEntry) {
    return { ok: false, reasonCode: 'UNSUPPORTED_ARCHIVE', message: 'ZIP archive does not contain a UIDAI Aadhaar Offline XML file.' };
  }

  const lh = xmlEntry.localHeaderOffset;
  if (lh + 30 > zipBuf.length || zipBuf.readUInt32LE(lh) !== 0x04034b50) {
    return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Corrupted ZIP local file entry.' };
  }
  const lhNameLen = zipBuf.readUInt16LE(lh + 26);
  const lhExtraLen = zipBuf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const dataEnd = dataStart + xmlEntry.compSize;
  if (dataEnd > zipBuf.length) {
    return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Truncated ZIP file payload.' };
  }

  let rawPayload = zipBuf.subarray(dataStart, dataEnd);
  const isEncrypted = (xmlEntry.flags & 0x01) !== 0;

  if (isEncrypted) {
    const cleanCode = String(shareCode || '').trim();
    if (!/^\d{4}$/.test(cleanCode)) {
      return { ok: false, reasonCode: 'SHARE_CODE_REQUIRED', message: 'Please enter the 4-digit UIDAI Share Code for your Offline XML ZIP.' };
    }
    if (xmlEntry.method === 99) {
      return {
        ok: false,
        reasonCode: 'UNSUPPORTED_ZIP_ENCRYPTION',
        message: 'AES-encrypted ZIP variant detected. Export using standard UIDAI Share Code ZIP or paste the verified Offline XML.',
      };
    }
    const dec = decryptZipCryptoBuffer(
      rawPayload,
      cleanCode,
      (xmlEntry.entryCrc >>> 24) & 0xff,
      (xmlEntry.modTime >>> 8) & 0xff
    );
    if (!dec.ok) {
      return {
        ok: false,
        reasonCode: dec.code,
        message: dec.code === 'INCORRECT_SHARE_CODE' ? 'Incorrect Share Code for Aadhaar Offline XML ZIP.' : 'Corrupted Aadhaar Offline XML ZIP.',
      };
    }
    rawPayload = dec.data;
  }

  let extractedBuf;
  try {
    if (xmlEntry.method === 0) {
      extractedBuf = rawPayload;
    } else if (xmlEntry.method === 8) {
      extractedBuf = zlib.inflateRawSync(rawPayload, { maxOutputLength: MAX_XML_BYTES });
    } else {
      return { ok: false, reasonCode: 'CORRUPTED_DOCUMENT', message: 'Unsupported ZIP compression method.' };
    }
  } catch {
    return {
      ok: false,
      reasonCode: isEncrypted ? 'INCORRECT_SHARE_CODE' : 'CORRUPTED_DOCUMENT',
      message: isEncrypted ? 'Incorrect Share Code or corrupted Aadhaar Offline XML ZIP.' : 'Unable to decompress Aadhaar Offline XML ZIP.',
    };
  }

  if (crc32(extractedBuf) !== xmlEntry.entryCrc) {
    return {
      ok: false,
      reasonCode: isEncrypted ? 'INCORRECT_SHARE_CODE' : 'CORRUPTED_DOCUMENT',
      message: isEncrypted ? 'Incorrect Share Code for Aadhaar Offline XML ZIP.' : 'ZIP CRC integrity check failed.',
    };
  }

  return {
    ok: true,
    xmlText: extractedBuf.toString('utf8'),
    entryName: xmlEntry.entryName,
  };
}

module.exports = {
  extractUidaiXmlFromZip,
  createSingleEntryZip,
  crc32,
};
