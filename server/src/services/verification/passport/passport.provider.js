const config = require('../../../config');
const logger = require('../../../utils/logger');
const { COUNTRY_RULES } = require('../../../data/foreignLicenceRules');
const { maskDocumentRef, normalizeDateIso, isDateExpired } = require('../crypto.utils');
const digilockerService = require('../digilocker/digilocker.service');

const SUPPORTED_PASSPORT_COUNTRIES = new Set(['IN', ...Object.keys(COUNTRY_RULES)]);

function isPassportSandboxAllowed() {
  return !config.isProd && (config.sandboxMode || config.env === 'test') && config.passportProvider === 'sandbox';
}

function getPassportConfigStatus() {
  const providerReady = Boolean(
    config.passportProvider &&
      config.passportProvider !== 'unconfigured' &&
      config.passportProvider !== 'sandbox' &&
      config.passportApiKey &&
      config.passportBaseUrl
  );
  const digilockerReady = Boolean(config.digilockerClientId && config.digilockerClientSecret && config.digilockerRedirectUri);
  return {
    provider: config.passportProvider || 'unconfigured',
    providerReady,
    digilockerReady,
    supportedCountries: [...SUPPORTED_PASSPORT_COUNTRIES],
    configured: providerReady || digilockerReady || isPassportSandboxAllowed(),
  };
}

const ISO3_TO_ISO2_PASSPORT = {
  IND: 'IN', USA: 'US', GBR: 'GB', DEU: 'DE', D: 'DE', FRA: 'FR', JPN: 'JP',
  AUS: 'AU', CAN: 'CA', SGP: 'SG', ARE: 'AE', NZL: 'NZ', ITA: 'IT', ESP: 'ES',
  NLD: 'NL', CHE: 'CH', SWE: 'SE', NOR: 'NO', DNK: 'DK', IRL: 'IE', KOR: 'KR',
  BRA: 'BR', ZAF: 'ZA', THA: 'TH', MYS: 'MY', IDN: 'ID', PHL: 'PH', VNM: 'VN',
  MEX: 'MX', POL: 'PL', PRT: 'PT', AUT: 'AT', BEL: 'BE', ISR: 'IL', SAU: 'SA',
  QAT: 'QA', OMN: 'OM', KWT: 'KW', BHR: 'BH', LKA: 'LK', NPL: 'NP', BTN: 'BT',
};

