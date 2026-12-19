const crypto = require('crypto');
const config = require('../../../config');

const OFFICIAL_ISSUER_DOMAINS = Object.freeze([
  'digilocker.gov.in',
  'meripehchaan.gov.in',
  'parivahan.gov.in',
  'sarathi.parivahan.gov.in',
  'vahan.parivahan.gov.in',
  'uidai.gov.in',
  'myaadhaar.uidai.gov.in',
  'eaadhaar.uidai.gov.in',
  'resident.uidai.gov.in',
  'passportindia.gov.in',
]);

function parsePemEntries(sources = []) {
  const entries = [];
  for (const src of sources) {
    if (!src || typeof src !== 'string') continue;
    const norm = src.replace(/\\n/g, '\n');
    const matches = norm.match(
      /-----BEGIN (?:CERTIFICATE|PUBLIC KEY|RSA PUBLIC KEY|EC PUBLIC KEY)-----[\s\S]+?-----END (?:CERTIFICATE|PUBLIC KEY|RSA PUBLIC KEY|EC PUBLIC KEY)-----/g
    ) || [];
    for (const m of matches) {
      entries.push(m.trim());
    }
  }
  return [...new Set(entries)];
}

/**
 * Checks whether a PEM public key or X.509 certificate is currently valid (not expired or not-yet-valid).
 */
function inspectTrustedKeyPem(pem) {
  if (!pem || typeof pem !== 'string') return { valid: false, reasonCode: 'EMPTY_KEY' };
  if (pem.includes('BEGIN CERTIFICATE') && typeof crypto.X509Certificate === 'function') {
    try {
      const cert = new crypto.X509Certificate(pem);
      const now = Date.now();
      const fromMs = new Date(cert.validFrom).getTime();
      const toMs = new Date(cert.validTo).getTime();
      if (!Number.isNaN(fromMs) && now < fromMs) {
        return { valid: false, reasonCode: 'ISSUER_CERT_NOT_YET_VALID', subject: cert.subject };
      }
      if (!Number.isNaN(toMs) && now > toMs) {
        return { valid: false, reasonCode: 'ISSUER_CERT_EXPIRED', subject: cert.subject };
      }
      return { valid: true, subject: cert.subject, fingerprint256: cert.fingerprint256 };
    } catch {
      return { valid: false, reasonCode: 'INVALID_CERTIFICATE_PEM' };
    }
  }
  return { valid: true, subject: 'Configured Issuer Public Key' };
}

function getTrustedIssuerKeys({ dlPublicKeyPem = '', trustedCaPems = [] } = {}) {
  const allPems = parsePemEntries([
    dlPublicKeyPem,
    ...trustedCaPems,
    config.dlQrPublicKeyPem,
    config.digilockerCaPem,
    config.uidaiPdfCaPem,
    config.uidaiOfflineCertPem,
    process.env.PASSPORT_ISSUER_CA_PEM || '',
    process.env.TRUSTED_VC_ISSUER_KEYS_PEM || '',
  ]);

  const activeKeys = [];
  const rejectedKeys = [];
  for (const pem of allPems) {
    const info = inspectTrustedKeyPem(pem);
    if (info.valid) {
      activeKeys.push({ pem, ...info });
    } else {
      rejectedKeys.push({ ...info });
    }
  }
  return { activeKeys, rejectedKeys };
}

function isPrivateOrLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) {
    return true;
  }
  if (/^fc00:|^fd[0-9a-f]{2}:|^fe80:/i.test(host)) return true;
  return false;
}

/**
 * Validates URLs found inside QR payloads to prevent SSRF, local-network probing, and dangerous protocols.
 */
function validateIssuerUrlSafety(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (/^(javascript|data|file|vbscript|ftp):/i.test(trimmed)) {
    return {
      safe: false,
      maliciousOrSsrf: true,
      trustedGovernmentHost: false,
      reasonCode: 'UNSAFE_QR_URI_SCHEME',
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { safe: false, maliciousOrSsrf: false, trustedGovernmentHost: false, reasonCode: 'INVALID_URL' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, maliciousOrSsrf: true, trustedGovernmentHost: false, reasonCode: 'UNSAFE_QR_URI_SCHEME' };
  }
  if (parsed.username || parsed.password || isPrivateOrLoopbackHost(parsed.hostname)) {
    return {
      safe: false,
      maliciousOrSsrf: true,
      trustedGovernmentHost: false,
      host: parsed.hostname,
      reasonCode: 'SSRF_PRIVATE_OR_LOOPBACK_URL',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const trustedGovernmentHost = OFFICIAL_ISSUER_DOMAINS.some((dom) => host === dom || host.endsWith(`.${dom}`));
  return {
    safe: parsed.protocol === 'https:',
    maliciousOrSsrf: false,
    trustedGovernmentHost,
    httpsOnly: parsed.protocol === 'https:',
    host,
    reasonCode: trustedGovernmentHost ? 'OFFICIAL_ISSUER_URL' : 'UNTRUSTED_EXTERNAL_URL',
  };
}

module.exports = {
  OFFICIAL_ISSUER_DOMAINS,
  parsePemEntries,
  inspectTrustedKeyPem,
  getTrustedIssuerKeys,
  validateIssuerUrlSafety,
  isPrivateOrLoopbackHost,
};
