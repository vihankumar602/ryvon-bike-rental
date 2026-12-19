const config = require('../../../config');
const logger = require('../../../utils/logger');
const {
  verifyUidaiOfflineXmlSignature,
  verifyUidaiSecureQr,
  containsRawAadhaarNumber,
} = require('../crypto.utils');
const { extractUidaiXmlFromZip } = require('./aadhaarZip.utils');
const digilockerService = require('../digilocker/digilocker.service');

function isAadhaarSandboxAllowed() {
  return !config.isProd && (config.sandboxMode || config.env === 'test') && config.aadhaarProvider === 'sandbox';
}

function getAadhaarConfigStatus() {
  const digi = digilockerService.getConnectionStatus ? null : null;
  const offlineCertReady = Boolean(config.uidaiOfflineCertPem && config.uidaiOfflineCertPem.includes('BEGIN CERTIFICATE'));
  const auaReady = Boolean(
    config.aadhaarProvider === 'uidai_aua' &&
      config.aadhaarBaseUrl &&
      config.aadhaarClientId &&
      config.aadhaarClientSecret
  );
  const digiReady = Boolean(config.digilockerClientId && config.digilockerClientSecret && config.digilockerRedirectUri);
  return {
    provider: config.aadhaarProvider,
    offlineCertReady,
    auaReady,
    digilockerReady: digiReady,
    configured: offlineCertReady || auaReady || digiReady || isAadhaarSandboxAllowed(),
  };
}

/**
 * Verifies UIDAI Paperless Offline e-KYC XML (pasted XML or Share-Code-protected ZIP) or Secure QR payload
 * using UIDAI's X.509 certificate.
 */
async function verifyOfflineDocument({ mode, xmlContent, zipBase64, shareCode, qrPayload }) {
  if (mode === 'SECURE_QR') {
    if (containsRawAadhaarNumber(qrPayload)) {
      return {
        status: 'REJECTED',
        providerName: 'uidai_secure_qr',
        reasonCode: 'RAW_AADHAAR_NOT_PERMITTED',
        message: 'Raw 12-digit Aadhaar numbers are not accepted. Provide the full UIDAI Secure QR numeric payload.',
      };
    }
    const res = verifyUidaiSecureQr(qrPayload, config.uidaiOfflineCertPem);
    if (!res.valid) {
      return {
        status: res.pendingConfig ? 'PENDING_CONFIGURATION' : 'REJECTED',
        providerName: 'uidai_secure_qr',
        reasonCode: res.reasonCode,
        message: res.message,
      };
    }
    return {
      status: 'VERIFIED',
      providerName: 'uidai_secure_qr',
      providerRef: `qr-****${res.referenceLast4}`,
      holderName: res.name,
      holderDob: res.dob,
      holderGender: res.gender,
      maskedReference: `****${res.referenceLast4}`,
      reasonCode: 'UIDAI_QR_SIGNATURE_VERIFIED',
      message: 'UIDAI Secure QR digital signature verified.',
    };
  }

  let effectiveXml = xmlContent;
  if (mode === 'OFFLINE_XML_ZIP' || zipBase64) {
    const zipRes = extractUidaiXmlFromZip(zipBase64, shareCode);
    if (!zipRes.ok) {
      return {
        status: 'REJECTED',
        providerName: 'uidai_offline_ekyc_zip',
        reasonCode: zipRes.reasonCode,
        message: zipRes.message,
      };
    }
    effectiveXml = zipRes.xmlText;
  }

  // Default: Paperless Offline e-KYC XML
  const res = verifyUidaiOfflineXmlSignature(effectiveXml, config.uidaiOfflineCertPem);
  if (!res.valid) {
    return {
      status: res.pendingConfig ? 'PENDING_CONFIGURATION' : 'REJECTED',
      providerName: mode === 'OFFLINE_XML_ZIP' || zipBase64 ? 'uidai_offline_ekyc_zip' : 'uidai_offline_ekyc',
      reasonCode: res.reasonCode,
      message: res.message,
    };
  }
  return {
    status: 'VERIFIED',
    providerName: mode === 'OFFLINE_XML_ZIP' || zipBase64 ? 'uidai_offline_ekyc_zip' : 'uidai_offline_ekyc',
    providerRef: `xml-****${res.referenceLast4}`,
    holderName: res.name,
    holderDob: res.dob,
    holderGender: res.gender,
    maskedReference: `****${res.referenceLast4}`,
    reasonCode: 'UIDAI_XML_SIGNATURE_VERIFIED',
    message: 'UIDAI Offline e-KYC XML digital signature verified.',
  };
}

/**
 * Verifies Aadhaar via an authorized UIDAI AUA/KUA/Sub-AUA API boundary.
 * Never accepts or retains raw 12-digit Aadhaar numbers or OTPs.
 */
