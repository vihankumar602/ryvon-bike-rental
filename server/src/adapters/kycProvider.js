const config = require('../config');
const logger = require('../utils/logger');

function maskDocumentRef(ref) {
  const s = String(ref || '').trim();
  if (s.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`;
}

function isSandboxAllowed() {
  return !config.isProd && (config.sandboxMode || config.env === 'test') && config.kycProvider === 'sandbox';
}

/**
 * Driving Licence provider verification adapter.
 * Supports configured external providers (karza / signzy / digilocker) or explicit test/dev sandbox.
 * Fails closed to PROVIDER_UNAVAILABLE when credentials are absent in production.
 */
async function verifyIndianDrivingLicence({ licenceNumber, dateOfBirth, consentGiven }) {
  if (!consentGiven) {
    return {
      status: 'CONSENT_REQUIRED',
      providerName: config.kycProvider,
      reasonCode: 'CONSENT_REQUIRED',
      message: 'Explicit rider consent is required before submitting licence details.',
    };
  }

  if (isSandboxAllowed()) {
    const clean = String(licenceNumber || '').toUpperCase().trim();
    if (clean.includes('TIMEOUT')) {
      return {
        status: 'PROVIDER_UNAVAILABLE',
        providerName: 'sandbox',
        reasonCode: 'PROVIDER_TIMEOUT',
        message: 'Simulated provider timeout.',
      };
    }
    if (clean.includes('EXPIRED')) {
      return {
        status: 'EXPIRED',
        providerName: 'sandbox',
        providerRef: `sbx-${Date.now()}`,
        licenceClass: 'MCWG',
        expiresAt: '2020-01-01',
        reasonCode: 'LICENCE_EXPIRED',
        message: 'Sandbox test case: licence expired.',
      };
    }
    if (clean.includes('REJECT')) {
      return {
        status: 'REJECTED',
        providerName: 'sandbox',
        providerRef: `sbx-${Date.now()}`,
        reasonCode: 'LICENCE_INVALID',
        message: 'Sandbox test case: licence invalid or suspended.',
      };
    }
    return {
      status: 'VERIFIED',
      providerName: 'sandbox',
      providerRef: `sbx-${Date.now()}`,
      licenceClass: 'MCWG',
      validFrom: '2020-01-01',
      expiresAt: '2035-12-31',
      reasonCode: 'SANDBOX_VERIFIED',
      message: 'Verified in local sandbox mode only (not a real government check).',
    };
  }

  if (
    config.kycProvider === 'unconfigured' ||
    config.kycProvider === 'sandbox' ||
    !config.kycApiKey ||
    !config.kycBaseUrl
  ) {
    return {
      status: 'PROVIDER_UNAVAILABLE',
      providerName: config.kycProvider,
      reasonCode: 'KYC_PROVIDER_NOT_CONFIGURED',
      message:
        'Automated Indian Driving Licence verification provider is not configured. Submit documents for staff manual review or configure KYC_PROVIDER credentials.',
    };
  }

  // Real provider HTTP boundary with strict 8-second timeout
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${config.kycBaseUrl.replace(/\/+$/, '')}/dl/verify`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.kycApiKey,
      },
      body: JSON.stringify({ dlNumber: licenceNumber, dob: dateOfBirth }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logger.warn('kyc.provider_error', { provider: config.kycProvider, status: res.status });
      return {
        status: 'PROVIDER_UNAVAILABLE',
        providerName: config.kycProvider,
        reasonCode: `PROVIDER_HTTP_${res.status}`,
        message: 'Verification provider returned an error. Your request can be queued for manual review.',
      };
    }
    const classes = Array.isArray(data.vehicleClasses) ? data.vehicleClasses : [];
    const hasMotoClass = classes.some((c) => /MCWG|MCWOG|MC|2W/i.test(String(c)));
    if (!data.valid || !hasMotoClass) {
      return {
        status: 'NEEDS_MANUAL_REVIEW',
        providerName: config.kycProvider,
        providerRef: data.referenceId || null,
        licenceClass: classes.join(', ') || null,
        reasonCode: data.valid ? 'CLASS_MISMATCH_REVIEW' : 'PROVIDER_COULD_NOT_CONFIRM',
        message: 'Provider did not confirm a valid motorcycle class; queued for manual operator review.',
      };
    }
    return {
      status: 'VERIFIED',
      providerName: config.kycProvider,
      providerRef: data.referenceId || null,
      licenceClass: classes.join(', '),
      validFrom: data.validFrom || null,
      expiresAt: data.expiresAt || null,
      reasonCode: 'PROVIDER_VERIFIED',
      message: 'Driving licence verified by configured KYC provider.',
    };
  } catch (err) {
    logger.warn('kyc.provider_exception', { provider: config.kycProvider, message: err.message });
    return {
      status: 'PROVIDER_UNAVAILABLE',
      providerName: config.kycProvider,
      reasonCode: err.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
      message: 'Verification provider timed out or was unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Optional UIDAI Paperless Offline e-KYC boundary (UIDAI OVSE regulations).
 * Never accepts or stores a 12-digit Aadhaar number or biometrics.
 */
function verifyAadhaarOfflineXmlBoundary({ consentGiven, consentVersion }) {
  if (!config.aadhaarOvseEnabled) {
    return {
      status: 'PROVIDER_UNAVAILABLE',
      providerName: 'uidai_offline_ekyc',
      reasonCode: 'AADHAAR_OVSE_DISABLED',
      message:
        'Optional Aadhaar Paperless Offline e-KYC is currently disabled pending OVSE legal sign-off and UIDAI certificate verification setup. Use standard Driving Licence / Passport verification instead.',
    };
  }
  if (!consentGiven || !consentVersion) {
    return {
      status: 'CONSENT_REQUIRED',
      providerName: 'uidai_offline_ekyc',
      reasonCode: 'CONSENT_REQUIRED',
      message: 'Explicit informed consent is mandatory for optional Aadhaar Offline e-KYC.',
    };
  }
  // Cryptographic XML DSig verification against UIDAI public certificate must be wired here before enabling.
  return {
    status: 'PROVIDER_UNAVAILABLE',
    providerName: 'uidai_offline_ekyc',
    reasonCode: 'UIDAI_CERT_NOT_CONFIGURED',
    message: 'UIDAI XML signature verifier certificate is not installed on this server.',
  };
}

module.exports = {
  maskDocumentRef,
  verifyIndianDrivingLicence,
  verifyAadhaarOfflineXmlBoundary,
};
