import React, { useState, useEffect } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import api from '../utils/api';

export default function Login() {
  const { login, completeMfaLogin } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // TOTP MFA challenge state (when user/staff has 2FA enabled)
  const [mfaChallengeToken, setMfaChallengeToken] = useState('');
  const [mfaCode, setMfaCode] = useState('');

  // Forgot / Reset Password state (2-step token request + confirm; only active when email delivery is configured)
  const [recoveryAvailable, setRecoveryAvailable] = useState(null);
  const [showForgotModal, setShowForgotModal] = useState(false);

  useEffect(() => {
    let active = true;
    api.get('/auth/capabilities')
      .then((caps) => {
        if (active && caps) setRecoveryAvailable(Boolean(caps.recoveryAvailable));
      })
      .catch(() => {
        if (active) setRecoveryAvailable(false);
      });
    return () => { active = false; };
  }, []);
  const [resetStep, setResetStep] = useState('request'); // 'request' | 'confirm'
  const [resetEmail, setResetEmail] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [showResetConfirmPassword, setShowResetConfirmPassword] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [resetError, setResetError] = useState('');
  const [resetSuccess, setResetSuccess] = useState('');

  const completeNavigation = (loggedInUser) => {
    toast(`Welcome back, ${loggedInUser?.name || 'Rider'}!`);
    const redirectParam = searchParams.get('redirect');
    const hasPendingBooking = sessionStorage.getItem('ryvon-pending-booking');
    if (redirectParam) {
      navigate(redirectParam);
    } else if (hasPendingBooking) {
      try {
        const pb = JSON.parse(hasPendingBooking);
        if (pb && pb.redirectUrl) {
          navigate(pb.redirectUrl);
          return;
        }
        if (pb && pb.bikeId) {
          navigate(`/booking?bike=${pb.bikeId}&step=3`);
          return;
        }
      } catch {}
      navigate('/booking?step=3');
    } else {
      navigate('/');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');

    if (mfaChallengeToken) {
      const res = await completeMfaLogin(mfaChallengeToken, mfaCode.trim(), rememberMe);
      setLoading(false);
      if (res.success) {
        completeNavigation(res.user);
      } else {
        setError(res.error || 'Invalid authenticator code.');
      }
      return;
    }

    if (!email || !password) {
      setLoading(false);
      return;
    }

    const res = await login(email, password, rememberMe);
    setLoading(false);

    if (res.mfaRequired && res.challengeToken) {
      setMfaChallengeToken(res.challengeToken);
      setMfaCode('');
      return;
    }

    if (res.success) {
      completeNavigation(res.user);
    } else {
      setError(res.error || 'Invalid credentials. Please verify your email and password.');
    }
  };

  const handleRequestResetToken = async (e) => {
    e.preventDefault();
    if (!resetEmail.trim()) {
      setResetError('Please enter your registered email address.');
      return;
    }
    setResetLoading(true);
    setResetError('');
    setResetSuccess('');
    try {
      const res = await api.post('/auth/forgot-password', { email: resetEmail.trim() });
      setResetLoading(false);
      const devHint = res?.devResetToken ? ` (Dev sandbox token: ${res.devResetToken})` : '';
      if (res?.devResetToken) {
        setResetToken(res.devResetToken);
      }
      setResetSuccess((res?.message || 'If an account matches this email, password reset instructions have been sent.') + devHint);
      setResetStep('confirm');
    } catch (err) {
      setResetLoading(false);
      setResetError(err.message || 'Unable to process reset request. Please try again later.');
    }
  };

  const handleResetSubmit = async (e) => {
    e.preventDefault();
    if (!resetToken.trim() || !resetNewPassword || !resetConfirmPassword) {
      setResetError('Please enter the reset token and your new password.');
      return;
    }
    if (resetNewPassword.length < 8) {
      setResetError('Password must be at least 8 characters long.');
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setResetError('Passwords do not match. Please re-enter.');
      return;
    }

    setResetLoading(true);
    setResetError('');
    setResetSuccess('');

    try {
      const res = await api.post('/auth/reset-password', {
        token: resetToken.trim(),
        newPassword: resetNewPassword,
      });
      setResetLoading(false);
      const msg = res?.message || 'Password has been updated!';
      setResetSuccess(msg);
      toast('Password reset successfully! You can now sign in.');
      if (resetEmail.trim()) setEmail(resetEmail.trim());
      setPassword(resetNewPassword);
      setError('');
      setTimeout(() => {
        setShowForgotModal(false);
        setResetSuccess('');
        setResetStep('request');
        setResetToken('');
      }, 1400);
    } catch (err) {
      setResetLoading(false);
      setResetError(err.message || 'Invalid or expired reset token.');
    }
  };

  return (
    <main id="app" tabIndex="-1">
      <section className="auth-fullscreen-cinematic">
        {/* Subtle golden ambient glow beneath navbar */}
        <div className="auth-golden-beam" aria-hidden="true"></div>

        {/* Delicate background overlay for card contrast and landscape vibrancy */}
        <div className="auth-cinematic-scrim" aria-hidden="true"></div>

        <div className="auth-signin-layout">
          {/* Central-Left Promotional Brand Composition */}
          <div className="auth-hero-promo">
            <div className="auth-hero-eyebrow">
              <span className="eyebrow-line" aria-hidden="true"></span>
              <span>EXPLORE INDIA ON TWO WHEELS</span>
              <span className="eyebrow-line" aria-hidden="true"></span>
            </div>

            <h1 className="auth-hero-headline">
              <span className="headline-line-white">Ride. Explore.</span>
              <span className="headline-line-gold">
                Belong.
                <svg className="hero-gold-swoosh" viewBox="0 0 240 22" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                  <path d="M 2 12 Q 110 22 238 2 Q 120 17 2 12 Z" fill="#f59e0b" />
                </svg>
              </span>
            </h1>

            <p className="auth-hero-subtitle">Your journey, our passion.</p>

            <div className="auth-hero-features-row">
              <div className="auth-hero-feature-item">
                <div className="feature-icon-box">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#f59e0b" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                    <polyline points="9 12 11 14 15 10"></polyline>
                  </svg>
                </div>
                <span className="feature-label">Secure<br />Access</span>
              </div>

              <div className="feature-vertical-divider" aria-hidden="true"></div>

              <div className="auth-hero-feature-item">
                <div className="feature-icon-box">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#f59e0b" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                    <line x1="16" y1="2" x2="16" y2="6"></line>
                    <line x1="8" y1="2" x2="8" y2="6"></line>
                    <line x1="3" y1="10" x2="21" y2="10"></line>
                    <circle cx="8" cy="14" r="1" fill="#f59e0b"></circle>
                    <circle cx="12" cy="14" r="1" fill="#f59e0b"></circle>
                    <circle cx="16" cy="14" r="1" fill="#f59e0b"></circle>
                    <circle cx="8" cy="18" r="1" fill="#f59e0b"></circle>
                    <circle cx="12" cy="18" r="1" fill="#f59e0b"></circle>
                    <circle cx="16" cy="18" r="1" fill="#f59e0b"></circle>
                  </svg>
                </div>
                <span className="feature-label">Manage<br />Bookings</span>
              </div>

              <div className="feature-vertical-divider" aria-hidden="true"></div>

              <div className="auth-hero-feature-item">
                <div className="feature-icon-box">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="#f59e0b" stroke="#f59e0b" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 0 1 0-5 2.5 2.5 0 0 1 0 5z" />
                  </svg>
                </div>
                <span className="feature-label">Track<br />Journeys</span>
              </div>
            </div>
          </div>

          {/* Right-Aligned Compact Member Sign In Card */}
          <div className="auth-card-glassmorphic">
            <div className="auth-card-head">
              <span className="auth-badge-gold">👑 RIDER CIRCLE ACCESS</span>
              <h2 className="auth-card-heading">
                Member <span className="gold-italic">Sign In</span>
              </h2>
              <p className="auth-card-sub">
                Enter your credentials to manage active bookings, digital keys &amp; telemetry.
              </p>
            </div>

            {error && (
              <div id="auth-alert" className="auth-alert auth-alert-error" role="alert">
                <span className="auth-alert-icon">⚠️</span>
                <span>{error}</span>
              </div>
            )}

            <form id="auth-form" className="auth-form-glow" onSubmit={handleSubmit}>
              {mfaChallengeToken ? (
                <div className="field-wrap-glow">
                  <label htmlFor="auth-mfa-code">
                    <span className="label-icon">🛡️</span> 6-DIGIT AUTHENTICATOR CODE
                  </label>
                  <div className="input-wrap-glow">
                    <span className="input-prefix-icon">🔐</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      placeholder="123456"
                      id="auth-mfa-code"
                      autoComplete="one-time-code"
                      value={mfaCode}
                      onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    />
                  </div>
                  <button
                    type="button"
                    className="glow-forgot-link"
                    style={{ marginTop: 8 }}
                    onClick={() => {
                      setMfaChallengeToken('');
                      setMfaCode('');
                      setError('');
                    }}
                  >
                    ← Back to email &amp; password
                  </button>
                </div>
              ) : (
                <>
                  <div className="field-wrap-glow">
                    <label htmlFor="auth-email">
                      <span className="label-icon">✉</span> EMAIL ADDRESS OR USERNAME
                    </label>
                    <div className="input-wrap-glow">
                      <span className="input-prefix-icon">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
                          <polyline points="22,6 12,13 2,6"></polyline>
                        </svg>
                      </span>
                      <input
                        type="text"
                        required
                        placeholder="you@example.com"
                        id="auth-email"
                        autoComplete="username email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="field-wrap-glow">
                    <label htmlFor="auth-password">
                      <span className="label-icon">🔒</span> PASSWORD
                    </label>
                    <div className="input-wrap-glow">
                      <span className="input-prefix-icon">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#fbbf24" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                          <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                        </svg>
                      </span>
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        placeholder="••••••••"
                        id="auth-password"
                        className="has-toggle"
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="password-toggle-btn-glow"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword(!showPassword)}
                      >
                        {showPassword ? (
                          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
                            <line x1="1" y1="1" x2="23" y2="23"></line>
                          </svg>
                        ) : (
                          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                            <circle cx="12" cy="12" r="3"></circle>
                          </svg>
                        )}
                      </button>
                    </div>
                  </div>
                </>
              )}

              <div className="auth-glow-options">
                <label className="glow-remember">
                  <input
                    type="checkbox"
                    id="auth-remember"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                  />
                  <span>Remember me</span>
                </label>
                <button
                  type="button"
                  className="glow-forgot-link"
                  onClick={() => {
                    setResetEmail(email);
                    setResetStep('request');
                    setResetToken('');
                    setResetNewPassword('');
                    setResetConfirmPassword('');
                    setResetError('');
                    setResetSuccess('');
                    setShowForgotModal(true);
                  }}
                >
                  Forgot password?
                </button>
              </div>

              <button className="btn-glow-submit" id="auth-submit-btn" type="submit" disabled={loading}>
                {loading ? 'Signing in...' : mfaChallengeToken ? 'Verify Code & Sign In →' : 'Sign In to Dashboard →'}
              </button>

              <div className="glow-divider">
                <span>or</span>
              </div>

              <Link
                to={searchParams.get('redirect') ? `/register?redirect=${encodeURIComponent(searchParams.get('redirect'))}` : '/register'}
                className="btn-glow-create"
              >
                New to RYVON? <span className="gold-text">Create Account →</span>
              </Link>
            </form>
          </div>
        </div>

        {/* FORGOT / RESET PASSWORD MODAL (CENTERED VIEWPORT MODAL) */}
        {showForgotModal && (
          <div
            className="forgot-password-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowForgotModal(false);
            }}
          >
            <div className="forgot-password-modal-card">
              {/* Top-Right Close Button */}
              <button
                type="button"
                className="forgot-modal-close-btn"
                onClick={() => setShowForgotModal(false)}
                aria-label="Close modal"
              >
                ✕
              </button>

              {/* RIDER CIRCLE SECURITY Badge */}
              <div className="forgot-modal-badge-wrap">
                <span className="forgot-modal-badge">
                  <span className="badge-shield-icon">🛡️</span> RIDER CIRCLE SECURITY
                </span>
              </div>

              {/* Reset Your Password Heading */}
              <h2 id="reset-modal-title" className="forgot-modal-heading">
                Reset Your Password
              </h2>

              {/* Short Explanatory Subtitle */}
              <p className="forgot-modal-subtitle">
                {recoveryAvailable === false
                  ? 'Account recovery via email is unavailable because email delivery is not configured on this server.'
                  : resetStep === 'request'
                    ? 'Enter your registered email to receive a single-use password reset token.'
                    : 'Enter your single-use reset token and choose a new password to restore access.'}
              </p>

              {resetError && (
                <div className="forgot-modal-alert-error" role="alert">
                  <span>⚠️</span>
                  <span>{resetError}</span>
                </div>
              )}

              {resetSuccess && (
                <div className="forgot-modal-alert-success" role="alert">
                  <span>✓</span>
                  <span>{resetSuccess}</span>
                </div>
              )}

              {recoveryAvailable === false ? (
                <div style={{ display: 'grid', gap: '12px' }}>
                  <div className="forgot-modal-alert-error" role="status">
                    <span>🔒</span>
                    <span>
                      Automated email reset links are disabled (`EMAIL_PROVIDER=unconfigured`). Contact site operations support to recover an account manually.
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn-forgot-cancel-link"
                    onClick={() => setShowForgotModal(false)}
                  >
                    ← Back to Sign In
                  </button>
                </div>
              ) : resetStep === 'request' ? (
                <form className="forgot-modal-form" onSubmit={handleRequestResetToken}>
                  <div className="forgot-field-group">
                    <label htmlFor="reset-email" className="forgot-field-label">
                      Registered Email
                    </label>
                    <div className="forgot-input-wrap">
                      <span className="forgot-input-icon">✉️</span>
                      <input
                        type="email"
                        required
                        placeholder="you@example.com"
                        id="reset-email"
                        className="forgot-input"
                        autoComplete="email"
                        value={resetEmail}
                        onChange={(e) => setResetEmail(e.target.value)}
                      />
                    </div>
                  </div>

                  <button type="submit" className="btn-forgot-save-gold" disabled={resetLoading}>
                    {resetLoading ? 'Sending Reset Link...' : 'Request Reset Token →'}
                  </button>

                  <button
                    type="button"
                    className="btn-forgot-cancel-link"
                    onClick={() => setResetStep('confirm')}
                  >
                    Already have a reset token? Enter it →
                  </button>
                </form>
              ) : (
                <form className="forgot-modal-form" onSubmit={handleResetSubmit}>
                  <div className="forgot-field-group">
                    <label htmlFor="reset-token" className="forgot-field-label">
                      Single-Use Reset Token
                    </label>
                    <div className="forgot-input-wrap">
                      <span className="forgot-input-icon">🔑</span>
                      <input
                        type="text"
                        required
                        minLength={16}
                        placeholder="Paste token from email"
                        id="reset-token"
                        className="forgot-input"
                        value={resetToken}
                        onChange={(e) => setResetToken(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="forgot-field-group">
                    <label htmlFor="reset-password" className="forgot-field-label">
                      <span>New Password</span>
                      <span className="label-hint">(min. 8 characters)</span>
                    </label>
                    <div className="forgot-input-wrap">
                      <span className="forgot-input-icon">🔒</span>
                      <input
                        type={showResetPassword ? 'text' : 'password'}
                        required
                        minLength={8}
                        placeholder="••••••••"
                        id="reset-password"
                        className="forgot-input has-toggle"
                        autoComplete="new-password"
                        value={resetNewPassword}
                        onChange={(e) => setResetNewPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="forgot-password-toggle-btn"
                        aria-label={showResetPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowResetPassword(!showResetPassword)}
                      >
                        {showResetPassword ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </div>

                  <div className="forgot-field-group">
                    <label htmlFor="reset-confirm-password" className="forgot-field-label">
                      Confirm New Password
                    </label>
                    <div className="forgot-input-wrap">
                      <span className="forgot-input-icon">🔒</span>
                      <input
                        type={showResetConfirmPassword ? 'text' : 'password'}
                        required
                        minLength={8}
                        placeholder="••••••••"
                        id="reset-confirm-password"
                        className="forgot-input has-toggle"
                        autoComplete="new-password"
                        value={resetConfirmPassword}
                        onChange={(e) => setResetConfirmPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="forgot-password-toggle-btn"
                        aria-label={showResetConfirmPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowResetConfirmPassword(!showResetConfirmPassword)}
                      >
                        {showResetConfirmPassword ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </div>

                  <button type="submit" className="btn-forgot-save-gold" disabled={resetLoading}>
                    {resetLoading ? 'Updating Password...' : 'Save New Password & Sign In →'}
                  </button>

                  <button
                    type="button"
                    className="btn-forgot-cancel-link"
                    onClick={() => setResetStep('request')}
                  >
                    ← Back / Request Another Token
                  </button>
                </form>
              )}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
