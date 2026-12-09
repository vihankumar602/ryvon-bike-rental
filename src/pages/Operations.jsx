import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import DashboardLayout from '../components/dashboard/DashboardLayout';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import api from '../utils/api';

export default function Operations() {
  const { user, isStaff } = useAuth();
  const { toast } = useToast();

  const [tab, setTab] = useState('bookings'); // bookings | kyc | assets | support
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const [opsBookings, setOpsBookings] = useState([]);
  const [kycQueue, setKycQueue] = useState([]);
  const [assets, setAssets] = useState([]);
  const [tickets, setTickets] = useState([]);

  // Inline action states
  const [checklistTarget, setChecklistTarget] = useState(null);
  const [checklistPhase, setChecklistPhase] = useState('PRE_HANDOVER');
  const [odometerKm, setOdometerKm] = useState(1500);
  const [fuelPercent, setFuelPercent] = useState(100);
  const [damageNotes, setDamageNotes] = useState('');
  const [inPersonIdMatched, setInPersonIdMatched] = useState(true);
  const [riderAcknowledged, setRiderAcknowledged] = useState(true);

  const [replyTextByTicket, setReplyTextByTicket] = useState({});

  const loadAll = useCallback(async () => {
    if (!isStaff) return;
    setLoading(true);
    setErrorMsg('');
    try {
      const [bData, kData, aData, tData] = await Promise.all([
        api.get('/ops/bookings'),
        api.get('/verification/admin/queue'),
        api.get('/assets'),
        api.get('/support/tickets'),
      ]);
      setOpsBookings(Array.isArray(bData) ? bData : []);
      setKycQueue(Array.isArray(kData) ? kData : []);
      setAssets(Array.isArray(aData) ? aData : []);
      setTickets(Array.isArray(tData) ? tData : []);
    } catch (err) {
      setErrorMsg(err.message || 'Operations access denied or server unavailable.');
    } finally {
      setLoading(false);
    }
  }, [isStaff]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleBookingAction = async (bookingId, action) => {
    const reasonCode = window.prompt(`Enter reason code for ${action}:`, action === 'APPROVE' ? 'ELIGIBILITY_AND_UNIT_CLEARED' : 'OPERATOR_DECISION');
    if (!reasonCode) return;
    try {
      await api.post(`/ops/bookings/${encodeURIComponent(bookingId)}/action`, { action, reasonCode });
      toast(`Booking ${bookingId} updated (${action}).`);
      await loadAll();
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
  };

  const handleSubmitChecklist = async (e) => {
    e.preventDefault();
    if (!checklistTarget) return;
    try {
      await api.post(`/ops/bookings/${encodeURIComponent(checklistTarget.id)}/checklists`, {
        phase: checklistPhase,
        odometerKm: Number(odometerKm) || 0,
        fuelPercent: Number(fuelPercent) || 0,
        accessories: ['Helmet', 'Registration Copy'],
        damageNotes: damageNotes.trim() || undefined,
        photoRefs: [],
        inPersonIdMatched,
        riderAcknowledged,
      });
      toast(`${checklistPhase} checklist saved for ${checklistTarget.id}.`);
      setChecklistTarget(null);
      setDamageNotes('');
      await loadAll();
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
  };

  const handleKycDecision = async (verifId, status) => {
    const reasonCode = window.prompt(`Enter audit reason code for ${status}:`, status === 'VERIFIED' ? 'DOCS_AND_CLASS_VERIFIED' : 'MANUAL_REJECTION');
    if (!reasonCode) return;
    try {
      await api.patch(`/verification/admin/${encodeURIComponent(verifId)}/decision`, {
        status,
        reasonCode,
        inPersonVerified: status === 'VERIFIED',
      });
      toast(`Verification record marked ${status}.`);
      await loadAll();
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
  };

  const handleToggleMaintenance = async (asset) => {
    try {
      if (asset.status === 'MAINTENANCE') {
        await api.patch(`/assets/${encodeURIComponent(asset.id)}`, { status: 'ACTIVE' });
        toast(`Asset ${asset.registrationNumber} set back to ACTIVE.`);
      } else {
        await api.post(`/assets/${encodeURIComponent(asset.id)}/maintenance`, {
          type: 'SAFETY_INSPECTION',
          description: 'Blocked by Fleet Operations for scheduled safety inspection',
          blocksRental: true,
        });
        toast(`Asset ${asset.registrationNumber} placed in MAINTENANCE.`);
      }
      await loadAll();
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
  };

  const handleReplyTicket = async (ticketId, status) => {
    const body = (replyTextByTicket[ticketId] || '').trim();
    if (!body) {
      toast('Enter a response message first.');
      return;
    }
    try {
      await api.post(`/support/tickets/${encodeURIComponent(ticketId)}/messages`, {
        body,
        status: status || 'IN_PROGRESS',
      });
      toast('Support response recorded.');
      setReplyTextByTicket((prev) => ({ ...prev, [ticketId]: '' }));
      await loadAll();
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
  };

  if (!isStaff) {
    return (
      <DashboardLayout active="ops">
        <div className="rider-white-card" style={{ padding: '32px', maxWidth: '720px', margin: '32px auto' }}>
          <h1 className="rider-card-title">Staff Operations Console</h1>
          <p className="rider-card-subtitle">
            Access restricted to accounts with <code>STAFF</code> or <code>ADMIN</code> authorization and active TOTP Multi-Factor Authentication.
          </p>
          <p className="muted" style={{ fontSize: '13px' }}>
            Current role: <strong>{user?.role || 'RIDER'}</strong> • MFA Enabled: <strong>{user?.mfaEnabled ? 'Yes' : 'No'}</strong>
          </p>
          <Link to="/profile" className="btn btn-primary btn-sm">Return to Profile →</Link>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout active="ops">
      <div className="rider-profile-container">
        <div className="rider-white-card" style={{ padding: '24px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
            <div>
              <h1 className="rider-card-title" style={{ margin: 0 }}>RYVON Staff Operations Console</h1>
              <p className="rider-card-subtitle" style={{ margin: '4px 0 0' }}>
                Verify rider documents, manage physical units &amp; maintenance blocks, record handover checklists, and answer support tickets.
              </p>
            </div>
            <button type="button" className="btn btn-outline btn-sm" onClick={loadAll} disabled={loading}>
              {loading ? 'Refreshing...' : '↻ Refresh Queue'}
            </button>
          </div>

          {errorMsg && (
            <div role="alert" style={{ padding: '12px', borderRadius: '10px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', marginBottom: '16px', fontSize: '13px' }}>
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '18px' }}>
            {[
              { id: 'bookings', label: `Bookings (${opsBookings.length})` },
              { id: 'kyc', label: `KYC Review Queue (${kycQueue.length})` },
              { id: 'assets', label: `Physical Assets (${assets.length})` },
              { id: 'support', label: `Support Inbox (${tickets.length})` },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                className={`btn btn-sm ${tab === item.id ? 'btn-primary' : 'btn-outline'}`}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {tab === 'bookings' && (
            <div style={{ display: 'grid', gap: '12px' }}>
              {opsBookings.map((b) => (
                <div key={b.id} style={{ padding: '14px', borderRadius: '12px', border: '1px solid var(--line)', display: 'grid', gap: '8px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <strong>{b.id} — {b.bikeName || b.bikeId} ({b.assetRegistration || 'Unassigned unit'})</strong>
                    <span className="credential-status-badge badge-blue">{b.operationalStatus} / Pay: {b.paymentStatus}</span>
                  </div>
                  <div className="muted" style={{ fontSize: '12.5px' }}>
                    Rider: {b.rider?.name} ({b.rider?.email}) • {b.startDate} → {b.endDate} @ {b.pickupCity}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => handleBookingAction(b.id, 'APPROVE')}>Approve</button>
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => handleBookingAction(b.id, 'REJECT')}>Reject</button>
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => { setChecklistTarget(b); setChecklistPhase('PRE_HANDOVER'); }}>Pre-Handover Checklist</button>
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => { setChecklistTarget(b); setChecklistPhase('RETURN'); }}>Return Checklist</button>
                  </div>
                </div>
              ))}
              {opsBookings.length === 0 && <p className="muted">No bookings found.</p>}
            </div>
          )}

          {checklistTarget && (
            <form onSubmit={handleSubmitChecklist} style={{ marginTop: '18px', padding: '16px', borderRadius: '12px', border: '1px solid var(--gold, #f59e0b)', display: 'grid', gap: '10px' }}>
              <strong>{checklistPhase} Checklist — {checklistTarget.id}</strong>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
                <div>
                  <label className="profile-modal-label">Odometer (km)</label>
                  <input type="number" className="profile-modal-input" value={odometerKm} onChange={(e) => setOdometerKm(e.target.value)} required />
                </div>
                <div>
                  <label className="profile-modal-label">Fuel (%)</label>
                  <input type="number" min={0} max={100} className="profile-modal-input" value={fuelPercent} onChange={(e) => setFuelPercent(e.target.value)} required />
                </div>
              </div>
              <textarea className="profile-modal-input" rows={2} placeholder="Damage notes / accessory inspection observations" value={damageNotes} onChange={(e) => setDamageNotes(e.target.value)} />
              <label style={{ fontSize: '12.5px' }}><input type="checkbox" checked={inPersonIdMatched} onChange={(e) => setInPersonIdMatched(e.target.checked)} /> In-person original driving licence &amp; photo match verified</label>
              <label style={{ fontSize: '12.5px' }}><input type="checkbox" checked={riderAcknowledged} onChange={(e) => setRiderAcknowledged(e.target.checked)} /> Rider acknowledged checklist terms</label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="submit" className="btn btn-primary btn-sm">Save Checklist</button>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => setChecklistTarget(null)}>Cancel</button>
              </div>
            </form>
          )}

          {tab === 'kyc' && (
            <div style={{ display: 'grid', gap: '12px' }}>
              {kycQueue.map((item) => (
                <div key={item.id} style={{ padding: '14px', borderRadius: '12px', border: '1px solid var(--line)', display: 'grid', gap: '8px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <strong>{item.user?.name} ({item.user?.email}) — {item.kind}</strong>
                    <span className="credential-status-badge badge-yellow">{item.status}</span>
                  </div>
                  <div className="muted" style={{ fontSize: '12.5px' }}>
                    {item.riderResidency} • Country: {item.issuingCountry} • Doc: {item.documentType} ({item.documentRefMasked}) • Reason: {item.reasonCode}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => handleKycDecision(item.id, 'VERIFIED')}>Mark Verified</button>
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => handleKycDecision(item.id, 'RESUBMISSION_REQUIRED')}>Request Resubmission</button>
                    <button type="button" className="btn btn-outline btn-sm" onClick={() => handleKycDecision(item.id, 'REJECTED')}>Reject</button>
                  </div>
                </div>
              ))}
              {kycQueue.length === 0 && <p className="muted">Verification review queue is empty.</p>}
            </div>
          )}

          {tab === 'assets' && (
            <div style={{ display: 'grid', gap: '10px' }}>
              {assets.map((a) => (
                <div key={a.id} style={{ padding: '12px', borderRadius: '10px', border: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                  <div>
                    <strong>{a.registrationNumber}</strong> ({a.bikeModelId}) — Hub: {a.hubName}
                    <div className="muted" style={{ fontSize: '12px' }}>Status: {a.status} • Grade: {a.conditionGrade}</div>
                  </div>
                  <button type="button" className="btn btn-outline btn-sm" onClick={() => handleToggleMaintenance(a)}>
                    {a.status === 'MAINTENANCE' ? 'Mark Active' : 'Block for Maintenance'}
                  </button>
                </div>
              ))}
              {assets.length === 0 && <p className="muted">No physical bike assets seeded yet.</p>}
            </div>
          )}

          {tab === 'support' && (
            <div style={{ display: 'grid', gap: '12px' }}>
              {tickets.map((t) => (
                <div key={t.id} style={{ padding: '14px', borderRadius: '12px', border: '1px solid var(--line)', display: 'grid', gap: '8px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <strong>{t.subject} ({t.category})</strong>
                    <span className="credential-status-badge badge-blue">{t.status}</span>
                  </div>
                  <div className="muted" style={{ fontSize: '12px' }}>
                    From: {t.contactName} ({t.contactEmail}) {t.bookingId ? `• Booking: ${t.bookingId}` : ''}
                  </div>
                  {(t.messages || []).map((m) => (
                    <div key={m.id} style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--paper)', fontSize: '12.5px' }}>
                      <strong>{m.senderRole}:</strong> {m.body}
                    </div>
                  ))}
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      className="profile-modal-input"
                      style={{ flex: 1, minWidth: '200px' }}
                      placeholder="Write staff response..."
                      value={replyTextByTicket[t.id] || ''}
                      onChange={(e) => setReplyTextByTicket((prev) => ({ ...prev, [t.id]: e.target.value }))}
                    />
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => handleReplyTicket(t.id, 'RESOLVED')}>Reply &amp; Resolve</button>
                  </div>
                </div>
              ))}
              {tickets.length === 0 && <p className="muted">No support tickets.</p>}
            </div>
          )}
        </div>
      </div>
    </DashboardLayout>
  );
}
