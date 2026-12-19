import React, { useEffect, useRef, useState } from 'react';
import api from '../../../utils/api';
import { extractIndianLocalNumber, sanitizeIndianMobileInput, validateIndianMobile } from '../../../utils/phoneValidation';

function formatVerifiedTimestamp(iso) {
  if (!iso) return 'Verified';
  try {
    return new Date(iso).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return 'Verified';
  }
}

const STATUS_BADGE_MAP = {
  VERIFIED: { label: 'Verified ✓', cls: 'is-green' },
  DOCUMENTS_FETCHED: { label: 'Documents Fetched', cls: 'is-amber' },
  CONSENT_PENDING: { label: 'Consent Pending', cls: 'is-amber' },
  DIGILOCKER_PENDING: { label: 'DigiLocker Pending', cls: 'is-amber' },
  MOBILE_VERIFIED: { label: 'Mobile Verified', cls: 'is-amber' },
  MOBILE_OTP_PENDING: { label: 'Mobile OTP Pending', cls: 'is-amber' },
  EXPIRED: { label: 'Expired', cls: 'is-red' },
  FAILED: { label: 'Failed', cls: 'is-red' },
  PENDING_CONFIGURATION: { label: 'Pending Configuration', cls: 'is-slate' },
  NOT_STARTED: { label: 'Not Started', cls: 'is-slate' },
};

