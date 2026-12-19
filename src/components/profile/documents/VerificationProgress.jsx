import React from 'react';

export default function VerificationProgress({
  progressPct,
  progressSubLabel,
  uploadedRequiredCount,
  verifiedCount = 0,
  isSubmittedForReview = false,
  isUnderReview,
  isVerified,
  isResubmission,
}) {
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  const effectivePct = isVerified ? 100 : progressPct;
  const dashOffset = circumference - (effectivePct / 100) * circumference;

  const docsUploadedDone = isVerified || isSubmittedForReview || isUnderReview || uploadedRequiredCount >= 2;

  return (
    <div className="doc-vp-card" aria-label="Verification Progress">
      {/* Dark Navy Header with Golden Shield-Check Icon & Gold Accent */}
      <div className="doc-vp-header">
        <span className="doc-vp-shield" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <polyline points="9 12 11.2 14.2 15.5 9.8" />
          </svg>
        </span>
        <h3 className="doc-vp-title">Verification Progress</h3>
      </div>

      {/* Main Body: Ring on Left + Vertical Divider + 3 Steps on Right */}
      <div className="doc-vp-body">
        <div className="doc-vp-ring-col">
          <div className="doc-vp-ring-wrap">
            <svg className="doc-vp-ring-svg" width="106" height="106" viewBox="0 0 106 106">
              <defs>
                <linearGradient id="vpGreenGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#22c55e" />
                  <stop offset="100%" stopColor="#15803d" />
                </linearGradient>
                <linearGradient id="vpAmberGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#facc15" />
                  <stop offset="100%" stopColor="#f59e0b" />
                </linearGradient>
              </defs>
              <circle
                className="doc-vp-ring-track"
                cx="53"
                cy="53"
                r={radius}
                fill="none"
                strokeWidth="9.5"
              />
              <circle
                cx="53"
                cy="53"
                r={radius}
                fill="none"
                stroke={isVerified ? 'url(#vpGreenGrad)' : 'url(#vpAmberGrad)'}
                strokeWidth="9.5"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 53 53)"
                style={{ transition: 'stroke-dashoffset 0.5s ease' }}
              />
            </svg>
            <div className="doc-vp-ring-center">
              <strong>{effectivePct}%</strong>
              <span>{isVerified ? 'Verified' : (progressSubLabel || 'Complete')}</span>
            </div>
            {isVerified && (
              <span className="doc-vp-ring-check" aria-hidden="true">✓</span>
            )}
          </div>
        </div>

        <div className="doc-vp-divider" aria-hidden="true" />

        <div className="doc-vp-steps">
          <div className="doc-vp-step-row">
            <div className="doc-vp-step-left">
              <span className={`doc-vp-dot ${docsUploadedDone || uploadedRequiredCount > 0 ? 'is-green' : 'is-idle'}`} aria-hidden="true">
                {docsUploadedDone || uploadedRequiredCount > 0 ? '✓' : ''}
              </span>
              <span className="doc-vp-step-label">Documents Uploaded</span>
            </div>
            {!docsUploadedDone && <span className="doc-vp-muted">—</span>}
          </div>

          <div className="doc-vp-step-row">
            <div className="doc-vp-step-left">
              <span
                className={`doc-vp-dot ${isVerified ? 'is-green' : isUnderReview ? 'is-amber' : 'is-idle'}`}
                aria-hidden="true"
              >
                {isVerified ? '✓' : isUnderReview ? '⏳' : ''}
              </span>
              <span className="doc-vp-step-label">Under Review</span>
            </div>
            {isVerified ? (
              <span className="doc-vp-pill is-green">Completed</span>
            ) : !isUnderReview ? (
              <span className="doc-vp-muted">—</span>
            ) : null}
          </div>

          <div className="doc-vp-step-row">
            <div className="doc-vp-step-left">
              <span
                className={`doc-vp-dot ${isVerified ? 'is-green' : isResubmission ? 'is-red' : 'is-idle'}`}
                aria-hidden="true"
              >
                {isVerified ? '✓' : isResubmission ? '!' : ''}
              </span>
              <span className="doc-vp-step-label">Verification Completed</span>
            </div>
            {isVerified ? (
              <span className="doc-vp-pill is-green">Verified ✓</span>
            ) : isResubmission ? (
              <span className="doc-vp-pill is-red">Action Needed</span>
            ) : (
              <span className="doc-vp-muted">—</span>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Dynamic Verification Status Card */}
      {isSubmittedForReview ? (
        <div className="doc-vp-banner is-verified" role="status">
          <span className="doc-vp-seal" aria-hidden="true">✓</span>
          <div className="doc-vp-banner-copy">
            <strong>Submitted for Review</strong>
            <p>Both verified documents have been submitted and are now under review.</p>
          </div>
        </div>
      ) : isVerified ? (
        <div className="doc-vp-banner is-verified" role="status">
          <span className="doc-vp-seal" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </span>
          <div className="doc-vp-banner-copy">
            <strong>Documents Verified</strong>
            <p>Your identity documents have been successfully verified. You can now book and ride.</p>
          </div>
        </div>
      ) : isResubmission ? (
        <div className="doc-vp-banner is-danger" role="status">
          <span className="doc-vp-seal is-danger" aria-hidden="true">!</span>
          <div className="doc-vp-banner-copy">
            <strong>Rejected — Action Needed</strong>
            <p>Please replace the flagged document before submitting for review.</p>
          </div>
        </div>
      ) : isUnderReview ? (
        <div className="doc-vp-banner is-review" role="status">
          <span className="doc-vp-seal is-review" aria-hidden="true">⏳</span>
          <div className="doc-vp-banner-copy">
            <strong>Manual Review Required</strong>
            <p>Your identity documents have been received and are pending verification against authorized records ({verifiedCount}/2 verified).</p>
          </div>
        </div>
      ) : (
        <div className="doc-vp-banner is-review" role="status">
          <span className="doc-vp-seal is-review" aria-hidden="true">⏳</span>
          <div className="doc-vp-banner-copy">
            <strong>{uploadedRequiredCount >= 2 ? 'Pending Verification' : 'Pending'}</strong>
            <p>
              {uploadedRequiredCount >= 2
                ? `${verifiedCount}/2 documents verified. Both documents must be verified before clicking Submit for Review.`
                : `Upload ${2 - uploadedRequiredCount} more mandatory document${2 - uploadedRequiredCount > 1 ? 's' : ''} to start verification.`}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
