export const SCAN_STAGE_LABELS = Object.freeze({
  idle: 'CAMERA READY',
  initializing_camera: 'INITIALIZING CAMERA',
  camera_ready: 'CAMERA READY',
  detecting_qr: 'SEARCHING FOR QR CODE',
  qr_detected: 'QR CODE DETECTED',
  decoding_qr: 'DECODING QR DATA',
  identifying_issuer: 'DECODING QR DATA',
  authenticating_credential: 'VERIFYING WITH ISSUER',
  checking_licence_status: 'VERIFYING WITH ISSUER',
  verification_successful: 'VERIFICATION SUCCESSFUL',
  verification_failed: 'VERIFICATION FAILED',
  verification_completed: 'VERIFICATION SUCCESSFUL',
  not_detected_timeout: 'QR not detected. Adjust the document position and lighting.',
  decode_failed: 'QR detected, but could not be decoded. Please try another angle or upload a clearer image.',
  error: 'CAMERA UNAVAILABLE',
});

export function maskPreviewPayload(rawPayload) {
  const text = String(rawPayload || '').trim();
  if (!text) return '';
  if (/^\d{80,}$/.test(text)) return `UIDAI Secure QR (${text.length} digits)`;
  if (/^https?:\/\//i.test(text)) return text.slice(0, 56) + (text.length > 56 ? '...' : '');
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(text)) return `Signed Token (${text.slice(0, 14)}...)`;
  if (text.startsWith('{') || text.startsWith('<')) return `Structured Credential (${text.length} chars)`;
  return `QR Data (${text.length} chars)`;
}

export function classifyDecodedQrStageHint(rawPayload) {
  const text = String(rawPayload || '').trim();
  if (!text) return { formatLabel: 'Unknown', needsIssuerCheck: false };
  if (/parivahan|sarathi|digilocker|morth|gov\.in/i.test(text) || /\|/.test(text)) {
    return { formatLabel: 'Issuer / Transport QR', needsIssuerCheck: true };
  }
  if (text.split('.').length === 3 || text.startsWith('<') || text.startsWith('{')) {
    return { formatLabel: 'Signed / Structured Credential', needsIssuerCheck: false };
  }
  return { formatLabel: 'QR Payload', needsIssuerCheck: true };
}

const ORANGE_BOX_STYLE = {
  background: 'rgba(245, 158, 11, 0.14)',
  border: '1px solid rgba(245, 158, 11, 0.55)',
  color: '#f59e0b',
  padding: '10px 14px',
  borderRadius: '10px',
};

const BLUE_BOX_STYLE = {
  background: 'rgba(59, 130, 246, 0.14)',
  border: '1px solid rgba(59, 130, 246, 0.55)',
  color: '#60a5fa',
  padding: '10px 14px',
  borderRadius: '10px',
};

const GREY_BOX_STYLE = {
  background: 'rgba(148, 163, 184, 0.15)',
  border: '1px solid rgba(148, 163, 184, 0.45)',
  color: '#cbd5e1',
  padding: '10px 14px',
  borderRadius: '10px',
};

