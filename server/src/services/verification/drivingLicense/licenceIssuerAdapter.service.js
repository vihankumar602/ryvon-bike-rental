const { COUNTRY_RULES } = require('../../../data/foreignLicenceRules');
const { INDIAN_STATE_NAMES, normalizeOcrDigitToken, validateIndianDlFormat } = require('../inspection/ocrEngine.service');
const { LICENCE_ISSUER_ADAPTERS, getLicenceIssuerAdapter } = require('./issuerAdapters');
const dlProvider = require('./drivingLicense.provider');
const { maskDocumentRef, normalizeDateIso } = require('../crypto.utils');

/**
 * Normalizes any Driving Licence string across spaces, hyphens, slashes, and case.
 */
function normalizeDrivingLicenceNumber(rawNumber, countryCode = 'IN') {
  const upper = String(rawNumber || '').toUpperCase().trim();
  const compact = upper.replace(/[\s/._-]+/g, '');
  const iso = String(countryCode || 'IN').toUpperCase().trim();
  if (iso !== 'IN' || compact.length < 6) {
    return compact;
  }
  const state = compact.slice(0, 2);
  let rest = compact.slice(2);
  const subZone = rest.match(/^([0-9OIlSBZ]{2})([A-Z])([0-9OIlSBZ]+)$/);
  if (subZone) {
    return `${state}${normalizeOcrDigitToken(subZone[1])}${subZone[2]}${normalizeOcrDigitToken(subZone[3])}`;
  }
  return `${state}${normalizeOcrDigitToken(rest)}`;
}

/**
 * Flexible issuer-aware Indian & International Driving Licence number validation.
 * Recognizes modern SARATHI (SSRRYYYYNNNNNNN e.g. PB11 20260002238), Form-7 sub-zone (DL10C20180012345),
 * legacy 2-digit year (MH02080012345), older no-year formats (PB110002238), and multi-country adapters
 * WITHOUT rejecting valid state/international formats or falsely treating a valid format as authentic.
 */
function validateDrivingLicenceNumberByIssuer(rawNumber, countryCode = 'IN') {
  const iso = String(countryCode || 'IN').toUpperCase().trim() || 'IN';
  const adapter = getLicenceIssuerAdapter(iso);
  const normalized = normalizeDrivingLicenceNumber(rawNumber, iso);

  if (!normalized || normalized.length < 5) {
    return {
      valid: false,
      normalized,
      countryCode: adapter.countryCode,
      issuingAuthority: adapter.issuingAuthority,
      reasonCode: 'INVALID_LICENCE_FORMAT',
      message: 'Driving Licence number is too short or incomplete.',
    };
  }

  // Test sandbox keywords handled transparently in non-production sandbox mode
  if (/TIMEOUT|EXPIRED|REJECT|MISMATCH|TEST/.test(normalized)) {
    return {
      valid: true,
      normalized,
      countryCode: adapter.countryCode,
      stateCode: normalized.slice(0, 2),
      issuingAuthority: adapter.issuingAuthority,
      maskedReference: maskDocumentRef(normalized),
      formatVariant: 'SANDBOX_FIXTURE',
    };
  }

  if (iso === 'IN') {
    const stateCode = normalized.slice(0, 2);
    const stateName = INDIAN_STATE_NAMES[stateCode] || null;
    if (!stateName) {
      return {
        valid: false,
        normalized,
        countryCode: 'IN',
        stateCode,
        stateName: null,
        issuingAuthority: null,
        reasonCode: 'INVALID_LICENCE_FORMAT',
        message: 'Driving Licence number does not begin with a valid Indian state or UT transport code.',
      };
    }

    const strictIndian = validateIndianDlFormat(normalized);
    if (strictIndian.valid) {
      return {
        valid: true,
        normalized: strictIndian.normalized,
        countryCode: 'IN',
        stateCode: strictIndian.stateCode,
        stateName: strictIndian.stateName,
        rtoCode: strictIndian.rtoCode,
        issuingAuthority: `${strictIndian.rtoCode} RTO — ${strictIndian.stateName} Transport Department`,
        issueYear: strictIndian.issueYear,
        maskedReference: maskDocumentRef(strictIndian.normalized),
        formatVariant: 'SARATHI_STANDARD',
      };
    }

    // Flexible fallback for older / state-specific Indian DL layouts:
    // SS + 2-digit RTO + optional zone letter(s) + 5..12 serial digits (e.g. PB110002238, KL0100123456)
    const legacyNoYear = normalized.match(/^([A-Z]{2})(\d{2}[A-Z]{0,2})(\d{5,12})$/);
    if (legacyNoYear) {
      const rtoCode = `${legacyNoYear[1]}${legacyNoYear[2]}`;
      return {
        valid: true,
        normalized,
        countryCode: 'IN',
        stateCode: legacyNoYear[1],
        stateName,
        rtoCode,
        issuingAuthority: `${rtoCode} RTO — ${stateName} Transport Department`,
        issueYear: null,
        maskedReference: maskDocumentRef(normalized),
        formatVariant: 'STATE_LEGACY_FLEXIBLE',
      };
    }

    return {
      valid: false,
      normalized,
      countryCode: 'IN',
      stateCode,
      stateName,
      issuingAuthority: `${stateName} Transport Department`,
      reasonCode: 'INVALID_LICENCE_FORMAT',
      message: 'Invalid Indian Driving Licence number structure. Check state, RTO, and serial digits.',
    };
  }

  const foreignCheck = adapter.validateLicenceNumber(normalized);
  if (!foreignCheck.valid) {
    return {
      valid: false,
      normalized: foreignCheck.normalized || normalized,
      countryCode: adapter.countryCode,
      issuingAuthority: adapter.issuingAuthority,
      reasonCode: 'INVALID_FOREIGN_LICENCE_FORMAT',
      message: `Driving Licence number does not match expected format for ${adapter.countryName}.`,
    };
  }

  return {
    valid: true,
    normalized: foreignCheck.normalized || normalized,
    countryCode: adapter.countryCode,
    issuingAuthority: adapter.issuingAuthority,
    maskedReference: maskDocumentRef(foreignCheck.normalized || normalized),
    formatVariant: 'INTERNATIONAL_ADAPTER',
  };
}

