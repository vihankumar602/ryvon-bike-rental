import React, { useMemo } from 'react';

function verifPill(verif, uploadedDoc) {
  const status = verif?.status;
  if (status === 'VERIFIED') return { text: 'Verified', cls: 'is-verified', icon: '✓' };
  if (status === 'REJECTED' || status === 'EXPIRED' || status === 'RESUBMISSION_REQUIRED') {
    return { text: status.replace(/_/g, ' '), cls: 'is-danger', icon: '!' };
  }
  if (status === 'NEEDS_MANUAL_REVIEW' || status === 'PENDING_PROVIDER' || status === 'PROVIDER_UNAVAILABLE' || uploadedDoc) {
    return { text: 'Under Review', cls: 'is-pending', icon: '⏳' };
  }
  return { text: 'Not Started', cls: 'is-idle', icon: '' };
}

import { useEffect as usePhoneOtpEffect, useState as usePhoneOtpState } from 'react';
import phoneOtpApi from '../../utils/api';
import {
  extractIndianLocalNumber,
  maskIndianPhone,
  sanitizeIndianMobileInput,
  validateIndianMobile,
} from '../../utils/phoneValidation';

export default function PersonalInfoPanel({
  user,
  profileData,
  emergencyContact,
  verifications = [],
  documents = [],
  onOpenEditProfile,
  onOpenEmergencyModal,
  onNavigateTab,
  onPhoneUpdated,
}) {
  const existingDigits = extractIndianLocalNumber(profileData?.phone || user?.phone || '');
  const [phoneInput, setPhoneInput] = usePhoneOtpState(existingDigits);
  const [otpInput, setOtpInput] = usePhoneOtpState('');
  const [isEditingPhone, setIsEditingPhone] = usePhoneOtpState(false);
  const [isOtpStep, setIsOtpStep] = usePhoneOtpState(false);
  const [phoneStatus, setPhoneStatus] = usePhoneOtpState(null);
  const [phoneError, setPhoneError] = usePhoneOtpState('');
  const [phoneSuccess, setPhoneSuccess] = usePhoneOtpState('');
  const [sendingOtp, setSendingOtp] = usePhoneOtpState(false);
  const [verifyingOtp, setVerifyingOtp] = usePhoneOtpState(false);
  const [cooldownLeft, setCooldownLeft] = usePhoneOtpState(0);
  const [activeOtpPhone, setActiveOtpPhone] = usePhoneOtpState('');

  usePhoneOtpEffect(() => {
    const nextDigits = extractIndianLocalNumber(profileData?.phone || user?.phone || '');
    if (!isEditingPhone) {
      setPhoneInput(nextDigits);
    }
  }, [profileData?.phone, user?.phone, isEditingPhone]);

  usePhoneOtpEffect(() => {
    let mounted = true;
    if (!user?.id) return undefined;
    phoneOtpApi.get('/phone/verification-status')
      .then((res) => {
        if (!mounted || !res) return;
        setPhoneStatus(res);
        if (res.activeTransaction?.resendAvailableAt) {
          const secs = Math.max(0, Math.ceil((new Date(res.activeTransaction.resendAvailableAt).getTime() - Date.now()) / 1000));
          if (secs > 0) setCooldownLeft(secs);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [user?.id, user?.phone, user?.phoneVerified]);

  usePhoneOtpEffect(() => {
    if (cooldownLeft <= 0) return undefined;
    const timer = setInterval(() => {
      setCooldownLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownLeft]);

  const effectiveVerified = Boolean(
    user?.phoneVerified && (phoneStatus ? phoneStatus.phoneVerified : true)
  );
  const effectiveStatus = phoneStatus?.status || (effectiveVerified ? 'VERIFIED' : (existingDigits ? 'PENDING' : 'NOT_ADDED'));
  const displayPhone = profileData?.phone || phoneStatus?.phone || '';

  const handleOpenPhoneFlow = (changeMode = false) => {
    setPhoneError('');
    setPhoneSuccess('');
    setOtpInput('');
    setPhoneInput(changeMode ? '' : existingDigits);
    setIsOtpStep(false);
    setIsEditingPhone(true);
  };

  const handleCancelPhoneFlow = () => {
    setIsEditingPhone(false);
    setIsOtpStep(false);
    setOtpInput('');
    setPhoneError('');
    setPhoneSuccess('');
    setPhoneInput(existingDigits);
  };

  const handlePhoneInputChange = (e) => {
    const raw = e.target.value;
    if (/[^0-9]/.test(raw)) {
      setPhoneError('Enter digits only (0-9). Alphabets and special characters are not allowed.');
    } else {
      setPhoneError('');
    }
    setPhoneSuccess('');
    setPhoneInput(sanitizeIndianMobileInput(raw));
  };

  const handleSendOtp = async (e) => {
    if (e) e.preventDefault();
    setPhoneError('');
    setPhoneSuccess('');

    const check = validateIndianMobile(phoneInput);
    if (!check.valid) {
      setPhoneError(check.error);
      return;
    }

    setSendingOtp(true);
    try {
      const currentDigits = extractIndianLocalNumber(displayPhone);
      if (effectiveVerified && currentDigits && currentDigits !== check.normalized) {
        await phoneOtpApi.put('/phone/change-number', {
          phone: check.normalized,
          countryCode: '+91',
        });
        await onPhoneUpdated?.();
      }

      const res = await phoneOtpApi.post('/phone/send-otp', {
        phone: check.normalized,
        countryCode: '+91',
      });

      setActiveOtpPhone(check.normalized);
      setIsOtpStep(true);
      setOtpInput('');
      setCooldownLeft(res?.cooldownSeconds || 45);
      setPhoneSuccess(`A 6-digit OTP has been sent to ${res?.phoneMasked || maskIndianPhone(check.normalized)}.`);
      setPhoneStatus((prev) => ({
        ...(prev || {}),
        status: 'PENDING',
        phoneVerified: false,
        phone: `+91 ${check.normalized}`,
        phoneMasked: res?.phoneMasked || maskIndianPhone(check.normalized),
        activeTransaction: {
          id: res?.transactionId,
          expiresAt: res?.expiresAt,
          resendAvailableAt: res?.resendAvailableAt,
          attemptsRemaining: 5,
        },
      }));
      await onPhoneUpdated?.();
    } catch (err) {
      if (err?.code === 'OTP_COOLDOWN' && err?.details?.retryAfterSeconds) {
        setCooldownLeft(err.details.retryAfterSeconds);
        setIsOtpStep(true);
        setActiveOtpPhone(check.normalized);
      }
      setPhoneError(err?.message || 'Unable to send OTP right now. Please try again.');
    } finally {
      setSendingOtp(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    if (e) e.preventDefault();
    setPhoneError('');
    setPhoneSuccess('');

    const cleanOtp = String(otpInput || '').replace(/\D/g, '').slice(0, 6);
    if (cleanOtp.length !== 6) {
      setPhoneError('Please enter the complete 6-digit OTP sent to your mobile.');
      return;
    }

    setVerifyingOtp(true);
    try {
      const target = activeOtpPhone || extractIndianLocalNumber(phoneInput || displayPhone);
      const res = await phoneOtpApi.post('/phone/verify-otp', {
        phone: target,
        otp: cleanOtp,
      });

      setPhoneStatus((prev) => ({
        ...(prev || {}),
        status: 'VERIFIED',
        phoneVerified: true,
        phoneVerifiedAt: res?.verifiedAt || new Date().toISOString(),
        phone: res?.user?.phone || `+91 ${target}`,
        activeTransaction: null,
      }));
      setIsOtpStep(false);
      setIsEditingPhone(false);
      setOtpInput('');
      setPhoneSuccess('Mobile number verified successfully.');
      await onPhoneUpdated?.();
    } catch (err) {
      if (err?.code === 'OTP_EXPIRED') {
        setPhoneStatus((prev) => (prev ? { ...prev, status: 'EXPIRED', phoneVerified: false } : prev));
      } else if (err?.code === 'MAX_OTP_ATTEMPTS') {
        setPhoneStatus((prev) => (prev ? { ...prev, status: 'FAILED', phoneVerified: false } : prev));
      }
      setPhoneError(err?.message || 'OTP verification failed. Please check the code and try again.');
    } finally {
      setVerifyingOtp(false);
    }
  };
  const dlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  const idVerif = verifications.find((v) => v.kind === 'IDENTITY');
  const dlDoc = documents.find((d) => d.documentKind === 'DRIVING_LICENCE_FRONT');
  const aadhaarDoc = documents.find((d) => d.documentKind === 'AADHAAR_CARD' || d.documentKind === 'PASSPORT');

  const dlPill = verifPill(dlVerif, dlDoc);
  const idPill = verifPill(idVerif, aadhaarDoc);

  // Genuine completion calculation across the 4 profile sections
  const { completedSections, completionPct, nextAction } = useMemo(() => {
    const basicDone = Boolean(profileData.name && profileData.email && profileData.phone && profileData.gender);
    const contactDone = Boolean(profileData.location);
    const emergencyDone = Boolean(emergencyContact.name && emergencyContact.phone);
    const verifDone = Boolean(dlVerif?.status === 'VERIFIED' || idVerif?.status === 'VERIFIED');

    const count = [basicDone, contactDone, emergencyDone, verifDone].filter(Boolean).length;
    const pct = Math.round((count / 4) * 100);

    let next = onOpenEditProfile;
    if (!basicDone || !contactDone) next = onOpenEditProfile;
    else if (!emergencyDone) next = onOpenEmergencyModal;
    else if (!verifDone) next = () => onNavigateTab && onNavigateTab('documents');

    return { completedSections: count, completionPct: pct, nextAction: next };
  }, [profileData, emergencyContact, dlVerif, idVerif, onOpenEditProfile, onOpenEmergencyModal, onNavigateTab]);

  // SVG progress donut geometry (52x52 viewBox, r=20)
  const radius = 20;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (completionPct / 100) * circumference;

  const hasEmergency = Boolean(emergencyContact.name || emergencyContact.phone);

  return (
    <div className="pi-workspace">
      {/* E. PAGE HEADING + PROFILE COMPLETION BAR */}
      <div className="pi-header-row">
        <div className="pi-heading-group">
          <div className="pi-heading-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
              <circle cx="12" cy="7" r="4" />
            </svg>
          </div>
          <div>
            <h2 className="pi-page-title">Personal Information</h2>
            <p className="pi-page-sub">Manage your identity, contact details, address and emergency information.</p>
          </div>
        </div>

        <div className="pi-completion-card">
          <div className="pi-ring-wrap" aria-label={`Profile completion ${completionPct}%`}>
            <svg viewBox="0 0 52 52" className="pi-ring-svg">
              <circle cx="26" cy="26" r={radius} className="pi-ring-track" />
              <circle
                cx="26"
                cy="26"
                r={radius}
                className="pi-ring-fill"
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
              />
            </svg>
            <span className="pi-ring-label">{completionPct}%</span>
          </div>

          <div className="pi-completion-meta">
            <strong className="pi-completion-title">Profile Completion</strong>
            <span className="pi-completion-sub">{completedSections} of 4 sections completed</span>
          </div>

          <button type="button" className="pi-complete-btn" onClick={nextAction}>
            Complete Profile →
          </button>
        </div>
      </div>

      {/* MAIN TWO-COLUMN ASYMMETRIC BENTO GRID */}
      <div className="pi-bento-grid">
        {/* LEFT COLUMN: Basic Details + Verification Status */}
        <div className="pi-col-stack">
          {/* F. BASIC DETAILS CARD */}
          <section className="rp-card pi-card pi-basic-card" aria-label="Basic Details">
            <div className="rp-card-head">
              <div className="rp-card-head-left">
                <span className="rp-head-icon is-amber" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                    <circle cx="12" cy="7" r="4" />
                  </svg>
                </span>
                <div>
                  <h3 className="rp-card-title">Basic Details</h3>
                  <p className="rp-card-sub">Your primary identity information.</p>
                </div>
              </div>
              <button type="button" className="rp-pill-btn" onClick={onOpenEditProfile}>
                <span>✏️</span> Edit Details
              </button>
            </div>

            <div className="pi-detail-rows">
              <div className="pi-detail-row">
                <span className="pi-detail-lbl"><span aria-hidden="true">👤</span> Full Name</span>
                <strong className="pi-detail-val">{profileData.name || <em className="pi-empty-val">Not added</em>}</strong>
                <span />
              </div>

              <div className="pi-detail-row">
                <span className="pi-detail-lbl"><span aria-hidden="true">✉️</span> Email Address</span>
                <strong className="pi-detail-val pi-truncate" title={profileData.email}>{profileData.email || <em className="pi-empty-val">Not added</em>}</strong>
                <span className={`pi-inline-badge ${user?.emailVerified ? 'is-green' : 'is-slate'}`}>
                  {user?.emailVerified ? '✓ Verified' : 'Unverified'}
                </span>
              </div>

              <div className="pi-detail-row pi-phone-detail-row">
                <span className="pi-detail-lbl"><span aria-hidden="true">📞</span> Phone Number</span>
                <span className="pi-detail-val">
                  {displayPhone ? (
                    <strong>{existingDigits ? `+91 ${existingDigits}` : displayPhone}</strong>
                  ) : (
                    <em className="pi-empty-val">Not added</em>
                  )}
                </span>
                <div className="pi-phone-actions">
                  {effectiveVerified ? (
                    <>
                      <span className="pi-inline-badge is-green">✓ Verified</span>
                      {!isEditingPhone && (
                        <button
                          type="button"
                          className="rp-pill-btn pi-phone-action-btn"
                          onClick={() => handleOpenPhoneFlow(true)}
                        >
                          Change
                        </button>
                      )}
                    </>
                  ) : displayPhone ? (
                    <>
                      <span className={`pi-inline-badge ${effectiveStatus === 'EXPIRED' || effectiveStatus === 'FAILED' ? 'is-amber' : 'is-slate'}`}>
                        {effectiveStatus === 'EXPIRED' ? 'Expired' : effectiveStatus === 'FAILED' ? 'Failed' : 'Unverified'}
                      </span>
                      {!isEditingPhone && (
                        <>
                          <button
                            type="button"
                            className="rp-pill-btn pi-phone-action-btn"
                            onClick={() => handleOpenPhoneFlow(false)}
                          >
                            Verify
                          </button>
                          <button
                            type="button"
                            className="rp-pill-btn pi-phone-action-btn"
                            onClick={() => handleOpenPhoneFlow(true)}
                          >
                            Change
                          </button>
                        </>
                      )}
                    </>
                  ) : (
                    !isEditingPhone && (
                      <button
                        type="button"
                        className="rp-pill-btn pi-phone-action-btn"
                        onClick={() => handleOpenPhoneFlow(false)}
                      >
                        Verify
                      </button>
                    )
                  )}
                </div>
              </div>

              {(isEditingPhone || phoneSuccess) && (
                <div className="pi-phone-inline-box">
                  {phoneSuccess && !isEditingPhone && (
                    <div className="pi-phone-feedback is-success" role="status">
                      {phoneSuccess}
                    </div>
                  )}

                  {isEditingPhone && (
                    <>
                      <div className="pi-phone-input-group">
                        <span className="pi-phone-prefix" aria-label="India country code">+91</span>
                        <input
                          type="tel"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          maxLength={10}
                          autoComplete="tel-national"
                          className="pi-phone-input"
                          placeholder="Enter 10-digit mobile number"
                          value={phoneInput}
                          onChange={handlePhoneInputChange}
                          aria-label="10-digit Indian mobile number"
                          disabled={sendingOtp || verifyingOtp}
                        />
                        <button
                          type="button"
                          className="rp-pill-btn pi-phone-send-btn"
                          onClick={handleSendOtp}
                          disabled={sendingOtp || verifyingOtp || (isOtpStep && cooldownLeft > 0)}
                        >
                          {sendingOtp
                            ? 'Sending...'
                            : isOtpStep
                              ? (cooldownLeft > 0 ? `Resend in ${cooldownLeft}s` : 'Resend OTP')
                              : 'Send OTP'}
                        </button>
                        <button
                          type="button"
                          className="rp-pill-btn pi-phone-cancel-btn"
                          onClick={handleCancelPhoneFlow}
                          disabled={sendingOtp || verifyingOtp}
                        >
                          Cancel
                        </button>
                      </div>

                      {effectiveVerified && (
                        <div className="pi-phone-hint">
                          Changing your verified mobile number clears its verified status until the new number completes OTP verification.
                        </div>
                      )}

                      {isOtpStep && (
                        <div className="pi-otp-row">
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            maxLength={6}
                            autoComplete="one-time-code"
                            className="pi-otp-input"
                            placeholder="Enter 6-digit OTP"
                            value={otpInput}
                            onChange={(e) => {
                              setPhoneError('');
                              setOtpInput(String(e.target.value || '').replace(/\D/g, '').slice(0, 6));
                            }}
                            aria-label="6-digit SMS OTP"
                            disabled={verifyingOtp}
                          />
                          <button
                            type="button"
                            className="rp-pill-btn pi-otp-verify-btn"
                            onClick={handleVerifyOtp}
                            disabled={verifyingOtp || otpInput.length !== 6}
                          >
                            {verifyingOtp ? 'Verifying...' : 'Verify OTP'}
                          </button>
                          <span className="pi-phone-hint">
                            Sent to {maskIndianPhone(activeOtpPhone || phoneInput)}. Expires in 5 minutes.
                          </span>
                        </div>
                      )}

                      {phoneError && (
                        <div className="pi-phone-feedback is-error" role="alert">
                          {phoneError}
                        </div>
                      )}
                      {phoneSuccess && (
                        <div className="pi-phone-feedback is-success" role="status">
                          {phoneSuccess}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              <div className="pi-detail-row">
                <span className="pi-detail-lbl"><span aria-hidden="true">⚧</span> Gender</span>
                <span className="pi-detail-val">
                  {profileData.gender ? <strong>{profileData.gender}</strong> : <em className="pi-empty-val">Not added</em>}
                </span>
                <span />
              </div>

              <div className="pi-detail-row">
                <span className="pi-detail-lbl"><span aria-hidden="true">📅</span> Date of Birth</span>
                <span className="pi-detail-val">
                  {user?.dateOfBirth ? <strong>{user.dateOfBirth}</strong> : <em className="pi-empty-val">Not added</em>}
                </span>
                <span />
              </div>

              <div className="pi-detail-row last">
                <span className="pi-detail-lbl"><span aria-hidden="true">👑</span> Member Since</span>
                <strong className="pi-detail-val">{profileData.since}</strong>
                <span />
              </div>
            </div>
          </section>

          {/* I. VERIFICATION STATUS CARD */}
          <section className="rp-card pi-card" aria-label="Verification Status">
            <div className="rp-card-head">
              <div className="rp-card-head-left">
                <span className="rp-head-icon is-green" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <polyline points="9 12 11 14 15 10" />
                  </svg>
                </span>
                <div>
                  <h3 className="rp-card-title">Verification Status</h3>
                  <p className="rp-card-sub">Your identity and documents verification.</p>
                </div>
              </div>
              <button type="button" className="rp-pill-btn" onClick={() => onNavigateTab('documents')}>
                View Documents →
              </button>
            </div>

            <div className="pi-verif-boxes">
              <div className="pi-verif-mini-card">
                <div className="pi-verif-ico">
                  <img
                    src="/assets/documents/driving-licence-symbol.png"
                    alt="Driving Licence symbol"
                    className="rp-doc-symbol-img"
                  />
                </div>
                <div className="pi-verif-meta">
                  <strong className="pi-verif-name">Driving Licence (MCWG)</strong>
                  <span className={`pi-inline-badge ${dlPill.cls}`}>
                    {dlPill.icon && <span>{dlPill.icon}</span>} {dlPill.text}
                  </span>
                </div>
              </div>

              <div className="pi-verif-mini-card">
                <div className="pi-verif-ico">
                  <img
                    src={idVerif?.riderResidency === 'FOREIGN' ? '/assets/documents/passport-symbol.jpg' : '/assets/documents/aadhaar-symbol.jpg'}
                    alt={idVerif?.riderResidency === 'FOREIGN' ? 'Passport symbol' : 'Aadhaar Card symbol'}
                    className="rp-doc-symbol-img"
                  />
                </div>
                <div className="pi-verif-meta">
                  <strong className="pi-verif-name">{idVerif?.riderResidency === 'FOREIGN' ? 'Passport / National ID' : 'Aadhaar Card'}</strong>
                  <span className={`pi-inline-badge ${idPill.cls}`}>
                    {idPill.icon && <span>{idPill.icon}</span>} {idPill.text}
                  </span>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN: Contact & Address + Emergency Contact + Quick Actions */}
        <div className="pi-col-stack">
          {/* G. CONTACT & ADDRESS CARD */}
          <section className="rp-card pi-card" aria-label="Contact and Address">
            <div className="rp-card-head">
              <div className="rp-card-head-left">
                <span className="rp-head-icon is-amber" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                    <circle cx="12" cy="10" r="3" />
                  </svg>
                </span>
                <div>
                  <h3 className="rp-card-title">Contact &amp; Address</h3>
                  <p className="rp-card-sub">Your current location and address details.</p>
                </div>
              </div>
              <button type="button" className="rp-pill-btn" onClick={onOpenEditProfile}>
                <span>✏️</span> Edit
              </button>
            </div>

            <div className="pi-contact-split">
              <div className="pi-contact-rows">
                <div className="pi-contact-row">
                  <span className="pi-detail-lbl"><span aria-hidden="true">📍</span> Location</span>
                  <span className="pi-detail-val">
                    {profileData.location ? <strong>{profileData.location}</strong> : <em className="pi-empty-val">Not added</em>}
                  </span>
                </div>
                <div className="pi-contact-row last">
                  <span className="pi-detail-lbl"><span aria-hidden="true">🏠</span> Address</span>
                  <span className="pi-detail-val">
                    {user?.address ? <strong>{user.address}</strong> : <em className="pi-empty-val">Not added</em>}
                  </span>
                </div>
              </div>

              <div className="pi-map-card" aria-hidden="true">
                <svg viewBox="0 0 120 74" className="pi-map-svg">
                  <rect width="120" height="74" rx="10" fill="#eef2f7" />
                  <path d="M0 24 L42 18 L86 30 L120 20" stroke="#ffffff" strokeWidth="6" fill="none" />
                  <path d="M0 54 L52 46 L120 58" stroke="#ffffff" strokeWidth="5" fill="none" />
                  <path d="M36 0 L48 74 M82 0 L74 74" stroke="#ffffff" strokeWidth="5" fill="none" />
                  <rect x="10" y="30" width="22" height="14" rx="3" fill="#dbeafe" opacity="0.7" />
                  <rect x="86" y="34" width="24" height="16" rx="3" fill="#dcfce7" opacity="0.8" />
                  <ellipse cx="60" cy="54" rx="10" ry="3.5" fill="rgba(15,23,42,0.16)" />
                  <path d="M60 16 C51 16 45 23 45 31 C45 41 60 53 60 53 C60 53 75 41 75 31 C75 23 69 16 60 16 Z" fill="#f59e0b" />
                  <circle cx="60" cy="31" r="5.5" fill="#ffffff" />
                </svg>
              </div>
            </div>
          </section>

          {/* H. EMERGENCY CONTACT CARD */}
          <section className="rp-card pi-card" aria-label="Emergency Contact">
            <div className="rp-card-head">
              <div className="rp-card-head-left">
                <span className="rp-head-icon is-amber" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                  </svg>
                </span>
                <div>
                  <h3 className="rp-card-title">Emergency Contact</h3>
                  <p className="rp-card-sub">In case of any incident during your ride.</p>
                </div>
              </div>
              <button type="button" className="rp-pill-btn" onClick={onOpenEmergencyModal}>
                <span>✏️</span> Edit
              </button>
            </div>

            {hasEmergency ? (
              <div className="pi-emergency-populated">
                <div className="pi-emg-row">
                  <span aria-hidden="true">👤</span>
                  <strong>
                    {emergencyContact.name || 'Primary Contact'}
                    {emergencyContact.relationship ? ` (${emergencyContact.relationship})` : ''}
                  </strong>
                </div>
                <div className="pi-emg-row">
                  <span aria-hidden="true">📞</span>
                  <span>{emergencyContact.phone || 'Not added'}</span>
                </div>
              </div>
            ) : (
              <div className="pi-emergency-empty">
                <span className="pi-emg-info-dot" aria-hidden="true">i</span>
                <span>No emergency contact added yet. Click &apos;Edit&apos; to configure your primary contact.</span>
              </div>
            )}
          </section>

          {/* J. QUICK ACTIONS CARD */}
          <section className="rp-card pi-card" aria-label="Quick Actions">
            <div className="rp-card-head">
              <div className="rp-card-head-left">
                <span className="rp-head-icon is-amber" aria-hidden="true">⚡</span>
                <div>
                  <h3 className="rp-card-title">Quick Actions</h3>
                  <p className="rp-card-sub">Keep your profile updated and secure.</p>
                </div>
              </div>
            </div>

            <div className="pi-quick-grid">
              <button type="button" className="rp-quick-tile is-featured" onClick={onOpenEditProfile}>
                <span className="rp-quick-ico" aria-hidden="true">✏️</span>
                <span>Edit Profile</span>
              </button>

              <button type="button" className="rp-quick-tile" onClick={() => onNavigateTab('documents')}>
                <span className="rp-quick-ico" aria-hidden="true">📄</span>
                <span>Update Documents</span>
              </button>

              <button type="button" className="rp-quick-tile" onClick={() => onNavigateTab('settings')}>
                <span className="rp-quick-ico" aria-hidden="true">🔒</span>
                <span>Account Security</span>
              </button>

              <button type="button" className="rp-quick-tile" onClick={() => onNavigateTab('preferences')}>
                <span className="rp-quick-ico" aria-hidden="true">🔔</span>
                <span>Notification Preferences</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
