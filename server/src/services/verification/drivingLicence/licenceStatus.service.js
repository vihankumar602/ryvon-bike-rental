const DL_STATUSES = Object.freeze({
  VERIFIED: 'VERIFIED',
  INVALID: 'INVALID',
  EXPIRED: 'EXPIRED',
  REVOKED: 'REVOKED',
  REJECTED: 'REJECTED',
  PENDING_VERIFICATION: 'PENDING_VERIFICATION',
  UNSUPPORTED: 'UNSUPPORTED',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
});

const DL_STATUS_MESSAGES = Object.freeze({
  AUTHENTICATING_QR: 'QR code detected. Authenticating with the issuing authority...',
  VERIFIED: '✓ Driving Licence Successfully Verified',
  EXPIRED: 'Driving Licence Verified, but Expired',
  REVOKED: '✕ Driving Licence Authentication Failed (Revoked by Issuer)',
  REJECTED_ISSUER: '✕ Driving Licence Authentication Failed',
  REJECTED_TAMPERED: '✕ Driving Licence Authentication Failed',
  UNVERIFIABLE_QR: 'QR successfully scanned, but authenticity cannot be independently established.',
  UNSUPPORTED_QR: 'QR detected successfully, but this credential format is not currently supported.',
  PROVIDER_UNAVAILABLE: 'Verification service temporarily unavailable. Please retry.',
  MANUAL_REVIEW: 'Driving Licence recognized; additional manual verification is required.',
});

/**
 * Resolves raw backend/inspection outcomes into canonical strict DL status and rider-safe message.
 * Never promotes OCR, regex format matches, or unsigned QR decodes to VERIFIED.
 */
function resolveCanonicalLicenceStatus({
  rawStatus = '',
  reasonCode = '',
  cryptographicProof = false,
  issuerAuthenticated = false,
  qrDetected = false,
  customMessage = '',
} = {}) {
  const st = String(rawStatus || '').toUpperCase();
  const code = String(reasonCode || '').toUpperCase();

  if (st === 'REVOKED' || code === 'LICENCE_SUSPENDED_OR_REVOKED') {
    return {
      status: DL_STATUSES.REVOKED,
      badgeText: '✕ Driving Licence Authentication Failed',
      message: DL_STATUS_MESSAGES.REVOKED,
    };
  }

  if (st === 'EXPIRED' || code === 'LICENCE_EXPIRED') {
    return {
      status: DL_STATUSES.EXPIRED,
      badgeText: '⚠ Authentic Licence – Expired',
      message: customMessage || DL_STATUS_MESSAGES.EXPIRED,
    };
  }

  if (st === 'UNSUPPORTED' || code === 'UNSUPPORTED_QR_FORMAT' || code === 'UNSUPPORTED_ISSUING_COUNTRY') {
    return {
      status: DL_STATUSES.UNSUPPORTED,
      badgeText: 'Unsupported QR Format',
      message: DL_STATUS_MESSAGES.UNSUPPORTED_QR,
      offerAlternatives: ['NUMBER', 'PHOTO_PDF'],
    };
  }

  if ((cryptographicProof || issuerAuthenticated) && st === 'VERIFIED') {
    return {
      status: DL_STATUSES.VERIFIED,
      badgeText: '✓ Driving Licence Verified',
      message: DL_STATUS_MESSAGES.VERIFIED,
    };
  }

  if (
    ['REJECTED', 'DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH'].includes(st) ||
    ['INVALID_SIGNATURE', 'INVALID_PDF_SIGNATURE', 'REPLAYED_QR_CREDENTIAL', 'SSRF_PRIVATE_OR_LOOPBACK_URL', 'UNSAFE_QR_URI_SCHEME', 'LICENCE_NOT_FOUND', 'LICENCE_INVALID', 'LICENCE_SUSPENDED_OR_REVOKED', 'DOB_MISMATCH', 'NAME_MISMATCH'].includes(code)
  ) {
    const isSigErr = /SIGNATURE|REPLAY|SSRF|URI|TAMPER/i.test(code);
    return {
      status: DL_STATUSES.REJECTED,
      badgeText: '✕ Invalid Driving Licence',
      message: customMessage || (isSigErr ? DL_STATUS_MESSAGES.REJECTED_TAMPERED : DL_STATUS_MESSAGES.REJECTED_ISSUER),
    };
  }

  if (['MANUAL_REVIEW', 'PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW'].includes(st)) {
    return {
      status: DL_STATUSES.MANUAL_REVIEW,
      badgeText: '◷ Official Verification Pending',
      message: customMessage || DL_STATUS_MESSAGES.MANUAL_REVIEW,
    };
  }

  if (['TEMPORARILY_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE'].includes(st) || /TIMEOUT|NETWORK|HTTP_5|HTTP_429/.test(code)) {
    return {
      status: DL_STATUSES.PENDING_VERIFICATION,
      badgeText: '◷ Official Verification Pending',
      message: DL_STATUS_MESSAGES.PROVIDER_UNAVAILABLE,
      offerAlternatives: ['QR', 'DIGILOCKER'],
    };
  }

  if (qrDetected && ['UNSIGNED_QR_NOT_PROOF', 'DL_QR_KEY_NOT_CONFIGURED', 'XML_QR_REQUIRES_SIGNATURE_CHECK', 'PENDING_CONFIGURATION', 'OFFICIAL_VERIFICATION_UNAVAILABLE_CONFIG_REQUIRED'].includes(code)) {
    return {
      status: DL_STATUSES.PENDING_VERIFICATION,
      badgeText: '◷ Official Verification Pending',
      message: DL_STATUS_MESSAGES.UNVERIFIABLE_QR,
      offerAlternatives: ['NUMBER', 'DIGILOCKER', 'PHOTO_PDF'],
    };
  }

  return {
    status: DL_STATUSES.PENDING_VERIFICATION,
    badgeText: '◷ Official Verification Pending',
    message: customMessage || (qrDetected ? DL_STATUS_MESSAGES.UNVERIFIABLE_QR : 'Document recognized; official verification is pending.'),
    offerAlternatives: ['NUMBER', 'DIGILOCKER'],
  };
}

module.exports = {
  DL_STATUSES,
  DL_STATUS_MESSAGES,
  resolveCanonicalLicenceStatus,
};
