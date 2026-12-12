import React, { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';

function buildMonthlySeries(bookings, monthsCount = 6) {
  const now = new Date();
  const buckets = [];
  for (let i = monthsCount - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('en-US', { month: 'short' });
    buckets.push({ key, label, km: 0 });
  }
  for (const b of bookings) {
    if (b.status === 'Cancelled' || b.status === 'Rejected' || b.status === 'Expired') continue;
    const raw = b.startDate || b.pickupDate || b.createdAt;
    if (!raw) continue;
    const monthKey = String(raw).slice(0, 7);
    const hit = buckets.find((m) => m.key === monthKey);
    if (hit) {
      hit.km += (Number(b.duration) || 1) * 220;
    }
  }
  return buckets;
}

function buildSmoothAreaPaths(values, width, padLeft, padRight, padTop, baseY) {
  const maxVal = Math.max(400, ...values);
  const innerW = width - padLeft - padRight;
  const innerH = baseY - padTop;
  const stepX = values.length > 1 ? innerW / (values.length - 1) : innerW;

  const pts = values.map((v, idx) => ({
    x: padLeft + idx * stepX,
    y: baseY - (v / maxVal) * innerH,
    v,
  }));

  if (pts.length === 0) return { linePath: '', areaPath: '', pts: [], maxVal, padLeft, width, padRight, padTop, baseY, innerH };
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const cx = (p0.x + p1.x) / 2;
    d += ` C ${cx} ${p0.y}, ${cx} ${p1.y}, ${p1.x} ${p1.y}`;
  }
  const area = `${d} L ${pts[pts.length - 1].x} ${baseY} L ${pts[0].x} ${baseY} Z`;
  return { linePath: d, areaPath: area, pts, maxVal, padLeft, width, padRight, padTop, baseY, innerH };
}

function verifPillInfo(verif, uploadedDoc) {
  const status = verif?.status;
  if (status === 'VERIFIED') return { text: 'Verified', cls: 'is-verified' };
  if (status === 'REJECTED' || status === 'EXPIRED' || status === 'RESUBMISSION_REQUIRED') {
    return { text: status.replace(/_/g, ' '), cls: 'is-danger' };
  }
  if (status === 'NEEDS_MANUAL_REVIEW' || status === 'PENDING_PROVIDER' || status === 'PROVIDER_UNAVAILABLE' || uploadedDoc) {
    return { text: 'Under Review', cls: 'is-pending' };
  }
  return { text: 'Not Started', cls: 'is-idle' };
}