export default function DigiLockerVerificationCard({
  capabilities,
  identityType,
  dlVerif,
  idVerif,
  documents = [],
  consentGiven,
  onSetConsentGiven,
  onVerificationRefresh,
  onDownloadDocument,
  offlineAadhaarProps,
  toast,
}) {
  const digiCap = capabilities?.digilocker || {};
  const isConfigured = Boolean(digiCap.configured);
  const isConnected = Boolean(digiCap.connected);

  // Mobile OTP local UI state backed strictly by /api/phone/*
  const [countryCode, setCountryCode] = useState('+91');
  const [mobileInput, setMobileInput] = useState('');
  const [otpDigits, setOtpDigits] = useState(['', '', '', '', '', '']);
  const [otpSentTo, setOtpSentTo] = useState('');
  const [mobileStatus, setMobileStatus] = useState('NOT_STARTED'); // NOT_STARTED | MOBILE_OTP_PENDING | MOBILE_VERIFIED | FAILED | EXPIRED
  const [sendingOtp, setSendingOtp] = useState(false);
  const [verifyingOtp, setVerifyingOtp] = useState(false);
  const [cooldownLeft, setCooldownLeft] = useState(0);

  // DigiLocker OAuth & Linked Docs state
  const [digiLoading, setDigiLoading] = useState(false);
  const [linkedItems, setLinkedItems] = useState(null);
  const [showLinkedDrawer, setShowLinkedDrawer] = useState(false);
  const [downloadingDoc, setDownloadingDoc] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [statusSuccess, setStatusSuccess] = useState('');

  const otpRefs = useRef([]);

  useEffect(() => {
    let mounted = true;
    api.get('/phone/verification-status')
      .then((res) => {
        if (!mounted || !res) return;
        const local = extractIndianLocalNumber(res.phone || '');
        if (local) setMobileInput(local);
        if (res.phoneVerified) {
          setMobileStatus('MOBILE_VERIFIED');
          setOtpSentTo(local ? `+91 ${local}` : (res.phoneMasked || ''));
        } else if (res.activeTransaction) {
          setMobileStatus('MOBILE_OTP_PENDING');
          setOtpSentTo(local ? `+91 ${local}` : (res.activeTransaction.phoneMasked || ''));
          if (res.activeTransaction.resendAvailableAt) {
            const secs = Math.max(0, Math.ceil((new Date(res.activeTransaction.resendAvailableAt).getTime() - Date.now()) / 1000));
            if (secs > 0) setCooldownLeft(secs);
          }
        } else if (res.status === 'EXPIRED') {
          setMobileStatus('EXPIRED');
        } else if (res.status === 'FAILED') {
          setMobileStatus('FAILED');
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (cooldownLeft <= 0) return undefined;
    const timer = setInterval(() => {
      setCooldownLeft((p) => (p <= 1 ? 0 : p - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownLeft]);

  // Surface OAuth callback URL feedback if user returned from DigiLocker
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const dlStatus = qs.get('digilocker');
      const reason = qs.get('reason');
      if (dlStatus === 'error') {
        setStatusError(
          reason === 'access_denied'
            ? 'DigiLocker authorization was cancelled by the user.'
            : `DigiLocker authorization failed (${reason || 'invalid state'}).`
        );
      } else if (dlStatus === 'connected') {
        setStatusSuccess('DigiLocker consent granted. Click Fetch & Verify Documents to authenticate your records.');
      }
    } catch {
      // ignore URL parsing errors
    }
  }, []);

  // Derive genuine independent workflow state (never faked)
  const expectedDlKind = identityType === 'FOREIGN' ? 'FOREIGN_DRIVING_LICENCE' : 'DRIVING_LICENCE_FRONT';
  const expectedIdKind = identityType === 'FOREIGN' ? 'PASSPORT' : 'AADHAAR_CARD';
  const aadhaarVerifiedByUidai = Boolean(
    idVerif?.status === 'VERIFIED' ||
    documents.some((d) => d.documentKind === expectedIdKind && (d.uiStatus === 'VERIFIED' || d.verificationStatus === 'VERIFIED'))
  );
  const dlVerifiedByIssuer = Boolean(
    dlVerif?.status === 'VERIFIED' ||
    documents.some((d) => d.documentKind === expectedDlKind && (d.uiStatus === 'VERIFIED' || d.verificationStatus === 'VERIFIED'))
  );
  const digilockerVerifiedDoc = [dlVerif, idVerif].find(
    (v) => v?.status === 'VERIFIED' && /digilocker/i.test(String(v.providerName || ''))
  );
  // Final verified state requires ALL required documents for selected identity type
  const allDocsVerified = Boolean(dlVerifiedByIssuer && aadhaarVerifiedByUidai);

  let workflowStatus = 'NOT_STARTED';
  if (allDocsVerified) {
    workflowStatus = 'VERIFIED';
  } else if (dlVerif?.status === 'EXPIRED' || idVerif?.status === 'EXPIRED') {
    workflowStatus = 'EXPIRED';
  } else if (dlVerif?.status === 'REJECTED' || idVerif?.status === 'REJECTED') {
    workflowStatus = 'FAILED';
  } else if (Array.isArray(linkedItems) && linkedItems.length > 0) {
    workflowStatus = 'DOCUMENTS_FETCHED';
  } else if (isConnected) {
    workflowStatus = 'DIGILOCKER_PENDING';
  } else if (!isConfigured && mobileStatus === 'NOT_STARTED') {
    workflowStatus = 'PENDING_CONFIGURATION';
  } else if (mobileStatus === 'MOBILE_VERIFIED') {
    workflowStatus = isConfigured ? 'CONSENT_PENDING' : 'MOBILE_VERIFIED';
  } else if (mobileStatus === 'MOBILE_OTP_PENDING') {
    workflowStatus = 'MOBILE_OTP_PENDING';
  } else if (mobileStatus === 'EXPIRED') {
    workflowStatus = 'EXPIRED';
  } else if (mobileStatus === 'FAILED') {
    workflowStatus = 'FAILED';
  }

  const badgeInfo = STATUS_BADGE_MAP[workflowStatus] || STATUS_BADGE_MAP.NOT_STARTED;

  const step1Done = mobileStatus === 'MOBILE_OTP_PENDING' || mobileStatus === 'MOBILE_VERIFIED' || isConnected || allDocsVerified;
  const step2Done = mobileStatus === 'MOBILE_VERIFIED' || isConnected || allDocsVerified;
  const step3Done = isConnected || allDocsVerified;
  const step4Done = allDocsVerified;

  const handleSendMobileOtp = async () => {
    if (sendingOtp || verifyingOtp) return;
    setStatusError('');
    setStatusSuccess('');

    const check = validateIndianMobile(mobileInput);
    if (!check.valid) {
      setStatusError(check.error);
      return;
    }

    setSendingOtp(true);
    try {
      const res = await api.post('/phone/send-otp', {
        phone: check.normalized,
        countryCode: '+91',
      });
      setMobileStatus('MOBILE_OTP_PENDING');
      setOtpSentTo(`+91 ${check.normalized}`);
      setOtpDigits(['', '', '', '', '', '']);
      setCooldownLeft(res?.cooldownSeconds || 45);
      setStatusSuccess(`6-digit OTP sent to ${res?.phoneMasked || '+91 ******' + check.normalized.slice(-4)}.`);
      if (otpRefs.current[0]) otpRefs.current[0].focus();
    } catch (err) {
      if (err?.code === 'OTP_COOLDOWN' && err?.details?.retryAfterSeconds) {
        setCooldownLeft(err.details.retryAfterSeconds);
        setMobileStatus('MOBILE_OTP_PENDING');
      }
      setStatusError(
        err?.code === 'SMS_PROVIDER_UNAVAILABLE'
          ? 'SMS OTP provider is not configured on the server yet.'
          : (err?.message || 'Unable to send OTP right now.')
      );
    } finally {
      setSendingOtp(false);
    }
  };

  const handleOtpBoxChange = (idx, value) => {
    const clean = String(value || '').replace(/\D/g, '');
    setStatusError('');
    if (!clean) {
      setOtpDigits((prev) => {
        const next = [...prev];
        next[idx] = '';
        return next;
      });
      return;
    }
    if (clean.length > 1) {
      // Handle full 6-digit paste cleanly
      const slice = clean.slice(0, 6).split('');
      setOtpDigits((prev) => {
        const next = [...prev];
        for (let i = 0; i < 6; i++) {
          next[i] = slice[i] || '';
        }
        return next;
      });
      const focusIdx = Math.min(5, slice.length - 1);
      if (otpRefs.current[focusIdx]) otpRefs.current[focusIdx].focus();
      return;
    }
    setOtpDigits((prev) => {
      const next = [...prev];
      next[idx] = clean;
      return next;
    });
    if (idx < 5 && otpRefs.current[idx + 1]) {
      otpRefs.current[idx + 1].focus();
    }
  };

  const handleOtpBoxKeyDown = (idx, e) => {
    if (e.key === 'Backspace' && !otpDigits[idx] && idx > 0 && otpRefs.current[idx - 1]) {
      otpRefs.current[idx - 1].focus();
    }
  };

  const handleVerifyMobileOtp = async () => {
    if (verifyingOtp) return;
    setStatusError('');
    setStatusSuccess('');

    const code = otpDigits.join('');
    if (code.length !== 6) {
      setStatusError('Please enter all 6 digits of the SMS OTP.');
      return;
    }

    const check = validateIndianMobile(mobileInput);
    if (!check.valid) {
      setStatusError(check.error);
      return;
    }

    setVerifyingOtp(true);
    try {
      await api.post('/phone/verify-otp', {
        phone: check.normalized,
        otp: code,
      });
      setMobileStatus('MOBILE_VERIFIED');
      setStatusSuccess('Mobile OTP verified. Proceed with DigiLocker consent to authenticate your documents.');
      if (toast) toast('Mobile number OTP verified.');
      if (onVerificationRefresh) await onVerificationRefresh();
    } catch (err) {
      if (err?.code === 'OTP_EXPIRED') setMobileStatus('EXPIRED');
      else if (err?.code === 'MAX_OTP_ATTEMPTS') setMobileStatus('FAILED');
      setStatusError(err?.message || 'OTP verification failed.');
    } finally {
      setVerifyingOtp(false);
    }
  };

  const handleVerifyViaDigilocker = async () => {
    if (digiLoading) return;
    setStatusError('');
    setStatusSuccess('');

    if (!isConfigured) {
      setStatusError('Official DigiLocker verification is not configured yet.');
      return;
    }

    if (!consentGiven && onSetConsentGiven) {
      onSetConsentGiven(true);
    }

    setDigiLoading(true);
    try {
      const res = await api.post('/verification/digilocker/authorize', { consentGiven: true });
      if (res?.authorizationUrl) {
        window.location.assign(res.authorizationUrl);
        return;
      }
      setStatusError('Unable to obtain DigiLocker authorization URL.');
    } catch (err) {
      setStatusError(
        err?.code === 'DIGILOCKER_NOT_CONFIGURED' || err?.status === 503
          ? 'Official DigiLocker verification is not configured yet.'
          : (err?.message || 'Unable to start DigiLocker authorization.')
      );
    } finally {
      setDigiLoading(false);
    }
  };

  const handleFetchAndVerifyDoc = async (docKind) => {
    if (digiLoading) return;
    setStatusError('');
    setStatusSuccess('');
    setDigiLoading(true);
    try {
      const endpoint =
        docKind === 'AADHAAR'
          ? '/verification/aadhaar'
          : docKind === 'PASSPORT'
            ? '/verification/passport'
            : '/verification/driving-licence';
      const res = await api.post(endpoint, {
        method: 'DIGILOCKER',
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
      });
      if (res?.status === 'VERIFIED') {
        setStatusSuccess('Your document has been successfully authenticated via DigiLocker.');
        if (toast) toast('Document verified via official DigiLocker issuer record.');
      } else {
        setStatusError(res?.reviewerNotes || 'Your document could not be authenticated via DigiLocker.');
      }
      if (onVerificationRefresh) await onVerificationRefresh();
    } catch (err) {
      setStatusError(
        err?.code === 'DIGILOCKER_NOT_CONFIGURED'
          ? 'Official DigiLocker verification is not configured yet.'
          : (err?.message || 'Failed to retrieve or verify DigiLocker document.')
      );
    } finally {
      setDigiLoading(false);
    }
  };

  const handleViewLinkedDocuments = async () => {
    if (digiLoading) return;
    setStatusError('');
    setStatusSuccess('');

    if (!isConfigured) {
      setStatusError('Official DigiLocker verification is not configured yet.');
      return;
    }
    if (!isConnected) {
      setShowLinkedDrawer(true);
      setLinkedItems([]);
      setStatusError('Connect your DigiLocker account via "Verify via DigiLocker" first to view linked issued documents.');
      return;
    }

    setDigiLoading(true);
    try {
      const res = await api.get('/verification/digilocker/issued');
      const items = Array.isArray(res?.items) ? res.items : [];
      setLinkedItems(items);
      setShowLinkedDrawer(true);
      if (items.length === 0) {
        setStatusError('No eligible issuer-issued documents were returned by your DigiLocker account.');
      }
    } catch (err) {
      setStatusError(
        err?.code === 'DIGILOCKER_NOT_CONFIGURED'
          ? 'Official DigiLocker verification is not configured yet.'
          : (err?.message || 'Unable to fetch linked DigiLocker documents.')
      );
    } finally {
      setDigiLoading(false);
    }
  };

  const handleDownloadVerifiedDocuments = async () => {
    if (downloadingDoc) return;
    setStatusError('');
    setStatusSuccess('');

    const verifiedDocs = documents.filter((d) => d.verificationStatus === 'VERIFIED');
    if (verifiedDocs.length === 0) {
      setStatusError('No verified documents are available to download yet. Authenticate your documents via DigiLocker or UIDAI Offline XML/QR first.');
      return;
    }

    setDownloadingDoc(true);
    try {
      for (const doc of verifiedDocs) {
        if (onDownloadDocument) {
          await onDownloadDocument(doc);
        }
      }
    } catch (err) {
      setStatusError(err?.message || 'Unable to download verified document.');
    } finally {
      setDownloadingDoc(false);
    }
  };

  const handleDisconnect = async () => {
    if (digiLoading) return;
    setDigiLoading(true);
    try {
      await api.post('/verification/digilocker/revoke', {});
      setLinkedItems(null);
      setShowLinkedDrawer(false);
      setStatusSuccess('DigiLocker OAuth session disconnected.');
      if (onVerificationRefresh) await onVerificationRefresh();
    } catch (err) {
      setStatusError(err?.message || 'Unable to disconnect DigiLocker.');
    } finally {
      setDigiLoading(false);
    }
  };

  const verifiedTimestamp = digilockerVerifiedDoc?.updatedAt || dlVerif?.updatedAt || idVerif?.updatedAt;
  const otpCombined = otpDigits.join('');

  return (
    <section className="dlv-card" aria-label="Official DigiLocker Verification">
      {/* Header Row matching reference layout */}
      <div className="dlv-header">
        <div className="dlv-brand">
          <span className="dlv-logo-mark" aria-hidden="true">
            <svg viewBox="0 0 40 32" width="38" height="30" fill="none">
              <defs>
                <linearGradient id="dlvPurpleGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#6366f1" />
                  <stop offset="100%" stopColor="#5b21b6" />
                </linearGradient>
              </defs>
              <path d="M9 4h11l5 5v18a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="url(#dlvPurpleGrad)" />
              <path d="M20 4v5h5" fill="#c4b5fd" />
              <path d="M12.5 23.5c-2.2 0-4-1.7-4-3.8 0-1.9 1.4-3.5 3.3-3.8.7-2 2.6-3.4 4.8-3.4 2.8 0 5.1 2.2 5.2 4.9 1.5.4 2.7 1.8 2.7 3.4 0 1.9-1.6 3.5-3.6 3.5h-8.4z" fill="#ffffff" />
            </svg>
          </span>
          <div className="dlv-brand-text">
            <strong>DigiLocker</strong>
            <span>Government of India</span>
          </div>
        </div>

        <span className="dlv-header-divider" aria-hidden="true" />

        <div className="dlv-title-block">
          <div className="dlv-title-row">
            <h4 className="dlv-title">Official DigiLocker Verification</h4>
            <span className={`dlv-status-badge ${badgeInfo.cls}`}>
              {badgeInfo.label}
            </span>
          </div>
          <p className="dlv-subtitle">
            Verify your identity securely using your DigiLocker account and get government-issued documents.
          </p>
        </div>
      </div>

      {/* 4-Step Horizontal Progress Stepper */}
      <div className="dlv-stepper" role="list" aria-label="DigiLocker verification workflow steps">
        <div className={`dlv-step ${step1Done ? 'is-active' : ''}`} role="listitem">
          <span className={`dlv-step-circle ${mobileStatus === 'MOBILE_VERIFIED' || step2Done ? 'is-done' : 'is-active'}`}>
            {mobileStatus === 'MOBILE_VERIFIED' || step2Done ? '✓' : '1'}
          </span>
          <span className="dlv-step-label">Enter Mobile Number</span>
        </div>

        <span className={`dlv-step-line ${step1Done ? 'is-filled' : ''}`} aria-hidden="true" />

        <div className={`dlv-step ${step2Done ? 'is-done' : mobileStatus === 'MOBILE_OTP_PENDING' ? 'is-active' : ''}`} role="listitem">
          <span className={`dlv-step-circle ${step2Done ? 'is-done' : mobileStatus === 'MOBILE_OTP_PENDING' ? 'is-active' : ''}`}>
            {step2Done ? '✓' : '2'}
          </span>
          <span className="dlv-step-label">Verify OTP</span>
        </div>

        <span className={`dlv-step-line ${step2Done ? 'is-filled' : ''}`} aria-hidden="true" />

        <div className={`dlv-step ${step3Done ? 'is-done' : step2Done ? 'is-active' : ''}`} role="listitem">
          <span className={`dlv-step-circle ${step3Done ? 'is-done' : ''}`}>
            {step3Done ? '✓' : '3'}
          </span>
          <span className="dlv-step-label">DigiLocker Consent</span>
        </div>

        <span className={`dlv-step-line ${step3Done ? 'is-filled' : ''}`} aria-hidden="true" />

        <div className={`dlv-step ${step4Done ? 'is-done' : step3Done ? 'is-active' : ''}`} role="listitem">
          <span className={`dlv-step-circle ${step4Done ? 'is-done' : ''}`}>
            {step4Done ? '✓' : '4'}
          </span>
          <span className="dlv-step-label">Fetch &amp; Verify Documents</span>
        </div>

        <span className={`dlv-stepper-pill ${allDocsVerified ? 'is-green' : 'is-neutral'}`}>
          {allDocsVerified ? '✓ Completed' : (isConfigured ? (isConnected ? 'Consent Granted' : 'Awaiting Auth') : 'Pending Config')}
        </span>
      </div>

      {/* Main 3-Column Interactive Box */}
      <div className="dlv-main-grid">
        {/* Column 1: Enter Mobile Number & Send OTP */}
        <div className="dlv-pane">
          <div className="dlv-pane-head">
            <span className="dlv-pane-icon" aria-hidden="true">📱</span>
            <strong>Verify with Mobile OTP</strong>
          </div>
          <p className="dlv-pane-desc">
            Enter your Aadhaar/DigiLocker linked mobile number to receive a One-Time Password (OTP).
          </p>
          <div className="dlv-mobile-row">
            <div className="dlv-mobile-input-wrap">
              <select
                className="dlv-cc-select"
                value={countryCode}
                onChange={(e) => setCountryCode(e.target.value)}
                aria-label="Country code"
              >
                <option value="+91">🇮🇳 +91</option>
              </select>
              <input
                type="tel"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={10}
                className="dlv-mobile-input"
                placeholder="9876543210"
                value={mobileInput}
                onChange={(e) => {
                  setStatusError('');
                  setMobileInput(sanitizeIndianMobileInput(e.target.value));
                }}
                aria-label="10-digit Indian mobile number"
                disabled={sendingOtp || verifyingOtp}
              />
            </div>
            <button
              type="button"
              className="dlv-purple-btn"
              onClick={handleSendMobileOtp}
              disabled={sendingOtp || verifyingOtp || cooldownLeft > 0}
            >
              {sendingOtp
                ? 'Sending...'
                : cooldownLeft > 0
                  ? `Resend (${cooldownLeft}s)`
                  : '➤ Send OTP'}
            </button>
          </div>
        </div>

        {/* Column 2: 6-Digit Boxed OTP Input */}
        <div className="dlv-pane">
          <div className="dlv-pane-head">
            <span className="dlv-pane-icon" aria-hidden="true">🔒</span>
            <strong>Enter OTP</strong>
          </div>
          <p className="dlv-pane-desc">
            {otpSentTo
              ? <>We&apos;ve sent a 6-digit OTP to <strong>{otpSentTo}</strong>.</>
              : 'Enter the 6-digit SMS OTP sent to verify your mobile number.'}
          </p>
          <div className="dlv-otp-row">
            <div className="dlv-otp-boxes" role="group" aria-label="6-digit OTP input">
              {otpDigits.map((digit, idx) => (
                <input
                  key={idx}
                  ref={(el) => { otpRefs.current[idx] = el; }}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  className="dlv-otp-box"
                  value={digit}
                  onChange={(e) => handleOtpBoxChange(idx, e.target.value)}
                  onKeyDown={(e) => handleOtpBoxKeyDown(idx, e)}
                  aria-label={`OTP digit ${idx + 1}`}
                  disabled={verifyingOtp || mobileStatus === 'MOBILE_VERIFIED'}
                />
              ))}
            </div>
            {mobileStatus === 'MOBILE_VERIFIED' ? (
              <span className="dlv-otp-check" title="OTP Verified" aria-label="OTP Verified">✓</span>
            ) : (
              <button
                type="button"
                className="dlv-otp-verify-btn"
                onClick={handleVerifyMobileOtp}
                disabled={verifyingOtp || otpCombined.length !== 6}
              >
                {verifyingOtp ? '...' : 'Verify'}
              </button>
            )}
          </div>
          {mobileStatus === 'MOBILE_VERIFIED' && (
            <div className="dlv-otp-verified-note" role="status">
              ✓ OTP Verified Successfully (Mobile only — complete Step 3/4 for identity verification)
            </div>
          )}
        </div>

        {/* Column 3: Official DigiLocker Verification Status / OAuth Trigger */}
        <div className={`dlv-status-card ${allDocsVerified ? 'is-verified' : !isConfigured ? 'is-unconfigured' : 'is-pending'}`}>
          {allDocsVerified ? (
            <>
              <div className="dlv-status-head">
                <span className="dlv-status-check" aria-hidden="true">✓</span>
                <div>
                  <strong>DigiLocker Connected &amp; Verified</strong>
                  <p>Your identity has been successfully authenticated with DigiLocker.</p>
                </div>
              </div>
              <div className="dlv-status-meta">
                📅 Last verified: {formatVerifiedTimestamp(verifiedTimestamp)}
              </div>
            </>
          ) : isConnected ? (
            <>
              <div className="dlv-status-head">
                <span className="dlv-status-icon" aria-hidden="true">🔗</span>
                <div>
                  <strong>DigiLocker Connected</strong>
                  <p>Fetch your issuer-signed Driving Licence, Aadhaar, or Passport to complete verification.</p>
                </div>
              </div>
              <div className="dlv-connect-actions">
                {dlVerifiedByIssuer ? (
                  <span className="doc-status-tag is-green">✓ DL Verified</span>
                ) : (
                  <button
                    type="button"
                    className="dlv-purple-btn dlv-btn-sm"
                    disabled={digiLoading}
                    onClick={() => handleFetchAndVerifyDoc('DL')}
                  >
                    Verify DL
                  </button>
                )}
                {aadhaarVerifiedByUidai ? (
                  <span className="doc-status-tag is-green">
                    {identityType === 'FOREIGN' ? '✓ Passport Verified' : '✓ Aadhaar Verified'}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="dlv-purple-btn dlv-btn-sm"
                    disabled={digiLoading}
                    onClick={() => handleFetchAndVerifyDoc(identityType === 'FOREIGN' ? 'PASSPORT' : 'AADHAAR')}
                  >
                    {identityType === 'FOREIGN' ? 'Verify Passport' : 'Verify Aadhaar'}
                  </button>
                )}
                <button
                  type="button"
                  className="dlv-outline-btn dlv-btn-sm"
                  disabled={digiLoading}
                  onClick={handleDisconnect}
                >
                  Disconnect
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="dlv-status-head">
                <span className="dlv-status-icon" aria-hidden="true">🛡️</span>
                <div>
                  <strong>{isConfigured ? 'Connect DigiLocker Account' : 'Not Configured'}</strong>
                  <p>
                    {isConfigured
                      ? 'Authorize RYVON via official MeriPehchaan OAuth 2.0 to fetch issuer-signed documents.'
                      : 'Official DigiLocker integration is not configured.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="dlv-purple-btn dlv-btn-sm"
                disabled={digiLoading}
                onClick={handleVerifyViaDigilocker}
              >
                {digiLoading ? 'Redirecting...' : '🔗 Verify via DigiLocker'}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Inline Feedback Messages */}
      {statusError && (
        <div className="dlv-alert is-error" role="alert">
          {statusError}
        </div>
      )}
      {statusSuccess && (
        <div className="dlv-alert is-success" role="status">
          ✓ {statusSuccess}
        </div>
      )}

      {/* Collapsible Linked Documents Drawer */}
      {showLinkedDrawer && (
        <div className="dlv-drawer" role="region" aria-label="DigiLocker Linked Documents">
          <div className="dlv-drawer-head">
            <strong>DigiLocker Issued Documents</strong>
            <button type="button" className="dlv-outline-btn dlv-btn-sm" onClick={() => setShowLinkedDrawer(false)}>
              Close
            </button>
          </div>
          {Array.isArray(linkedItems) && linkedItems.length > 0 ? (
            <ul className="dlv-linked-list">
              {linkedItems.map((it, idx) => (
                <li key={`${it.uri || idx}`} className="dlv-linked-item">
                  <div>
                    <strong>{it.name || it.doctype || 'Issued Document'}</strong>
                    <span>Issuer: {it.issuer || it.issuerid || 'Authorized Issuer'}</span>
                  </div>
                  <button
                    type="button"
                    className="dlv-purple-btn dlv-btn-sm"
                    disabled={digiLoading}
                    onClick={() =>
                      handleFetchAndVerifyDoc(
                        /ADHAR|AADHAAR/i.test(String(it.doctype || it.name || ''))
                          ? 'AADHAAR'
                          : /PASSP/i.test(String(it.doctype || it.name || ''))
                            ? 'PASSPORT'
                            : 'DL'
                      )
                    }
                  >
                    Authenticate
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="dlv-drawer-empty">
              No issuer documents retrieved yet. Connect an authorized DigiLocker account to view your linked records.
            </p>
          )}
        </div>
      )}

      {/* Collapsible Aadhaar Offline XML / ZIP + Share Code / Secure QR Panel */}
      {offlineAadhaarProps?.showAadhaarOffline && (
        <div className="dlv-drawer" role="region" aria-label="Aadhaar Offline XML or Secure QR Verification">
          <div className="dlv-drawer-head">
            <strong>UIDAI Aadhaar Offline XML / Secure QR Verification</strong>
            <button
              type="button"
              className="dlv-outline-btn dlv-btn-sm"
              onClick={() => offlineAadhaarProps.setShowAadhaarOffline(false)}
            >
              Close
            </button>
          </div>
          <div style={{ display: 'grid', gap: '8px' }}>
            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                value={offlineAadhaarProps.aadhaarMethod}
                onChange={(e) => offlineAadhaarProps.setAadhaarMethod(e.target.value)}
                className="dlv-select-input"
                aria-label="Aadhaar Offline Method"
              >
                <option value="OFFLINE_XML_ZIP">UIDAI Offline e-KYC ZIP + Share Code</option>
                <option value="OFFLINE_XML">UIDAI Offline e-KYC XML</option>
                <option value="SECURE_QR">UIDAI Secure QR Payload</option>
              </select>
              <input
                type="date"
                value={offlineAadhaarProps.dobInput}
                onChange={(e) => offlineAadhaarProps.setDobInput(e.target.value)}
                aria-label="Date of birth for Aadhaar matching"
                className="dlv-select-input"
              />
            </div>

            {offlineAadhaarProps.aadhaarMethod === 'OFFLINE_XML_ZIP' ? (
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
                <label className="dlv-outline-btn" style={{ cursor: 'pointer' }}>
                  {offlineAadhaarProps.aadhaarZipName ? `📦 ${offlineAadhaarProps.aadhaarZipName}` : '📦 Choose UIDAI .zip'}
                  <input
                    type="file"
                    accept=".zip,application/zip"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) offlineAadhaarProps.handleAadhaarZipSelected(f);
                      e.target.value = '';
                    }}
                  />
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  placeholder="4-digit Share Code"
                  value={offlineAadhaarProps.aadhaarShareCode}
                  onChange={(e) => offlineAadhaarProps.setAadhaarShareCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  aria-label="4-digit Aadhaar Share Code"
                  className="dlv-select-input"
                  style={{ width: '165px' }}
                />
              </div>
            ) : (
              <textarea
                rows={2}
                value={offlineAadhaarProps.aadhaarPayload}
                onChange={(e) => offlineAadhaarProps.setAadhaarPayload(e.target.value)}
                placeholder={
                  offlineAadhaarProps.aadhaarMethod === 'SECURE_QR'
                    ? 'Paste UIDAI Secure QR numeric payload (never enter raw 12-digit Aadhaar number)...'
                    : 'Paste signed <OfflinePaperlessKyc> XML content...'
                }
                className="dlv-textarea"
              />
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="dlv-purple-btn dlv-btn-sm"
                disabled={offlineAadhaarProps.submitting}
                onClick={offlineAadhaarProps.handleVerifyAadhaarOffline}
              >
                {offlineAadhaarProps.submitting ? 'Verifying Signature...' : 'Verify UIDAI Digital Signature'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Footer Action Bar */}
      <div className="dlv-footer">
        <div className="dlv-footer-left">
          <button
            type="button"
            className="dlv-outline-purple-btn"
            disabled={digiLoading}
            onClick={handleViewLinkedDocuments}
          >
            🔗 View Linked Documents
          </button>
          <button
            type="button"
            className="dlv-outline-btn"
            disabled={downloadingDoc}
            onClick={handleDownloadVerifiedDocuments}
          >
            {downloadingDoc ? 'Downloading...' : '⬇ Download Verified Documents'}
          </button>
        </div>

        <span className="dlv-footer-sep" aria-hidden="true" />

        <div className="dlv-footer-right">
          <button
            type="button"
            className="dlv-outline-btn"
            onClick={() => offlineAadhaarProps?.setShowAadhaarOffline((v) => !v)}
          >
            ⊞ Aadhaar Offline XML / QR
          </button>

          <span className={`dlv-uidai-badge ${aadhaarVerifiedByUidai ? 'is-verified' : 'is-pending'}`}>
            {aadhaarVerifiedByUidai ? '🛡️ Aadhaar Verified (UIDAI)' : '🛡️ Aadhaar Pending (UIDAI)'}
          </span>
        </div>
      </div>
    </section>
  );
}