async function verifyViaAuthorizedAua({ vidOrToken, consentVersion, transactionRef }) {
  if (containsRawAadhaarNumber(vidOrToken)) {
    return {
      status: 'REJECTED',
      providerName: 'uidai_aua',
      reasonCode: 'RAW_AADHAAR_PROHIBITED',
      message: 'Raw 12-digit Aadhaar numbers are prohibited. Use UIDAI Virtual ID (VID), Offline e-KYC XML/QR, or DigiLocker.',
    };
  }

  if (isAadhaarSandboxAllowed()) {
    const clean = String(vidOrToken || '').toUpperCase().trim();
    if (clean.includes('TIMEOUT')) {
      return { status: 'TEMPORARILY_UNAVAILABLE', providerName: 'sandbox', reasonCode: 'PROVIDER_TIMEOUT', message: 'Simulated Aadhaar provider timeout.' };
    }
    if (clean.includes('INVALID_SIG') || clean.includes('REJECT')) {
      return { status: 'REJECTED', providerName: 'sandbox', reasonCode: 'AADHAAR_AUTH_REJECTED', message: 'Sandbox test case: Aadhaar authentication rejected.' };
    }
    return {
      status: 'VERIFIED',
      providerName: 'sandbox',
      providerRef: `sbx-aadhaar-${transactionRef}`,
      holderName: 'SANDBOX RIDER',
      maskedReference: `****${clean.slice(-4) || '0000'}`,
      reasonCode: 'SANDBOX_VERIFIED',
      message: 'Verified in local sandbox mode only (not a real UIDAI authentication).',
    };
  }

  if (
    config.aadhaarProvider !== 'uidai_aua' ||
    !config.aadhaarBaseUrl ||
    !config.aadhaarClientId ||
    !config.aadhaarClientSecret
  ) {
    return {
      status: 'PENDING_CONFIGURATION',
      providerName: config.aadhaarProvider || 'uidai_aua',
      reasonCode: 'AADHAAR_PROVIDER_NOT_CONFIGURED',
      message:
        'Authorized UIDAI AUA/KUA/Sub-AUA credentials are not configured. Configure AADHAAR_PROVIDER, AADHAAR_API_BASE_URL, AADHAAR_CLIENT_ID, and AADHAAR_CLIENT_SECRET, or connect via DigiLocker / UIDAI Offline XML.',
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${config.aadhaarBaseUrl.replace(/\/+$/, '')}/aadhaar/verify`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': config.aadhaarClientId,
        'x-client-secret': config.aadhaarClientSecret,
      },
      body: JSON.stringify({
        referenceToken: vidOrToken,
        consentVersion,
        transactionReference: transactionRef,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      return {
        status: 'PENDING_CONFIGURATION',
        providerName: 'uidai_aua',
        reasonCode: 'INVALID_PROVIDER_CREDENTIALS',
        message: 'Aadhaar verification provider credentials were rejected.',
      };
    }
    if (res.status === 429 || res.status >= 500) {
      return {
        status: 'TEMPORARILY_UNAVAILABLE',
        providerName: 'uidai_aua',
        reasonCode: `PROVIDER_HTTP_${res.status}`,
        message: 'Aadhaar authentication provider is temporarily unavailable.',
      };
    }
    if (!res.ok || !data.verified) {
      return {
        status: 'REJECTED',
        providerName: 'uidai_aua',
        providerRef: data.transactionId || null,
        reasonCode: data.reasonCode || 'AADHAAR_VERIFICATION_FAILED',
        message: 'Aadhaar verification could not be confirmed by the provider.',
      };
    }
    return {
      status: 'VERIFIED',
      providerName: 'uidai_aua',
      providerRef: data.transactionId || transactionRef,
      holderName: data.name || '',
      holderDob: data.dob || null,
      maskedReference: data.maskedRef || '****',
      reasonCode: 'UIDAI_AUA_VERIFIED',
      message: 'Aadhaar authenticated via authorized AUA/KUA partner.',
    };
  } catch (err) {
    logger.warn('aadhaar.aua_error', { message: err.message });
    return {
      status: 'TEMPORARILY_UNAVAILABLE',
      providerName: 'uidai_aua',
      reasonCode: err.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
      message: 'Aadhaar verification provider timed out or was unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Verifies Aadhaar via official DigiLocker issued document pull.
 */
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

  const aadhaarDoc = listed.items.find(
    (it) =>
      /ADHAR|AADHAAR/i.test(String(it.doctype || '')) ||
      /uidai/i.test(String(it.issuerid || it.uri || ''))
  );
  if (!aadhaarDoc || !aadhaarDoc.uri) {
    return {
      status: 'REJECTED',
      providerName: 'digilocker',
      reasonCode: 'DOCUMENT_NOT_FOUND',
      message: 'No issued Aadhaar document was found in your connected DigiLocker account.',
    };
  }

  const pulled = await digilockerService.pullIssuedDocumentXml({ userId, uri: aadhaarDoc.uri });
  if (!pulled.ok) {
    return {
      status: pulled.status,
      providerName: 'digilocker',
      reasonCode: pulled.reasonCode,
      message: pulled.message,
    };
  }

  // Extract demographic attributes from UIDAI DigiLocker XML (never storing raw Aadhaar number)
  const nameMatch = pulled.xmlText.match(/<Poi\b[^>]*name=["']([^"']*)["']/i);
  const dobMatch = pulled.xmlText.match(/<Poi\b[^>]*dob=["']([^"']*)["']/i);
  const uidAttr = pulled.xmlText.match(/\buid=["']([^"']*)["']/i);
  const maskedUid = uidAttr ? `****${String(uidAttr[1]).slice(-4)}` : '****';

  return {
    status: 'VERIFIED',
    providerName: 'digilocker',
    providerRef: pulled.providerRef,
    holderName: nameMatch ? nameMatch[1] : '',
    holderDob: dobMatch ? dobMatch[1] : null,
    maskedReference: maskedUid,
    issuer: aadhaarDoc.issuer || 'UIDAI',
    reasonCode: 'DIGILOCKER_AADHAAR_VERIFIED',
    message: 'Aadhaar authenticated via official DigiLocker issued document.',
  };
}

module.exports = {
  getAadhaarConfigStatus,
  verifyOfflineDocument,
  verifyViaAuthorizedAua,
  verifyViaDigilocker,
};
