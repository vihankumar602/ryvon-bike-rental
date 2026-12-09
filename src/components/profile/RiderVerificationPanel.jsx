import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import api from '../../utils/api';
import { useToast } from '../../context/ToastContext';

const STATUS_META = {
  VERIFIED: { label: 'Verified', badgeCls: 'is-green' },
  NEEDS_MANUAL_REVIEW: { label: 'Under Review', badgeCls: 'is-amber' },
  PENDING_PROVIDER: { label: 'Under Review', badgeCls: 'is-amber' },
  PROVIDER_UNAVAILABLE: { label: 'Under Review', badgeCls: 'is-amber' },
  RESUBMISSION_REQUIRED: { label: 'Resubmission Required', badgeCls: 'is-red' },
  REJECTED: { label: 'Rejected', badgeCls: 'is-red' },
  EXPIRED: { label: 'Expired', badgeCls: 'is-red' },
  CONSENT_REQUIRED: { label: 'Consent Required', badgeCls: 'is-amber' },
  NOT_STARTED: { label: 'Not Started', badgeCls: 'is-slate' },
};

function DocumentCardThumb({ doc, docKind }) {
  const isImage = doc && (doc.mimeType === 'image/jpeg' || doc.mimeType === 'image/png');
  if (isImage) {
    return (
      <img
        src={`/api/verification/documents/${encodeURIComponent(doc.id)}/access`}
        alt={doc.originalName}
        className="doc-thumb-img"
      />
    );
  }
  const isIdCard = docKind === 'AADHAAR_CARD' || docKind === 'PASSPORT';
  return (
    <div className="doc-thumb-mock" aria-hidden="true">
      <div className="doc-thumb-bar" style={{ background: isIdCard ? '#f59e0b' : '#3b82f6' }} />
      <div className="doc-thumb-body">
        <div className="doc-thumb-avatar" />
        <div className="doc-thumb-lines">
          <span />
          <span style={{ width: '75%' }} />
          <span style={{ width: '55%' }} />
        </div>
      </div>
    </div>
  );
}

