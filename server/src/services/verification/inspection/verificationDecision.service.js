const UNIVERSAL_DECISIONS = Object.freeze({
  VERIFIED: 'VERIFIED',
  INVALID: 'INVALID',
  PENDING: 'PENDING',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
  UNSUPPORTED: 'UNSUPPORTED',
});

/**
 * Normalizes backend/inspection states into strict rider-facing verification decisions:
 * - VERIFIED (green) — only after cryptographic or trusted issuer authentication
 * - INVALID (red) — forged, expired, tampered, slot mismatch, invalid signature, replay, malicious URL
 * - PENDING (amber) — recognized or missing provider configuration / offline fallback / provider unavailable
 * - UNSUPPORTED (grey) — QR format or issuer cannot be authenticated by available methods
 * - MANUAL_REVIEW (grey) — conflicting fields or ambiguous document evidence
 */
function resolveUniversalDecision({
  accepted = true,
  cryptographicProof = false,
  status = '',
  workflowState = '',
  warnings = [],
}) {
  const st = String(status || '').toUpperCase();
  const wf = String(workflowState || '').toUpperCase();

  if (
    !accepted ||
    ['REJECTED', 'DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH', 'EXPIRED'].includes(st) ||
    ['DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH', 'EXPIRED'].includes(wf)
  ) {
    return UNIVERSAL_DECISIONS.INVALID;
  }

  if (st === 'UNSUPPORTED' || wf === 'UNSUPPORTED_QR_FORMAT') {
    return UNIVERSAL_DECISIONS.UNSUPPORTED;
  }

  if (cryptographicProof === true && st === 'VERIFIED' && (!Array.isArray(warnings) || warnings.length === 0)) {
    return UNIVERSAL_DECISIONS.VERIFIED;
  }

  if (
    ['PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW'].includes(st) ||
    ['PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED'].includes(wf) ||
    (Array.isArray(warnings) && warnings.length > 0)
  ) {
    return UNIVERSAL_DECISIONS.MANUAL_REVIEW;
  }

  return UNIVERSAL_DECISIONS.PENDING;
}

module.exports = {
  UNIVERSAL_DECISIONS,
  resolveUniversalDecision,
};
