import React, { useMemo, useState } from 'react';
import { computePickupReadiness, getDrivingLicenceBadge } from '../../utils/safetyCompliance';

const HANDOVER_CHECKLIST_ITEMS = [
  {
    id: 'odometer',
    title: 'Odometer inspection',
    detail: 'Starting km reading logged with timestamped hub photo proof.',
  },
  {
    id: 'fuel',
    title: 'Fuel gauge inspection',
    detail: 'Fuel level recorded at key release for transparent return matching.',
  },
  {
    id: 'tyres-brakes',
    title: 'Tyres and brakes',
    detail: 'Tyre tread depth, PSI pressure, and front/rear brake bite verified.',
  },
  {
    id: 'lights-indicators',
    title: 'Lights and indicators',
    detail: 'Headlamp, tail lamp, brake light, horn, and turn indicators tested.',
  },
  {
    id: 'helmet',
    title: 'Helmet condition',
    detail: 'Certified helmet shell, chin-strap lock, and visor clarity checked.',
  },
  {
    id: 'photos',
    title: 'Vehicle condition photographs',
    detail: '360-degree pre-ride walkaround photographs saved before departure.',
  },
];

const SAFETY_GUIDELINES = [
  'Always wear a certified helmet.',
  'Carry your original Driving Licence at pickup.',
  'Ensure the bike is in good condition before riding.',
  'Follow traffic rules and speed limits.',
  'Never ride under the influence of alcohol or drugs.',
];

function StatusGlyph({ state }) {
  if (state === 'completed') {
    return (
      <span className="sc-row-icon sc-row-icon--green" aria-hidden="true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="4.5 10.5 8.5 14.5 15.5 6.5" />
        </svg>
      </span>
    );
  }
  if (state === 'action_needed') {
    return (
      <span className="sc-row-icon sc-row-icon--red" aria-hidden="true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="10" cy="10" r="7" />
          <line x1="10" y1="6.5" x2="10" y2="10.5" />
          <circle cx="10" cy="13.5" r="0.6" fill="currentColor" />
        </svg>
      </span>
    );
  }
  return (
    <span className="sc-row-icon sc-row-icon--amber" aria-hidden="true">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="10" cy="10" r="7" />
        <polyline points="10 6.2 10 10 12.8 11.6" />
      </svg>
    </span>
  );
}

