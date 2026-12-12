import React from 'react';

export default function IdentityTypeSelector({ identityType, onSelectIdentity }) {
  return (
    <div className="doc-section-block">
      <h3 className="doc-section-heading">Select Your Identity Type</h3>
      <div className="doc-identity-row">
        <button
          type="button"
          className={`doc-identity-card ${identityType === 'INDIAN' ? 'selected' : ''}`}
          onClick={() => onSelectIdentity('INDIAN')}
          aria-pressed={identityType === 'INDIAN'}
        >
          <div className="doc-identity-left">
            <span className="doc-identity-flag" aria-hidden="true">
              <svg viewBox="0 0 36 24" width="34" height="22">
                <rect width="36" height="8" y="0" fill="#FF9933" rx="2" />
                <rect width="36" height="8" y="8" fill="#FFFFFF" />
                <rect width="36" height="8" y="16" fill="#138808" rx="2" />
                <circle cx="18" cy="12" r="3" fill="none" stroke="#000080" strokeWidth="1" />
              </svg>
            </span>
            <span className="doc-identity-copy">
              <strong>Indian Resident</strong>
              <small>Verify using Driving Licence &amp; Aadhaar Card</small>
            </span>
          </div>
          <span className={`doc-radio-circle ${identityType === 'INDIAN' ? 'checked' : ''}`} aria-hidden="true">
            {identityType === 'INDIAN' && (
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
          </span>
        </button>

        <button
          type="button"
          className={`doc-identity-card ${identityType === 'FOREIGN' ? 'selected' : ''}`}
          onClick={() => onSelectIdentity('FOREIGN')}
          aria-pressed={identityType === 'FOREIGN'}
        >
          <div className="doc-identity-left">
            <span className="doc-identity-globe" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="2" y1="12" x2="22" y2="12" />
                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
              </svg>
            </span>
            <span className="doc-identity-copy">
              <strong>Foreigner / International Rider</strong>
              <small>Verify using Passport &amp; Driving Licence</small>
            </span>
          </div>
          <span className={`doc-radio-circle ${identityType === 'FOREIGN' ? 'checked' : ''}`} aria-hidden="true">
            {identityType === 'FOREIGN' && (
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
          </span>
        </button>
      </div>
    </div>
  );
}
