const crypto = require('crypto');

const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';

const DIGEST_OIDS = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};

const SIG_ALGO_OIDS = {
  '1.2.840.113549.1.1.5': 'RSA-SHA1',
  '1.2.840.113549.1.1.11': 'RSA-SHA256',
  '1.2.840.113549.1.1.12': 'RSA-SHA384',
  '1.2.840.113549.1.1.13': 'RSA-SHA512',
  '1.2.840.10045.4.3.2': 'SHA256',
  '1.2.840.10045.4.3.3': 'SHA384',
  '1.2.840.10045.4.3.4': 'SHA512',
};

function decodeOid(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const parts = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let acc = 0;
  for (let i = 1; i < bytes.length; i++) {
    acc = (acc << 7) | (bytes[i] & 0x7f);
    if ((bytes[i] & 0x80) === 0) {
      parts.push(acc);
      acc = 0;
    }
  }
  return parts.join('.');
}

/**
 * Lightweight zero-dependency ASN.1 BER/DER TLV reader supporting both definite and indefinite lengths
 * (required for BouncyCastle / iText CMS SignedData payloads used in UIDAI PDF signatures).
 */
function readAsn1Node(buf, offset = 0) {
  if (offset + 2 > buf.length) throw new Error('ASN1_TRUNCATED');
  const tag = buf[offset];
  const isConstructed = (tag & 0x20) !== 0;
  const lenByte = buf[offset + 1];
  let headerLen = 2;
  let contentLen = 0;
  let indefinite = false;

  if (lenByte === 0x80) {
    if (!isConstructed) throw new Error('ASN1_INVALID_INDEFINITE');
    indefinite = true;
  } else if (lenByte < 0x80) {
    contentLen = lenByte;
  } else {
    const numBytes = lenByte & 0x7f;
    if (numBytes === 0 || numBytes > 4 || offset + 2 + numBytes > buf.length) {
      throw new Error('ASN1_BAD_LENGTH');
    }
    for (let i = 0; i < numBytes; i++) {
      contentLen = (contentLen << 8) | buf[offset + 2 + i];
    }
    headerLen = 2 + numBytes;
  }

  const contentStart = offset + headerLen;
  if (!indefinite) {
    const end = contentStart + contentLen;
    if (end > buf.length) throw new Error('ASN1_OVERFLOW');
    const children = [];
    if (isConstructed) {
      let pos = contentStart;
      while (pos < end) {
        const child = readAsn1Node(buf, pos);
        children.push(child);
        pos = child.end;
      }
    }
    return {
      tag,
      isConstructed,
      start: offset,
      contentStart,
      end,
      raw: buf.subarray(offset, end),
      value: buf.subarray(contentStart, end),
      children,
    };
  }

  // Indefinite length constructed node: scan children until EOC (0x00 0x00)
  const children = [];
  let pos = contentStart;
  while (pos + 2 <= buf.length) {
    if (buf[pos] === 0x00 && buf[pos + 1] === 0x00) {
      const end = pos + 2;
      return {
        tag,
        isConstructed,
        start: offset,
        contentStart,
        end,
        raw: buf.subarray(offset, end),
        value: buf.subarray(contentStart, pos),
        children,
      };
    }
    const child = readAsn1Node(buf, pos);
    children.push(child);
    pos = child.end;
  }
  throw new Error('ASN1_MISSING_EOC');
}

