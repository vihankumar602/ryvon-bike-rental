const crypto = require('crypto');
const { matchIdentityName, normalizeDateIso, isDateExpired, maskDocumentRef } = require('../crypto.utils');
const {
  normalizeDrivingLicenceNumber,
  validateDrivingLicenceNumberByIssuer,
  queryOfficialIssuerRecord,
} = require('./licenceIssuerAdapter.service');

// Lightweight in-memory duplicate-submission guard (stores hashed DL ref + userId for duplicate/replay protection)
const RECENT_NUMBER_VERIFICATIONS = new Map();

function makeFingerprint(normalizedDl) {
  return crypto.createHash('sha256').update(String(normalizedDl || '')).digest('hex');
}

function checkDuplicateNumberAttempt(normalizedDl, userId) {
  if (!normalizedDl || !userId) return { duplicate: false, crossUser: false };
  const fp = makeFingerprint(normalizedDl);
  const existing = RECENT_NUMBER_VERIFICATIONS.get(fp);
  if (!existing) return { duplicate: false, crossUser: false };
  if (existing.userId !== userId && existing.status === 'VERIFIED') {
    return { duplicate: true, crossUser: true, recordedAt: existing.at };
  }
  return { duplicate: true, crossUser: false, status: existing.status, recordedAt: existing.at };
}

function recordNumberAttempt(normalizedDl, userId, status) {
  if (!normalizedDl || !userId) return;
  if (RECENT_NUMBER_VERIFICATIONS.size > 5000) {
    const oldest = RECENT_NUMBER_VERIFICATIONS.keys().next().value;
    if (oldest) RECENT_NUMBER_VERIFICATIONS.delete(oldest);
  }
  RECENT_NUMBER_VERIFICATIONS.set(makeFingerprint(normalizedDl), {
    userId,
    status,
    at: new Date().toISOString(),
  });
}

/**
 * METHOD 1: Driving Licence Number-Only Verification Service.
 * - Accepts Indian & international DL number + optional Date of Birth.
 * - Normalizes spaces/hyphens/casing (e.g. "pb11 2026-0002238" -> "PB1120260002238").
 * - Never grants VERIFIED from format regex alone.
 * - Connects to authorized Parivahan/Sarathi/approved provider and compares details.
 */