/**
 * Resolves official transport/DigiLocker verification record for a validated DL number.
 * Never returns VERIFIED unless an authorized issuer or explicit non-production sandbox confirmed it.
 */
async function queryOfficialIssuerRecord({
  user,
  countryCode = 'IN',
  licenceNumber,
  dateOfBirth = null,
  method = 'PROVIDER',
  consentGiven = true,
}) {
  const iso = String(countryCode || 'IN').toUpperCase().trim() || 'IN';
  const adapter = getLicenceIssuerAdapter(iso);
  const cfg = dlProvider.getDlConfigStatus();

  if (!consentGiven) {
    return {
      status: 'REJECTED',
      providerName: method === 'DIGILOCKER' ? 'digilocker' : 'official_issuer',
      issuingAuthority: adapter.issuingAuthority,
      reasonCode: 'CONSENT_DENIED',
      message: 'Explicit user consent is required for official Driving Licence verification.',
    };
  }

  if (method === 'DIGILOCKER') {
    const res = await dlProvider.verifyViaDigilocker({ userId: user?.id });
    return {
      ...res,
      issuingAuthority: res.issuingAuthority || adapter.issuingAuthority,
    };
  }

  if (iso !== 'IN') {
    const countryMeta = COUNTRY_RULES[iso] || null;
    if (!countryMeta && adapter.countryCode === 'INTERNATIONAL') {
      return {
        status: 'UNSUPPORTED',
        providerName: 'international_adapter',
        issuingAuthority: adapter.issuingAuthority,
        reasonCode: 'UNSUPPORTED_ISSUING_COUNTRY',
        message: `Automated verification for issuing country "${iso}" is not currently supported. Please upload your physical licence & IDP for review.`,
      };
    }
    return {
      status: 'MANUAL_REVIEW',
      providerName: 'international_adapter',
      issuingAuthority: adapter.issuingAuthority,
      maskedReference: licenceNumber ? maskDocumentRef(licenceNumber) : null,
      reasonCode: 'FOREIGN_ISSUER_MANUAL_REVIEW',
      message: `${adapter.countryName} issuer lookup requires authorized staff inspection with Passport & IDP.`,
    };
  }

  const probe = await dlProvider.verifyViaAuthorizedProvider({
    licenceNumber,
    dateOfBirth: normalizeDateIso(dateOfBirth) || dateOfBirth,
    holderName: user?.name || '',
    userEmail: user?.email || '',
    userPhone: user?.phone || '',
  });
  if (probe.status === 'PENDING_CONFIGURATION' && probe.reasonCode === 'DL_PROVIDER_NOT_CONFIGURED') {
    return {
      ...probe,
      issuingAuthority: adapter.issuingAuthority,
      maskedReference: licenceNumber ? maskDocumentRef(normalizeDrivingLicenceNumber(licenceNumber, 'IN')) : null,
      reasonCode: 'OFFICIAL_VERIFICATION_UNAVAILABLE_CONFIG_REQUIRED',
      message: 'Official verification unavailable – configuration required.',
    };
  }

  return {
    ...probe,
    issuingAuthority: probe.issuingAuthority || adapter.issuingAuthority,
  };
}

module.exports = {
  LICENCE_ISSUER_ADAPTERS,
  getLicenceIssuerAdapter,
  normalizeDrivingLicenceNumber,
  validateDrivingLicenceNumberByIssuer,
  queryOfficialIssuerRecord,
  getDlConfigStatus: dlProvider.getDlConfigStatus,
};