function derToPemCert(derBytes) {
  const b64 = derBytes.toString('base64').match(/.{1,64}/g)?.join('\n') || '';
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

function parseTrustedCaCerts(pemSources) {
  const certs = [];
  for (const src of pemSources) {
    if (!src || typeof src !== 'string') continue;
    const normalized = src.replace(/\\n/g, '\n');
    const matches = normalized.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
    for (const pem of matches) {
      try {
        certs.push(new crypto.X509Certificate(pem));
      } catch {
        // Ignore malformed PEM block
      }
    }
  }
  return certs;
}

function verifyCertChainToTrustedCa(leafCert, allEmbeddedCerts, trustedCAs) {
  if (!trustedCAs || trustedCAs.length === 0) return { anchored: false, reason: 'NO_TRUST_ANCHORS' };

  const pool = [...allEmbeddedCerts, ...trustedCAs];
  const visited = new Set();
  let current = leafCert;

  for (let depth = 0; depth < 6 && current; depth++) {
    if (trustedCAs.some((ca) => ca.fingerprint256 === current.fingerprint256)) {
      return { anchored: true, matchedCaSubject: current.subject };
    }
    for (const ca of trustedCAs) {
      try {
        if (current.checkIssued(ca) && current.verify(ca.publicKey)) {
          return { anchored: true, matchedCaSubject: ca.subject };
        }
      } catch {
        // Continue checking other CAs
      }
    }
    visited.add(current.fingerprint256);
    const parent = pool.find(
      (c) => !visited.has(c.fingerprint256) && c.fingerprint256 !== current.fingerprint256 && current.checkIssued(c) && current.verify(c.publicKey)
    );
    current = parent || null;
  }

  return { anchored: false, reason: 'UNTRUSTED_CERT_CHAIN' };
}

function buildVerifyAlgorithm(sigOid, digestAlg) {
  if (SIG_ALGO_OIDS[sigOid]) return SIG_ALGO_OIDS[sigOid];
  // Raw rsaEncryption OID (1.2.840.113549.1.1.1) pairs with declared digestAlgorithm
  if (sigOid === '1.2.840.113549.1.1.1') {
    return `RSA-${digestAlg.toUpperCase()}`;
  }
  return `RSA-${digestAlg.toUpperCase()}`;
}

function buildSignedAttrsSetDer(signedAttrsNode) {
  // Convert CMS IMPLICIT [0] (0xA0) tag to explicit SET OF (0x31) per RFC 5652 §5.4
  if (signedAttrsNode.raw[0] === 0xa0 && signedAttrsNode.value) {
    const content = signedAttrsNode.value;
    const len = content.length;
    let lenBytes;
    if (len < 0x80) {
      lenBytes = Buffer.from([len]);
    } else if (len < 0x100) {
      lenBytes = Buffer.from([0x81, len]);
    } else if (len < 0x10000) {
      lenBytes = Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
    } else {
      lenBytes = Buffer.from([0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
    }
    return Buffer.concat([Buffer.from([0x31]), lenBytes, content]);
  }
  const clone = Buffer.from(signedAttrsNode.raw);
  clone[0] = 0x31;
  return clone;
}

function extractMessageDigestFromAttrs(signedAttrsNode) {
  for (const attr of signedAttrsNode.children) {
    if (attr.tag !== 0x30 || attr.children.length < 2) continue;
    const oidNode = attr.children[0];
    const oid = decodeOid(oidNode.value);
    if (oid === OID_MESSAGE_DIGEST) {
      const setNode = attr.children[1];
      const octetNode = setNode?.children?.[0];
      if (octetNode && octetNode.tag === 0x04) {
        return octetNode.value;
      }
    }
  }
  return null;
}

function findSignerCertificate(certs, sidNode) {
  if (!certs.length) return null;
  if (sidNode && sidNode.tag === 0x30 && sidNode.children.length >= 2) {
    const serialNode = sidNode.children[1];
    if (serialNode && serialNode.tag === 0x02) {
      const serialHex = serialNode.value.toString('hex').replace(/^0+/, '').toLowerCase();
      const matched = certs.find((c) => c.serialNumber.replace(/^0+/, '').toLowerCase() === serialHex);
      if (matched) return matched;
    }
  }
  return null;
}

/**
 * Verifies PDF PKCS#7 / CAdES digital signatures (/Type /Sig, /ByteRange, /Contents).
 * Guarantees cryptographic verification (never trusts presence of /Sig dictionary alone).
 */
function verifyPdfDigitalSignature(rawBuffer, { trustedCaPems = [] } = {}) {
  const latin = rawBuffer.toString('latin1');
  const sigByteRangeRe = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
  const matches = [...latin.matchAll(sigByteRangeRe)];

  if (matches.length === 0) {
    return {
      present: false,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'UNSIGNED',
      reasonCode: 'NO_PDF_DIGITAL_SIGNATURE',
      message: 'PDF has no digital signature.',
    };
  }

  // Inspect the last signature covering the document
  const lastMatch = matches[matches.length - 1];
  const off1 = Number(lastMatch[1]);
  const len1 = Number(lastMatch[2]);
  const off2 = Number(lastMatch[3]);
  const len2 = Number(lastMatch[4]);

  if (
    !Number.isFinite(off1) || !Number.isFinite(len1) || !Number.isFinite(off2) || !Number.isFinite(len2) ||
    off1 !== 0 || len1 <= 0 || off2 < len1 || off2 + len2 > rawBuffer.length
  ) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'PDF signature ByteRange metadata is malformed or invalid.',
    };
  }

  // Reject unsigned data appended after the signed ByteRange (ISO 32000-1 integrity violation)
  if (rawBuffer.length - (off2 + len2) > 64) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'PDF contains unsigned trailing modifications after the digital signature.',
    };
  }

  let cmsHex = '';
  const gapSlice = latin.slice(len1, off2);
  const hexMatch = gapSlice.match(/^[\s\r\n]*<([0-9A-Fa-f\s]+)>[\s\r\n]*$/);
  if (!hexMatch) {
    // Allow search within surrounding dictionary if ByteRange preceded /Contents
    const aroundStart = Math.max(0, lastMatch.index - 1024);
    const aroundEnd = Math.min(latin.length, lastMatch.index + 65536);
    const windowStr = latin.slice(aroundStart, aroundEnd);
    const cMatch = windowStr.match(/\/Contents\s*<([0-9A-Fa-f\s]+)>/);
    if (!cMatch) {
      return {
        present: true,
        integrityValid: false,
        trustedAnchorValid: false,
        status: 'INVALID_SIGNATURE',
        reasonCode: 'INVALID_PDF_SIGNATURE',
        message: 'PDF signature /Contents payload is missing or improperly bounded.',
      };
    }
    cmsHex = cMatch[1].replace(/\s+/g, '');
  } else {
    cmsHex = hexMatch[1].replace(/\s+/g, '');
  }

  if (cmsHex.length < 128 || cmsHex.length % 2 !== 0) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'PDF digital signature payload is truncated or invalid.',
    };
  }

  const cmsBuf = Buffer.from(cmsHex, 'hex');
  const signedBytes = Buffer.concat([rawBuffer.subarray(off1, off1 + len1), rawBuffer.subarray(off2, off2 + len2)]);

  let contentInfo;
  try {
    contentInfo = readAsn1Node(cmsBuf, 0);
  } catch {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'PDF PKCS#7 / CMS signature ASN.1 structure is corrupted or forged.',
    };
  }

  const contentTypeOid = contentInfo.children?.[0]?.tag === 0x06 ? decodeOid(contentInfo.children[0].value) : '';
  const wrappedSignedData = contentInfo.children?.[1]?.children?.[0];
  if (contentTypeOid !== OID_SIGNED_DATA || !wrappedSignedData || wrappedSignedData.tag !== 0x30) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'PDF digital signature is not a valid CMS SignedData container.',
    };
  }

  // SignedData fields: version, digestAlgorithms, encapContentInfo, [0] certificates, [1] crls, signerInfos
  const sdChildren = wrappedSignedData.children;
  let certSetNode = null;
  let signerInfosNode = null;
  for (const ch of sdChildren) {
    if (ch.tag === 0xa0) certSetNode = ch;
    if (ch.tag === 0x31) signerInfosNode = ch;
  }

  const embeddedCerts = [];
  if (certSetNode) {
    for (const cNode of certSetNode.children) {
      try {
        embeddedCerts.push(new crypto.X509Certificate(derToPemCert(cNode.raw)));
      } catch {
        // Ignore non-X509 attribute cert entries
      }
    }
  }

  const signerInfo = signerInfosNode?.children?.[0];
  if (!signerInfo || signerInfo.tag !== 0x30 || embeddedCerts.length === 0) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'PDF CMS signature lacks SignerInfo or embedded X.509 signing certificate.',
    };
  }

  // Parse SignerInfo: version, sid, digestAlgorithm, [0] signedAttrs (optional), signatureAlgorithm, signature
  const si = signerInfo.children;
  if (si.length < 5) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'Malformed SignerInfo inside PDF digital signature.',
    };
  }

  const sidNode = si[1];
  const digestAlgOid = decodeOid(si[2]?.children?.[0]?.value);
  const digestAlg = DIGEST_OIDS[digestAlgOid];
  if (!digestAlg) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'Unsupported digest algorithm in PDF digital signature.',
    };
  }

  let idx = 3;
  let signedAttrsNode = null;
  if (si[idx]?.tag === 0xa0) {
    signedAttrsNode = si[idx];
    idx++;
  }
  const sigAlgOid = decodeOid(si[idx]?.children?.[0]?.value);
  const signatureNode = si[idx + 1];
  if (!signatureNode || signatureNode.tag !== 0x04) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'Missing cryptographic signature bytes inside PDF SignerInfo.',
    };
  }

  const signatureBytes = signatureNode.value;
  const computedDocDigest = crypto.createHash(digestAlg).update(signedBytes).digest();

  if (signedAttrsNode) {
    const attrDigest = extractMessageDigestFromAttrs(signedAttrsNode);
    if (!attrDigest || attrDigest.length !== computedDocDigest.length || !crypto.timingSafeEqual(attrDigest, computedDocDigest)) {
      return {
        present: true,
        integrityValid: false,
        trustedAnchorValid: false,
        status: 'INVALID_SIGNATURE',
        reasonCode: 'INVALID_PDF_SIGNATURE',
        message: 'Aadhaar PDF digital signature digest check failed. The document appears modified after signing.',
      };
    }
  }

  const verifyAlg = buildVerifyAlgorithm(sigAlgOid, digestAlg);
  const payloadToVerify = signedAttrsNode ? buildSignedAttrsSetDer(signedAttrsNode) : signedBytes;

  let signerCert = findSignerCertificate(embeddedCerts, sidNode);
  let cryptoSigValid = false;
  if (signerCert) {
    try {
      cryptoSigValid = crypto.createVerify(verifyAlg).update(payloadToVerify).verify(signerCert.publicKey, signatureBytes);
    } catch {
      cryptoSigValid = false;
    }
  }
  if (!cryptoSigValid) {
    for (const candidate of embeddedCerts) {
      try {
        if (crypto.createVerify(verifyAlg).update(payloadToVerify).verify(candidate.publicKey, signatureBytes)) {
          signerCert = candidate;
          cryptoSigValid = true;
          break;
        }
      } catch {
        // try next cert
      }
    }
  }

  if (!cryptoSigValid || !signerCert) {
    return {
      present: true,
      integrityValid: false,
      trustedAnchorValid: false,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'INVALID_PDF_SIGNATURE',
      message: 'Aadhaar PDF cryptographic signature verification failed. The signature is invalid or forged.',
    };
  }

  const now = Date.now();
  const validFromMs = Date.parse(signerCert.validFrom);
  const validToMs = Date.parse(signerCert.validTo);
  const certExpired = Number.isFinite(validToMs) && validToMs < now;
  const certNotYetValid = Number.isFinite(validFromMs) && validFromMs > now;

  const trustedCAs = parseTrustedCaCerts(trustedCaPems);
  if (trustedCAs.length === 0) {
    return {
      present: true,
      integrityValid: true,
      trustedAnchorValid: false,
      certExpired,
      signerSubject: signerCert.subject,
      signerIssuer: signerCert.issuer,
      signerFingerprint: signerCert.fingerprint256,
      status: 'PENDING_CONFIGURATION',
      reasonCode: 'UIDAI_CA_NOT_CONFIGURED',
      message: 'PDF digital signature integrity is valid, but UIDAI trusted CA certificates (UIDAI_PDF_CA_PEM) are not configured to confirm issuer trust.',
    };
  }

  if (certExpired || certNotYetValid) {
    return {
      present: true,
      integrityValid: true,
      trustedAnchorValid: false,
      certExpired,
      signerSubject: signerCert.subject,
      signerIssuer: signerCert.issuer,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'SIGNER_CERTIFICATE_EXPIRED',
      message: 'The PDF signing certificate is expired or outside its validity period.',
    };
  }

  const chainCheck = verifyCertChainToTrustedCa(signerCert, embeddedCerts, trustedCAs);
  if (!chainCheck.anchored) {
    return {
      present: true,
      integrityValid: true,
      trustedAnchorValid: false,
      certExpired: false,
      signerSubject: signerCert.subject,
      signerIssuer: signerCert.issuer,
      signerFingerprint: signerCert.fingerprint256,
      status: 'INVALID_SIGNATURE',
      reasonCode: 'UNTRUSTED_PDF_SIGNER',
      message: 'PDF digital signature does not chain to a trusted UIDAI certificate authority.',
    };
  }

  return {
    present: true,
    integrityValid: true,
    trustedAnchorValid: true,
    certExpired: false,
    signerSubject: signerCert.subject,
    signerIssuer: signerCert.issuer,
    matchedCaSubject: chainCheck.matchedCaSubject,
    signerFingerprint: signerCert.fingerprint256,
    digestAlgorithm: digestAlg,
    status: 'VERIFIED',
    reasonCode: 'UIDAI_PDF_SIGNATURE_VERIFIED',
    message: 'Your Aadhaar document has been successfully authenticated.',
  };
}

module.exports = {
  verifyPdfDigitalSignature,
  readAsn1Node,
  parseTrustedCaCerts,
  verifyCertChainToTrustedCa,
};
