import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../utils/api';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';

function EyeToggleIcon({ visible }) {
  if (visible) {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

function LockPrefixIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

function PhoneQrIllustration() {
  return (
    <div className="as-qr-phone" aria-hidden="true">
      <div className="as-qr-phone-screen">
        <svg viewBox="0 0 36 36" width="34" height="34" fill="none">
          <rect x="2" y="2" width="11" height="11" stroke="#0b1424" strokeWidth="2.4" />
          <rect x="5.5" y="5.5" width="4" height="4" fill="#0b1424" />
          <rect x="23" y="2" width="11" height="11" stroke="#0b1424" strokeWidth="2.4" />
          <rect x="26.5" y="5.5" width="4" height="4" fill="#0b1424" />
          <rect x="2" y="23" width="11" height="11" stroke="#0b1424" strokeWidth="2.4" />
          <rect x="5.5" y="26.5" width="4" height="4" fill="#0b1424" />
          <rect x="16" y="16" width="4" height="4" fill="#0b1424" />
          <rect x="23" y="16" width="4" height="4" fill="#0b1424" />
          <rect x="16" y="23" width="4" height="4" fill="#0b1424" />
          <rect x="24" y="24" width="8" height="8" fill="#0b1424" />
        </svg>
      </div>
    </div>
  );
}

export default function AccountSecurityPanel({
  passwordForm,
  setPasswordForm,
  passwordLoading,
  passwordMsg,
  handleChangePassword,
}) {
  const { user, refreshMe, logoutAll } = useAuth();
  const { toast } = useToast();
  const [searchParams] = useSearchParams();

  const [emailTokenInput, setEmailTokenInput] = useState(searchParams.get('verifyEmail') || '');
  const [emailStatusMsg, setEmailStatusMsg] = useState('');
  const [showEmailVerifyBox, setShowEmailVerifyBox] = useState(false);

  const [phoneInput, setPhoneInput] = useState(user?.phone || '');
  const [phoneOtpInput, setPhoneOtpInput] = useState('');
  const [phoneStatusMsg, setPhoneStatusMsg] = useState('');
  const [showPhoneVerifyBox, setShowPhoneVerifyBox] = useState(false);

  const [mfaSetupData, setMfaSetupData] = useState(null);
  const [mfaCodeInput, setMfaCodeInput] = useState('');
  const [mfaMsg, setMfaMsg] = useState('');
  const [mfaLoading, setMfaLoading] = useState(false);

  const [showCurrentPw, setShowCurrentPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  const [localPwError, setLocalPwError] = useState('');

  const [sessions, setSessions] = useState([]);
  const [sessionsError, setSessionsError] = useState('');
  const [capabilities, setCapabilities] = useState({ emailConfigured: false, smsConfigured: false });

  useEffect(() => {
    if (user?.phone) setPhoneInput(user.phone);
  }, [user?.phone]);

  const loadSessions = useCallback(async () => {
    try {
      const [list, caps] = await Promise.all([
        api.get('/auth/sessions'),
        api.get('/auth/capabilities').catch(() => ({ emailConfigured: false, smsConfigured: false })),
      ]);
      setSessions(Array.isArray(list) ? list : []);
      if (caps) setCapabilities(caps);
      setSessionsError('');
    } catch (err) {
      setSessionsError(err.message || 'Unable to load active sessions.');
    }
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  const handleRequestEmailVerify = async () => {
    setEmailStatusMsg('');
    try {
      const res = await api.post('/auth/verify-email/request', {});
      if (res?.alreadyVerified) {
        setEmailStatusMsg('Email is already verified.');
        await refreshMe();
        return;
      }
      const devHint = res?.devVerificationToken ? ` (Dev sandbox token: ${res.devVerificationToken})` : '';
      if (res?.devVerificationToken) setEmailTokenInput(res.devVerificationToken);
      setEmailStatusMsg(`Verification status: ${res?.deliveryStatus || 'QUEUED'}${devHint}`);
      toast('Email verification requested.');
    } catch (err) {
      setEmailStatusMsg(err.message || 'Email verification request failed.');
    }
  };

  const handleConfirmEmailVerify = async (e) => {
    e.preventDefault();
    if (!emailTokenInput.trim()) return;
    try {
      await api.post('/auth/verify-email/confirm', { token: emailTokenInput.trim() });
      toast('Email verified!');
      setEmailStatusMsg('Email verified successfully.');
      setEmailTokenInput('');
      setShowEmailVerifyBox(false);
      await refreshMe();
    } catch (err) {
      setEmailStatusMsg(err.message || 'Invalid or expired verification token.');
    }
  };

  const handleRequestPhoneOtp = async () => {
    setPhoneStatusMsg('');
    if (!phoneInput.trim()) {
      setPhoneStatusMsg('Enter a valid phone number first.');
      return;
    }
    try {
      const res = await api.post('/auth/verify-phone/request', { phone: phoneInput.trim() });
      const devHint = res?.devOtp ? ` (Dev sandbox OTP: ${res.devOtp})` : '';
      if (res?.devOtp) setPhoneOtpInput(res.devOtp);
      setPhoneStatusMsg(`SMS OTP status: ${res?.deliveryStatus || 'QUEUED'}${devHint}`);
    } catch (err) {
      setPhoneStatusMsg(err.message || 'Phone verification SMS unavailable.');
    }
  };

  const handleConfirmPhoneOtp = async (e) => {
    e.preventDefault();
    if (!phoneOtpInput.trim()) return;
    try {
      await api.post('/auth/verify-phone/confirm', { token: phoneOtpInput.trim() });
      toast('Phone number verified!');
      setPhoneStatusMsg('Phone verified successfully.');
      setPhoneOtpInput('');
      setShowPhoneVerifyBox(false);
      await refreshMe();
    } catch (err) {
      setPhoneStatusMsg(err.message || 'Invalid or expired OTP.');
    }
  };

  const handleStartMfaSetup = async () => {
    setMfaMsg('');
    setMfaLoading(true);
    try {
      const res = await api.post('/auth/mfa/setup', {});
      setMfaSetupData(res);
    } catch (err) {
      setMfaMsg(err.message || 'Unable to start MFA setup.');
    } finally {
      setMfaLoading(false);
    }
  };

  const handleConfirmMfa = async (e) => {
    e.preventDefault();
    setMfaMsg('');
    setMfaLoading(true);
    try {
      await api.post('/auth/mfa/verify', { code: mfaCodeInput.trim() });
      toast('TOTP Two-Factor Authentication enabled!');
      setMfaSetupData(null);
      setMfaCodeInput('');
      setMfaMsg('TOTP 2FA is active on your account.');
      await refreshMe();
    } catch (err) {
      setMfaMsg(err.message || 'Invalid 6-digit authenticator code.');
    } finally {
      setMfaLoading(false);
    }
  };

  const handleDisableMfa = async () => {
    if (!mfaCodeInput.trim()) {
      setMfaMsg('Enter your current 6-digit authenticator code to disable MFA.');
      return;
    }
    setMfaLoading(true);
    try {
      await api.post('/auth/mfa/disable', { code: mfaCodeInput.trim() });
      toast('MFA disabled.');
      setMfaCodeInput('');
      setMfaMsg('MFA disabled.');
      await refreshMe();
    } catch (err) {
      setMfaMsg(err.message || 'Could not disable MFA.');
    } finally {
      setMfaLoading(false);
    }
  };

  const handleRevokeSession = async (sessionId) => {
    try {
      await api.delete(`/auth/sessions/${encodeURIComponent(sessionId)}`);
      toast('Session revoked.');
      await loadSessions();
    } catch (err) {
      toast(`⚠️ ${err.message || 'Failed to revoke session'}`);
    }
  };

  const newPw = passwordForm.newPassword || '';
  const pwRules = {
    minLen: newPw.length >= 8,
    upperLower: /[a-z]/.test(newPw) && /[A-Z]/.test(newPw),
    number: /\d/.test(newPw),
    special: /[^A-Za-z0-9]/.test(newPw),
  };

  const onSubmitPassword = (e) => {
    e.preventDefault();
    setLocalPwError('');
    if (!passwordForm.currentPassword || !passwordForm.newPassword) {
      setLocalPwError('Please fill in both current and new passwords.');
      return;
    }
    if (!pwRules.minLen || !pwRules.upperLower || !pwRules.number || !pwRules.special) {
      setLocalPwError('New password must meet all 4 password requirements below.');
      return;
    }
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      setLocalPwError('New passwords do not match.');
      return;
    }
    handleChangePassword(e);
  };

  const displayedPwError = localPwError || (passwordMsg.type === 'error' ? passwordMsg.text : '');
  const displayedPwSuccess = !localPwError && passwordMsg.type === 'success' ? passwordMsg.text : '';

  return (
    <section className="as-workspace" aria-label="Account, Contact Verification & Security">
      {/* PAGE HEADING */}
      <header className="as-header">
        <span className="as-header-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <polyline points="9 12 11.2 14.2 15.5 9.8" />
          </svg>
        </span>
        <div>
          <h2 className="as-title">Account, Contact Verification &amp; Security</h2>
          <p className="as-subtitle">
            Manage your account security, verify your contact details, set up authenticator MFA, and update your password.
          </p>
        </div>
      </header>

      {/* TWO-COLUMN MAIN LAYOUT */}
      <div className="as-main-grid">
        {/* LEFT COLUMN: CONTACT VERIFICATION STATES */}
        <div className="as-card as-left-card">
          <div className="as-card-head">
            <span className="as-card-badge-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <polyline points="9 12 11.2 14.2 15.5 9.8" />
              </svg>
            </span>
            <h3 className="as-card-title">Contact Verification States</h3>
          </div>

          {/* A. EMAIL VERIFICATION */}
          <div className={`as-contact-row ${user?.emailVerified ? 'is-verified' : ''}`}>
            <div className="as-contact-top">
              <div className="as-contact-left">
                <span className="as-contact-ico" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="2" y="4" width="20" height="16" rx="2" />
                    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                  </svg>
                </span>
                <div className="as-contact-copy">
                  <strong>Email Verification</strong>
                  <span>{user?.email || 'No email registered'}</span>
                </div>
              </div>

              {user?.emailVerified ? (
                <span className="as-verified-pill">✓ Verified</span>
              ) : (
                <button
                  type="button"
                  className="as-unverified-action"
                  onClick={() => setShowEmailVerifyBox((v) => !v)}
                >
                  {showEmailVerifyBox ? 'Close' : 'Verify Email'}
                </button>
              )}
            </div>

            {!user?.emailVerified && showEmailVerifyBox && (
              <div className="as-inline-verify-box">
                {!capabilities.emailConfigured ? (
                  <p className="as-inline-notice">
                    Email verification delivery is not configured on this server (<code>EMAIL_PROVIDER=unconfigured</code>).
                  </p>
                ) : (
                  <>
                    <button type="button" className="btn btn-outline btn-sm" onClick={handleRequestEmailVerify}>
                      Send Verification Token
                    </button>
                    <form onSubmit={handleConfirmEmailVerify} className="as-inline-form">
                      <input
                        type="text"
                        placeholder="Paste verification token"
                        className="as-inline-input"
                        value={emailTokenInput}
                        onChange={(e) => setEmailTokenInput(e.target.value)}
                      />
                      <button type="submit" className="btn btn-primary btn-sm">Confirm</button>
                    </form>
                  </>
                )}
                {emailStatusMsg && <div className="as-inline-status">{emailStatusMsg}</div>}
              </div>
            )}
          </div>

          {/* B. PHONE VERIFICATION */}
          <div className={`as-contact-row ${user?.phoneVerified ? 'is-verified' : ''}`}>
            <div className="as-contact-top">
              <div className="as-contact-left">
                <span className="as-contact-ico" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92z" />
                  </svg>
                </span>
                <div className="as-contact-copy">
                  <strong>Phone Verification</strong>
                  <span>{user?.phone || 'Phone not added'}</span>
                </div>
              </div>

              {user?.phoneVerified ? (
                <span className="as-verified-pill">✓ Verified</span>
              ) : (
                <button
                  type="button"
                  className="as-unverified-action"
                  onClick={() => setShowPhoneVerifyBox((v) => !v)}
                >
                  {showPhoneVerifyBox ? 'Close' : 'Verify Phone'}
                </button>
              )}
            </div>

            {!user?.phoneVerified && showPhoneVerifyBox && (
              <div className="as-inline-verify-box">
                {!capabilities.smsConfigured ? (
                  <p className="as-inline-notice">
                    SMS OTP delivery is not configured on this server (<code>SMS_PROVIDER=unconfigured</code>).
                  </p>
                ) : (
                  <>
                    <div className="as-inline-form">
                      <input
                        type="tel"
                        placeholder="+91 98765 43210"
                        className="as-inline-input"
                        value={phoneInput}
                        onChange={(e) => setPhoneInput(e.target.value)}
                      />
                      <button type="button" className="btn btn-outline btn-sm" onClick={handleRequestPhoneOtp}>
                        Send OTP
                      </button>
                    </div>
                    <form onSubmit={handleConfirmPhoneOtp} className="as-inline-form">
                      <input
                        type="text"
                        placeholder="6-digit OTP"
                        className="as-inline-input"
                        value={phoneOtpInput}
                        onChange={(e) => setPhoneOtpInput(e.target.value)}
                      />
                      <button type="submit" className="btn btn-primary btn-sm">Verify OTP</button>
                    </form>
                  </>
                )}
                {phoneStatusMsg && <div className="as-inline-status">{phoneStatusMsg}</div>}
              </div>
            )}
          </div>

          {/* C. AUTHENTICATOR MFA (TOTP) */}
          <div className="as-mfa-box">
            <div className="as-mfa-head">
              <div className="as-contact-left">
                <span className="as-contact-ico" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="M12 8v4" />
                    <circle cx="12" cy="15" r="0.8" fill="currentColor" />
                  </svg>
                </span>
                <div className="as-contact-copy">
                  <strong>Authenticator MFA (TOTP)</strong>
                  <span>Add an extra layer of security to your account.</span>
                </div>
              </div>

              <span className={`as-mfa-status-pill ${user?.mfaEnabled ? 'is-enabled' : ''}`}>
                <span className="as-mfa-dot" aria-hidden="true" />
                {user?.mfaEnabled ? 'Enabled' : 'Not Enabled'}
              </span>
            </div>

            <div className="as-mfa-body">
              <PhoneQrIllustration />
              <ul className="as-mfa-bullets">
                <li><span className="as-green-check" aria-hidden="true">✓</span> Use a time-based one-time password (TOTP).</li>
                <li><span className="as-green-check" aria-hidden="true">✓</span> Works with Google Authenticator, Microsoft Authenticator, etc.</li>
                <li><span className="as-green-check" aria-hidden="true">✓</span> Adds stronger protection to your RYVON account</li>
              </ul>
            </div>

            {!user?.mfaEnabled ? (
              <>
                {mfaSetupData && (
                  <div className="as-mfa-setup-panel">
                    <div className="as-mfa-secret-row">
                      <span>Setup Key:</span> <code>{mfaSetupData.secret}</code>
                    </div>
                    <form onSubmit={handleConfirmMfa} className="as-inline-form">
                      <input
                        type="text"
                        maxLength={6}
                        placeholder="Enter 6-digit TOTP code"
                        className="as-inline-input"
                        value={mfaCodeInput}
                        onChange={(e) => setMfaCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      />
                      <button type="submit" className="btn btn-primary btn-sm" disabled={mfaLoading}>
                        Confirm Code
                      </button>
                    </form>
                  </div>
                )}

                <button
                  type="button"
                  className="as-yellow-full-btn"
                  disabled={mfaLoading}
                  onClick={handleStartMfaSetup}
                >
                  <span>🛡️ Enable Authenticator (MFA)</span>
                  <span aria-hidden="true">→</span>
                </button>
              </>
            ) : (
              <div className="as-mfa-setup-panel">
                <div className="as-inline-form">
                  <input
                    type="text"
                    maxLength={6}
                    placeholder="Enter 6-digit code to disable MFA"
                    className="as-inline-input"
                    value={mfaCodeInput}
                    onChange={(e) => setMfaCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  />
                  <button type="button" className="btn btn-outline btn-sm" disabled={mfaLoading} onClick={handleDisableMfa}>
                    Disable MFA
                  </button>
                </div>
              </div>
            )}

            {mfaMsg && <div className="as-inline-status">{mfaMsg}</div>}
          </div>
        </div>

        {/* RIGHT COLUMN: CHANGE PASSWORD */}
        <div className="as-card as-right-card">
          <div className="as-pw-head">
            <span className="as-card-badge-ico" aria-hidden="true">
              <LockPrefixIcon />
            </span>
            <div>
              <h3 className="as-card-title">Change Password</h3>
              <p className="as-pw-desc">
                Update your password to keep your account secure. Use a strong password with at least 8 characters.
              </p>
            </div>
          </div>

          <form onSubmit={onSubmitPassword} className="as-pw-form" noValidate>
            {displayedPwError && (
              <div className="as-pw-alert is-error" role="alert">{displayedPwError}</div>
            )}
            {displayedPwSuccess && (
              <div className="as-pw-alert is-success" role="status">{displayedPwSuccess}</div>
            )}

            <div className="as-pw-field">
              <label className="as-pw-label" htmlFor="current-password-input">CURRENT PASSWORD</label>
              <div className="as-pw-input-wrap">
                <span className="as-pw-lock-ico"><LockPrefixIcon /></span>
                <input
                  id="current-password-input"
                  type={showCurrentPw ? 'text' : 'password'}
                  required
                  placeholder="Enter current password"
                  className="as-pw-input"
                  value={passwordForm.currentPassword}
                  onChange={(e) => {
                    setLocalPwError('');
                    setPasswordForm({ ...passwordForm, currentPassword: e.target.value });
                  }}
                />
                <button
                  type="button"
                  className="as-pw-eye-btn"
                  onClick={() => setShowCurrentPw((v) => !v)}
                  aria-label={showCurrentPw ? 'Hide current password' : 'Show current password'}
                >
                  <EyeToggleIcon visible={showCurrentPw} />
                </button>
              </div>
            </div>

            <div className="as-pw-field">
              <label className="as-pw-label" htmlFor="new-password-input">NEW PASSWORD (MIN. 8 CHARACTERS)</label>
              <div className="as-pw-input-wrap">
                <span className="as-pw-lock-ico"><LockPrefixIcon /></span>
                <input
                  id="new-password-input"
                  type={showNewPw ? 'text' : 'password'}
                  required
                  minLength={8}
                  placeholder="Enter new strong password"
                  className="as-pw-input"
                  value={passwordForm.newPassword}
                  onChange={(e) => {
                    setLocalPwError('');
                    setPasswordForm({ ...passwordForm, newPassword: e.target.value });
                  }}
                />
                <button
                  type="button"
                  className="as-pw-eye-btn"
                  onClick={() => setShowNewPw((v) => !v)}
                  aria-label={showNewPw ? 'Hide new password' : 'Show new password'}
                >
                  <EyeToggleIcon visible={showNewPw} />
                </button>
              </div>
            </div>

            <div className="as-pw-field">
              <label className="as-pw-label" htmlFor="confirm-password-input">CONFIRM NEW PASSWORD</label>
              <div className="as-pw-input-wrap">
                <span className="as-pw-lock-ico"><LockPrefixIcon /></span>
                <input
                  id="confirm-password-input"
                  type={showConfirmPw ? 'text' : 'password'}
                  required
                  placeholder="Re-enter new password"
                  className="as-pw-input"
                  value={passwordForm.confirmPassword}
                  onChange={(e) => {
                    setLocalPwError('');
                    setPasswordForm({ ...passwordForm, confirmPassword: e.target.value });
                  }}
                />
                <button
                  type="button"
                  className="as-pw-eye-btn"
                  onClick={() => setShowConfirmPw((v) => !v)}
                  aria-label={showConfirmPw ? 'Hide confirm password' : 'Show confirm password'}
                >
                  <EyeToggleIcon visible={showConfirmPw} />
                </button>
              </div>
            </div>

            <button type="submit" className="as-yellow-full-btn" disabled={passwordLoading}>
              <span>🔄 {passwordLoading ? 'Updating Password...' : 'Update Password'}</span>
            </button>
          </form>

          {/* PASSWORD REQUIREMENTS CARD */}
          <div className="as-pw-req-card">
            <div className="as-pw-req-head">
              <span className="as-pw-req-info" aria-hidden="true">i</span>
              <strong>Password Requirements</strong>
            </div>
            <ul className="as-pw-req-list">
              <li className={pwRules.minLen ? 'is-met' : ''}>
                <span className="as-green-check" aria-hidden="true">✓</span> At least 8 characters long
              </li>
              <li className={pwRules.upperLower ? 'is-met' : ''}>
                <span className="as-green-check" aria-hidden="true">✓</span> Include uppercase and lowercase letters
              </li>
              <li className={pwRules.number ? 'is-met' : ''}>
                <span className="as-green-check" aria-hidden="true">✓</span> Include at least one number
              </li>
              <li className={pwRules.special ? 'is-met' : ''}>
                <span className="as-green-check" aria-hidden="true">✓</span> Include at least one special character (e.g., @, #, $, %)
              </li>
            </ul>
          </div>
        </div>
      </div>

      {/* ACTIVE SESSIONS & DEVICES (COMPACT FOOTER CARD PRESERVING SESSION REVOCATION) */}
      <div className="as-sessions-card">
        <div className="as-sessions-head">
          <div>
            <strong>Active Sessions &amp; Devices</strong>
            <span>HttpOnly cookie sessions managed server-side.</span>
          </div>
          <button type="button" className="btn btn-outline btn-sm" onClick={logoutAll}>
            Revoke All Sessions &amp; Sign Out
          </button>
        </div>

        {sessionsError ? (
          <p className="as-inline-notice">{sessionsError}</p>
        ) : sessions.length === 0 ? (
          <p className="as-inline-notice">No active server sessions returned.</p>
        ) : (
          <div className="as-sessions-list">
            {sessions.map((s) => (
              <div key={s.id} className="as-session-row">
                <div>
                  <strong>{s.isCurrent ? 'Current Session' : 'Other Device'}</strong> — {s.userAgent || 'Unknown browser'}
                  <div className="as-session-meta">
                    Last active: {s.lastSeenAt ? new Date(s.lastSeenAt).toLocaleString() : '—'} • Expires: {s.expiresAt ? new Date(s.expiresAt).toLocaleDateString() : '—'}
                  </div>
                </div>
                {!s.isCurrent && (
                  <button type="button" className="btn btn-outline btn-sm" onClick={() => handleRevokeSession(s.id)}>
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
