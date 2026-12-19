const issuerAdapter = require('../drivingLicense/licenceIssuerAdapter.service');
const numberVerification = require('../drivingLicense/licenceNumberVerification.service');
const { matchIdentityName, normalizeDateIso, isDateExpired } = require('../crypto.utils');

function normalizeVehicleCategories(classes = []) {
  const list = Array.isArray(classes) ? classes : String(classes || '').split(/[\s,;/]+/);
  return [...new Set(list.map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))];
}

/**
 * Cross-checks authorized official issuer record fields against document-extracted (OCR/QR)
 * fields and authenticated RYVON user profile without rejecting harmless formatting variations.
 */
function crossCheckDocumentWithIssuerRecord({
  issuerOutcome,
  docFields = {},
  user = null,
}) {
  if (!issuerOutcome) return null;
  if (issuerOutcome.status !== 'VERIFIED') {
    if (issuerOutcome.status === 'EXPIRED' || (issuerOutcome.expiresAt && isDateExpired(issuerOutcome.expiresAt))) {
      return {
        status: 'EXPIRED',
        reasonCode: 'LICENCE_EXPIRED',
        message: issuerOutcome.message || 'Driving Licence Verified, but Expired',
      };
    }
    return issuerOutcome;
  }

  if (issuerOutcome.expiresAt && isDateExpired(issuerOutcome.expiresAt)) {
    return {
      ...issuerOutcome,
      status: 'EXPIRED',
      reasonCode: 'LICENCE_EXPIRED',
      message: `Driving Licence expired on ${issuerOutcome.expiresAt}.`,
    };
  }

  const docDl = issuerAdapter.normalizeDrivingLicenceNumber(docFields.licenceNumber || '', 'IN');
  const issDl = issuerAdapter.normalizeDrivingLicenceNumber(issuerOutcome.dlNumber || issuerOutcome.licenceNumber || '', 'IN');
  if (docDl && issDl && docDl !== issDl) {
    return {
      ...issuerOutcome,
      status: 'REJECTED',
      reasonCode: 'LICENCE_NUMBER_MISMATCH',
      message: 'Returned Driving Licence number does not match the uploaded document.',
    };
  }

  const docDob = normalizeDateIso(docFields.dob || docFields.holderDob);
  const issDob = normalizeDateIso(issuerOutcome.holderDob);
  if (docDob && issDob && docDob !== issDob) {
    return {
      ...issuerOutcome,
      status: 'REJECTED',
      reasonCode: 'DOB_MISMATCH',
      message: 'Date of birth does not match the official Driving Licence record.',
    };
  }

  if (docFields.holderName && issuerOutcome.holderName && !matchIdentityName(docFields.holderName, issuerOutcome.holderName).matched) {
    return {
      ...issuerOutcome,
      status: 'MANUAL_REVIEW',
      reasonCode: 'OCR_ISSUER_NAME_MISMATCH',
      message: 'Official issuer record matched, but differs from the holder name on the uploaded Driving Licence.',
    };
  }

  if (user?.name && issuerOutcome.holderName && !matchIdentityName(user.name, issuerOutcome.holderName).matched) {
    return {
      ...issuerOutcome,
      status: 'MANUAL_REVIEW',
      reasonCode: 'PROFILE_ISSUER_NAME_MISMATCH',
      message: 'Official issuer holder name differs from your RYVON profile name and requires manual review.',
    };
  }

  const docCats = normalizeVehicleCategories(docFields.vehicleClasses);
  const issCats = normalizeVehicleCategories(issuerOutcome.vehicleClasses);
  if (docCats.length > 0 && issCats.length > 0 && !docCats.some((c) => issCats.includes(c))) {
    return {
      ...issuerOutcome,
      status: 'MANUAL_REVIEW',
      reasonCode: 'VEHICLE_CLASS_MISMATCH',
      message: 'Vehicle authorization classes on document differ from the official issuer record.',
    };
  }

  return {
    ...issuerOutcome,
    status: 'VERIFIED',
    crossCheckPassed: true,
    vehicleClasses: issCats.length > 0 ? issCats : docCats,
  };
}

/**
 * Driving Licence Official Issuer Verification & Field Comparison Service.
 */
async function verifyLicenceWithIssuer({
  user,
  licenceNumber,
  dateOfBirth = null,
  countryCode = 'IN',
  method = 'PROVIDER',
  consentGiven = true,
  expectedHolderName = null,
}) {
  const issuerOutcome = await issuerAdapter.queryOfficialIssuerRecord({
    user,
    countryCode,
    licenceNumber,
    dateOfBirth,
    method,
    consentGiven,
  });

  if (issuerOutcome.status === 'VERIFIED') {
    const expDob = normalizeDateIso(dateOfBirth);
    if (expDob && issuerOutcome.holderDob && expDob !== issuerOutcome.holderDob) {
      return {
        ...issuerOutcome,
        status: 'REJECTED',
        reasonCode: 'DOB_MISMATCH',
        message: 'Date of birth does not match the official Driving Licence record.',
      };
    }
    const compareName = expectedHolderName || user?.name;
    if (compareName && issuerOutcome.holderName && !matchIdentityName(compareName, issuerOutcome.holderName).matched) {
      return {
        ...issuerOutcome,
        status: 'REJECTED',
        reasonCode: 'NAME_MISMATCH',
        message: 'Licence holder name does not match your verified profile.',
      };
    }
  }

  return issuerOutcome;
}

module.exports = {
  verifyLicenceWithIssuer,
  crossCheckDocumentWithIssuerRecord,
  verifyLicenceByNumber: numberVerification.verifyLicenceByNumber,
  validateDrivingLicenceNumberByIssuer: issuerAdapter.validateDrivingLicenceNumberByIssuer,
  getLicenceIssuerAdapter: issuerAdapter.getLicenceIssuerAdapter,
};