export default function RiderVerificationPanel({ onVerificationUpdated }) {
  const { toast } = useToast();

  const [sidebarTab, setSidebarTab] = useState('verification'); // verification | status | guidelines
  const [identityType, setIdentityType] = useState('INDIAN'); // INDIAN | FOREIGN
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [verifications, setVerifications] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [capabilities, setCapabilities] = useState(null);

  const [uploadingKind, setUploadingKind] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [deletingId, setDeletingId] = useState('');

  // Preview Modal state
  const [previewDoc, setPreviewDoc] = useState(null);
  const [previewError, setPreviewError] = useState('');
  const [previewBlobUrl, setPreviewBlobUrl] = useState('');

  // Submit Verification Modal state (keeps main 3-column canvas clean & faithful to reference)
  const [showSubmitModal, setShowSubmitModal] = useState(false);
  const [docRefInput, setDocRefInput] = useState('');
  const [issuingCountry, setIssuingCountry] = useState('IN');
  const [licenceClass, setLicenceClass] = useState('MCWG');
  const [expiresAt, setExpiresAt] = useState('');
  const [hasHomeMotorcycleEndorsement, setHasHomeMotorcycleEndorsement] = useState(true);
  const [hasIdp, setHasIdp] = useState(false);
  const [idpReference, setIdpReference] = useState('');
  const [intendedStayDays, setIntendedStayDays] = useState(14);
  const [consentGiven, setConsentGiven] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const onUpdatedRef = useRef(onVerificationUpdated);
  useEffect(() => {
    onUpdatedRef.current = onVerificationUpdated;
  }, [onVerificationUpdated]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api.get('/verification/me');
      const vList = Array.isArray(data?.verifications) ? data.verifications : [];
      const dList = Array.isArray(data?.documents) ? data.documents : [];
      setVerifications(vList);
      setDocuments(dList);
      setCapabilities(data?.capabilities || null);
      if (onUpdatedRef.current) onUpdatedRef.current(vList, dList);
    } catch (err) {
      setLoadError(err.message || 'Unable to load verification records.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    return () => {
      if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
    };
  }, [previewBlobUrl]);

  const handleSelectIdentity = (nextType) => {
    setIdentityType(nextType);
    setIssuingCountry(nextType === 'INDIAN' ? 'IN' : 'US');
    setUploadError('');
  };

  // Slots matching selected identity type
  const requiredSlots = useMemo(() => {
    if (identityType === 'FOREIGN') {
      return [
        {
          documentKind: 'PASSPORT',
          title: 'Passport / National ID',
          description: 'Valid passport or Government-issued National ID.',
          icon: 'passport',
        },
        {
          documentKind: 'DRIVING_LICENCE_FRONT',
          title: 'Driving Licence',
          description: 'Valid motorcycle Driving Licence & IDP (if required).',
          icon: 'licence',
        },
      ];
    }
    return [
      {
        documentKind: 'DRIVING_LICENCE_FRONT',
        title: 'Driving Licence',
        description: 'Valid motorcycle driving licence (MCWG).',
        icon: 'licence',
      },
      {
        documentKind: 'AADHAAR_CARD',
        title: 'Aadhaar Card',
        description: '12-digit Aadhaar for identity verification.',
        icon: 'aadhaar',
      },
    ];
  }, [identityType]);

  const docByKind = useMemo(() => {
    const map = {};
    for (const d of documents) {
      if (!map[d.documentKind]) map[d.documentKind] = d;
    }
    return map;
  }, [documents]);

  const uploadedRequiredCount = useMemo(() => {
    return requiredSlots.filter((s) => Boolean(docByKind[s.documentKind])).length;
  }, [requiredSlots, docByKind]);

  const dlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  const idVerif = verifications.find((v) => v.kind === 'IDENTITY');
  const primaryStatus = dlVerif?.status || idVerif?.status || (uploadedRequiredCount > 0 ? 'NEEDS_MANUAL_REVIEW' : 'NOT_STARTED');
  const statusDisplay = STATUS_META[primaryStatus] || STATUS_META.NOT_STARTED;

  const isVerified = dlVerif?.status === 'VERIFIED';
  const isUnderReview =
    !isVerified &&
    (uploadedRequiredCount === 2 ||
      ['NEEDS_MANUAL_REVIEW', 'PENDING_PROVIDER', 'PROVIDER_UNAVAILABLE'].includes(primaryStatus));

  const progressPct = useMemo(() => {
    if (isVerified) return 100;
    if (uploadedRequiredCount === 2 || ['NEEDS_MANUAL_REVIEW', 'PENDING_PROVIDER', 'PROVIDER_UNAVAILABLE'].includes(primaryStatus)) {
      return 50;
    }
    if (uploadedRequiredCount === 1) return 25;
    return 0;
  }, [isVerified, uploadedRequiredCount, primaryStatus]);

  const handleFileSelected = (documentKind, e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadError('');

    const allowed = ['image/jpeg', 'image/png', 'application/pdf'];
    if (!allowed.includes(file.type)) {
      setUploadError('Only PDF, JPG or PNG files (Max 5 MB each) are allowed.');
      e.target.value = '';
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setUploadError('File exceeds maximum 5 MB limit.');
      e.target.value = '';
      return;
    }

    setUploadingKind(documentKind);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const targetVerif = documentKind === 'AADHAAR_CARD' || documentKind === 'PASSPORT' ? idVerif : dlVerif;
        await api.post('/verification/documents', {
          verificationId: targetVerif?.id,
          documentKind,
          originalName: file.name,
          mimeType: file.type,
          base64Data: evt.target.result,
        });
        toast('Document uploaded securely to encrypted vault.');
        await loadData();
      } catch (err) {
        setUploadError(err.message || 'Document upload failed.');
      } finally {
        setUploadingKind('');
        e.target.value = '';
      }
    };
    reader.readAsDataURL(file);
  };

  const handleViewDocument = async (doc) => {
    setPreviewError('');
    setPreviewDoc(doc);
    if (previewBlobUrl) {
      URL.revokeObjectURL(previewBlobUrl);
      setPreviewBlobUrl('');
    }
    try {
      const res = await fetch(`/api/verification/documents/${encodeURIComponent(doc.id)}/access`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error?.message || `Unable to open document (${res.status})`);
      }
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const j = await res.json();
        if (j?.data?.signedUrl) {
          window.open(j.data.signedUrl, '_blank', 'noopener,noreferrer');
          setPreviewDoc(null);
          return;
        }
      }
      const blob = await res.blob();
      setPreviewBlobUrl(URL.createObjectURL(blob));
    } catch (err) {
      setPreviewError(err.message || 'Unable to preview document.');
    }
  };

  const handleDeleteDocument = async (doc) => {
    setDeletingId(doc.id);
    setUploadError('');
    try {
      await api.delete(`/verification/documents/${encodeURIComponent(doc.id)}`);
      toast('Document removed from vault.');
      await loadData();
    } catch (err) {
      setUploadError(err.message || 'Failed to delete document.');
    } finally {
      setDeletingId('');
    }
  };

  const handleOpenSubmit = () => {
    setSubmitError('');
    if (uploadedRequiredCount === 0) {
      setUploadError('Please upload your required identity & driving licence documents before submitting.');
      return;
    }
    setIssuingCountry(identityType === 'INDIAN' ? 'IN' : (issuingCountry === 'IN' ? 'US' : issuingCountry));
    setShowSubmitModal(true);
  };

  const handleConfirmVerificationSubmit = async (e) => {
    e.preventDefault();
    setSubmitError('');
    if (!consentGiven) {
      setSubmitError('Explicit consent is required before submitting verification.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.post('/verification/submit', {
        kind: 'DRIVING_LICENCE',
        riderResidency: identityType,
        issuingCountry: issuingCountry.trim().toUpperCase(),
        documentType: 'DRIVING_LICENCE',
        documentReference: docRefInput.trim(),
        licenceClass: licenceClass.trim() || 'MCWG',
        expiresAt: expiresAt || undefined,
        hasIdp: identityType === 'FOREIGN' ? hasIdp : undefined,
        idpReference: identityType === 'FOREIGN' && idpReference.trim() ? idpReference.trim() : undefined,
        hasHomeMotorcycleEndorsement: identityType === 'FOREIGN' ? hasHomeMotorcycleEndorsement : undefined,
        intendedStayDays: identityType === 'FOREIGN' ? Number(intendedStayDays) || 14 : undefined,
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
        consentPurpose: 'Verify rider identity and motorcycle driving eligibility prior to vehicle rental handover.',
      });
      setShowSubmitModal(false);
      toast(`Verification submitted — Status: ${(res?.status || 'NEEDS_MANUAL_REVIEW').replace(/_/g, ' ')}`);
      await loadData();
    } catch (err) {
      setSubmitError(err.message || 'Failed to submit verification.');
    } finally {
      setSubmitting(false);
    }
  };

  // Ring geometry for 112x112 SVG donut
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (progressPct / 100) * circumference;

  return (
    <section className="doc-verify-shell" aria-label="Documents & Verification">
      {/* A. DOCUMENTS PAGE HEADER */}
      <div className="doc-verify-header">
        <div className="doc-verify-header-left">
          <div className="doc-verify-header-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="8" y1="13" x2="16" y2="13" />
              <line x1="8" y1="17" x2="13" y2="17" />
            </svg>
          </div>
          <div>
            <h2 className="doc-verify-title">Documents &amp; Verification</h2>
            <p className="doc-verify-subtitle">
              Upload and verify your identity documents to unlock bookings and ride rentals.
            </p>
          </div>
        </div>

        <div className="doc-verify-status-pill" role="status">
          <span className="doc-status-shield" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <polyline points="9 12 11 14 15 10" />
            </svg>
          </span>
          <span className="doc-status-prefix">Verification Status:</span>
          <span className={`doc-status-tag ${statusDisplay.badgeCls}`}>
            {statusDisplay.label}
          </span>
        </div>
      </div>

      {loadError && (
        <div className="doc-error-alert" role="alert">
          <span>{loadError}</span>
          <button type="button" className="btn btn-outline btn-sm" onClick={loadData}>Retry</button>
        </div>
      )}

      {/* B / C / D: THREE-COLUMN GRID */}
      <div className="doc-verify-grid">
        {/* LEFT SIDEBAR */}
        <aside className="doc-sidebar-card" aria-label="Verification sections">
          <button
            type="button"
            className={`doc-side-item ${sidebarTab === 'verification' ? 'active' : ''}`}
            onClick={() => setSidebarTab('verification')}
          >
            <span className="doc-side-icon">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="9" y1="13" x2="15" y2="13" />
                <line x1="9" y1="17" x2="12" y2="17" />
              </svg>
            </span>
            <span className="doc-side-text">
              <strong>Document Verification</strong>
              <small>Upload &amp; verify your ID</small>
            </span>
          </button>

          <button
            type="button"
            className={`doc-side-item ${sidebarTab === 'status' ? 'active' : ''}`}
            onClick={() => setSidebarTab('status')}
          >
            <span className="doc-side-icon">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <polyline points="9 12 11 14 15 10" />
              </svg>
            </span>
            <span className="doc-side-text">
              <strong>Verification Status</strong>
              <small>Track your verification progress</small>
            </span>
          </button>

          <button
            type="button"
            className={`doc-side-item ${sidebarTab === 'guidelines' ? 'active' : ''}`}
            onClick={() => setSidebarTab('guidelines')}
          >
            <span className="doc-side-icon">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="16" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12.01" y2="8" />
              </svg>
            </span>
            <span className="doc-side-text">
              <strong>Guidelines</strong>
              <small>Accepted documents &amp; rules</small>
            </span>
          </button>
        </aside>

        {/* CENTRAL PANEL */}
        <div className="doc-main-card">
          {sidebarTab === 'verification' && (
            <>
              <div className="doc-section-block">
                <h3 className="doc-section-heading">Select Your Identity Type</h3>
                <div className="doc-identity-row">
                  <button
                    type="button"
                    className={`doc-identity-card ${identityType === 'INDIAN' ? 'selected' : ''}`}
                    onClick={() => handleSelectIdentity('INDIAN')}
                    aria-pressed={identityType === 'INDIAN'}
                  >
                    <div className="doc-identity-left">
                      <span className="doc-identity-flag" aria-hidden="true">
                        <svg viewBox="0 0 36 24" width="34" height="22">
                          <rect width="36" height="8" y="0" fill="#FF9933" rx="2" />
                          <rect width="36" height="8" y="8" fill="#FFFFFF" />
                          <rect width="36" height="8" y="16" fill="#138808" rx="2" />
                          <circle cx="18" cy="12" r="3" fill="none" stroke="#000080" strokeWidth="1" />
                        </svg>
                      </span>
                      <span className="doc-identity-copy">
                        <strong>Indian Resident</strong>
                        <small>Verify using Driving Licence &amp; Aadhaar Card</small>
                      </span>
                    </div>
                    <span className={`doc-radio-circle ${identityType === 'INDIAN' ? 'checked' : ''}`} aria-hidden="true">
                      {identityType === 'INDIAN' && (
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </span>
                  </button>

                  <button
                    type="button"
                    className={`doc-identity-card ${identityType === 'FOREIGN' ? 'selected' : ''}`}
                    onClick={() => handleSelectIdentity('FOREIGN')}
                    aria-pressed={identityType === 'FOREIGN'}
                  >
                    <div className="doc-identity-left">
                      <span className="doc-identity-globe" aria-hidden="true">
                        <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="12" cy="12" r="10" />
                          <line x1="2" y1="12" x2="22" y2="12" />
                          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                        </svg>
                      </span>
                      <span className="doc-identity-copy">
                        <strong>Foreigner / International Rider</strong>
                        <small>Verify using a valid Government ID (Passport / National ID)</small>
                      </span>
                    </div>
                    <span className={`doc-radio-circle ${identityType === 'FOREIGN' ? 'checked' : ''}`} aria-hidden="true">
                      {identityType === 'FOREIGN' && (
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </span>
                  </button>
                </div>
              </div>

              <div className="doc-section-block" style={{ marginTop: '18px' }}>
                <h3 className="doc-section-heading">Upload Required Documents</h3>

                {uploadError && (
                  <div className="doc-error-alert" role="alert" style={{ marginBottom: '12px' }}>
                    <span>{uploadError}</span>
                  </div>
                )}

                <div className="doc-cards-grid">
                  {requiredSlots.map((slot) => {
                    const doc = docByKind[slot.documentKind];
                    const isUploadingThis = uploadingKind === slot.documentKind;
                    return (
                      <div key={slot.documentKind} className="doc-upload-card">
                        <div className="doc-upload-card-head">
                          <div className="doc-upload-card-title-row">
                            <span className="doc-card-type-icon" aria-hidden="true">
                              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="2" y="4" width="20" height="16" rx="2" />
                                <circle cx="8" cy="10" r="2" />
                                <path d="M5 16c.6-1.5 2-2 3-2s2.4.5 3 2" />
                                <line x1="14" y1="9" x2="19" y2="9" />
                                <line x1="14" y1="13" x2="19" y2="13" />
                              </svg>
                            </span>
                            <div className="doc-card-meta-copy">
                              <strong>{slot.title}</strong>
                              <small>{slot.description}</small>
                            </div>
                          </div>
                          <span className="doc-mandatory-badge">Mandatory</span>
                        </div>

                        {doc ? (
                          <div className="doc-file-preview-box">
                            <DocumentCardThumb doc={doc} docKind={slot.documentKind} />
                            <div className="doc-file-info">
                              <span className="doc-uploaded-flag">
                                <span className="doc-uploaded-dot" aria-hidden="true">✓</span> Uploaded
                              </span>
                              <span className="doc-file-name" title={doc.originalName}>
                                {doc.originalName}
                              </span>
                              <span className="doc-file-size">
                                ({Math.max(1, Math.round((doc.sizeBytes || 0) / 1024))} KB)
                              </span>
                            </div>
                            <div className="doc-file-actions">
                              <button
                                type="button"
                                className="doc-circle-action"
                                title="View document"
                                aria-label={`View ${slot.title}`}
                                onClick={() => handleViewDocument(doc)}
                              >
                                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </button>
                              <button
                                type="button"
                                className="doc-circle-action danger"
                                title="Delete document"
                                aria-label={`Delete ${slot.title}`}
                                disabled={deletingId === doc.id}
                                onClick={() => handleDeleteDocument(doc)}
                              >
                                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <polyline points="3 6 5 6 21 6" />
                                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                                  <path d="M10 11v6" />
                                  <path d="M14 11v6" />
                                  <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                                </svg>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="doc-file-empty-box">
                            <div className="doc-file-empty-copy">
                              <strong>{loading ? 'Checking vault...' : 'No file uploaded yet'}</strong>
                              <small>PDF, JPG or PNG (Max 5 MB)</small>
                            </div>
                            <label className="doc-upload-trigger-btn">
                              {isUploadingThis ? 'Uploading...' : '+ Upload File'}
                              <input
                                type="file"
                                accept=".pdf,.jpg,.jpeg,.png"
                                disabled={isUploadingThis}
                                style={{ display: 'none' }}
                                onChange={(e) => handleFileSelected(slot.documentKind, e)}
                              />
                            </label>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* D. DOCUMENT UPLOAD INFO BANNER */}
              <div className="doc-note-banner">
                <span className="doc-note-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="16" x2="12" y2="12" />
                    <line x1="12" y1="8" x2="12.01" y2="8" />
                  </svg>
                </span>
                <span>
                  <strong>Note:</strong> Upload clear, valid, and non-edited documents. Only PDF, JPG or PNG (Max 5 MB each) are allowed.
                </span>
              </div>

              {/* E. SUBMIT FOR VERIFICATION BUTTON */}
              <div className="doc-submit-wrap">
                <button type="button" className="doc-submit-btn" onClick={handleOpenSubmit}>
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <polyline points="9 12 11 14 15 10" />
                  </svg>
                  <span>Submit for Verification</span>
                </button>
              </div>
            </>
          )}

          {sidebarTab === 'status' && (
            <div className="doc-subview-panel">
              <div className="doc-subview-head">
                <h3 className="doc-section-heading" style={{ margin: 0 }}>Live Verification Status &amp; Audit Records</h3>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => setSidebarTab('verification')}>
                  ← Back to Documents
                </button>
              </div>
              {verifications.length === 0 ? (
                <p className="muted" style={{ fontSize: '13px' }}>
                  No verification submission recorded yet. Upload your documents under Document Verification and click Submit for Verification.
                </p>
              ) : (
                <div className="doc-status-records-list">
                  {verifications.map((v) => (
                    <div key={v.id} className="doc-status-record-card">
                      <div className="doc-status-record-top">
                        <strong>{v.kind === 'DRIVING_LICENCE' ? 'Driving Licence Eligibility' : 'Identity Verification'}</strong>
                        <span className={`doc-status-tag ${(STATUS_META[v.status] || STATUS_META.NOT_STARTED).badgeCls}`}>
                          {v.status.replace(/_/g, ' ')}
                        </span>
                      </div>
                      <div className="doc-status-record-meta">
                        <span>Residency: {v.riderResidency} ({v.issuingCountry})</span>
                        <span>Ref: {v.documentRefMasked || '—'}</span>
                        <span>Class: {v.licenceClass || '—'}</span>
                        <span>Provider: {v.providerName || 'Pending'}</span>
                      </div>
                      {v.reviewerNotes && <p className="muted" style={{ margin: '6px 0 0', fontSize: '12px' }}>{v.reviewerNotes}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {sidebarTab === 'guidelines' && (
            <div className="doc-subview-panel">
              <div className="doc-subview-head">
                <h3 className="doc-section-heading" style={{ margin: 0 }}>Accepted Documents &amp; Compliance Rules</h3>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => setSidebarTab('verification')}>
                  ← Back to Documents
                </button>
              </div>
              <ul className="doc-guidelines-list">
                <li>
                  <strong>Indian Residents:</strong> Provide a valid motorcycle driving licence (MCWG) and government photo identity. Optional Aadhaar verification uses authorized OVSE flows only; raw 12-digit numbers are never stored in application tables or browser storage.
                </li>
                <li>
                  <strong>Foreign / International Riders:</strong> Provide a valid Passport/National ID and home motorcycle driving licence (plus International Driving Permit where required under CMVR). All international submissions route to staff manual verification.
                </li>
                <li>
                  <strong>In-Person Handover Verification:</strong> Uploaded files initiate pre-check only. Original physical documents are inspected in person by hub staff before vehicle handover.
                </li>
                <li>
                  <strong>Security &amp; Retention:</strong> Only PDF, JPG, or PNG files up to 5 MB are stored in private encrypted storage (`{capabilities?.storage?.provider || 'local_private'}`). Image EXIF/GPS metadata is automatically stripped on upload.
                </li>
              </ul>
            </div>
          )}
        </div>

        {/* RIGHT PROGRESS & SECURITY COLUMN */}
        <aside className="doc-right-stack">
          <div className="doc-progress-card">
            <h3 className="doc-section-heading" style={{ marginBottom: '12px' }}>Verification Progress</h3>

            <div className="doc-progress-ring-wrap">
              <svg className="doc-progress-ring" width="112" height="112" viewBox="0 0 112 112">
                <circle
                  className="doc-ring-track"
                  cx="56"
                  cy="56"
                  r={radius}
                  fill="none"
                  strokeWidth="10"
                />
                <circle
                  className="doc-ring-fill"
                  cx="56"
                  cy="56"
                  r={radius}
                  fill="none"
                  strokeWidth="10"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 56 56)"
                />
              </svg>
              <div className="doc-ring-center">
                <strong>{progressPct}%</strong>
                <span>Complete</span>
              </div>
            </div>

            <div className="doc-progress-steps">
              <div className="doc-progress-step-row">
                <div className="doc-step-left">
                  <span className={`doc-step-dot ${uploadedRequiredCount > 0 ? 'done' : 'idle'}`} aria-hidden="true">
                    {uploadedRequiredCount > 0 ? '✓' : ''}
                  </span>
                  <span>Document Uploaded</span>
                </div>
                <strong className="doc-step-right-val">{uploadedRequiredCount} / 2</strong>
              </div>

              <div className="doc-progress-step-row">
                <div className="doc-step-left">
                  <span className={`doc-step-dot ${isUnderReview ? 'active' : isVerified ? 'done' : 'idle'}`} aria-hidden="true">
                    {isUnderReview ? '!' : isVerified ? '✓' : ''}
                  </span>
                  <span>Under Review</span>
                </div>
                {isUnderReview ? (
                  <span className="doc-progress-pill-amber">In Progress</span>
                ) : isVerified ? (
                  <span className="doc-progress-pill-green">Done</span>
                ) : (
                  <span className="doc-step-right-muted">Pending</span>
                )}
              </div>

              <div className="doc-progress-step-row last">
                <div className="doc-step-left">
                  <span className={`doc-step-dot ${isVerified ? 'done' : 'idle'}`} aria-hidden="true">
                    {isVerified ? '✓' : ''}
                  </span>
                  <span>Verification Completed</span>
                </div>
                <span className={isVerified ? 'doc-progress-pill-green' : 'doc-step-right-muted'}>
                  {isVerified ? 'Verified' : ['REJECTED', 'EXPIRED', 'RESUBMISSION_REQUIRED'].includes(primaryStatus) ? 'Action Needed' : 'Pending'}
                </span>
              </div>
            </div>
          </div>

          <div className="doc-security-card">
            <div className="doc-security-title-row">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <strong>Your Documents are Secure</strong>
            </div>
            <ul className="doc-security-list">
              <li><span className="doc-sec-check">✓</span> End-to-end encrypted storage.</li>
              <li><span className="doc-sec-check">✓</span> Used only for identity verification.</li>
              <li><span className="doc-sec-check">✓</span> Complies with data privacy standards.</li>
            </ul>
          </div>
        </aside>
      </div>

      {/* DOCUMENT VIEW PREVIEW MODAL */}
      {previewDoc && (
        <div className="profile-modal-overlay" role="dialog" aria-modal="true" aria-label="Document Preview" onClick={() => setPreviewDoc(null)}>
          <div className="profile-modal-dialog" style={{ maxWidth: '640px' }} onClick={(e) => e.stopPropagation()}>
            <div className="profile-modal-header">
              <h3 className="profile-modal-title">{previewDoc.originalName}</h3>
              <button type="button" className="btn-modal-close-x" onClick={() => setPreviewDoc(null)}>✕</button>
            </div>
            {previewError ? (
              <div className="doc-error-alert" role="alert">{previewError}</div>
            ) : !previewBlobUrl ? (
              <p className="muted" style={{ fontSize: '13px' }}>Loading encrypted document preview...</p>
            ) : previewDoc.mimeType === 'application/pdf' ? (
              <iframe title={previewDoc.originalName} src={previewBlobUrl} style={{ width: '100%', height: '420px', border: '1px solid var(--line)', borderRadius: '10px' }} />
            ) : (
              <img src={previewBlobUrl} alt={previewDoc.originalName} style={{ maxWidth: '100%', maxHeight: '440px', borderRadius: '10px', display: 'block', margin: '0 auto' }} />
            )}
          </div>
        </div>
      )}

      {/* SUBMIT FOR VERIFICATION CONSENT MODAL */}
      {showSubmitModal && (
        <div className="profile-modal-overlay" role="dialog" aria-modal="true" aria-label="Submit Documents for Verification" onClick={() => setShowSubmitModal(false)}>
          <div className="profile-modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="profile-modal-header">
              <h3 className="profile-modal-title">Submit Documents for Verification</h3>
              <button type="button" className="btn-modal-close-x" onClick={() => setShowSubmitModal(false)}>✕</button>
            </div>
            <form onSubmit={handleConfirmVerificationSubmit} style={{ display: 'grid', gap: '12px' }}>
              {submitError && <div className="doc-error-alert" role="alert">{submitError}</div>}
              <div className="profile-modal-grid-fields">
                <div className="profile-modal-field">
                  <label className="profile-modal-label">Driving Licence Number</label>
                  <input
                    type="text"
                    required
                    minLength={4}
                    maxLength={40}
                    className="profile-modal-input"
                    placeholder="e.g. KA0120200012345"
                    value={docRefInput}
                    onChange={(e) => setDocRefInput(e.target.value)}
                  />
                </div>
                <div className="profile-modal-field">
                  <label className="profile-modal-label">Issuing Country (ISO)</label>
                  <input
                    type="text"
                    required
                    maxLength={3}
                    className="profile-modal-input"
                    value={issuingCountry}
                    onChange={(e) => setIssuingCountry(e.target.value.toUpperCase())}
                  />
                </div>
                <div className="profile-modal-field">
                  <label className="profile-modal-label">Motorcycle Licence Class</label>
                  <input
                    type="text"
                    className="profile-modal-input"
                    value={licenceClass}
                    onChange={(e) => setLicenceClass(e.target.value)}
                  />
                </div>
                <div className="profile-modal-field">
                  <label className="profile-modal-label">Licence Expiry Date</label>
                  <input
                    type="date"
                    className="profile-modal-input"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                  />
                </div>
              </div>

              {identityType === 'FOREIGN' && (
                <div style={{ display: 'grid', gap: '8px', fontSize: '12.5px', padding: '10px', borderRadius: '10px', border: '1px solid var(--line)' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input type="checkbox" checked={hasHomeMotorcycleEndorsement} onChange={(e) => setHasHomeMotorcycleEndorsement(e.target.checked)} />
                    Home licence includes motorcycle endorsement
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input type="checkbox" checked={hasIdp} onChange={(e) => setHasIdp(e.target.checked)} />
                    Holding valid International Driving Permit (IDP)
                  </label>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                    <input
                      type="text"
                      className="profile-modal-input"
                      placeholder="IDP Reference (optional)"
                      value={idpReference}
                      onChange={(e) => setIdpReference(e.target.value)}
                    />
                    <input
                      type="number"
                      min={1}
                      max={730}
                      className="profile-modal-input"
                      placeholder="Stay days"
                      value={intendedStayDays}
                      onChange={(e) => setIntendedStayDays(e.target.value)}
                    />
                  </div>
                </div>
              )}

              <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '12px', cursor: 'pointer' }}>
                <input type="checkbox" checked={consentGiven} onChange={(e) => setConsentGiven(e.target.checked)} style={{ marginTop: '2px' }} />
                <span>
                  I consent (dpdp-kyc-v2026.1) to RYVON verifying my driving eligibility and reviewing my uploaded documents for rental compliance. Original documents will be checked at pickup.
                </span>
              </label>

              <div className="profile-modal-actions-row">
                <button type="button" className="btn-modal-cancel" onClick={() => setShowSubmitModal(false)}>Cancel</button>
                <button type="submit" className="btn-modal-save" disabled={submitting}>
                  {submitting ? 'Submitting...' : 'Confirm & Submit'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
