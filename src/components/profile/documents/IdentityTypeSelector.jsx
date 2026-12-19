import React from 'react';

export default function IdentityTypeSelector({ identityType, onSelectIdentity }) {
  return (
    <section className="doc-section-card doc-identity-section" aria-label="Select Your Identity Type">
      <div className="doc-section-card-head">
        <span className="doc-section-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="4" width="20" height="16" rx="2.5" />
            <circle cx="8" cy="11" r="2.2" />
            <path d="M5.2 16c.6-1.4 1.8-2.2 2.8-2.2s2.2.8 2.8 2.2" />
            <line x1="14" y1="9.5" x2="19" y2="9.5" />
            <line x1="14" y1="13" x2="18.5" y2="13" />
          </svg>
        </span>
        <h3 className="doc-section-heading" style={{ margin: 0 }}>Select Your Identity Type</h3>
      </div>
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
    </section>
  );
}
