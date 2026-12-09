import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../components/dashboard/DashboardLayout';
import ProfileOverviewGrid from '../components/profile/ProfileOverviewGrid';
import PersonalInfoPanel from '../components/profile/PersonalInfoPanel';
import RiderVerificationPanel from '../components/profile/RiderVerificationPanel';
import AccountSecurityPanel from '../components/profile/AccountSecurityPanel';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useBookings } from '../context/BookingContext';
import api from '../utils/api';

const PERSONAS = [
  {
    id: 'Alpine Tourer',
    legacyId: 'Mountain Rider',
    icon: '⛰️',
    name: 'Alpine Tourer',
    img: '/assets/images/persona-alpine.jpg',
    desc: 'High-altitude expeditions & mountain riding',
  },
  {
    id: 'Superbike Pilot',
    legacyId: 'Superbike Racer',
    icon: '⚡',
    name: 'Superbike Pilot',
    img: '/assets/images/persona-superbike.jpg',
    desc: 'Precision, speed & performance rides',
  },
  {
    id: 'Coastal Voyager',
    legacyId: 'Coastal Tourer',
    icon: '🌊',
    name: 'Coastal Voyager',
    img: '/assets/images/persona-coastal.jpg',
    desc: 'Scenic coastal routes & long highway rides',
  },
  {
    id: 'Urban Striker',
    legacyId: 'Urban Commuter',
    icon: '🏙️',
    name: 'Urban Striker',
    img: '/assets/images/persona-urban.jpg',
    desc: 'City escapes & weekend sprints',
  },
];

const SIDEBAR_ITEMS = [
  { id: 'profile', label: 'Profile Overview', icon: '🏠' },
  { id: 'personal', label: 'Personal Information', icon: '👤' },
  { id: 'documents', label: 'Documents & Verification', icon: '📄' },
  { id: 'safety', label: 'Safety & Compliance', icon: '🛡️' },
  { id: 'preferences', label: 'Ride Preferences', icon: '🎚️' },
  { id: 'insights', label: 'Activity & Insights', icon: '📊' },
  { id: 'membership', label: 'Membership', icon: '👑' },
  { id: 'settings', label: 'Account Settings', icon: '⚙️' },
];

