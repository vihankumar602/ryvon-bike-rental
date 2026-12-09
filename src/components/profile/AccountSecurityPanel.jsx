import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../../utils/api';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';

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
  const [phoneInput, setPhoneInput] = useState(user?.phone || '');
  const [phoneOtpInput, setPhoneOtpInput] = useState('');
  const [phoneStatusMsg, setPhoneStatusMsg] = useState('');

  const [mfaSetupData, setMfaSetupData] = useState(null);
  const [mfaCodeInput, setMfaCodeInput] = useState('');
  const [mfaMsg, setMfaMsg] = useState('');

  const [sessions, setSessions] = useState([]);
  const [sessionsError, setSessionsError] = useState('');
  const [capabilities, setCapabilities] = useState({ emailConfigured: false, smsConfigured: false });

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
      await refreshMe();
    } catch (err) {
      setPhoneStatusMsg(err.message || 'Invalid or expired OTP.');
    }
  };

  const handleStartMfaSetup = async () => {
    setMfaMsg('');
    try {
      const res = await api.post('/auth/mfa/setup', {});
      setMfaSetupData(res);
    } catch (err) {
      setMfaMsg(err.message || 'Unable to start MFA setup.');
    }
  };

  const handleConfirmMfa = async (e) => {
    e.preventDefault();
    setMfaMsg('');
    try {
      await api.post('/auth/mfa/verify', { code: mfaCodeInput.trim() });
      toast('TOTP Two-Factor Authentication enabled!');
      setMfaSetupData(null);
      setMfaCodeInput('');
      setMfaMsg('TOTP 2FA is active on your account.');
      await refreshMe();
    } catch (err) {
      setMfaMsg(err.message || 'Invalid 6-digit authenticator code.');
    }
  };

  const handleDisableMfa = async () => {
    if (!mfaCodeInput.trim()) {
      setMfaMsg('Enter your current 6-digit authenticator code to disable MFA.');
      return;
    }
    try {
      await api.post('/auth/mfa/disable', { code: mfaCodeInput.trim() });
      toast('MFA disabled.');
      setMfaCodeInput('');
      setMfaMsg('MFA disabled.');
      await refreshMe();
    } catch (err) {
      setMfaMsg(err.message || 'Could not disable MFA.');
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

  return (
    <div className="rider-white-card" style={{ padding: '28px' }}>
      <h2 className="rider-card-title" style={{ fontSize: '22px' }}>Account, Contact Verification &amp; Security</h2>
      <p className="rider-card-subtitle" style={{ marginBottom: '22px' }}>
        Signing in never grants automatic email, phone, or KYC verification. Manage independent contact checks, authenticator MFA, active sessions, and password below.
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '20px', marginBottom: '24px' }}>
        {/* Contact Verification Box */}
        <div style={{ padding: '20px', borderRadius: '14px', border: '1px solid var(--line)', display: 'grid', gap: '14px' }}>
          <h3 style={{ margin: 0, fontSize: '16px' }}>Contact Verification States</h3>

          <div style={{ padding: '12px', borderRadius: '10px', border: '1px solid var(--line)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <strong style={{ fontSize: '13.5px' }}>Email: {user?.email || '—'}</strong>
              <span className={`credential-status-badge ${user?.emailVerified ? 'badge-green' : 'badge-yellow'}`}>
                {user?.emailVerified ? 'VERIFIED' : 'UNVERIFIED'}
              </span>
            </div>
            {!user?.emailVerified && (
              <div style={{ display: 'grid', gap: '8px' }}>
                {!capabilities.emailConfigured && (
                  <p className="muted" style={{ fontSize: '12px', margin: 0 }}>
                    Verification delivery is not configured on this server (`EMAIL_PROVIDER=unconfigured`).
                  </p>
                )}
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  disabled={!capabilities.emailConfigured}
                  onClick={handleRequestEmailVerify}
                >
                  Send Verification Token
                </button>
                <form onSubmit={handleConfirmEmailVerify} style={{ display: 'flex', gap: '6px' }}>
                  <input
                    type="text"
                    placeholder="Paste email token"
                    className="profile-modal-input"
                    value={emailTokenInput}
                    onChange={(e) => setEmailTokenInput(e.target.value)}
                    disabled={!capabilities.emailConfigured}
                  />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={!capabilities.emailConfigured}>
                    Confirm
                  </button>
                </form>
              </div>
            )}
            {emailStatusMsg && <div className="muted" style={{ fontSize: '12px', marginTop: '6px' }}>{emailStatusMsg}</div>}
          </div>

          <div style={{ padding: '12px', borderRadius: '10px', border: '1px solid var(--line)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <strong style={{ fontSize: '13.5px' }}>Phone Verification</strong>
              <span className={`credential-status-badge ${user?.phoneVerified ? 'badge-green' : 'badge-yellow'}`}>
                {user?.phoneVerified ? 'VERIFIED' : 'UNVERIFIED'}
              </span>
            </div>
            <div style={{ display: 'grid', gap: '8px' }}>
              {!capabilities.smsConfigured && (
                <p className="muted" style={{ fontSize: '12px', margin: 0 }}>
                  SMS OTP delivery is not configured on this server (`SMS_PROVIDER=unconfigured`).
                </p>
              )}
              <div style={{ display: 'flex', gap: '6px' }}>
                <input
                  type="tel"
                  placeholder="+91 98765 43210"
                  className="profile-modal-input"
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  disabled={!capabilities.smsConfigured}
                />
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  disabled={!capabilities.smsConfigured}
                  onClick={handleRequestPhoneOtp}
                >
                  Send OTP
                </button>
              </div>
              <form onSubmit={handleConfirmPhoneOtp} style={{ display: 'flex', gap: '6px' }}>
                <input
                  type="text"
                  placeholder="6-digit OTP"
                  className="profile-modal-input"
                  value={phoneOtpInput}
                  onChange={(e) => setPhoneOtpInput(e.target.value)}
                  disabled={!capabilities.smsConfigured}
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={!capabilities.smsConfigured}>
                  Verify OTP
                </button>
              </form>
            </div>
            {phoneStatusMsg && <div className="muted" style={{ fontSize: '12px', marginTop: '6px' }}>{phoneStatusMsg}</div>}
          </div>

          {/* TOTP MFA Box */}
          <div style={{ padding: '12px', borderRadius: '10px', border: '1px solid var(--line)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <strong style={{ fontSize: '13.5px' }}>Authenticator MFA (TOTP)</strong>
              <span className={`credential-status-badge ${user?.mfaEnabled ? 'badge-green' : 'badge-yellow'}`}>
                {user?.mfaEnabled ? 'ENABLED' : 'OFF'}
              </span>
            </div>
            {(user?.role === 'STAFF' || user?.role === 'ADMIN') && !user?.mfaEnabled && (
              <p style={{ fontSize: '12px', color: '#f59e0b', margin: '0 0 8px' }}>
                Required for Staff / Administrator operations.
              </p>
            )}
            {!user?.mfaEnabled ? (
              <div style={{ display: 'grid', gap: '8px' }}>
                <button type="button" className="btn btn-outline btn-sm" onClick={handleStartMfaSetup}>
                  Generate Authenticator Secret
                </button>
                {mfaSetupData && (
                  <div style={{ fontSize: '11.5px', padding: '8px', borderRadius: '8px', background: 'var(--paper)', border: '1px solid var(--line)', wordBreak: 'break-all' }}>
                    <div>Secret: <code>{mfaSetupData.secret}</code></div>
                    <div className="muted" style={{ marginTop: '4px' }}>URI: <code>{mfaSetupData.otpauthUri}</code></div>
                  </div>
                )}
                <form onSubmit={handleConfirmMfa} style={{ display: 'flex', gap: '6px' }}>
                  <input
                    type="text"
                    maxLength={6}
                    placeholder="Enter 6-digit TOTP"
                    className="profile-modal-input"
                    value={mfaCodeInput}
                    onChange={(e) => setMfaCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  />
                  <button type="submit" className="btn btn-primary btn-sm">Enable MFA</button>
                </form>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: '6px' }}>
                <input
                  type="text"
                  maxLength={6}
                  placeholder="6-digit code to disable"
                  className="profile-modal-input"
                  value={mfaCodeInput}
                  onChange={(e) => setMfaCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                />
                <button type="button" className="btn btn-outline btn-sm" onClick={handleDisableMfa}>Disable</button>
              </div>
            )}
            {mfaMsg && <div className="muted" style={{ fontSize: '12px', marginTop: '6px' }}>{mfaMsg}</div>}
          </div>
        </div>

        {/* Dedicated Change Password Form */}
        <form onSubmit={handleChangePassword} style={{ display: 'flex', flexDirection: 'column', gap: '14px', background: 'var(--paper)', padding: '20px', borderRadius: '14px', border: '1px solid var(--line)' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 700, margin: '0', color: 'var(--ink)' }}>Change Password</h3>
          <p style={{ fontSize: '13px', color: 'var(--ink-soft)', margin: 0 }}>Updating your password automatically revokes other active device sessions.</p>

          {passwordMsg.text && (
            <div
              style={{
                padding: '10px 14px',
                borderRadius: '8px',
                fontSize: '13px',
                fontWeight: 600,
                background: passwordMsg.type === 'success' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                border: `1px solid ${passwordMsg.type === 'success' ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                color: passwordMsg.type === 'success' ? '#10b981' : '#ef4444',
              }}
            >
              {passwordMsg.text}
            </div>
          )}

          <div>
            <label className="profile-modal-label" htmlFor="current-password-input">Current Password</label>
            <input
              id="current-password-input"
              type="password"
              required
              placeholder="Enter current password"
              className="profile-modal-input"
              value={passwordForm.currentPassword}
              onChange={(e) => setPasswordForm({ ...passwordForm, currentPassword: e.target.value })}
            />
          </div>

          <div>
            <label className="profile-modal-label" htmlFor="new-password-input">New Password (min. 8 characters)</label>
            <input
              id="new-password-input"
              type="password"
              required
              minLength={8}
              placeholder="Enter new strong password"
              className="profile-modal-input"
              value={passwordForm.newPassword}
              onChange={(e) => setPasswordForm({ ...passwordForm, newPassword: e.target.value })}
            />
          </div>

          <div>
            <label className="profile-modal-label" htmlFor="confirm-password-input">Confirm New Password</label>
            <input
              id="confirm-password-input"
              type="password"
              required
              placeholder="Re-enter new password"
              className="profile-modal-input"
              value={passwordForm.confirmPassword}
              onChange={(e) => setPasswordForm({ ...passwordForm, confirmPassword: e.target.value })}
            />
          </div>

          <button type="submit" className="btn btn-primary" style={{ width: 'fit-content' }} disabled={passwordLoading}>
            {passwordLoading ? 'Updating Password...' : 'Update Password →'}
          </button>
        </form>
      </div>

      {/* Active Sessions & Devices */}
      <div style={{ padding: '18px', borderRadius: '14px', border: '1px solid var(--line)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '16px' }}>Active Sessions &amp; Devices</h3>
            <p className="muted" style={{ margin: '2px 0 0', fontSize: '12px' }}>HttpOnly cookie sessions managed server-side.</p>
          </div>
          <button type="button" className="btn btn-outline btn-sm" onClick={logoutAll}>
            Revoke All Sessions &amp; Sign Out
          </button>
        </div>
        {sessionsError ? (
          <p className="muted" style={{ fontSize: '12.5px' }}>{sessionsError}</p>
        ) : sessions.length === 0 ? (
          <p className="muted" style={{ fontSize: '12.5px' }}>No active server sessions returned.</p>
        ) : (
          <div style={{ display: 'grid', gap: '8px' }}>
            {sessions.map((s) => (
              <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', border: '1px solid var(--line)', borderRadius: '10px', fontSize: '12.5px', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <strong>{s.isCurrent ? 'Current Session' : 'Other Device'}</strong> — {s.userAgent || 'Unknown browser'}
                  <div className="muted" style={{ fontSize: '11.5px' }}>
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
    </div>
  );
}