function normalizePassportCountryCode(countryCode) {
  const raw = String(countryCode || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (!raw) return '';
  if (ISO3_TO_ISO2_PASSPORT[raw]) return ISO3_TO_ISO2_PASSPORT[raw];
  return raw;
}

/**
 * Checks structural format across India and international issuing countries (NEVER used as proof of authenticity).
 */
function checkPassportCountryFormat(countryCode, passportNumber) {
  const code = normalizePassportCountryCode(countryCode);
  const num = String(passportNumber || '').trim().toUpperCase();
  if (!code || code.length < 2 || code.length > 3) {
    return { supported: false, formatOk: false, reasonCode: 'INVALID_COUNTRY_CODE' };
  }
  if (code === 'IN') {
    return { supported: true, formatOk: /^[A-Z][0-9]{7}$/.test(num), reasonCode: 'IN_PASSPORT_FORMAT' };
  }
  if (SUPPORTED_PASSPORT_COUNTRIES.has(code)) {
    return { supported: true, formatOk: /^[A-Z0-9]{5,15}$/.test(num), reasonCode: 'INTL_PASSPORT_FORMAT' };
  }
  // Global fallback for all other ICAO issuing countries
  return { supported: false, formatOk: /^[A-Z0-9]{5,15}$/.test(num), reasonCode: 'INTL_PASSPORT_MANUAL_COUNTRY' };
}

async function verifyViaDigilocker({ userId }) {
  const listed = await digilockerService.listIssuedDocuments(userId);
  if (!listed.ok) {
    return {
      status: listed.status,
      providerName: 'digilocker',
      reasonCode: listed.reasonCode,
      message: listed.message,
    };
  }

  const passportDoc = listed.items.find(
    (it) =>
      /PASSP|PASSPORT/i.test(String(it.doctype || it.name || '')) ||
      /mea/i.test(String(it.issuerid || it.uri || ''))
  );
  if (!passportDoc || !passportDoc.uri) {
    return {
      status: 'REJECTED',
      providerName: 'digilocker',
      reasonCode: 'DOCUMENT_NOT_FOUND',
      message: 'No issued Passport record was found in your connected DigiLocker account.',
    };
  }

  const pulled = await digilockerService.pullIssuedDocumentXml({ userId, uri: passportDoc.uri });
  if (!pulled.ok) {
    return {
      status: pulled.status,
      providerName: 'digilocker',
      reasonCode: pulled.reasonCode,
      message: pulled.message,
    };
  }

  const xml = pulled.xmlText;
  const nameMatch = xml.match(/<(?:Holder|Person|PassportHolder)[^>]*name=["']([^"']*)["']/i) || xml.match(/<Name>([^<]*)<\/Name>/i);
  const dobMatch = xml.match(/dob=["']([^"']*)["']/i) || xml.match(/<DOB>([^<]*)<\/DOB>/i);
  const passNoMatch = xml.match(/(?:passportNo|number)=["']([^"']*)["']/i);
  const expMatch = xml.match(/(?:expiryDate|validTo)=["']([^"']*)["']/i);
  const issMatch = xml.match(/(?:issueDate|validFrom)=["']([^"']*)["']/i);

  return {
    status: 'VERIFIED',
    providerName: 'digilocker',
    providerRef: pulled.providerRef,
    holderName: nameMatch ? nameMatch[1].trim() : '',
    holderDob: dobMatch ? normalizeDateIso(dobMatch[1]) : null,
    nationality: 'IN',
    maskedReference: passNoMatch ? maskDocumentRef(passNoMatch[1]) : '****',
    issuedAt: issMatch ? normalizeDateIso(issMatch[1]) : null,
    expiresAt: expMatch ? normalizeDateIso(expMatch[1]) : null,
    authentic: true,
    reasonCode: 'DIGILOCKER_PASSPORT_VERIFIED',
    message: 'Indian Passport verified via DigiLocker Ministry of External Affairs record.',
  };
}

async function verifyViaAuthorizedProvider({ passportNumber, nationality, dateOfBirth, expiryDate }) {
  const code = String(nationality || '').trim().toUpperCase();
  const cleanNum = String(passportNumber || '').trim().toUpperCase();
  const format = checkPassportCountryFormat(code, cleanNum);

  if (cleanNum && !format.formatOk) {
    return {
      status: 'REJECTED',
      providerName: config.passportProvider || 'unconfigured',
      reasonCode: 'INVALID_PASSPORT_FORMAT',
      message: 'Passport number format is invalid for the selected issuing country.',
    };
  }

  if (isPassportSandboxAllowed()) {
    if (!format.supported) {
      return {
        status: 'PENDING_MANUAL_REVIEW',
        providerName: 'sandbox',
        maskedReference: maskDocumentRef(cleanNum),
        nationality: code,
        reasonCode: 'UNSUPPORTED_PASSPORT_COUNTRY',
        message: `Country "${code}" is not supported for automated passport checks; queued for manual review.`,
      };
    }
    if (cleanNum.includes('TIMEOUT')) {
      return { status: 'TEMPORARILY_UNAVAILABLE', providerName: 'sandbox', reasonCode: 'PROVIDER_TIMEOUT', message: 'Simulated passport provider timeout.' };
    }
    if (cleanNum.includes('EXPIRED')) {
      return {
        status: 'EXPIRED',
        providerName: 'sandbox',
        providerRef: `sbx-pp-${Date.now()}`,
        maskedReference: maskDocumentRef(cleanNum),
        nationality: code,
        expiresAt: '2020-01-01',
        reasonCode: 'PASSPORT_EXPIRED',
        message: 'Sandbox test case: passport is expired.',
      };
    }
    if (cleanNum.includes('REJECT')) {
      return {
        status: 'REJECTED',
        providerName: 'sandbox',
        providerRef: `sbx-pp-${Date.now()}`,
        reasonCode: 'PASSPORT_INVALID',
        message: 'Sandbox test case: passport failed verification.',
      };
    }
    if (cleanNum.includes('MANUAL')) {
      return {
        status: 'PENDING_MANUAL_REVIEW',
        providerName: 'sandbox',
        providerRef: `sbx-pp-${Date.now()}`,
        maskedReference: maskDocumentRef(cleanNum),
        nationality: code,
        reasonCode: 'MANUAL_REVIEW_REQUIRED',
        message: 'Sandbox test case: manual verification required.',
      };
    }
    return {
      status: 'VERIFIED',
      providerName: 'sandbox',
      providerRef: `sbx-pp-${Date.now()}`,
      holderName: '',
      holderDob: normalizeDateIso(dateOfBirth),
      nationality: code,
      maskedReference: maskDocumentRef(cleanNum),
      issuedAt: '2022-01-01',
      expiresAt: normalizeDateIso(expiryDate) || '2032-01-01',
      authentic: true,
      reasonCode: 'SANDBOX_VERIFIED',
      message: 'Verified in local sandbox mode only (not a real government passport check).',
    };
  }

  // Per strict security rules: if no authorized real-time passport verification provider is configured,
  // NEVER mark VERIFIED based on format check; mark PENDING_MANUAL_REVIEW.
  if (
    !config.passportProvider ||
    config.passportProvider === 'unconfigured' ||
    config.passportProvider === 'sandbox' ||
    !config.passportApiKey ||
    !config.passportBaseUrl
  ) {
    return {
      status: 'PENDING_MANUAL_REVIEW',
      providerName: 'manual_passport_review',
      maskedReference: cleanNum ? maskDocumentRef(cleanNum) : 'VAULT_PASSPORT',
      nationality: code || 'INTL',
      expiresAt: normalizeDateIso(expiryDate),
      reasonCode: format.supported ? 'NO_REALTIME_PASSPORT_PROVIDER' : 'UNSUPPORTED_PASSPORT_COUNTRY',
      message: format.supported
        ? 'No automated real-time passport verification provider is configured. Queued for mandatory staff verification and in-person passport check at pickup.'
        : `Passport country "${code || 'UNKNOWN'}" requires manual staff verification and original passport inspection at pickup.`,
    };
  }

  if (!format.supported) {
    return {
      status: 'PENDING_MANUAL_REVIEW',
      providerName: config.passportProvider,
      maskedReference: maskDocumentRef(cleanNum),
      nationality: code,
      reasonCode: 'UNSUPPORTED_PASSPORT_COUNTRY',
      message: `Country "${code}" is outside automated passport verification coverage; queued for manual staff review.`,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${config.passportBaseUrl.replace(/\/+$/, '')}/passport/verify`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.passportApiKey,
      },
      body: JSON.stringify({
        passportNumber: cleanNum,
        nationality: code,
        dob: normalizeDateIso(dateOfBirth) || dateOfBirth,
      }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.status === 401 || res.status === 403) {
      return {
        status: 'PENDING_CONFIGURATION',
        providerName: config.passportProvider,
        reasonCode: 'INVALID_PROVIDER_CREDENTIALS',
        message: 'Passport verification provider credentials were rejected.',
      };
    }
    if (res.status === 429 || res.status >= 500) {
      return {
        status: 'TEMPORARILY_UNAVAILABLE',
        providerName: config.passportProvider,
        reasonCode: `PROVIDER_HTTP_${res.status}`,
        message: 'Passport verification provider is temporarily unavailable.',
      };
    }
    if (res.status === 404) {
      return {
        status: 'REJECTED',
        providerName: config.passportProvider,
        reasonCode: 'PASSPORT_NOT_FOUND',
        message: 'Passport record could not be located with the issuing verification provider.',
      };
    }
    if (!res.ok) {
      logger.warn('passport.provider_error', { provider: config.passportProvider, status: res.status });
      return {
        status: 'TEMPORARILY_UNAVAILABLE',
        providerName: config.passportProvider,
        reasonCode: `PROVIDER_HTTP_${res.status}`,
        message: 'Passport verification provider returned an error.',
      };
    }

    const exp = normalizeDateIso(data.expiryDate || expiryDate);
    if (exp && isDateExpired(exp)) {
      return {
        status: 'EXPIRED',
        providerName: config.passportProvider,
        providerRef: data.referenceId || null,
        maskedReference: maskDocumentRef(cleanNum),
        nationality: code,
        expiresAt: exp,
        reasonCode: 'PASSPORT_EXPIRED',
        message: 'This passport has expired.',
      };
    }

    if (!data.valid) {
      return {
        status: 'REJECTED',
        providerName: config.passportProvider,
        providerRef: data.referenceId || null,
        maskedReference: maskDocumentRef(cleanNum),
        reasonCode: data.reasonCode || 'PASSPORT_INVALID',
        message: 'Passport could not be authenticated by the configured verification provider.',
      };
    }

    return {
      status: 'VERIFIED',
      providerName: config.passportProvider,
      providerRef: data.referenceId || null,
      holderName: data.fullName || data.name || '',
      holderDob: normalizeDateIso(data.dob),
      nationality: data.nationality || code,
      maskedReference: maskDocumentRef(cleanNum),
      issuedAt: normalizeDateIso(data.issueDate),
      expiresAt: exp,
      authentic: true,
      reasonCode: 'PASSPORT_PROVIDER_VERIFIED',
      message: 'Passport verified by configured verification provider.',
    };
  } catch (err) {
    logger.warn('passport.provider_exception', { provider: config.passportProvider, message: err.message });
    return {
      status: 'TEMPORARILY_UNAVAILABLE',
      providerName: config.passportProvider,
      reasonCode: err.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
      message: 'Passport verification provider timed out or was unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  getPassportConfigStatus,
  checkPassportCountryFormat,
  verifyViaDigilocker,
  verifyViaAuthorizedProvider,
};
