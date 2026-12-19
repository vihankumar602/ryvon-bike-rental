import React from 'react';

export default function DocumentSecurityCard() {
  return (
    <div className="doc-security-card doc-security-card--watermark">
      <div className="doc-security-title-row">
        <span className="doc-security-lock-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </span>
        <strong>Your Document Security</strong>
      </div>
      <ul className="doc-security-list">
        <li><span className="doc-sec-check">✓</span> Stored in a private, access-controlled system.</li>
        <li><span className="doc-sec-check">✓</span> Used only for identity verification.</li>
        <li><span className="doc-sec-check">✓</span> Not shared with third parties.</li>
        <li><span className="doc-sec-check">✓</span> Retained as per our data policy.</li>
      </ul>
    </div>
  );
}
