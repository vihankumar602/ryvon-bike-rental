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
      <div className="doc-security-bg-shield" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="44" height="44" fill="currentColor">
          <path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm0 11a2 2 0 1 1 0-4 2 2 0 0 1 0 4z" />
        </svg>
      </div>
    </div>
  );
}