export default function ProfileOverviewGrid({
  user,
  profileData,
  verifications,
  documents,
  bookings,
  dynamicStats,
  onOpenEditProfile,
  onNavigateTab,
}) {
  const [activityRange, setActivityRange] = useState('6m');

  const dlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  const idVerif = verifications.find((v) => v.kind === 'IDENTITY');
  const dlDoc = documents.find((d) => d.documentKind === 'DRIVING_LICENCE_FRONT');
  const aadhaarDoc = documents.find((d) => d.documentKind === 'AADHAAR_CARD' || d.documentKind === 'PASSPORT');

  const dlPill = verifPillInfo(dlVerif, dlDoc);
  const idPill = verifPillInfo(idVerif, aadhaarDoc);

  const monthsCount = activityRange === '12m' ? 12 : 6;
  const series = useMemo(() => buildMonthlySeries(bookings, monthsCount), [bookings, monthsCount]);
  const chartGeom = useMemo(
    () => buildSmoothAreaPaths(series.map((s) => s.km), 380, 48, 16, 14, 126),
    [series]
  );
  const peakPoint = useMemo(() => {
    if (!chartGeom.pts.length) return null;
    let best = chartGeom.pts[0];
    for (const p of chartGeom.pts) {
      if (p.v >= best.v) best = p;
    }
    return best.v > 0 ? best : null;
  }, [chartGeom]);

  const latestJourney = bookings.find((b) => b.status !== 'Cancelled') || bookings[0] || null;
  const latestImg =
    latestJourney?.bikeImage ||
    latestJourney?.imageUrl ||
    (latestJourney?.bikeImgFile ? `/assets/images/${latestJourney.bikeImgFile}` : '/assets/images/destinations/cat-mountain-hd.jpg');

  const hasMountainRide = bookings.some(
    (b) => b.status !== 'Cancelled' && /manali|leh|ladakh|spiti|shimla|mountain|coorg|alp/i.test(`${b.destCity || ''} ${b.pickupCity || ''}`)
  );
  const numericDistance = Number(String(dynamicStats.totalDistance || '0').replace(/,/g, '')) || 0;
  const achievements = [
    { id: 'mountain', title: 'Mountain Explorer', icon: '⛰️', earned: hasMountainRide },
    { id: 'safe', title: 'Safe Rider', icon: '🛡️', earned: Boolean(dlVerif?.status === 'VERIFIED' && dynamicStats.totalRides > 0) },
    { id: 'distance', title: 'Distance Hero', icon: '🛣️', earned: numericDistance >= 1000 },
    { id: 'elite', title: 'Elite Member', icon: '👑', earned: dynamicStats.totalRides >= 3 },
  ];

  return (
    <div className="rp-overview-stack">
      {/* ROW 1: Personal Info | Verification & Documents | RYVON CLUB Black Elite */}
      <div className="rp-row-top">
        {/* Card 1: Personal Information */}
        <section className="rp-card">
          <div className="rp-card-head">
            <div className="rp-card-head-left">
              <span className="rp-head-icon is-amber" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                  <circle cx="12" cy="7" r="4" />
                </svg>
              </span>
              <div>
                <h2 className="rp-card-title">Personal Information</h2>
                <p className="rp-card-sub">Your identity and contact details.</p>
              </div>
            </div>
            <button type="button" className="rp-pill-btn" onClick={onOpenEditProfile}>
              <span>✏️</span> Edit
            </button>
          </div>

          <div className="rp-info-list">
            <div className="rp-info-row">
              <span className="rp-info-lbl"><span aria-hidden="true">👤</span> Full Name</span>
              <strong className="rp-info-val">{profileData.name}</strong>
            </div>
            <div className="rp-info-row">
              <span className="rp-info-lbl"><span aria-hidden="true">✉️</span> Email</span>
              <strong className="rp-info-val rp-truncate" title={profileData.email}>{profileData.email || '—'}</strong>
            </div>
            <div className="rp-info-row">
              <span className="rp-info-lbl"><span aria-hidden="true">📞</span> Phone</span>
              <span className="rp-info-val-group">
                <strong>{profileData.phone || 'Not added'}</strong>
                {profileData.phone && (
                  <span className={`rp-mini-badge ${user?.phoneVerified ? 'is-green' : 'is-slate'}`}>
                    {user?.phoneVerified ? '✓ Verified' : 'Unverified'}
                  </span>
                )}
              </span>
            </div>
            <div className="rp-info-row">
              <span className="rp-info-lbl"><span aria-hidden="true">📍</span> Location</span>
              <strong className="rp-info-val">{profileData.location || 'Not added'}</strong>
            </div>
            <div className="rp-info-row last">
              <span className="rp-info-lbl"><span aria-hidden="true">📅</span> Member Since</span>
              <strong className="rp-info-val">{profileData.since}</strong>
            </div>
          </div>
        </section>

        {/* Card 2: Verification & Documents */}
        <section className="rp-card">
          <div className="rp-card-head">
            <div className="rp-card-head-left">
              <span className="rp-head-icon is-amber" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  <polyline points="9 12 11 14 15 10" />
                </svg>
              </span>
              <div>
                <h2 className="rp-card-title">Verification &amp; Documents</h2>
                <p className="rp-card-sub">Your identity documents and verification status.</p>
              </div>
            </div>
            <button type="button" className="rp-pill-btn" onClick={() => onNavigateTab('documents')}>
              Manage →
            </button>
          </div>

          <div className="rp-doc-summary-list">
            <div className="rp-doc-summary-item">
              <div className="rp-doc-item-left">
                <span className="rp-doc-icon-box">
                  <img
                    src="/assets/documents/driving-licence-symbol.png"
                    alt="Driving Licence symbol"
                    className="rp-doc-symbol-img"
                  />
                </span>
                <div>
                  <strong className="rp-doc-item-title">Driving Licence (MCWG)</strong>
                  <span className="rp-doc-item-sub">Motorcycle driving licence</span>
                </div>
              </div>
              <span className={`rp-doc-badge ${dlPill.cls}`}>{dlPill.text}</span>
            </div>

            <div className="rp-doc-summary-item">
              <div className="rp-doc-item-left">
                <span className="rp-doc-icon-box">
                  <img
                    src={idVerif?.riderResidency === 'FOREIGN' ? '/assets/documents/passport-symbol.jpg' : '/assets/documents/aadhaar-symbol.jpg'}
                    alt="Identity document symbol"
                    className="rp-doc-symbol-img"
                  />
                </span>
                <div>
                  <strong className="rp-doc-item-title">Aadhaar / Identity ID</strong>
                  <span className="rp-doc-item-sub">Identity verification</span>
                </div>
              </div>
              <span className={`rp-doc-badge ${idPill.cls}`}>{idPill.text}</span>
            </div>
          </div>
        </section>

        {/* Card 3: RYVON CLUB Black Elite Membership */}
        <section className="rp-membership-card" aria-label="RYVON Club Membership">
          <div className="rp-club-header">
            <span className="rp-club-wreath" aria-hidden="true">🌿</span>
            <div>
              <span className="rp-club-eyebrow">RYVON CLUB</span>
              <h2 className="rp-club-tier">Black Elite</h2>
            </div>
            <span className="rp-club-wreath is-right" aria-hidden="true">🌿</span>
          </div>

          <ul className="rp-club-perks">
            <li><span className="rp-perk-check">✓</span> Priority Bookings</li>
            <li><span className="rp-perk-check">✓</span> Extended Ride Limits</li>
            <li><span className="rp-perk-check">✓</span> Exclusive Fleet Access</li>
            <li><span className="rp-perk-check">✓</span> Premium Support</li>
          </ul>

          <svg className="rp-club-moto-watermark" viewBox="0 0 120 68" aria-hidden="true">
            <circle cx="26" cy="50" r="13" fill="none" stroke="currentColor" strokeWidth="3" />
            <circle cx="94" cy="50" r="13" fill="none" stroke="currentColor" strokeWidth="3" />
            <path d="M26 50 L46 28 L72 28 L88 40 L94 50 M46 28 L38 18 L54 18 M72 28 L82 14 L92 14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>

          <div className="rp-club-footer-pill">
            <span>Member Since:</span> <strong>{profileData.since}</strong>
          </div>
        </section>
      </div>

      {/* ROW 2: Riding Activity | Recent Journey */}
      <div className="rp-row-mid">
        <section className="rp-card">
          <div className="rp-card-head">
            <div className="rp-card-head-left">
              <span className="rp-head-icon is-amber" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="20" x2="18" y2="10" />
                  <line x1="12" y1="20" x2="12" y2="4" />
                  <line x1="6" y1="20" x2="6" y2="14" />
                </svg>
              </span>
              <div>
                <h2 className="rp-card-title">Riding Activity</h2>
                <p className="rp-card-sub">Your riding performance over time.</p>
              </div>
            </div>
            <select
              aria-label="Riding Activity Range"
              className="rp-range-select"
              value={activityRange}
              onChange={(e) => setActivityRange(e.target.value)}
            >
              <option value="6m">Last 6 Months</option>
              <option value="12m">Last 12 Months</option>
            </select>
          </div>

          <div className="rp-activity-split">
            <div className="rp-activity-stats">
              <div className="rp-act-stat-row">
                <span className="rp-act-icon">🏍️</span>
                <div>
                  <strong>{dynamicStats.totalRides}</strong>
                  <span>Total Rides</span>
                </div>
              </div>
              <div className="rp-act-stat-row">
                <span className="rp-act-icon">📍</span>
                <div>
                  <strong>{dynamicStats.totalDistance} km</strong>
                  <span>Total Distance</span>
                </div>
              </div>
              <div className="rp-act-stat-row">
                <span className="rp-act-icon">⛰️</span>
                <div>
                  <strong>{dynamicStats.totalRides > 0 ? dynamicStats.highestAltitude : '—'}</strong>
                  <span>Highest Altitude</span>
                </div>
              </div>
              <div className="rp-act-stat-row">
                <span className="rp-act-icon">⭐</span>
                <div>
                  <strong>{user?.riderRating || '—'}</strong>
                  <span>Rider Rating</span>
                </div>
              </div>
            </div>

            <div className="rp-activity-chart-box">
              <div className="rp-chart-svg-col">
                <svg viewBox="0 0 380 154" className="rp-chart-svg" role="img" aria-label="Monthly distance chart">
                  <defs>
                    <linearGradient id="ryvonAreaGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#f59e0b" stopOpacity="0.45" />
                      <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.02" />
                    </linearGradient>
                  </defs>
                  {[1, 0.75, 0.5, 0.25, 0].map((ratio) => {
                    const y = chartGeom.baseY - ratio * chartGeom.innerH;
                    return (
                      <g key={ratio}>
                        <text x="40" y={y + 3.5} textAnchor="end" className="rp-chart-svg-label">
                          {Math.round(chartGeom.maxVal * ratio)} km
                        </text>
                        <line x1={chartGeom.padLeft} y1={y} x2={chartGeom.width - chartGeom.padRight} y2={y} className="rp-chart-gridline" />
                      </g>
                    );
                  })}
                  {chartGeom.areaPath && <path d={chartGeom.areaPath} fill="url(#ryvonAreaGrad)" />}
                  {chartGeom.linePath && <path d={chartGeom.linePath} fill="none" stroke="#f59e0b" strokeWidth="2.5" />}
                  {chartGeom.pts.map((p, idx) => (
                    <g key={series[idx]?.key || idx}>
                      <circle cx={p.x} cy={p.y} r="3.5" fill="#f59e0b" stroke="#ffffff" strokeWidth="1.5" />
                      <text x={p.x} y="145" textAnchor="middle" className="rp-chart-svg-label">
                        {series[idx]?.label}
                      </text>
                    </g>
                  ))}
                </svg>
                {peakPoint && (
                  <span className="rp-chart-peak-tag">{peakPoint.v} km</span>
                )}
                {dynamicStats.totalRides === 0 && (
                  <p className="rp-chart-empty-note">No recorded trips yet — real booking distances plot here.</p>
                )}
              </div>
            </div>
          </div>
        </section>

        <section className="rp-card">
          <div className="rp-card-head">
            <div className="rp-card-head-left">
              <span className="rp-head-icon is-amber" aria-hidden="true">📍</span>
              <div>
                <h2 className="rp-card-title">Recent Journey</h2>
                <p className="rp-card-sub">Your latest riding experience.</p>
              </div>
            </div>
            <Link to="/booking-history" className="rp-pill-btn">View All →</Link>
          </div>

          {latestJourney ? (
            <Link to="/booking-history" className="rp-recent-journey-card">
              <img
                src={latestImg}
                alt={latestJourney.bikeName || 'Recent Ride'}
                className="rp-recent-thumb"
                onError={(e) => {
                  e.currentTarget.onerror = null;
                  e.currentTarget.src = '/assets/images/destinations/cat-mountain-hd.jpg';
                }}
              />
              <div className="rp-recent-meta">
                <strong className="rp-recent-route">
                  {latestJourney.pickupCity || 'Hub'} → {latestJourney.destCity || latestJourney.bikeName || 'Expedition'}
                </strong>
                <div className="rp-recent-details">
                  <span>📅 {latestJourney.startDate || 'Scheduled'}</span>
                  <span>🛣️ {(Number(latestJourney.duration) || 1) * 220} km</span>
                  <span>⏱️ {Number(latestJourney.duration) || 1} day(s)</span>
                </div>
              </div>
              <span className="rp-recent-arrow" aria-hidden="true">›</span>
            </Link>
          ) : (
            <div className="rp-recent-empty">
              <p>No journeys recorded yet. Book a motorcycle to start logging your rides.</p>
              <Link to="/bikes" className="rp-pill-btn">Explore Fleet →</Link>
            </div>
          )}
        </section>
      </div>

      {/* ROW 3: Quick Actions | Achievements */}
      <div className="rp-row-bot">
        <section className="rp-card">
          <div className="rp-card-head">
            <div className="rp-card-head-left">
              <span className="rp-head-icon is-amber" aria-hidden="true">⚡</span>
              <div>
                <h2 className="rp-card-title">Quick Actions</h2>
                <p className="rp-card-sub">Common actions for your rides.</p>
              </div>
            </div>
          </div>

          <div className="rp-quick-grid">
            <Link to="/bikes" className="rp-quick-tile is-featured">
              <span className="rp-quick-ico">📅</span>
              <span>Book a Ride</span>
            </Link>
            <Link to="/booking-history" className="rp-quick-tile">
              <span className="rp-quick-ico">📍</span>
              <span>View Journeys</span>
            </Link>
            <Link to="/wishlist" className="rp-quick-tile">
              <span className="rp-quick-ico">♡</span>
              <span>Saved Fleet</span>
            </Link>
            <button type="button" className="rp-quick-tile" onClick={() => onNavigateTab('preferences')}>
              <span className="rp-quick-ico">⚙️</span>
              <span>Ride Preferences</span>
            </button>
          </div>
        </section>

        <section className="rp-card">
          <div className="rp-card-head">
            <div className="rp-card-head-left">
              <span className="rp-head-icon is-amber" aria-hidden="true">🏆</span>
              <div>
                <h2 className="rp-card-title">Achievements</h2>
                <p className="rp-card-sub">Your milestones and recognition.</p>
              </div>
            </div>
            <button type="button" className="rp-pill-btn" onClick={() => onNavigateTab('insights')}>
              View All →
            </button>
          </div>

          <div className="rp-ach-grid">
            {achievements.map((a) => (
              <div key={a.id} className={`rp-ach-item ${a.earned ? 'is-earned' : 'is-locked'}`}>
                <div className="rp-ach-badge">{a.icon}</div>
                <strong className="rp-ach-title">{a.title}</strong>
                <span className="rp-ach-state">{a.earned ? 'Unlocked' : 'Locked'}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
