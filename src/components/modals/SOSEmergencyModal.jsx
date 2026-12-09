import React, { useState } from 'react';
import { useModal } from '../../context/ModalContext';
import { useToast } from '../../context/ToastContext';
import { useBookings } from '../../context/BookingContext';
import { useAuth } from '../../context/AuthContext';
import api from '../../utils/api';

export default function SOSEmergencyModal({ activeBooking }) {
  const { closeModal } = useModal();
  const { toast } = useToast();
  const { bookings } = useBookings();
  const { user } = useAuth();

  const [issueType, setIssueType] = useState('flat');
  const [landmark, setLandmark] = useState('');
  const [contactPhone, setContactPhone] = useState(user?.phone || '');
  const [submitting, setSubmitting] = useState(false);
  const [ticketResult, setTicketResult] = useState(null);
  const [submitError, setSubmitError] = useState('');

  const currentLive =
    activeBooking ||
    bookings.find((b) => b.status === 'Active') ||
    bookings.find((b) => b.status === 'Upcoming') ||
    bookings[0];

  const refId = currentLive ? currentLive.id : 'NO-ACTIVE-BOOKING';
  const hub = currentLive ? currentLive.pickupCity : 'Bengaluru Hub';
  const vehicleName = currentLive ? currentLive.bikeName : 'Fleet Vehicle';

  const ISSUE_LABELS = {
    flat: 'Flat Tire / Puncture Assistance',
    engine: 'Engine Stall / Mechanical Breakdown',
    fuel: 'Fuel / Battery Support',
    medical: 'Accident / Urgent Medical Aid (Call 112 First)',
  };

  const handleSubmitTicket = async (e) => {
    e.preventDefault();
    setSubmitting(true);
    setSubmitError('');
    setTicketResult(null);
    try {
      const validBookingId = currentLive?.id && /^RDS-\d{4}-\d{6}$/.test(currentLive.id) ? currentLive.id : undefined;
      const res = await api.post('/support/tickets', {
        contactName: user?.name || 'Roadside Rider',
        contactEmail: user?.email || 'roadside@ryvon.in',
        contactPhone: contactPhone.trim() || undefined,
        category: 'Roadside Assistance',
        subject: `Roadside Assistance Request (${refId})`,
        message: `Issue: ${ISSUE_LABELS[issueType] || issueType}\nBooking: ${refId} (${vehicleName})\nHub: ${hub}\nReported Landmark/Location: ${landmark.trim() || 'Not specified'}`,
        ...(validBookingId ? { bookingId: validBookingId } : {}),
      });
      setTicketResult(res?.ticket || res || { id: 'LOGGED' });
      toast('Roadside support ticket logged. For immediate danger, dial 112 or 1033 directly.');
    } catch (err) {
      setSubmitError(
        err?.message ||
          'Support queue is unavailable right now. Please dial 112 (Emergency) or 1033 (Highway Helpline) directly.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal"
      style={{
        width: 'min(640px, 94vw)',
        border: '2px solid #ef4444',
        boxShadow: '0 10px 40px rgba(239, 68, 68, 0.35)',
        padding: '24px',
        position: 'relative',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <button className="icon-btn modal-close" type="button" aria-label="Close" onClick={closeModal}>✕</button>

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
        <span className="badge" style={{ background: '#ef4444', color: '#fff', fontWeight: 800, letterSpacing: '0.04em' }}>
          EMERGENCY &amp; ROADSIDE INFO
        </span>
        <span style={{ fontSize: '11px', fontWeight: 700, color: '#f59e0b' }}>
          NO AUTOMATED GPS DISPATCH — DIAL 112 FOR LIFE/SAFETY EMERGENCIES
        </span>
      </div>

      <h2 style={{ fontSize: '22px', margin: '4px 0 8px' }}>Roadside Assistance &amp; Helplines</h2>
      <p className="muted" style={{ fontSize: '13px', margin: '0 0 14px' }}>
        This portal does not connect to automated vehicle GPS telemetry or an active emergency dispatch network.
        For immediate emergency services anywhere in India, call official public helplines directly:
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px', marginBottom: '14px' }}>
        <a href="tel:112" className="btn btn-outline" style={{ justifyContent: 'center', borderColor: '#ef4444', color: '#ef4444', fontWeight: 700 }}>
          Call 112 (Emergency)
        </a>
        <a href="tel:1033" className="btn btn-outline" style={{ justifyContent: 'center', fontWeight: 700 }}>
          Call 1033 (Highway Aid)
        </a>
        <a href="tel:+918041239999" className="btn btn-outline" style={{ justifyContent: 'center', fontWeight: 700 }}>
          Hub Desk (+91 80-4123-9999)
        </a>
      </div>

      <div style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '12px', padding: '12px 14px', marginBottom: '16px', fontSize: '13px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
          <span>Reference Vehicle:</span> <strong>{vehicleName} ({refId})</strong>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
          <span>Assigned Hub:</span> <strong>{hub}</strong>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span>GPS Telemetry:</span> <span className="muted">Not connected (manual landmark required)</span>
        </div>
      </div>

      {ticketResult ? (
        <div style={{ padding: '16px', background: 'rgba(16,185,129,0.1)', borderRadius: '12px', border: '1px solid #10b981', marginBottom: '16px' }}>
          <h3 style={{ margin: '0 0 6px', color: '#10b981', fontSize: '15px' }}>Support Ticket Logged</h3>
          <p style={{ margin: 0, fontSize: '13px' }}>
            Ticket Reference: <strong>{ticketResult.id}</strong>. Our support staff inbox has recorded your request; please also call the Hub Desk or 112/1033 if you require urgent physical assistance.
          </p>
        </div>
      ) : (
        <form onSubmit={handleSubmitTicket} style={{ display: 'grid', gap: '10px', marginBottom: '16px' }}>
          {submitError && (
            <div role="alert" style={{ padding: '10px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', fontSize: '12px', color: '#fca5a5' }}>
              {submitError}
            </div>
          )}
          <div>
            <label htmlFor="sos-issue-type" style={{ fontSize: '11px', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
              Issue Category
            </label>
            <select
              id="sos-issue-type"
              className="filter-select"
              style={{ width: '100%' }}
              value={issueType}
              onChange={(e) => setIssueType(e.target.value)}
            >
              <option value="flat">Flat Tire / Puncture Assistance</option>
              <option value="engine">Engine Stall / Mechanical Breakdown</option>
              <option value="fuel">Fuel / Battery Support</option>
              <option value="medical">Accident / Urgent Medical Aid (Dial 112 First)</option>
            </select>
          </div>
          <div>
            <label htmlFor="sos-landmark" style={{ fontSize: '11px', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
              Your Highway / Landmark Location
            </label>
            <input
              id="sos-landmark"
              type="text"
              className="contact-text-input"
              style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--line)', background: 'var(--bg-soft)' }}
              placeholder="e.g. NH-44 Km 42 near Toll Plaza"
              value={landmark}
              onChange={(e) => setLandmark(e.target.value)}
              required
            />
          </div>
          <div>
            <label htmlFor="sos-phone" style={{ fontSize: '11px', fontWeight: 700, display: 'block', marginBottom: '4px' }}>
              Callback Phone Number
            </label>
            <input
              id="sos-phone"
              type="tel"
              className="contact-text-input"
              style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--line)', background: 'var(--bg-soft)' }}
              placeholder="+91 98765 43210"
              value={contactPhone}
              onChange={(e) => setContactPhone(e.target.value)}
              required
            />
          </div>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={submitting}
            style={{ background: '#ef4444', color: '#fff', padding: '12px', fontWeight: 700 }}
          >
            {submitting ? 'Logging Assistance Ticket...' : 'Log Roadside Support Ticket →'}
          </button>
        </form>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '12px', borderTop: '1px solid var(--line)', flexWrap: 'wrap', gap: '8px' }}>
        <span style={{ fontSize: '12px' }}>Emergency: <strong>112</strong> | Highways: <strong>1033</strong></span>
        <button className="btn btn-outline btn-sm" type="button" onClick={closeModal}>Close</button>
      </div>
    </div>
  );
}