export default function SafetyCompliancePanel({
  user,
  profileData,
  dlVerif,
  idVerif,
  documents,
  onNavigateTab,
}) {
  const [showChecklistModal, setShowChecklistModal] = useState(false);

  const dlBadge = useMemo(() => getDrivingLicenceBadge(dlVerif?.status), [dlVerif?.status]);
  const readiness = useMemo(
    () => computePickupReadiness({ user, profileData, dlVerif, idVerif, documents }),
    [user, profileData, dlVerif, idVerif, documents]
  );

  const handleOpenDocuments = () => {
    if (typeof onNavigateTab === 'function') {
      onNavigateTab('documents');
    }
  };

  return (
    <section className="sc-workspace" aria-label="Safety, Compliance & Pickup Readiness">
      <header className="sc-header">
        <div className="sc-header-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <polyline points="9 12 11.2 14.2 15.5 9.8" />
          </svg>
        </div>
        <div>
          <h2 className="sc-title">Safety, Compliance &amp; Pickup Readiness</h2>
          <p className="sc-subtitle">
            Ensure you meet RYVON&apos;s safety and compliance standards for a smooth and secure pickup experience.
          </p>
        </div>
      </header>

      <div className="sc-top-grid">
        <button
          type="button"
          className="sc-card sc-card--interactive"
          onClick={handleOpenDocuments}
          aria-label="Open Driving Licence verification in Documents & Verification"
        >
          <div className="sc-card-head">
            <span className="sc-card-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
                <circle cx="8.5" cy="11.5" r="2" />
                <path d="M5.5 16c.7-1.4 2-2 3-2s2.3.6 3 2" />
                <line x1="14" y1="10" x2="18.5" y2="10" />
                <line x1="14" y1="13.5" x2="17.5" y2="13.5" />
              </svg>
            </span>
            <div className="sc-card-head-text">
              <div className="sc-card-title-row">
                <span className="sc-card-title">Driving Licence State</span>
                <span className="sc-chevron" aria-hidden="true">›</span>
              </div>
              <span className={`sc-pill sc-pill--${dlBadge.tone}`}>{dlBadge.label}</span>
            </div>
          </div>
          <p className="sc-card-desc">
            Original physical licence verification is required by hub staff before bike handover.
          </p>
        </button>

        <button
          type="button"
          className="sc-card sc-card--interactive"
          onClick={() => setShowChecklistModal(true)}
          aria-label="View 6-point Pickup Handover Checklist"
        >
          <div className="sc-card-head">
            <span className="sc-card-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <rect x="5" y="4" width="14" height="17" rx="2" />
                <path d="M9 4.5h6v2H9z" />
                <polyline points="8.5 11.5 10.2 13.2 13.5 9.8" />
                <line x1="8.5" y1="16.5" x2="15.5" y2="16.5" />
              </svg>
            </span>
            <div className="sc-card-head-text">
              <div className="sc-card-title-row">
                <span className="sc-card-title">Handover Checklist</span>
                <span className="sc-chevron" aria-hidden="true">›</span>
              </div>
              <span className="sc-pill sc-pill--green">At Pickup</span>
            </div>
          </div>
          <p className="sc-card-desc">
            Pre-trip odometer, fuel gauge, tyres, lights, helmet fit and condition photos are recorded.
          </p>
        </button>

        <div className="sc-card">
          <div className="sc-card-head">
            <span className="sc-card-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92z" />
              </svg>
            </span>
            <div className="sc-card-head-text">
              <div className="sc-card-title-row">
                <span className="sc-card-title">Public Emergency Numbers</span>
              </div>
              <div className="sc-emergency-links">
                <a href="tel:112" className="sc-emergency-link" aria-label="Call Emergency 112">112</a>
                <span className="sc-emergency-sep" aria-hidden="true">/</span>
                <a href="tel:1033" className="sc-emergency-link" aria-label="Call National Highway Helpline 1033">1033</a>
              </div>
            </div>
          </div>
          <p className="sc-card-desc">
            In case of vehicle distress, dial 112 (Emergency) or 1033 (Highways) for real help.
          </p>
        </div>
      </div>

      <div className="sc-bottom-grid">
        <div className="sc-panel sc-readiness-panel">
          <div className="sc-panel-head">
            <div className="sc-panel-head-left">
              <span className="sc-panel-badge-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="9" r="5.5" />
                  <path d="M8.5 14l-1.5 7 5-2.5 5 2.5-1.5-7" />
                </svg>
              </span>
              <div>
                <h3 className="sc-panel-title">Pickup Readiness</h3>
                <p className="sc-panel-subtitle">Your current safety &amp; compliance completion for a smooth pickup.</p>
              </div>
            </div>
            <span className="sc-progress-pill" data-testid="pickup-readiness-pct">
              {readiness.percentage}% Complete
            </span>
          </div>

          <div
            className="sc-progress-track"
            role="progressbar"
            aria-valuenow={readiness.percentage}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Pickup readiness completion"
          >
            <div className="sc-progress-fill" style={{ width: `${readiness.percentage}%` }} />
          </div>

          <div className="sc-readiness-list">
            {readiness.items.map((item) => (
              <div key={item.id} className="sc-readiness-row">
                <div className="sc-readiness-row-left">
                  <StatusGlyph state={item.state} />
                  <div>
                    <strong className="sc-readiness-name">{item.title}</strong>
                    <p className="sc-readiness-desc">{item.subtitle}</p>
                  </div>
                </div>
                <span
                  className={`sc-state-badge sc-state-badge--${
                    item.state === 'completed'
                      ? 'green'
                      : item.state === 'action_needed'
                        ? 'red'
                        : 'amber'
                  }`}
                >
                  {item.state === 'completed'
                    ? 'Completed'
                    : item.state === 'action_needed'
                      ? 'Action Needed'
                      : 'Pending'}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="sc-panel sc-guidelines-panel">
          <div className="sc-guidelines-hero">
            <img
              src="/assets/images/extra-rider-helmet.jpg"
              alt="Certified RYVON motorcycle helmet"
              className="sc-guidelines-helmet"
            />
            <div className="sc-guidelines-head">
              <span className="sc-panel-badge-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 13a8 8 0 0 1 16 0v3.5a2.5 2.5 0 0 1-2.5 2.5H13l-2-3H5.5A1.5 1.5 0 0 1 4 14.5z" />
                  <path d="M12 10h7.5" />
                </svg>
              </span>
              <div>
                <h3 className="sc-panel-title">Riding Safety Guidelines</h3>
                <p className="sc-panel-subtitle">
                  Follow these essential guidelines for a safe, compliant and hassle-free ride with RYVON.
                </p>
              </div>
            </div>
          </div>

          <ul className="sc-guidelines-list">
            {SAFETY_GUIDELINES.map((rule) => (
              <li key={rule} className="sc-guideline-item">
                <span className="sc-guideline-check" aria-hidden="true">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="3.5 8.5 6.5 11.5 12.5 4.5" />
                  </svg>
                </span>
                <span>{rule}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {showChecklistModal && (
        <div
          className="sc-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sc-checklist-modal-title"
          onClick={() => setShowChecklistModal(false)}
        >
          <div className="sc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="sc-modal-head">
              <div>
                <h3 id="sc-checklist-modal-title" className="sc-modal-title">
                  Hub Handover Inspection Checklist
                </h3>
                <p className="sc-modal-sub">
                  Completed jointly with RYVON hub staff before key release.
                </p>
              </div>
              <button
                type="button"
                className="sc-modal-close"
                onClick={() => setShowChecklistModal(false)}
                aria-label="Close handover checklist"
              >
                ×
              </button>
            </div>
            <div className="sc-modal-body">
              {HANDOVER_CHECKLIST_ITEMS.map((item, idx) => (
                <div key={item.id} className="sc-checklist-row">
                  <span className="sc-checklist-num">{idx + 1}</span>
                  <div className="sc-checklist-copy">
                    <strong>{item.title}</strong>
                    <p>{item.detail}</p>
                  </div>
                  <span className="sc-pill sc-pill--green">At Pickup</span>
                </div>
              ))}
            </div>
            <div className="sc-modal-foot">
              <button
                type="button"
                className="sc-modal-btn"
                onClick={() => setShowChecklistModal(false)}
              >
                Close Checklist
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