export default function Profile() {
  const { user, authLoading, refreshMe, updateUser, riderPersona, setRiderPersona, changePassword } = useAuth();
  const { bookings, stats } = useBookings();
  const { toast } = useToast();
  const [searchParams] = useSearchParams();
  const fileInputRef = useRef(null);

  const initialTab = SIDEBAR_ITEMS.some((t) => t.id === searchParams.get('tab')) ? searchParams.get('tab') : 'profile';
  const [activeTab, setActiveTab] = useState(initialTab);
  const [verifications, setVerifications] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [profileLoadError, setProfileLoadError] = useState('');
  const [capabilities, setCapabilities] = useState({ smsConfigured: false, emailConfigured: false });

  useEffect(() => {
    const requestedTab = searchParams.get('tab');
    if (requestedTab && SIDEBAR_ITEMS.some((t) => t.id === requestedTab)) {
      setActiveTab(requestedTab);
    }
  }, [searchParams]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    setProfileLoadError('');
    Promise.all([
      refreshMe ? refreshMe() : Promise.resolve(null),
      api.get('/verification/me').catch((err) => {
        if (active) setProfileLoadError(err.message || 'Unable to load verification records.');
        return null;
      }),
      api.get('/auth/capabilities').catch(() => null),
    ]).then(([_me, verifRes, caps]) => {
      if (!active) return;
      if (verifRes) {
        if (Array.isArray(verifRes.verifications)) setVerifications(verifRes.verifications);
        if (Array.isArray(verifRes.documents)) setDocuments(verifRes.documents);
      }
      if (caps) setCapabilities(caps);
    });
    return () => { active = false; };
  }, [user?.id]);

  // Modals & error/saving state
  const [showEditProfileModal, setShowEditProfileModal] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSaveError, setProfileSaveError] = useState('');

  const [showEmergencyModal, setShowEmergencyModal] = useState(false);
  const [savingEmergency, setSavingEmergency] = useState(false);
  const [emergencySaveError, setEmergencySaveError] = useState('');

  const [prefSaving, setPrefSaving] = useState(false);
  const [prefError, setPrefError] = useState('');

  const [passwordForm, setPasswordForm] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState({ type: '', text: '' });

  const formatMemberSince = (iso) => {
    if (!iso) return 'Member';
    try {
      return new Date(iso).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
    } catch {
      return 'Member';
    }
  };

  const [profileData, setProfileData] = useState({
    name: user?.name || 'Rider',
    phone: user?.phone || '',
    email: user?.email || '',
    location: user?.location || '',
    licenseNumber: user?.licenseNumber || '',
    gender: user?.gender || '',
    since: formatMemberSince(user?.createdAt),
  });

  const [emergencyContact, setEmergencyContact] = useState({
    name: user?.emergencyName || '',
    relationship: user?.emergencyRelation || '',
    phone: user?.emergencyPhone || '',
  });

  const [editForm, setEditForm] = useState({ ...profileData });
  const [emergencyForm, setEmergencyForm] = useState({ ...emergencyContact });

  useEffect(() => {
    if (!user) return;
    const synced = {
      name: user.name || 'Rider',
      phone: user.phone || '',
      email: user.email || '',
      location: user.location || '',
      licenseNumber: user.licenseNumber || '',
      gender: user.gender || '',
      since: formatMemberSince(user.createdAt),
    };
    setProfileData(synced);
    setEditForm(synced);
    const syncedEmergency = {
      name: user.emergencyName || '',
      relationship: user.emergencyRelation || '',
      phone: user.emergencyPhone || '',
    };
    setEmergencyContact(syncedEmergency);
    setEmergencyForm(syncedEmergency);
  }, [user]);

  const dynamicStats = useMemo(() => {
    const totalCount = stats?.total ?? bookings.length;
    const totalDist = bookings.length > 0
      ? bookings.reduce((sum, b) => sum + (Number(b.duration) || 1) * 220, 0)
      : 0;
    const uniqueDests = bookings.length > 0
      ? new Set(bookings.map((b) => b.destCity || b.destination)).size
      : 0;
    const expeditions = bookings.filter((b) => (b.destCity || '').toLowerCase().includes('expedition') || (Number(b.duration) || 1) >= 3).length;
    const rideDays = bookings.length > 0 ? bookings.reduce((sum, b) => sum + (Number(b.duration) || 1), 0) : 0;
    const avgDistance = totalCount > 0 ? Math.round(totalDist / totalCount) : 0;
    const hasHighAltitude = bookings.some((b) => /leh|ladakh|manali|spiti|khardung/i.test(`${b.destCity || ''} ${b.pickupCity || ''}`));

    return {
      totalRides: totalCount,
      totalDistance: totalDist.toLocaleString(),
      destinations: uniqueDests,
      expeditions,
      rideDays,
      avgDistance,
      highestAltitude: hasHighAltitude ? '4,325 m' : totalCount > 0 ? '900 m+' : '—',
    };
  }, [bookings, stats]);

  const handleAvatarClick = () => {
    if (fileInputRef.current) fileInputRef.current.click();
  };

  const handleAvatarChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast('Please select a JPEG, PNG, or WebP image file.');
      return;
    }
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = async () => {
        const canvas = document.createElement('canvas');
        const size = 200;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minDim = Math.min(img.width, img.height);
        const sx = Math.max(0, (img.width - minDim) / 2);
        const sy = Math.max(0, (img.height - minDim) / 2);
        ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
        const compressedUrl = canvas.toDataURL('image/jpeg', 0.8);
        try {
          await updateUser({ avatar: compressedUrl });
          toast('Profile photo saved.');
        } catch (err) {
          toast(`⚠️ ${err.message || 'Unable to save profile photo.'}`);
        }
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
  };

  const activePersonaName = useMemo(() => {
    const current = riderPersona || 'Alpine Tourer';
    if (current === 'Mountain Rider' || current === 'Alpine Tourer') return 'Alpine Tourer';
    if (current === 'Superbike Racer' || current === 'Superbike Pilot') return 'Superbike Pilot';
    if (current === 'Coastal Tourer' || current === 'Coastal Voyager') return 'Coastal Voyager';
    if (current === 'Urban Commuter' || current === 'Urban Striker') return 'Urban Striker';
    return current;
  }, [riderPersona]);

  const handleSelectPersona = (p) => {
    if (setRiderPersona) setRiderPersona(p.id);
    localStorage.setItem('ryvon-rider-persona', p.id);
    toast(`Riding Persona calibrated: ${p.name}`);
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    setProfileSaveError('');
    setSavingProfile(true);
    try {
      const payload = {
        name: editForm.name.trim(),
        phone: editForm.phone.trim() ? editForm.phone.trim() : null,
        licenseNumber: editForm.licenseNumber.trim() ? editForm.licenseNumber.trim() : null,
        location: editForm.location.trim() ? editForm.location.trim() : null,
        gender: editForm.gender || null,
      };
      const updatedUser = await updateUser(payload);
      setProfileData((prev) => ({
        ...prev,
        name: updatedUser.name || payload.name,
        phone: updatedUser.phone || '',
        licenseNumber: updatedUser.licenseNumber || '',
        location: updatedUser.location || '',
        gender: updatedUser.gender || '',
      }));
      setShowEditProfileModal(false);
      toast('Personal information saved to your account.');
    } catch (err) {
      setProfileSaveError(err.message || 'Failed to save profile changes. Your edits have been preserved.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    if (!passwordForm.currentPassword || !passwordForm.newPassword) {
      setPasswordMsg({ type: 'error', text: 'Please fill in both current and new passwords.' });
      return;
    }
    if (passwordForm.newPassword.length < 8) {
      setPasswordMsg({ type: 'error', text: 'New password must be at least 8 characters long.' });
      return;
    }
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      setPasswordMsg({ type: 'error', text: 'New passwords do not match.' });
      return;
    }

    setPasswordLoading(true);
    setPasswordMsg({ type: '', text: '' });

    if (changePassword) {
      const res = await changePassword(passwordForm.currentPassword, passwordForm.newPassword);
      setPasswordLoading(false);
      if (res.success) {
        setPasswordMsg({ type: 'success', text: 'Password successfully updated!' });
        setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
        toast('Password successfully updated!');
      } else {
        setPasswordMsg({ type: 'error', text: res.error || 'Failed to update password.' });
      }
    } else {
      setPasswordLoading(false);
      setPasswordMsg({ type: 'error', text: 'Change password service is currently unavailable.' });
    }
  };

  const handleSaveEmergency = async (e) => {
    e.preventDefault();
    setEmergencySaveError('');
    setSavingEmergency(true);
    try {
      const updatedUser = await updateUser({
        emergencyName: emergencyForm.name.trim() || null,
        emergencyRelation: emergencyForm.relationship.trim() || null,
        emergencyPhone: emergencyForm.phone.trim() || null,
      });
      setEmergencyContact({
        name: updatedUser.emergencyName || '',
        relationship: updatedUser.emergencyRelation || '',
        phone: updatedUser.emergencyPhone || '',
      });
      setShowEmergencyModal(false);
      toast('Emergency contact saved.');
    } catch (err) {
      setEmergencySaveError(err.message || 'Unable to save emergency contact. Please retry.');
    } finally {
      setSavingEmergency(false);
    }
  };

  const handleTogglePreference = async (field, nextVal) => {
    setPrefError('');
    setPrefSaving(true);
    try {
      await updateUser({ [field]: nextVal });
      toast('Notification preference updated.');
    } catch (err) {
      setPrefError(err.message || 'Failed to update notification preference.');
    } finally {
      setPrefSaving(false);
    }
  };

  const handleVerificationUpdated = useCallback((vList, dList) => {
    if (Array.isArray(vList)) setVerifications(vList);
    if (Array.isArray(dList)) setDocuments(dList);
  }, []);

  const avatarSrc = user?.avatar || '/assets/images/rider-profile-avatar-hd.jpg';
  const dlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  const isRiderVerified = dlVerif?.status === 'VERIFIED';

  const openEditProfile = () => {
    setProfileSaveError('');
    setEditForm({ ...profileData });
    setShowEditProfileModal(true);
  };

  return (
    <DashboardLayout active="profile">
      <div className="rider-profile-container">
        {authLoading && (
          <div style={{ padding: '10px 14px', borderRadius: '10px', border: '1px solid var(--line)', marginBottom: '12px', fontSize: '13px' }}>
            Loading profile &amp; verification records...
          </div>
        )}
        {profileLoadError && (
          <div role="alert" style={{ padding: '10px 14px', borderRadius: '10px', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#dc2626', marginBottom: '12px', fontSize: '13px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
            <span>{profileLoadError}</span>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => refreshMe && refreshMe()}>Retry</button>
          </div>
        )}

        {/* C. RIDER PROFILE HERO BANNER */}
        <section className="rider-profile-hero rp-hero-compact" aria-label="Rider Profile Hero Banner">
          <button
            type="button"
            className="btn-edit-profile-hero"
            onClick={openEditProfile}
            aria-label="Edit Profile"
          >
            <span>✏️</span> Edit Profile
          </button>

          <div className="rider-hero-main-row">
            <div className="rider-avatar-circle-wrap">
              <img
                src={avatarSrc}
                alt={profileData.name}
                className="rider-avatar-img"
                onError={(e) => {
                  e.currentTarget.onerror = null;
                  e.currentTarget.src = '/assets/images/rider-profile-avatar.jpg';
                }}
              />
              <button
                type="button"
                className="rider-avatar-camera-btn"
                onClick={handleAvatarClick}
                title="Change profile photo"
                aria-label="Change profile photo"
              >
                📷
              </button>
              <input
                type="file"
                ref={fileInputRef}
                style={{ display: 'none' }}
                accept="image/jpeg,image/png,image/webp"
                onChange={handleAvatarChange}
              />
            </div>

            <div className="rider-hero-meta">
              <div className="rider-badge-club">
                <span>👑</span> RYVON CLUB — Black Elite
              </div>

              <div className="rider-name-header-row">
                <h1 className="rider-display-name">{profileData.name}</h1>
                {isRiderVerified && (
                  <span className="rider-verified-badge" title="Verified Driving Licence">✓</span>
                )}
              </div>

              <div className="rider-sub-info-row">
                <span>📍 {profileData.location || 'Location not added'}</span>
                <span>|</span>
                <span>📅 Member Since {profileData.since}</span>
              </div>

              <div className="rider-contact-pills-row">
                <span className="rider-contact-item">
                  <span>✉️</span> {profileData.email || '—'}
                </span>
                <span className="rider-contact-item">
                  <span>📞</span> {profileData.phone || 'Phone not added'}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* D. THREE-COLUMN / SIDEBAR + MAIN PROFILE DASHBOARD */}
        <div className="rp-dashboard-layout">
          {/* LEFT NAVY VERTICAL SIDEBAR */}
          <aside className="rp-sidebar" aria-label="Rider Profile Sections">
            <nav className="rp-sidebar-nav">
              {SIDEBAR_ITEMS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`rp-sidebar-item ${activeTab === item.id ? 'active' : ''}`}
                  onClick={() => setActiveTab(item.id)}
                  aria-current={activeTab === item.id ? 'page' : undefined}
                >
                  <span className="rp-sidebar-icon" aria-hidden="true">{item.icon}</span>
                  <span className="rp-sidebar-label">{item.label}</span>
                </button>
              ))}
            </nav>

            <div className="rp-sidebar-brand-foot" aria-hidden="true">
              <svg className="rp-sidebar-mountain-bg" viewBox="0 0 220 74" preserveAspectRatio="none">
                <path d="M0 74 L0 52 L34 26 L68 46 L112 14 L154 44 L188 28 L220 48 L220 74 Z" fill="rgba(255,255,255,0.06)" />
                <path d="M0 74 L0 60 L48 38 L92 56 L142 30 L185 52 L220 40 L220 74 Z" fill="rgba(250,204,21,0.08)" />
              </svg>
              <div className="rp-sidebar-brand-title">
                <span className="rp-sidebar-brand-crest">R</span>
                <span>RYVON</span>
              </div>
              <div className="rp-sidebar-brand-sub">Ride • Explore • Belong</div>
            </div>
          </aside>

          {/* MAIN RIGHT WORKSPACE */}
          <div className="rp-main-area">
            {activeTab === 'profile' && (
              <ProfileOverviewGrid
                user={user}
                profileData={profileData}
                verifications={verifications}
                documents={documents}
                bookings={bookings}
                dynamicStats={dynamicStats}
                onOpenEditProfile={openEditProfile}
                onNavigateTab={setActiveTab}
              />
            )}

            {activeTab === 'personal' && (
              <PersonalInfoPanel
                user={user}
                profileData={profileData}
                emergencyContact={emergencyContact}
                verifications={verifications}
                documents={documents}
                onOpenEditProfile={openEditProfile}
                onOpenEmergencyModal={() => {
                  setEmergencySaveError('');
                  setEmergencyForm({ ...emergencyContact });
                  setShowEmergencyModal(true);
                }}
                onNavigateTab={setActiveTab}
              />
            )}

            {activeTab === 'documents' && (
              <RiderVerificationPanel onVerificationUpdated={handleVerificationUpdated} />
            )}

            {activeTab === 'safety' && (
              <div className="rider-white-card" style={{ padding: '28px' }}>
                <div className="rider-card-top-header">
                  <div>
                    <h2 className="rider-card-title" style={{ fontSize: '20px' }}>Safety, Compliance &amp; Pickup Readiness</h2>
                    <p className="rider-card-subtitle">Live riding telemetry sensors are not connected; pickup clearance relies on verified credentials and staff handover checks.</p>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', marginTop: '16px' }}>
                  <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px', background: 'var(--paper)' }}>
                    <strong style={{ display: 'block', fontSize: '14px', marginBottom: '6px' }}>Driving Licence State</strong>
                    <span className="credential-status-badge badge-blue">
                      {(dlVerif?.status || 'NOT_STARTED').replace(/_/g, ' ')}
                    </span>
                    <p style={{ fontSize: '12px', color: 'var(--ink-soft)', margin: '8px 0 0' }}>
                      Original physical licence check is required by hub staff prior to key release.
                    </p>
                  </div>

                  <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px', background: 'var(--paper)' }}>
                    <strong style={{ display: 'block', fontSize: '14px', marginBottom: '6px' }}>Handover Checklist</strong>
                    <span className="credential-status-badge badge-yellow">AT PICKUP</span>
                    <p style={{ fontSize: '12px', color: 'var(--ink-soft)', margin: '8px 0 0' }}>
                      Pre-trip odometer, fuel gauge, tyres, lights, helmet fit, and condition photos are recorded on pickup.
                    </p>
                  </div>

                  <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px', background: 'var(--paper)' }}>
                    <strong style={{ display: 'block', fontSize: '14px', marginBottom: '6px' }}>Public Emergency Numbers</strong>
                    <span className="credential-status-badge badge-red">112 / 1033</span>
                    <p style={{ fontSize: '12px', color: 'var(--ink-soft)', margin: '8px 0 0' }}>
                      Vehicle GPS distress is not active; dial 112 (Emergency) or 1033 (Highways) for real dispatch.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'preferences' && (
              <div className="rider-white-card" style={{ padding: '28px' }}>
                <h2 className="rider-card-title" style={{ fontSize: '20px' }}>Rider Ecosystem &amp; Ride Preferences</h2>
                <p className="rider-card-subtitle" style={{ marginBottom: '18px' }}>Calibrate your riding persona and server-backed notification preferences.</p>

                {prefError && (
                  <div role="alert" style={{ padding: '10px 14px', borderRadius: '8px', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', fontSize: '12.5px', marginBottom: '14px' }}>
                    {prefError}
                  </div>
                )}

                <div className="persona-cards-row" style={{ marginBottom: '20px' }}>
                  {PERSONAS.map((p) => {
                    const isSelected = activePersonaName === p.name;
                    return (
                      <div
                        key={p.id}
                        className={`persona-item-card ${isSelected ? 'selected-persona' : ''}`}
                        onClick={() => handleSelectPersona(p)}
                        role="button"
                        tabIndex={0}
                        aria-pressed={isSelected}
                      >
                        <div className="persona-img-viewport">
                          <img
                            src={p.img}
                            alt={p.name}
                            className="persona-img"
                            onError={(e) => {
                              e.currentTarget.onerror = null;
                              e.currentTarget.src = '/assets/images/destinations/cat-mountain-hd.jpg';
                            }}
                          />
                          {isSelected && <span className="persona-check-badge">✓</span>}
                        </div>
                        <div className="persona-body-content">
                          <div className="persona-name-row">
                            <span>{p.icon}</span>
                            <span className="persona-title">{p.name}</span>
                          </div>
                          <p className="persona-desc">{p.desc}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px' }}>
                  <strong style={{ fontSize: '14px', display: 'block', marginBottom: '10px' }}>Notification Channels</strong>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '13px' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', opacity: capabilities.smsConfigured ? 1 : 0.7 }}>
                      <input
                        type="checkbox"
                        checked={Boolean(user?.notifySms)}
                        disabled={!capabilities.smsConfigured || prefSaving}
                        onChange={(e) => handleTogglePreference('notifySms', e.target.checked)}
                      />
                      <span>
                        SMS Handover Codes {!capabilities.smsConfigured && <small className="muted">(SMS provider not configured)</small>}
                      </span>
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', opacity: 0.6 }}>
                      <input type="checkbox" checked={false} disabled />
                      <span>
                        WhatsApp Route Dispatches <small className="muted">(WhatsApp channel not implemented)</small>
                      </span>
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <input
                        type="checkbox"
                        checked={user?.notifyEmail !== false}
                        disabled={prefSaving}
                        onChange={(e) => handleTogglePreference('notifyEmail', e.target.checked)}
                      />
                      <span>
                        Booking &amp; Receipt Emails {!capabilities.emailConfigured && <small className="muted">(Queued when email delivery configured)</small>}
                      </span>
                    </label>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'insights' && (
              <div className="rider-white-card" style={{ padding: '28px' }}>
                <h2 className="rider-card-title" style={{ fontSize: '20px' }}>Activity &amp; Ride Insights</h2>
                <p className="rider-card-subtitle" style={{ marginBottom: '20px' }}>Computed directly from your persisted bookings in RYVON.</p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '16px' }}>
                  <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px', background: 'var(--paper)' }}>
                    <span style={{ fontSize: '11px', color: 'var(--ink-soft)', textTransform: 'uppercase' }}>Total Kilometers</span>
                    <div style={{ fontSize: '24px', fontWeight: 800, color: '#f59e0b' }}>{dynamicStats.totalDistance} km</div>
                  </div>
                  <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px', background: 'var(--paper)' }}>
                    <span style={{ fontSize: '11px', color: 'var(--ink-soft)', textTransform: 'uppercase' }}>Total Rides</span>
                    <div style={{ fontSize: '24px', fontWeight: 800, color: '#10b981' }}>{dynamicStats.totalRides}</div>
                  </div>
                  <div style={{ padding: '18px', border: '1px solid var(--line)', borderRadius: '14px', background: 'var(--paper)' }}>
                    <span style={{ fontSize: '11px', color: 'var(--ink-soft)', textTransform: 'uppercase' }}>Highest Altitude</span>
                    <div style={{ fontSize: '24px', fontWeight: 800, color: '#38bdf8' }}>{dynamicStats.highestAltitude}</div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'membership' && (
              <div className="rider-white-card" style={{ padding: '28px' }}>
                <div className="rp-membership-card" style={{ maxWidth: '520px' }}>
                  <div className="rp-club-header">
                    <span className="rp-club-eyebrow">RYVON CLUB</span>
                    <h2 className="rp-club-tier">Black Elite</h2>
                  </div>
                  <ul className="rp-club-perks">
                    <li><span className="rp-perk-check">✓</span> Priority Bookings</li>
                    <li><span className="rp-perk-check">✓</span> Extended Ride Limits</li>
                    <li><span className="rp-perk-check">✓</span> Exclusive Fleet Access</li>
                    <li><span className="rp-perk-check">✓</span> Premium Support</li>
                  </ul>
                  <div className="rp-club-footer-pill">
                    <span>Member Since:</span> <strong>{profileData.since}</strong>
                  </div>
                </div>
                <div style={{ marginTop: '18px' }}>
                  <Link to="/bikes" className="btn btn-primary btn-sm">Explore Eligible Fleet →</Link>
                </div>
              </div>
            )}

            {activeTab === 'settings' && (
              <AccountSecurityPanel
                passwordForm={passwordForm}
                setPasswordForm={setPasswordForm}
                passwordLoading={passwordLoading}
                passwordMsg={passwordMsg}
                handleChangePassword={handleChangePassword}
              />
            )}
          </div>
        </div>

        {/* EDIT PROFILE MODAL */}
        {showEditProfileModal && (
          <div className="profile-modal-overlay" role="dialog" aria-modal="true" aria-label="Edit Personal Information" onClick={() => setShowEditProfileModal(false)}>
            <div className="profile-modal-dialog" onClick={(e) => e.stopPropagation()}>
              <div className="profile-modal-header">
                <h3 className="profile-modal-title">Edit Personal Information</h3>
                <button
                  type="button"
                  className="btn-modal-close-x"
                  onClick={() => setShowEditProfileModal(false)}
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleSaveProfile}>
                {profileSaveError && (
                  <div role="alert" style={{ padding: '10px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#ef4444', fontSize: '12.5px', marginBottom: '12px' }}>
                    {profileSaveError}
                  </div>
                )}
                <div className="profile-modal-grid-fields">
                  <div className="profile-modal-field span-full">
                    <label className="profile-modal-label">Full Name</label>
                    <input
                      type="text"
                      className="profile-modal-input"
                      value={editForm.name}
                      onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                      required
                    />
                  </div>

                  <div className="profile-modal-field">
                    <label className="profile-modal-label">Phone Number</label>
                    <input
                      type="tel"
                      className="profile-modal-input"
                      value={editForm.phone}
                      onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                      placeholder="+91 98765 43210"
                    />
                  </div>

                  <div className="profile-modal-field">
                    <label className="profile-modal-label">Email Address (Read-only)</label>
                    <input
                      type="email"
                      className="profile-modal-input"
                      value={editForm.email}
                      disabled
                      readOnly
                    />
                  </div>

                  <div className="profile-modal-field">
                    <label className="profile-modal-label">Location</label>
                    <input
                      type="text"
                      className="profile-modal-input"
                      value={editForm.location}
                      onChange={(e) => setEditForm({ ...editForm, location: e.target.value })}
                      placeholder="City / Hub"
                    />
                  </div>

                  <div className="profile-modal-field">
                    <label className="profile-modal-label">Driving Licence Ref.</label>
                    <input
                      type="text"
                      className="profile-modal-input"
                      value={editForm.licenseNumber || ''}
                      onChange={(e) => setEditForm({ ...editForm, licenseNumber: e.target.value })}
                      placeholder="Optional — verify in Documents"
                    />
                  </div>

                  <div className="profile-modal-field span-full">
                    <label className="profile-modal-label">Gender</label>
                    <select
                      className="profile-modal-input"
                      value={editForm.gender}
                      onChange={(e) => setEditForm({ ...editForm, gender: e.target.value })}
                    >
                      <option value="">Prefer not to specify</option>
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                      <option value="Non-Binary">Non-Binary</option>
                      <option value="Prefer not to say">Prefer not to say</option>
                    </select>
                  </div>
                </div>

                <div className="profile-modal-actions-row">
                  <button
                    type="button"
                    className="btn-modal-cancel"
                    onClick={() => { setProfileSaveError(''); setShowEditProfileModal(false); }}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn-modal-save" disabled={savingProfile}>
                    {savingProfile ? 'Saving...' : 'Save Changes'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* EDIT EMERGENCY CONTACT MODAL */}
        {showEmergencyModal && (
          <div className="profile-modal-overlay" role="dialog" aria-modal="true" aria-label="Edit Emergency Contact" onClick={() => setShowEmergencyModal(false)}>
            <div className="profile-modal-dialog" onClick={(e) => e.stopPropagation()}>
              <div className="profile-modal-header">
                <h3 className="profile-modal-title">Edit Emergency Contact</h3>
                <button
                  type="button"
                  className="btn-modal-close-x"
                  onClick={() => setShowEmergencyModal(false)}
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleSaveEmergency}>
                {emergencySaveError && (
                  <div role="alert" style={{ padding: '10px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#ef4444', fontSize: '12.5px', marginBottom: '12px' }}>
                    {emergencySaveError}
                  </div>
                )}
                <div className="profile-modal-grid-fields">
                  <div className="profile-modal-field span-full">
                    <label className="profile-modal-label">Contact Name</label>
                    <input
                      type="text"
                      className="profile-modal-input"
                      value={emergencyForm.name}
                      onChange={(e) => setEmergencyForm({ ...emergencyForm, name: e.target.value })}
                      required
                    />
                  </div>

                  <div className="profile-modal-field">
                    <label className="profile-modal-label">Relationship</label>
                    <input
                      type="text"
                      className="profile-modal-input"
                      value={emergencyForm.relationship}
                      onChange={(e) => setEmergencyForm({ ...emergencyForm, relationship: e.target.value })}
                      placeholder="e.g. Brother, Spouse, Parent"
                      required
                    />
                  </div>

                  <div className="profile-modal-field">
                    <label className="profile-modal-label">Phone Number</label>
                    <input
                      type="tel"
                      className="profile-modal-input"
                      value={emergencyForm.phone}
                      onChange={(e) => setEmergencyForm({ ...emergencyForm, phone: e.target.value })}
                      required
                    />
                  </div>
                </div>

                <div className="profile-modal-actions-row">
                  <button
                    type="button"
                    className="btn-modal-cancel"
                    onClick={() => { setEmergencySaveError(''); setShowEmergencyModal(false); }}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn-modal-save" disabled={savingEmergency}>
                    {savingEmergency ? 'Saving...' : 'Save Changes'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