export function getScannerOutcomePresentation(outcome) {
  if (!outcome) return null;
  const vStatus = String(outcome.verificationStatus || '').toUpperCase();
  const status = String(outcome.status || '').toUpperCase();
  const reason = String(outcome.reasonCode || outcome.failureReason || '').toUpperCase();
  const decision = String(outcome.universalDecision || '').toUpperCase();

  if (vStatus === 'VERIFIED' || decision === 'VERIFIED' || status === 'VERIFIED') {
    return {
      tone: 'GREEN',
      cls: 'doc-success-alert',
      style: undefined,
      badge: '✓ VERIFIED — DRIVING LICENCE VERIFIED',
      headline: 'Document Successfully Verified ✓',
    };
  }

  if (vStatus === 'EXPIRED' || status === 'EXPIRED' || reason === 'LICENCE_EXPIRED') {
    return {
      tone: 'ORANGE',
      cls: '',
      style: ORANGE_BOX_STYLE,
      badge: 'EXPIRED — Authentic Licence Expired',
      headline: 'Document Expired. Please upload a valid document.',
    };
  }

  if (vStatus === 'UNREADABLE' || status === 'UNREADABLE' || decision === 'UNREADABLE' || reason === 'QR_UNREADABLE' || reason === 'QR_UNREADABLE_OR_DAMAGED') {
    return {
      tone: 'ORANGE',
      cls: '',
      style: ORANGE_BOX_STYLE,
      badge: 'UNREADABLE — QR detected, could not be decoded',
      headline: 'QR Authentication Failed. Please upload a valid government-issued QR credential.',
    };
  }

  if (vStatus === 'REVOKED' || status === 'REVOKED' || reason === 'LICENCE_SUSPENDED_OR_REVOKED') {
    return {
      tone: 'RED',
      cls: 'doc-error-alert',
      style: undefined,
      badge: '✕ INVALID — DRIVING LICENCE REVOKED',
      headline: 'QR Authentication Failed. Please upload a valid government-issued QR credential.',
    };
  }

  if (
    ['PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE', 'SERVICE_ERROR', 'PENDING_CONFIGURATION'].includes(status) ||
    ['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'TEMPORARILY_UNAVAILABLE', 'NETWORK_ERROR', 'ROUTE_NOT_FOUND', 'NOT_FOUND'].includes(reason)
  ) {
    return {
      tone: 'ORANGE',
      cls: '',
      style: ORANGE_BOX_STYLE,
      badge: 'SERVICE ERROR — Verification Service Unavailable',
      headline: 'Document recognized successfully. Official authentication is temporarily unavailable. Please try again later.',
    };
  }

  if (vStatus === 'INVALID_DOCUMENT_TYPE' || status === 'INVALID_DOCUMENT_TYPE' || reason === 'DOCUMENT_TYPE_MISMATCH') {
    return {
      tone: 'RED',
      cls: 'doc-error-alert',
      style: undefined,
      badge: '✕ INVALID DOCUMENT TYPE — WRONG DOCUMENT',
      headline: 'QR Authentication Failed. Please upload a valid government-issued QR credential.',
    };
  }

  if (
    vStatus === 'INVALID' ||
    decision === 'INVALID' ||
    ['REJECTED', 'INVALID', 'DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH'].includes(status)
  ) {
    return {
      tone: 'RED',
      cls: 'doc-error-alert',
      style: undefined,
      badge: '✕ INVALID — DRIVING LICENCE INVALID',
      headline: 'QR Authentication Failed. Please upload a valid government-issued QR credential.',
    };
  }

  if (vStatus === 'UNVERIFIED' || decision === 'UNVERIFIED' || status === 'UNVERIFIED') {
    return {
      tone: 'GREY',
      cls: '',
      style: GREY_BOX_STYLE,
      badge: 'UNVERIFIED — QR decoded, but authenticity could not be established',
      headline: 'QR Detected — Official Authentication Pending.',
    };
  }

  if (vStatus === 'UNSUPPORTED' || decision === 'UNSUPPORTED' || status === 'UNSUPPORTED') {
    return {
      tone: 'GREY',
      cls: '',
      style: GREY_BOX_STYLE,
      badge: 'UNSUPPORTED — QR Format Not Supported',
      headline: 'QR Authentication Failed. Please upload a valid government-issued QR credential.',
    };
  }

  return {
    tone: 'BLUE',
    cls: '',
    style: BLUE_BOX_STYLE,
    badge: 'PENDING — Issuer Verification Pending',
    headline: 'QR Detected — Official Authentication Pending.',
  };
}

function formatReadableQrDocType(rawType) {
  const t = String(rawType || '').toUpperCase();
  if (!t) return null;
  if (t.includes('AADHAAR')) return 'Aadhaar Card';
  if (t.includes('PASSPORT')) return 'Passport';
  if (t.includes('PAN')) return 'PAN Card';
  if (t.includes('LICENCE') || t.includes('LICENSE') || t === 'DL') return 'Driving Licence';
  if (t.includes('OTHER_GOVERNMENT')) return 'Other Government ID';
  return null;
}

export function buildQrResultRows(outcome) {
  if (!outcome || typeof outcome !== 'object') return [];
  const rows = [];
  const vStatus = String(outcome.verificationStatus || '').toUpperCase();
  const status = String(outcome.status || '').toUpperCase();
  const decision = String(outcome.universalDecision || '').toUpperCase();
  const diag = outcome.diagnostics || {};

  const docTypeLabel = formatReadableQrDocType(outcome.detectedDocumentType || outcome.documentType);
  if (docTypeLabel) {
    rows.push({ label: 'Document Type', value: docTypeLabel });
  }

  const qrDetected = Boolean(outcome.qrDetected ?? diag.qrDetected);
  const qrDecoded = Boolean(outcome.qrDecoded ?? diag.decodingSucceeded);
  rows.push({
    label: 'QR Detection',
    value: qrDetected ? (qrDecoded ? 'Successful' : 'Detected (Unreadable)') : 'Not Detected',
  });

  const issuer = outcome.issuer || outcome.issuerAuthority || diag.issuerAuthority;
  if (issuer) {
    rows.push({ label: 'Issuer', value: issuer });
  }

  if (qrDecoded) {
    const structValid = status !== 'UNSUPPORTED' && status !== 'REJECTED' && vStatus !== 'INVALID';
    rows.push({
      label: 'Credential Structure',
      value: status === 'UNSUPPORTED' ? 'Unsupported' : structValid ? 'Valid' : 'Invalid',
    });
  }

  let sigLabel = 'Not Available';
  if (outcome.signatureValid || diag.signatureVerified) {
    sigLabel = 'Valid';
  } else if (diag.signaturePresent || ['INVALID_SIGNATURE', 'SIGNER_CERTIFICATE_EXPIRED'].includes(String(outcome.reasonCode || '').toUpperCase())) {
    sigLabel = 'Invalid';
  }
  rows.push({ label: 'Digital Signature', value: sigLabel });

  let officialLabel = 'Pending';
  if (vStatus === 'VERIFIED' || decision === 'VERIFIED' || outcome.issuerAuthenticated) {
    officialLabel = 'Verified';
  } else if (['INVALID', 'INVALID_DOCUMENT_TYPE', 'REVOKED'].includes(vStatus) || decision === 'INVALID' || ['REJECTED', 'INVALID'].includes(status)) {
    officialLabel = 'Failed';
  }
  rows.push({ label: 'Official Authentication', value: officialLabel });

  if (outcome.expiryDate || outcome.expiresAt || vStatus === 'EXPIRED' || outcome.licenceStatus === 'EXPIRED' || (vStatus === 'VERIFIED' && outcome.licenceStatus === 'ACTIVE')) {
    const isExp = vStatus === 'EXPIRED' || outcome.licenceStatus === 'EXPIRED';
    rows.push({
      label: 'Document Expiry',
      value: isExp
        ? `Expired${outcome.expiryDate || outcome.expiresAt ? ` (${outcome.expiryDate || outcome.expiresAt})` : ''}`
        : `Valid${outcome.expiryDate || outcome.expiresAt ? ` (${outcome.expiryDate || outcome.expiresAt})` : ''}`,
    });
  }

  const finalResult = vStatus === 'VERIFIED' || decision === 'VERIFIED'
    ? 'VERIFIED'
    : (['INVALID', 'INVALID_DOCUMENT_TYPE', 'REVOKED', 'EXPIRED', 'UNSUPPORTED'].includes(vStatus) || decision === 'INVALID' || status === 'REJECTED')
      ? (vStatus === 'EXPIRED' ? 'EXPIRED' : 'REJECTED')
      : 'PENDING';
  rows.push({ label: 'Final Result', value: finalResult, isTerminal: true });

  return rows;
}
