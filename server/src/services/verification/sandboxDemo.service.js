const config = require('../../config');

const DEMO_INDICATOR = 'DEMO MODE — SIMULATED VERIFICATION';

function isSandboxDemoEnabled() {
  if (config.isProd || config.env === 'production' || process.env.NODE_ENV === 'production') {
    return false;
  }
  return Boolean(config.sandboxMode === true);
}

/**
 * Evaluates explicit non-production SANDBOX_MODE demonstration scenarios ONLY after strict
 * document-type validation has already succeeded.
 * Never activates when NODE_ENV=production or SANDBOX_MODE=false.
 */
function evaluateSandboxDemo({
  expectedDocumentType,
  detectedDocumentType,
  originalName = '',
  qrPayload = '',
  licenceNumber = '',
  maskedReference = null,
}) {
  if (!isSandboxDemoEnabled()) {
    return null;
  }
  if (expectedDocumentType && detectedDocumentType && detectedDocumentType !== expectedDocumentType) {
    return null;
  }

  const haystack = `${originalName} ${qrPayload} ${licenceNumber}`.toUpperCase();
  const safeRef = maskedReference || 'DEMO-XXXX';

  if (/(SANDBOX_TIMEOUT|DEMO_TIMEOUT|SIMULATE_TIMEOUT|TIMEOUT|UNAVAILABLE)/.test(haystack)) {
    return {
      simulated: true,
      demoNotice: DEMO_INDICATOR,
      status: 'SERVICE_ERROR',
      documentStatus: 'SERVICE_ERROR',
      persistedDocStatus: 'PROVIDER_UNAVAILABLE',
      authenticityStatus: 'SERVICE_ERROR',
      issuerAuthenticationStatus: 'PROVIDER_UNAVAILABLE',
      providerName: 'sandbox_simulator',
      providerRef: `sbx-err-${Date.now()}`,
      reasonCode: 'DEMO_PROVIDER_UNAVAILABLE',
      message: `${DEMO_INDICATOR}: Verification service is temporarily unavailable.`,
    };
  }

  if (/(SANDBOX_EXPIRED|DEMO_EXPIRED|SIMULATE_EXPIRED|EXPIRED)/.test(haystack)) {
    return {
      simulated: true,
      demoNotice: DEMO_INDICATOR,
      status: 'EXPIRED',
      documentStatus: 'EXPIRED',
      persistedDocStatus: 'EXPIRED',
      authenticityStatus: 'EXPIRED',
      issuerAuthenticationStatus: 'EXPIRED',
      expiresAt: '2020-01-01',
      providerName: 'sandbox_simulator',
      providerRef: `sbx-exp-${Date.now()}`,
      maskedReference: safeRef,
      reasonCode: 'DEMO_DOCUMENT_EXPIRED',
      message: `${DEMO_INDICATOR}: Authentic document, but it has expired.`,
    };
  }

  if (/(SANDBOX_INVALID|DEMO_INVALID|SANDBOX_TAMPER|DEMO_TAMPER|TAMPER|FORGED|INVALID)/.test(haystack)) {
    return {
      simulated: true,
      demoNotice: DEMO_INDICATOR,
      status: 'INVALID_DOCUMENT',
      documentStatus: 'INVALID_DOCUMENT',
      persistedDocStatus: 'REJECTED',
      authenticityStatus: 'INVALID_DOCUMENT',
      issuerAuthenticationStatus: 'FAILED',
      providerName: 'sandbox_simulator',
      providerRef: `sbx-inv-${Date.now()}`,
      maskedReference: safeRef,
      reasonCode: 'DEMO_TAMPERED_OR_INVALID',
      message: `${DEMO_INDICATOR}: Document authenticity could not be established or tampering was confirmed.`,
    };
  }

  return {
    simulated: true,
    demoNotice: DEMO_INDICATOR,
    status: 'VERIFIED',
    documentStatus: 'VERIFIED',
    persistedDocStatus: 'VERIFIED',
    authenticityStatus: 'SIMULATED_VERIFIED',
    issuerAuthenticationStatus: 'AUTHENTICATED',
    providerName: 'sandbox_simulator',
    providerRef: `sbx-ok-${Date.now()}`,
    maskedReference: safeRef,
    reasonCode: 'DEMO_SIMULATED_VERIFIED',
    message: `${DEMO_INDICATOR}: Document simulated as verified (${expectedDocumentType || detectedDocumentType || 'ID'}).`,
  };
}

module.exports = {
  DEMO_INDICATOR,
  isSandboxDemoEnabled,
  evaluateSandboxDemo,
};
