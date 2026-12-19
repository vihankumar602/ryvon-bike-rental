const { matchIdentityName, normalizeDateIso, isDateExpired } = require('../crypto.utils');
const passportProvider = require('./passport.provider');

/**
 * Orchestrates passport authentication via DigiLocker (Indian passports), authorized verification provider,
 * or PENDING_MANUAL_REVIEW fallback when no automated real-time passport service is available.
 */
async function authenticatePassport({
  user,
  method = 'PROVIDER',
  passportNumber,
  nationality,
  dateOfBirth,
  expiryDate,
  consentGiven,
  consentVersion,
}) {
  if (!consentGiven || !consentVersion) {
    return {
      status: 'REJECTED',
      providerName: method,
      reasonCode: 'CONSENT_DENIED',
      message: 'Explicit user consent is required before initiating passport verification.',
    };
  }

  const outcome =
    method === 'DIGILOCKER'
      ? await passportProvider.verifyViaDigilocker({ userId: user.id })
      : await passportProvider.verifyViaAuthorizedProvider({
          passportNumber,
          nationality,
          dateOfBirth,
          expiryDate,
        });

  // Check expiry even on manual fallback if rider supplied an already-expired passport date
  if (outcome.expiresAt && isDateExpired(outcome.expiresAt)) {
    return {
      ...outcome,
      status: 'EXPIRED',
      reasonCode: 'PASSPORT_EXPIRED',
      message: `Passport expired on ${outcome.expiresAt}. Please upload a valid unexpired passport.`,
    };
  }

  if (outcome.status !== 'VERIFIED') {
    return outcome;
  }

  if (outcome.holderName && user?.name) {
    const nameMatch = matchIdentityName(user.name, outcome.holderName);
    if (!nameMatch.matched) {
      return {
        ...outcome,
        status: 'REJECTED',
        reasonCode: 'NAME_MISMATCH',
        message: 'Passport holder full name does not match your RYVON profile name.',
      };
    }
  }

  const expectedDob = normalizeDateIso(dateOfBirth);
  if (expectedDob && outcome.holderDob && expectedDob !== outcome.holderDob) {
    return {
      ...outcome,
      status: 'REJECTED',
      reasonCode: 'DOB_MISMATCH',
      message: 'Date of birth does not match the Passport verification record.',
    };
  }

  return {
    ...outcome,
    extractedIdentityMasked: {
      maskedRef: outcome.maskedReference || '****',
      nationality: outcome.nationality || nationality || null,
      issuedAt: outcome.issuedAt || null,
      expiresAt: outcome.expiresAt || null,
      nameMatched: true,
    },
  };
}

module.exports = {
  authenticatePassport,
  getPassportConfigStatus: passportProvider.getPassportConfigStatus,
  checkPassportCountryFormat: passportProvider.checkPassportCountryFormat,
};
