import React from 'react';

export default function RiderPreferencesPanel({
  personas,
  activePersonaName,
  onSelectPersona,
  user,
  capabilities = { smsConfigured: false, emailConfigured: false },
  prefSaving = false,
  prefError = '',
  onTogglePreference,
}) {
  return (
    <section className="pref-workspace" aria-label="Rider Ecosystem and Ride Preferences">
      {/* Main Section Card wrapping Heading + Persona Grid */}
      <div className="pref-top-surface">
        <div className="pref-page-head">
          <div className="pref-head-icon is-tuner" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="4" y1="21" x2="4" y2="14" />
              <line x1="4" y1="10" x2="4" y2="3" />
              <line x1="12" y1="21" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12" y2="3" />
              <line x1="20" y1="21" x2="20" y2="16" />
              <line x1="20" y1="12" x2="20" y2="3" />
              <line x1="1" y1="14" x2="7" y2="14" />
              <line x1="9" y1="8" x2="15" y2="8" />
              <line x1="17" y1="16" x2="23" y2="16" />
            </svg>
          </div>
          <div>
            <h2 className="pref-page-title">Rider Ecosystem &amp; Ride Preferences</h2>
            <p className="pref-page-sub">Calibrate your riding persona and notification preferences.</p>
          </div>
        </div>

        {prefError && (
          <div role="alert" className="pref-error-banner">
            {prefError}
          </div>
        )}

        {/* Four Riding Persona Cards */}
        <div className="pref-personas-grid" role="radiogroup" aria-label="Select Riding Persona">
          {personas.map((p) => {
            const isSelected = activePersonaName === p.name;
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className={`pref-persona-card ${isSelected ? 'is-selected' : ''}`}
                onClick={() => onSelectPersona(p)}
              >
                <div className="pref-persona-media">
                  <img
                    src={p.img}
                    alt={p.name}
                    className="pref-persona-img"
                    onError={(e) => {
                      e.currentTarget.onerror = null;
                      e.currentTarget.src = '/assets/images/destinations/cat-mountain-hd.jpg';
                    }}
                  />
                  {isSelected && (
                    <span className="pref-persona-check" aria-hidden="true">✓</span>
                  )}
                </div>

                <div className="pref-persona-body">
                  <div className="pref-persona-title-row">
                    <span className="pref-persona-ico" aria-hidden="true">{p.icon}</span>
                    <strong className="pref-persona-title">{p.name}</strong>
                  </div>
                  <p className="pref-persona-desc">{p.desc}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Separate Full-Width Notification Channels Card */}
      <div className="pref-notif-card">
        <div className="pref-notif-head">
          <div className="pref-head-icon is-bell" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
          </div>
          <div>
            <h3 className="pref-notif-title">Notification Channels</h3>
            <p className="pref-notif-sub">Choose how you&apos;d like to receive ride, booking, and service updates.</p>
          </div>
        </div>

        <div className="pref-notif-list">
          <label className={`pref-notif-option ${capabilities.smsConfigured ? '' : 'is-disabled'}`}>
            <input
              type="checkbox"
              className="pref-notif-checkbox"
              checked={Boolean(user?.notifySms)}
              disabled={!capabilities.smsConfigured || prefSaving}
              onChange={(e) => onTogglePreference('notifySms', e.target.checked)}
            />
            <span className="pref-notif-copy">
              <strong>SMS Handover Codes</strong>
              {!capabilities.smsConfigured && (
                <span className="pref-notif-note"> (SMS provider not configured)</span>
              )}
            </span>
          </label>

          <label className="pref-notif-option is-disabled">
            <input
              type="checkbox"
              className="pref-notif-checkbox"
              checked={false}
              disabled
            />
            <span className="pref-notif-copy">
              <strong>WhatsApp Route Dispatches</strong>
              <span className="pref-notif-note"> (WhatsApp channel not implemented)</span>
            </span>
          </label>

          <label className="pref-notif-option">
            <input
              type="checkbox"
              className="pref-notif-checkbox"
              checked={user?.notifyEmail !== false}
              disabled={prefSaving}
              onChange={(e) => onTogglePreference('notifyEmail', e.target.checked)}
            />
            <span className="pref-notif-copy">
              <strong>Booking &amp; Receipt Emails</strong>
              {!capabilities.emailConfigured && (
                <span className="pref-notif-note"> (Queued when email delivery configured)</span>
              )}
            </span>
          </label>
        </div>
      </div>
    </section>
  );
}