async function verifyLicenceByNumber({
  user,
  licenceNumber,
  dateOfBirth = null,
  countryCode = 'IN',
  consentGiven = true,
  allowDuplicateRepeat = true,
}) {
  if (!consentGiven) {
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: 'CONSENT_DENIED',
      reasonCode: 'CONSENT_DENIED',
      message: 'Explicit user consent is required to verify your Driving Licence number.',
      issuingAuthority: null,
      maskedReference: null,
      cryptographicProof: false,
    };
  }

  const normalized = normalizeDrivingLicenceNumber(licenceNumber, countryCode);
  const formatResult = validateDrivingLicenceNumberByIssuer(licenceNumber, countryCode);

  if (!formatResult.valid) {
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: 'VALIDATION_FAILED',
      reasonCode: formatResult.reasonCode || 'INVALID_LICENCE_FORMAT',
      message: formatResult.message,
      countryCode: formatResult.countryCode,
      issuingAuthority: formatResult.issuingAuthority || null,
      maskedReference: normalized ? maskDocumentRef(normalized) : null,
      cryptographicProof: false,
      offerAlternativeMethods: ['PHOTO_PDF', 'QR'],
    };
  }

  const dobNorm = dateOfBirth ? normalizeDateIso(dateOfBirth) : null;
  if (dateOfBirth && !dobNorm) {
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: 'VALIDATION_FAILED',
      reasonCode: 'INVALID_DATE_OF_BIRTH',
      message: 'Date of Birth must be a valid calendar date (YYYY-MM-DD).',
      countryCode: formatResult.countryCode,
      issuingAuthority: formatResult.issuingAuthority,
      maskedReference: formatResult.maskedReference,
      cryptographicProof: false,
    };
  }

  const dup = checkDuplicateNumberAttempt(formatResult.normalized, user?.id);
  if (dup.crossUser) {
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: 'DUPLICATE_REJECTED',
      reasonCode: 'DUPLICATE_LICENCE_ANOTHER_ACCOUNT',
      message: 'This Driving Licence number is already verified on another RYVON account.',
      countryCode: formatResult.countryCode,
      issuingAuthority: formatResult.issuingAuthority,
      maskedReference: formatResult.maskedReference,
      cryptographicProof: false,
    };
  }
  if (dup.duplicate && !allowDuplicateRepeat) {
    return {
      method: 'NUMBER',
      status: dup.status === 'VERIFIED' ? 'VERIFIED' : 'PENDING_VERIFICATION',
      processingStatus: 'DUPLICATE_ATTEMPT_BLOCKED',
      reasonCode: 'DUPLICATE_VERIFICATION_ATTEMPT',
      message: 'A recent verification attempt with this exact Driving Licence number was already processed.',
      countryCode: formatResult.countryCode,
      issuingAuthority: formatResult.issuingAuthority,
      maskedReference: formatResult.maskedReference,
      cryptographicProof: dup.status === 'VERIFIED',
      duplicateDetected: true,
    };
  }

  const issuerOutcome = await queryOfficialIssuerRecord({
    user,
    countryCode: formatResult.countryCode,
    licenceNumber: formatResult.normalized,
    dateOfBirth: dobNorm,
    method: 'PROVIDER',
    consentGiven,
  });

  if (issuerOutcome.status === 'PENDING_CONFIGURATION') {
    recordNumberAttempt(formatResult.normalized, user?.id, 'PENDING_VERIFICATION');
    return {
      method: 'NUMBER',
      status: 'PENDING_VERIFICATION',
      processingStatus: issuerOutcome.reasonCode || 'OFFICIAL_VERIFICATION_UNAVAILABLE_CONFIG_REQUIRED',
      providerName: issuerOutcome.providerName || 'unconfigured',
      reasonCode: issuerOutcome.reasonCode || 'OFFICIAL_VERIFICATION_UNAVAILABLE_CONFIG_REQUIRED',
      message: 'Official verification unavailable – configuration required.',
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: formatResult.maskedReference,
      formatValidNotProof: true,
      cryptographicProof: false,
      offerAlternativeMethods: ['QR', 'PHOTO_PDF'],
    };
  }

  if (issuerOutcome.status === 'TEMPORARILY_UNAVAILABLE' || issuerOutcome.status === 'PROVIDER_UNAVAILABLE') {
    return {
      method: 'NUMBER',
      status: 'PENDING_VERIFICATION',
      processingStatus: issuerOutcome.reasonCode || 'PROVIDER_UNAVAILABLE',
      providerName: issuerOutcome.providerName || 'provider',
      reasonCode: issuerOutcome.reasonCode || 'PROVIDER_TIMEOUT',
      message: issuerOutcome.message || 'Official transport record verification is temporarily unavailable. Please try again later.',
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: formatResult.maskedReference,
      cryptographicProof: false,
    };
  }

  if (issuerOutcome.status === 'MANUAL_REVIEW' || issuerOutcome.status === 'UNSUPPORTED') {
    return {
      method: 'NUMBER',
      status: issuerOutcome.status,
      processingStatus: issuerOutcome.reasonCode,
      providerName: issuerOutcome.providerName,
      reasonCode: issuerOutcome.reasonCode,
      message: issuerOutcome.message,
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: formatResult.maskedReference,
      cryptographicProof: false,
    };
  }

  if (issuerOutcome.status === 'EXPIRED' || (issuerOutcome.expiresAt && isDateExpired(issuerOutcome.expiresAt))) {
    recordNumberAttempt(formatResult.normalized, user?.id, 'EXPIRED');
    return {
      method: 'NUMBER',
      status: 'EXPIRED',
      processingStatus: 'EXPIRED',
      providerName: issuerOutcome.providerName,
      providerRef: issuerOutcome.providerRef || null,
      reasonCode: 'LICENCE_EXPIRED',
      message: issuerOutcome.expiresAt
        ? `Driving Licence expired on ${issuerOutcome.expiresAt}.`
        : issuerOutcome.message || 'This Driving Licence has expired.',
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: issuerOutcome.maskedReference || formatResult.maskedReference,
      expiresAt: issuerOutcome.expiresAt || null,
      cryptographicProof: false,
    };
  }

  if (issuerOutcome.status !== 'VERIFIED') {
    recordNumberAttempt(formatResult.normalized, user?.id, 'REJECTED');
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: issuerOutcome.reasonCode || 'ISSUER_REJECTED',
      providerName: issuerOutcome.providerName,
      providerRef: issuerOutcome.providerRef || null,
      reasonCode: issuerOutcome.reasonCode || 'LICENCE_NOT_FOUND',
      message: issuerOutcome.message || 'Driving Licence record could not be verified by transport authority.',
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: issuerOutcome.maskedReference || formatResult.maskedReference,
      cryptographicProof: false,
    };
  }

  // Compare official DOB and Name against provided DOB & user profile
  if (dobNorm && issuerOutcome.holderDob && dobNorm !== issuerOutcome.holderDob) {
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: 'DOB_MISMATCH',
      providerName: issuerOutcome.providerName,
      providerRef: issuerOutcome.providerRef || null,
      reasonCode: 'DOB_MISMATCH',
      message: 'Entered Date of Birth does not match official transport authority records.',
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: issuerOutcome.maskedReference || formatResult.maskedReference,
      cryptographicProof: false,
    };
  }

  if (issuerOutcome.holderName && user?.name) {
    const match = matchIdentityName(user.name, issuerOutcome.holderName);
    if (!match.matched) {
      return {
        method: 'NUMBER',
        status: 'REJECTED',
        processingStatus: 'NAME_MISMATCH',
        providerName: issuerOutcome.providerName,
        providerRef: issuerOutcome.providerRef || null,
        reasonCode: 'NAME_MISMATCH',
        message: 'Licence holder name does not match your RYVON account name.',
        countryCode: formatResult.countryCode,
        issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
        maskedReference: issuerOutcome.maskedReference || formatResult.maskedReference,
        cryptographicProof: false,
      };
    }
  }

  const classes = Array.isArray(issuerOutcome.vehicleClasses) ? issuerOutcome.vehicleClasses : [];
  if (classes.length > 0 && !classes.some((c) => /MCWG|MCWOG|MC|2W|MOTORCYCLE|CAT\s*A/i.test(String(c)))) {
    return {
      method: 'NUMBER',
      status: 'REJECTED',
      processingStatus: 'MOTORCYCLE_CLASS_MISSING',
      providerName: issuerOutcome.providerName,
      providerRef: issuerOutcome.providerRef || null,
      reasonCode: 'MOTORCYCLE_CLASS_MISSING',
      message: 'Driving Licence does not contain an authorized two-wheeler/motorcycle vehicle class (MCWG/MCWOG).',
      countryCode: formatResult.countryCode,
      issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
      maskedReference: issuerOutcome.maskedReference || formatResult.maskedReference,
      cryptographicProof: false,
    };
  }

  recordNumberAttempt(formatResult.normalized, user?.id, 'VERIFIED');

  return {
    method: 'NUMBER',
    status: 'VERIFIED',
    processingStatus: 'ISSUER_AUTHENTICATED',
    providerName: issuerOutcome.providerName,
    providerRef: issuerOutcome.providerRef || null,
    reasonCode: issuerOutcome.reasonCode || 'DL_PROVIDER_VERIFIED',
    message: issuerOutcome.message || 'Driving Licence authenticated via official transport authority records.',
    countryCode: formatResult.countryCode,
    issuingAuthority: issuerOutcome.issuingAuthority || formatResult.issuingAuthority,
    maskedReference: issuerOutcome.maskedReference || formatResult.maskedReference,
    holderName: issuerOutcome.holderName || null,
    holderDob: issuerOutcome.holderDob || dobNorm || null,
    vehicleClasses: classes,
    licenceClass: classes.join(', ') || null,
    validFrom: issuerOutcome.validFrom || null,
    expiresAt: issuerOutcome.expiresAt || null,
    cryptographicProof: true,
  };
}

module.exports = {
  verifyLicenceByNumber,
  RECENT_NUMBER_VERIFICATIONS,
};
