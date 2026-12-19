const { matchIdentityName, normalizeDateIso } = require('../crypto.utils');
const aadhaarProvider = require('./aadhaar.provider');

/**
 * Orchestrates Aadhaar authentication:
 * 1. Enforces explicit rider consent.
 * 2. Invokes the selected authorized provider (OFFLINE_XML, SECURE_QR, AUA, DIGILOCKER).
 * 3. Cross-checks verified identity details against the user's RYVON profile.
 * 4. Masks references so raw 12-digit Aadhaar numbers or OTPs are never stored or returned.
 */
async function authenticateAadhaar({
  user,
  method = 'OFFLINE_XML',
  xmlContent,
  zipBase64,
  shareCode,
  qrPayload,
  vidOrToken,
  consentGiven,
  consentVersion,
  transactionRef,
  expectedDob,
}) {
  if (!consentGiven || !consentVersion) {
    return {
      status: 'REJECTED',
      providerName: method,
      reasonCode: 'CONSENT_DENIED',
      message: 'Explicit informed user consent is mandatory before initiating Aadhaar verification.',
    };
  }

  let outcome;
  if (method === 'DIGILOCKER') {
    outcome = await aadhaarProvider.verifyViaDigilocker({ userId: user.id });
  } else if (method === 'AUA') {
    outcome = await aadhaarProvider.verifyViaAuthorizedAua({
      vidOrToken,
      consentVersion,
      transactionRef,
    });
  } else {
    outcome = await aadhaarProvider.verifyOfflineDocument({
      mode: method === 'SECURE_QR' ? 'SECURE_QR' : (method === 'OFFLINE_XML_ZIP' ? 'OFFLINE_XML_ZIP' : 'OFFLINE_XML'),
      xmlContent,
      zipBase64,
      shareCode,
      qrPayload,
    });
  }

  if (outcome.status !== 'VERIFIED') {
    return outcome;
  }

  // Profile identity matching (skip strict profile name match only in sandbox when user name matches or sandbox generic)
  if (outcome.providerName !== 'sandbox' && outcome.holderName && user?.name) {
    const nameCheck = matchIdentityName(user.name, outcome.holderName);
    if (!nameCheck.matched) {
      return {
        status: 'REJECTED',
        providerName: outcome.providerName,
        providerRef: outcome.providerRef,
        maskedReference: outcome.maskedReference,
        reasonCode: 'NAME_MISMATCH',
        message: 'Name on the authenticated Aadhaar document does not match your RYVON profile name.',
      };
    }
  }

  if (expectedDob && outcome.holderDob) {
    const expectedIso = normalizeDateIso(expectedDob);
    const docIso = normalizeDateIso(outcome.holderDob);
    if (expectedIso && docIso && expectedIso !== docIso) {
      return {
        status: 'REJECTED',
        providerName: outcome.providerName,
        providerRef: outcome.providerRef,
        maskedReference: outcome.maskedReference,
        reasonCode: 'DOB_MISMATCH',
        message: 'Date of birth on the authenticated Aadhaar document does not match the provided date of birth.',
      };
    }
  }

  return {
    ...outcome,
    extractedIdentityMasked: {
      maskedRef: outcome.maskedReference || '****',
      nameMatched: true,
      issuer: outcome.issuer || 'UIDAI',
    },
  };
}

module.exports = {
  authenticateAadhaar,
  getAadhaarConfigStatus: aadhaarProvider.getAadhaarConfigStatus,
};
