import React from 'react';
import { Link } from 'react-router-dom';

export default function NeedHelpCard() {
  return (
    <div className="doc-help-card">
      <div className="doc-help-head">
        <span className="doc-help-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
            <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
          </svg>
        </span>
        <div>
          <strong className="doc-help-title">Need Help?</strong>
          <p className="doc-help-sub">
            Facing issues with document upload or verification? Our support team is here to assist you.
          </p>
        </div>
      </div>
      <Link to="/contact" className="doc-help-cta">
        Contact Support →
      </Link>
    </div>
  );
}
