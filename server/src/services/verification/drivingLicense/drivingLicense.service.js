const { matchIdentityName, normalizeDateIso, isDateExpired } = require('../crypto.utils');
const dlProvider = require('./drivingLicense.provider');
const { verifyUniversalQr } = require('../inspection/universalQrVerification.service');

/**
 * Verifies an Indian Driving Licence through DigiLocker or configured authorized transport provider.
 * Validates expiry, motorcycle vehicle class (MCWG/MCWOG/MC/2W), and identity match against user profile.
 */
async function authenticateDrivingLicence({
  user,
  method = 'PROVIDER',
  licenceNumber,
  dateOfBirth,
  qrPayload,
  consentGiven,
  consentVersion,
}) {
  if (!consentGiven || !consentVersion) {
    return {
      status: 'REJECTED',
      providerName: method,
      reasonCode: 'CONSENT_DENIED',
      message: 'Explicit user consent is required before verifying Driving Licence records.',
    };
  }

  let outcome;
  if (method === 'DIGILOCKER') {
    outcome = await dlProvider.verifyViaDigilocker({ userId: user.id });
  } else if (method === 'QR') {
    const rawQr = String(qrPayload || '').trim();
    const dotParts = rawQr.split('.');
    // Use fast direct 2-part verifier for detached payload.sig tokens, and universal QR engine for 3-part JWS/VC/URL/XML QRs
    if (dotParts.length === 2 && dotParts[0] && dotParts[1] && !rawQr.includes('{')) {
      outcome = dlProvider.verifySignedDlQrPayload({ qrPayload: rawQr });
    } else {
      const qrRes = await verifyUniversalQr({
        user,
        qrPayload: rawQr,
        documentSlot: 'DRIVING_LICENCE_FRONT',
        dateOfBirth,
        consentGiven,
      });
      outcome = {
        status: qrRes.universalDecision === 'VERIFIED' ? 'VERIFIED' : (qrRes.status || 'REJECTED'),
        providerName: qrRes.providerName || 'qr_inspector',
        providerRef: qrRes.providerRef || null,
        holderName: qrRes.holderName || '',
        holderDob: qrRes.holderDob || null,
        maskedReference: qrRes.maskedReference || '****',
        issuingAuthority: qrRes.issuerAuthority || null,
        vehicleClasses: qrRes.vehicleClasses || ['MCWG'],
        expiresAt: qrRes.expiresAt || null,
        reasonCode: qrRes.reasonCode,
        message: qrRes.message,
      };
    }
  } else {
    outcome = await dlProvider.verifyViaAuthorizedProvider({
      licenceNumber,
      dateOfBirth,
      holderName: user?.name || '',
      userEmail: user?.email || '',
      userPhone: user?.phone || '',
    });
  }

  if (outcome.status !== 'VERIFIED') {
    return outcome;
  }

  if (outcome.expiresAt && isDateExpired(outcome.expiresAt)) {
    return {
      ...outcome,
      status: 'EXPIRED',
      reasonCode: 'LICENCE_EXPIRED',
      message: `Driving Licence expired on ${outcome.expiresAt}.`,
    };
  }

  const classes = Array.isArray(outcome.vehicleClasses) ? outcome.vehicleClasses : [];
  const hasMotoClass = classes.some((c) => /MCWG|MCWOG|MC|2W|MOTORCYCLE/i.test(String(c)));
  if (!hasMotoClass) {
    return {
      ...outcome,
      status: 'REJECTED',
      reasonCode: 'MOTORCYCLE_CLASS_MISSING',
      message: 'Driving Licence does not include an authorized two-wheeler/motorcycle class (MCWG/MCWOG).',
    };
  }

  if (outcome.holderName && user?.name) {
    const nameMatch = matchIdentityName(user.name, outcome.holderName);
    if (!nameMatch.matched) {
      return {
        ...outcome,
        status: 'REJECTED',
        reasonCode: 'NAME_MISMATCH',
        message: 'Licence holder name does not match your RYVON profile name.',
      };
    }
  }

  const expectedDob = normalizeDateIso(dateOfBirth);
  if (expectedDob && outcome.holderDob && expectedDob !== outcome.holderDob) {
    return {
      ...outcome,
      status: 'REJECTED',
      reasonCode: 'DOB_MISMATCH',
      message: 'Date of birth does not match the Driving Licence record.',
    };
  }

  return {
    ...outcome,
    licenceClass: classes.join(', '),
    extractedIdentityMasked: {
      maskedRef: outcome.maskedReference || '****',
      issuingAuthority: outcome.issuingAuthority || null,
      vehicleClasses: classes,
      expiresAt: outcome.expiresAt || null,
      nameMatched: true,
    },
  };
}

module.exports = {
  authenticateDrivingLicence,
  getDlConfigStatus: dlProvider.getDlConfigStatus,
};
