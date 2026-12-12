import React, { useMemo, useState } from 'react';
import { computeRideInsights, DATE_RANGES } from '../../utils/rideInsights';

function ActivityAreaChart({ series, metric }) {
  const [hoveredIdx, setHoveredIdx] = useState(null);

  if (!series || series.length === 0) {
    return (
      <div className="ri-empty-state" role="status">
        <div className="ri-empty-icon" aria-hidden="true">📊</div>
        <strong>No ride activity yet</strong>
        <p>Your riding statistics will appear here after your first completed rental.</p>
      </div>
    );
  }

  const width = 560;
  const height = 200;
  const padL = 42;
  const padR = 18;
  const padT = 24;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const values = series.map((pt) => (metric === 'rides' ? pt.rides : pt.distance));
  const rawMax = Math.max(...values, metric === 'rides' ? 2 : 50);
  const maxY = Math.ceil(rawMax * 1.2);

  const coords = series.map((pt, i) => {
    const x = series.length === 1
      ? padL + plotW / 2
      : padL + (i / (series.length - 1)) * plotW;
    const val = metric === 'rides' ? pt.rides : pt.distance;
    const y = padT + plotH - (val / maxY) * plotH;
    return { x, y, val, label: pt.label };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
  const areaPath = coords.length > 1
    ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
    : `M ${(coords[0].x - 24).toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)} L ${(coords[0].x + 24).toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
    val: Math.round(maxY * f),
    y: padT + plotH - f * plotH,
  }));

  const activeIdx = hoveredIdx !== null ? hoveredIdx : coords.length - 1;
  const activePt = coords[activeIdx];

  return (
    <div className="ri-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="ri-area-svg"
        role="img"
        aria-label={`Ride activity ${metric} chart`}
      >
        <defs>
          <linearGradient id="riAreaFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#facc15" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#facc15" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {yTicks.map((t) => (
          <g key={t.val}>
            <line
              x1={padL}
              y1={t.y}
              x2={width - padR}
              y2={t.y}
              className="ri-grid-line"
            />
            <text x={padL - 8} y={t.y + 3} textAnchor="end" className="ri-axis-text">
              {t.val}
            </text>
          </g>
        ))}

        <path d={areaPath} fill="url(#riAreaFill)" />
        {coords.length > 1 && (
          <path d={linePath} fill="none" stroke="#eab308" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
        )}

        {coords.map((c, idx) => (
          <g key={`${c.label}-${idx}`}>
            <text x={c.x} y={height - 8} textAnchor="middle" className="ri-axis-text">
              {c.label}
            </text>
            <circle
              cx={c.x}
              cy={c.y}
              r={activeIdx === idx ? 5.5 : 3.5}
              className={`ri-chart-dot ${activeIdx === idx ? 'is-active' : ''}`}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
            />
          </g>
        ))}
      </svg>

      {activePt && (
        <div
          className="ri-chart-tooltip"
          style={{ left: `${(activePt.x / width) * 100}%` }}
        >
          <strong>{metric === 'rides' ? `${activePt.val} ${activePt.val === 1 ? 'ride' : 'rides'}` : `${activePt.val} km`}</strong>
          <span>{activePt.label}</span>
        </div>
      )}
    </div>
  );
}

function RideTypesDoughnut({ totalRides, rideTypes }) {
  if (totalRides === 0) {
    return (
      <div className="ri-empty-state ri-empty-state--compact" role="status">
        <div className="ri-empty-icon" aria-hidden="true">🧭</div>
        <strong>No ride categories yet</strong>
        <p>Ride type distribution appears after your first rental.</p>
      </div>
    );
  }

  const r = 42;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div className="ri-doughnut-row">
      <div className="ri-doughnut-ring">
        <svg viewBox="0 0 110 110" width="120" height="120" aria-label="Ride types breakdown">
          <circle cx="55" cy="55" r={r} fill="none" stroke="#e2e8f0" strokeWidth="14" />
          {rideTypes
            .filter((t) => t.count > 0)
            .map((t) => {
              const segLen = (t.count / totalRides) * circ;
              const dashArray = `${segLen} ${circ - segLen}`;
              const dashOffset = -offset;
              offset += segLen;
              return (
                <circle
                  key={t.key}
                  cx="55"
                  cy="55"
                  r={r}
                  fill="none"
                  stroke={t.color}
                  strokeWidth="14"
                  strokeDasharray={dashArray}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 55 55)"
                />
              );
            })}
        </svg>
        <div className="ri-doughnut-center">
          <strong>{totalRides}</strong>
          <span>{totalRides === 1 ? 'Ride' : 'Rides'}</span>
        </div>
      </div>

      <ul className="ri-legend-list">
        {rideTypes.map((t) => (
          <li key={t.key} className="ri-legend-item">
            <span className="ri-legend-left">
              <span className="ri-legend-dot" style={{ background: t.color }} aria-hidden="true" />
              <span>{t.key}</span>
            </span>
            <strong>{t.pct}%</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AchievementIcon({ id }) {
  switch (id) {
    case 'first-ride':
      return '🏍️';
    case '100-km-club':
      return '🛣️';
    case '500-km-explorer':
      return '⛰️';
    case 'mountain-explorer':
      return '🏔️';
    case 'road-trip-champion':
    default:
      return '⭐';
  }
}

export default function RideInsightsPanel({ bookings, bookingsLoading, bookingsError, onReloadBookings }) {
  const [dateRange, setDateRange] = useState('30d');
  const [chartMetric, setChartMetric] = useState('distance');
  const [showAllAchievements, setShowAllAchievements] = useState(false);

  const insights = useMemo(() => computeRideInsights(bookings, dateRange), [bookings, dateRange]);
  const selectedRangeLabel = DATE_RANGES.find((r) => r.id === dateRange)?.label || 'Last 30 Days';

  return (
    <section className="ri-workspace" aria-label="Activity & Ride Insights">
      {/* HEADER + DATE RANGE FILTER */}
      <div className="ri-header">
        <div className="ri-header-left">
          <span className="ri-header-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="20" x2="18" y2="10" />
              <line x1="12" y1="20" x2="12" y2="4" />
              <line x1="6" y1="20" x2="6" y2="14" />
            </svg>
          </span>
          <div>
            <h2 className="ri-title">Activity &amp; Ride Insights</h2>
            <p className="ri-subtitle">Track your rides, performance and achievements with RYVON.</p>
          </div>
        </div>

        <label className="ri-range-picker">
          <span className="ri-range-cal" aria-hidden="true">📅</span>
          <select
            aria-label="Filter analytics by date range"
            value={dateRange}
            onChange={(e) => setDateRange(e.target.value)}
            className="ri-range-select"
          >
            {DATE_RANGES.map((r) => (
              <option key={r.id} value={r.id}>{r.label}</option>
            ))}
          </select>
        </label>
      </div>

      {bookingsError && (
        <div className="doc-error-alert" role="alert">
          <span>{bookingsError}</span>
          {onReloadBookings && (
            <button type="button" className="btn btn-outline btn-sm" onClick={onReloadBookings}>
              Retry
            </button>
          )}
        </div>
      )}

      {bookingsLoading && (
        <div className="ri-loading-bar" role="status">
          Syncing your ride records...
        </div>
      )}

      {/* 4 STATISTICS CARDS */}
      <div className="ri-kpi-grid">
        <div className="ri-kpi-card ri-kpi-card--featured">
          <div className="ri-kpi-icon ri-kpi-icon--gold" aria-hidden="true">🏍️</div>
          <div className="ri-kpi-copy">
            <span className="ri-kpi-label">Total Rides</span>
            <strong className="ri-kpi-value">{insights.totalRides}</strong>
            <span className="ri-kpi-delta is-positive">
              {insights.hasData
                ? `↑ +${Math.abs(insights.ridesDeltaPct)}% vs prev ${selectedRangeLabel.toLowerCase()}`
                : 'No rides in period'}
            </span>
          </div>
        </div>

        <div className="ri-kpi-card">
          <div className="ri-kpi-icon" aria-hidden="true">🛣️</div>
          <div className="ri-kpi-copy">
            <span className="ri-kpi-label">Total Distance</span>
            <strong className="ri-kpi-value">{insights.totalDistance.toLocaleString()} km</strong>
            <span className={`ri-kpi-delta ${insights.distDeltaKm >= 0 ? 'is-positive' : 'is-muted'}`}>
              {insights.hasData ? `↑ +${Math.max(0, insights.distDeltaKm).toLocaleString()} km` : '0 km logged'}
            </span>
          </div>
        </div>

        <div className="ri-kpi-card">
          <div className="ri-kpi-icon ri-kpi-icon--amber" aria-hidden="true">⏱️</div>
          <div className="ri-kpi-copy">
            <span className="ri-kpi-label">Total Riding Hours</span>
            <strong className="ri-kpi-value">{insights.totalHours} h</strong>
            <span className={`ri-kpi-delta ${insights.hoursDelta >= 0 ? 'is-positive' : 'is-muted'}`}>
              {insights.hasData ? `↑ +${Math.max(0, insights.hoursDelta)} h` : '0 h logged'}
            </span>
          </div>
        </div>

        <div className="ri-kpi-card">
          <div className="ri-kpi-icon ri-kpi-icon--amber" aria-hidden="true">⛰️</div>
          <div className="ri-kpi-copy">
            <span className="ri-kpi-label">Highest Altitude</span>
            <strong className="ri-kpi-value">
              {insights.highestAltitudeMeters > 0 ? `${insights.highestAltitudeMeters.toLocaleString()} m` : '—'}
            </strong>
            <span className="ri-kpi-delta is-positive">
              {insights.highestAltitudeMeters > 0 ? `↑ ${insights.highestAltitudeLabel}` : 'No altitude yet'}
            </span>
          </div>
        </div>
      </div>

      {/* RIDE ACTIVITY OVERVIEW + RIDE TYPES */}
      <div className="ri-mid-grid">
        <div className="ri-card">
          <div className="ri-card-head">
            <div className="ri-card-title-row">
              <span className="ri-card-mini-ico" aria-hidden="true">📊</span>
              <h3 className="ri-card-title">Ride Activity Overview</h3>
            </div>
            <div className="ri-toggle-group" role="tablist" aria-label="Chart metric toggle">
              <button
                type="button"
                role="tab"
                aria-selected={chartMetric === 'distance'}
                className={`ri-toggle-btn ${chartMetric === 'distance' ? 'active' : ''}`}
                onClick={() => setChartMetric('distance')}
              >
                Distance
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={chartMetric === 'rides'}
                className={`ri-toggle-btn ${chartMetric === 'rides' ? 'active' : ''}`}
                onClick={() => setChartMetric('rides')}
              >
                Rides
              </button>
            </div>
          </div>

          <ActivityAreaChart series={insights.series} metric={chartMetric} />
        </div>

        <div className="ri-card">
          <div className="ri-card-head">
            <div className="ri-card-title-row">
              <span className="ri-card-mini-ico" aria-hidden="true">🧭</span>
              <h3 className="ri-card-title">Ride Types</h3>
            </div>
          </div>
          <RideTypesDoughnut totalRides={insights.totalRides} rideTypes={insights.rideTypes} />
        </div>
      </div>

      {/* RIDING INSIGHTS + ACHIEVEMENTS */}
      <div className="ri-bottom-grid">
        <div className="ri-card">
          <div className="ri-card-head">
            <div className="ri-card-title-row">
              <span className="ri-card-mini-ico" aria-hidden="true">💡</span>
              <h3 className="ri-card-title">Riding Insights</h3>
            </div>
          </div>

          <div className="ri-insights-trio">
            <div className="ri-insight-tile">
              <span className="ri-insight-ico" aria-hidden="true">⏱️</span>
              <span className="ri-insight-label">Avg. Speed</span>
              <strong className="ri-insight-val">{insights.hasData ? `${insights.avgSpeed} km/h` : '—'}</strong>
              <span className="ri-insight-note">{insights.hasData ? 'Calculated from route hours' : 'Awaiting first ride'}</span>
            </div>

            <div className="ri-insight-tile">
              <span className="ri-insight-ico" aria-hidden="true">📍</span>
              <span className="ri-insight-label">Avg. Distance / Ride</span>
              <strong className="ri-insight-val">{insights.hasData ? `${insights.avgDistance} km` : '—'}</strong>
              <span className="ri-insight-note">{insights.hasData ? `${insights.totalRides} rides in range` : 'Awaiting first ride'}</span>
            </div>

            <div className="ri-insight-tile">
              <span className="ri-insight-ico" aria-hidden="true">🔥</span>
              <span className="ri-insight-label">Est. Calories Burned</span>
              <strong className="ri-insight-val">{insights.hasData ? `${insights.estCalories.toLocaleString()} kcal` : '—'}</strong>
              <span className="ri-insight-note">{insights.hasData ? `~235 kcal/hr estimate` : 'Needs completed hours'}</span>
            </div>
          </div>
        </div>

        <div className="ri-card">
          <div className="ri-card-head">
            <div className="ri-card-title-row">
              <span className="ri-card-mini-ico" aria-hidden="true">🏆</span>
              <h3 className="ri-card-title">Achievements</h3>
            </div>
            <button
              type="button"
              className="ri-view-all-btn"
              onClick={() => setShowAllAchievements(true)}
            >
              View All →
            </button>
          </div>

          <div className="ri-badges-grid">
            {insights.achievements.map((ach) => (
              <div
                key={ach.id}
                className={`ri-badge-tile ${ach.unlocked ? 'is-unlocked' : 'is-locked'}`}
                title={ach.desc}
              >
                <span className="ri-badge-emblem" aria-hidden="true">
                  <AchievementIcon id={ach.id} />
                </span>
                <strong className="ri-badge-name">{ach.title}</strong>
                <span className="ri-badge-state" aria-label={ach.unlocked ? 'Unlocked' : 'Locked'}>
                  {ach.unlocked ? '✓' : '🔒'}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* VIEW ALL ACHIEVEMENTS MODAL */}
      {showAllAchievements && (
        <div
          className="profile-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="All RYVON Achievements"
          onClick={() => setShowAllAchievements(false)}
        >
          <div className="profile-modal-dialog" style={{ maxWidth: '540px' }} onClick={(e) => e.stopPropagation()}>
            <div className="profile-modal-header">
              <div>
                <h3 className="profile-modal-title">RYVON Rider Achievements</h3>
                <p style={{ margin: '2px 0 0', fontSize: '12px', color: 'var(--ink-soft, #64748b)' }}>
                  Unlocked automatically from your completed and active RYVON rentals.
                </p>
              </div>
              <button type="button" className="btn-modal-close-x" onClick={() => setShowAllAchievements(false)} aria-label="Close">
                ✕
              </button>
            </div>
            <div className="ri-modal-ach-list">
              {insights.achievements.map((ach) => (
                <div key={ach.id} className={`ri-modal-ach-row ${ach.unlocked ? 'is-unlocked' : ''}`}>
                  <span className="ri-badge-emblem" aria-hidden="true"><AchievementIcon id={ach.id} /></span>
                  <div className="ri-modal-ach-copy">
                    <strong>{ach.title}</strong>
                    <p>{ach.desc}</p>
                    <small>{ach.progressLabel}</small>
                  </div>
                  <span className={`ri-modal-ach-pill ${ach.unlocked ? 'is-unlocked' : ''}`}>
                    {ach.unlocked ? 'Unlocked ✓' : '🔒 Locked'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
