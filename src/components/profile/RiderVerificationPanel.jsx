import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import api, { API_BASE_URL } from '../../utils/api';
import { useToast } from '../../context/ToastContext';
import IdentityTypeSelector from './documents/IdentityTypeSelector';
import DocumentUploadCard from './documents/DocumentUploadCard';
import DocumentPreviewModal from './documents/DocumentPreviewModal';
import DocumentDeleteConfirmation from './documents/DocumentDeleteConfirmation';
import VerificationProgress from './documents/VerificationProgress';
import DocumentSecurityCard from './documents/DocumentSecurityCard';
import NeedHelpCard from './documents/NeedHelpCard';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png']);
const ALLOWED_EXT_RE = /\.(pdf|jpe?g|png)$/i;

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

function inferMimeFromName(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return '';
}

export async function resolveAndValidateDocumentFile(file) {
  if (!file || file.size === 0) {
    return { error: 'Invalid or corrupted document (empty file).', resolvedMime: '' };
  }
  if (file.size > MAX_FILE_BYTES) {
    return { error: 'File exceeds 5 MB maximum size limit.', resolvedMime: '' };
  }
  if (!ALLOWED_EXT_RE.test(file.name || '')) {
    return { error: 'Unsupported file format. Only PDF, JPG, JPEG, or PNG files are allowed.', resolvedMime: '' };
  }
  const rawType = file.type === 'application/x-pdf' ? 'application/pdf' : file.type;
  const resolvedMime = rawType || inferMimeFromName(file.name);
  if (!ALLOWED_MIME.has(resolvedMime)) {
    return { error: 'Unsupported file format. Only PDF, JPG, JPEG, or PNG files are allowed.', resolvedMime: '' };
  }
  try {
    const headerBuf = await file.slice(0, 8).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if ((resolvedMime === 'application/pdf' && !isPdf) ||
        (resolvedMime === 'image/jpeg' && !isJpeg) ||
        (resolvedMime === 'image/png' && !isPng)) {
      return { error: 'Invalid or corrupted document signature does not match file type.', resolvedMime: '' };
    }
  } catch {
    return { error: 'Unable to read selected file.', resolvedMime: '' };
  }
  return { error: '', resolvedMime };
}

export async function validateDocumentFile(file) {
  const res = await resolveAndValidateDocumentFile(file);
  return res.error;
}

function formatUploadDate(iso) {
  if (!iso) return 'Just now';
  try {
    return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return 'Uploaded';
  }
}

async function fetchAuthorizedDocResource(docId) {
  const res = await fetch(`${API_BASE_URL}/verification/documents/${encodeURIComponent(docId)}/access`, {
    method: 'GET',
    credentials: 'include',
  });

  if (!res.ok) {
    const j = await res.json().catch(() => null);
    throw new Error(j?.error?.message || `Unable to access document (${res.status})`);
  }

  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const j = await res.json();
    const url = j?.data?.signedUrl;
    if (!url) throw new Error('Signed URL missing from storage response.');
    return { type: 'signedUrl', url };
  }
  const blob = await res.blob();
  return { type: 'blobUrl', url: URL.createObjectURL(blob) };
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
  const [thumbUrls, setThumbUrls] = useState({});

  const [uploadingKind, setUploadingKind] = useState('');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [uploadSuccess, setUploadSuccess] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState(null);

  // Preview Modal state
  const [previewDoc, setPreviewDoc] = useState(null);
  const [previewError, setPreviewError] = useState('');
  const [previewBlobUrl, setPreviewBlobUrl] = useState('');

  // Inline submission state (direct submit without second popup)
  const [consentGiven, setConsentGiven] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submissionReceipt, setSubmissionReceipt] = useState(null);

  const thumbUrlsRef = useRef({});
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

  // Fetch authenticated image thumbnails securely and revoke old blob URLs cleanly
  useEffect(() => {
    let cancelled = false;
    const imageDocs = documents.filter((d) => d.mimeType === 'image/jpeg' || d.mimeType === 'image/png');
    if (imageDocs.length === 0) {
      setThumbUrls((prev) => {
        Object.values(prev).forEach((u) => { if (u.startsWith('blob:')) URL.revokeObjectURL(u); });
        thumbUrlsRef.current = {};
        return {};
      });
      return undefined;
    }

    (async () => {
      const nextMap = {};
      for (const d of imageDocs) {
        try {
          const res = await fetchAuthorizedDocResource(d.id);
          if (cancelled) {
            if (res.type === 'blobUrl') URL.revokeObjectURL(res.url);
            return;
          }
          nextMap[d.id] = res.url;
        } catch {
          // Graceful fallback if thumbnail cannot load
        }
      }
      if (!cancelled) {
        setThumbUrls((prev) => {
          Object.values(prev).forEach((u) => { if (u.startsWith('blob:')) URL.revokeObjectURL(u); });
          thumbUrlsRef.current = nextMap;
          return nextMap;
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [documents]);

  useEffect(() => {
    return () => {
      Object.values(thumbUrlsRef.current).forEach((u) => {
        if (u.startsWith('blob:')) URL.revokeObjectURL(u);
      });
    };
  }, []);

  useEffect(() => {
    return () => {
      if (previewBlobUrl && previewBlobUrl.startsWith('blob:')) URL.revokeObjectURL(previewBlobUrl);
    };
  }, [previewBlobUrl]);

  const handleSelectIdentity = (nextType) => {
    setIdentityType(nextType);
    setUploadError('');
    setUploadSuccess('');
  };

  // Slots matching selected identity type
  const requiredSlots = useMemo(() => {
    if (identityType === 'FOREIGN') {
      return [
        {
          documentKind: 'PASSPORT',
          title: 'Passport / National ID',
          shortLabel: 'Passport / National ID',
          description: 'Valid passport or Government-issued National ID.',
          verifKind: 'IDENTITY',
        },
        {
          documentKind: 'FOREIGN_DRIVING_LICENCE',
          title: 'Driving Licence',
          shortLabel: 'Driving Licence',
          description: 'Valid motorcycle Driving Licence & IDP (if required).',
          verifKind: 'DRIVING_LICENCE',
        },
      ];
    }
    return [
      {
        documentKind: 'DRIVING_LICENCE_FRONT',
        title: 'Driving Licence',
        shortLabel: 'Driving Licence',
        description: 'Valid motorcycle driving licence (MCWG / LMV).',
        verifKind: 'DRIVING_LICENCE',
      },
      {
        documentKind: 'AADHAAR_CARD',
        title: 'Aadhaar Card',
        shortLabel: 'Aadhaar Card',
        description: 'Government identity document (OVSE / DL / e-Aadhaar).',
        verifKind: 'IDENTITY',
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

  const uploadedRequiredCount = useMemo(
    () => requiredSlots.filter((s) => Boolean(docByKind[s.documentKind])).length,
    [requiredSlots, docByKind]
  );

  // Notice if switching identity type hides an already uploaded doc in the vault
  const hiddenAlternateDocNotice = useMemo(() => {
    if (identityType === 'FOREIGN' && (docByKind.AADHAAR_CARD || docByKind.DRIVING_LICENCE_FRONT) && !docByKind.PASSPORT) {
      return 'You have Indian Resident documents saved in your vault. Upload your International Passport & Driving Licence below; your Indian Resident files stay preserved.';
    }
    if (identityType === 'INDIAN' && (docByKind.PASSPORT || docByKind.FOREIGN_DRIVING_LICENCE) && !docByKind.AADHAAR_CARD) {
      return 'You have International Rider documents saved in your vault. Upload your Indian Driving Licence & Aadhaar Card below; your international files stay preserved.';
    }
    return '';
  }, [identityType, docByKind]);

  const rawDlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  const rawIdVerif = verifications.find((v) => v.kind === 'IDENTITY');
  // Strictly isolate verification status by selected identityType (never show Foreigner IDP rejection under Indian Resident)
  const dlVerif = rawDlVerif && (!rawDlVerif.riderResidency || rawDlVerif.riderResidency === identityType) ? rawDlVerif : null;
  const idVerif = rawIdVerif && (!rawIdVerif.riderResidency || rawIdVerif.riderResidency === identityType) ? rawIdVerif : null;
  const primaryStatus = dlVerif?.status || idVerif?.status || (uploadedRequiredCount > 0 ? 'UPLOADED' : 'NOT_STARTED');
  const statusDisplay = STATUS_META[primaryStatus] || (uploadedRequiredCount > 0 ? { label: 'Documents Uploaded', badgeCls: 'is-amber' } : STATUS_META.NOT_STARTED);

  const isVerified = dlVerif?.status === 'VERIFIED';
  const isResubmission = ['REJECTED', 'EXPIRED', 'RESUBMISSION_REQUIRED'].includes(primaryStatus);
  const isUnderReview =
    !isVerified &&
    !isResubmission &&
    ['NEEDS_MANUAL_REVIEW', 'PENDING_PROVIDER', 'PROVIDER_UNAVAILABLE'].includes(primaryStatus);

  const progressPct = useMemo(() => {
    if (isVerified) return 100;
    if (uploadedRequiredCount >= 2) return 100;
    if (uploadedRequiredCount === 1) return 50;
    return 0;
  }, [isVerified, uploadedRequiredCount]);

  const progressSubLabel = useMemo(() => {
    if (isVerified) return 'Verified';
    if (uploadedRequiredCount >= 2) return isUnderReview ? 'Under Review' : 'Docs Uploaded';
    return 'Complete';
  }, [isVerified, uploadedRequiredCount, isUnderReview]);

  const handleFileSelected = async (documentKind, file, existingDocToReplace = null) => {
    if (!file || uploadingKind) return;
    setUploadError('');
    setUploadSuccess('');

    if (
      existingDocToReplace &&
      existingDocToReplace.originalName === file.name &&
      existingDocToReplace.sizeBytes === file.size
    ) {
      setUploadError('This exact file is already uploaded in this slot. Choose a different file to replace it.');
      return;
    }

    const { error: validationMsg, resolvedMime } = await resolveAndValidateDocumentFile(file);
    if (validationMsg) {
      setUploadError(validationMsg);
      return;
    }

    setUploadingKind(documentKind);
    setUploadProgress(20);
    const reader = new FileReader();
    reader.onprogress = (evt) => {
      if (evt.lengthComputable) {
        setUploadProgress(Math.min(70, Math.round((evt.loaded / evt.total) * 70)));
      }
    };
    reader.onload = async (evt) => {
      try {
        setUploadProgress(80);
        const targetVerif = documentKind === 'AADHAAR_CARD' || documentKind === 'PASSPORT' ? idVerif : dlVerif;
        await api.post('/verification/documents', {
          verificationId: targetVerif?.id,
          documentKind,
          originalName: file.name,
          mimeType: resolvedMime,
          base64Data: evt.target.result,
        });

        setUploadProgress(95);
        // Delete old copy only after replacement succeeded
        if (existingDocToReplace?.id) {
          await api.delete(`/verification/documents/${encodeURIComponent(existingDocToReplace.id)}`).catch(() => {});
        }

        setUploadProgress(100);
        const msg = existingDocToReplace ? 'Document replaced successfully.' : 'Document uploaded successfully.';
        setUploadSuccess(msg);
        toast(msg);
        await loadData();
      } catch (err) {
        setUploadError(err.isNetworkError ? 'Network connection error while uploading document.' : (err.message || 'Upload failed.'));
      } finally {
        setUploadingKind('');
        setUploadProgress(0);
      }
    };
    reader.onerror = () => {
      setUploadError('Invalid or corrupted document.');
      setUploadingKind('');
      setUploadProgress(0);
    };
    reader.readAsDataURL(file);
  };

  const handleViewDocument = async (doc) => {
    setPreviewError('');
    setPreviewDoc(doc);
    if (previewBlobUrl && previewBlobUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewBlobUrl);
    }
    setPreviewBlobUrl('');
    try {
      const res = await fetchAuthorizedDocResource(doc.id);
      if (res.type === 'signedUrl') {
        window.open(res.url, '_blank', 'noopener,noreferrer');
        setPreviewDoc(null);
        return;
      }
      setPreviewBlobUrl(res.url);
    } catch (err) {
      setPreviewError(err.message || 'Unable to preview document.');
    }
  };

  const handleClosePreview = () => {
    setPreviewDoc(null);
    setPreviewError('');
    if (previewBlobUrl && previewBlobUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewBlobUrl);
    }
    setPreviewBlobUrl('');
  };

  const handleConfirmDeleteDocument = async () => {
    if (!confirmDeleteDoc || deletingId) return;
    setDeletingId(confirmDeleteDoc.id);
    setUploadError('');
    setUploadSuccess('');
    try {
      await api.delete(`/verification/documents/${encodeURIComponent(confirmDeleteDoc.id)}`);
      setConfirmDeleteDoc(null);
      toast('Document deleted from private vault.');
      await loadData();
    } catch (err) {
      setUploadError(err.message || 'Failed to delete document.');
    } finally {
      setDeletingId('');
    }
  };

  const handleDirectSubmit = async () => {
    if (submitting || uploadingKind) return;
    setUploadError('');
    setUploadSuccess('');

    const missing = requiredSlots.filter((s) => !docByKind[s.documentKind]).map((s) => s.title);
    if (missing.length > 0) {
      setUploadError(`Missing required document${missing.length > 1 ? 's' : ''}: ${missing.join(' and ')}.`);
      return;
    }

    if (!consentGiven) {
      setUploadError('Please confirm the verification consent checkbox before submitting.');
      return;
    }

    const dlDoc = docByKind[identityType === 'FOREIGN' ? 'FOREIGN_DRIVING_LICENCE' : 'DRIVING_LICENCE_FRONT'];
    const idDoc = docByKind[identityType === 'FOREIGN' ? 'PASSPORT' : 'AADHAAR_CARD'];
    if (!dlDoc?.id || !idDoc?.id) {
      setUploadError('Missing backend document reference. Please re-upload your required documents.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.post('/verification/submit', {
        kind: 'DRIVING_LICENCE',
        submissionMode: 'DOCUMENTS',
        riderResidency: identityType,
        issuingCountry: identityType === 'INDIAN' ? 'IN' : 'US',
        documentType: 'DRIVING_LICENCE',
        documentReference: dlDoc.id,
        documentIds: [dlDoc.id, idDoc.id],
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
        consentPurpose: 'Verify rider identity and motorcycle driving eligibility prior to vehicle rental handover.',
      });
      setSubmissionReceipt({
        referenceId: res?.id || dlVerif?.id || 'SUBMITTED',
        submittedAt: res?.consentedAt || new Date().toISOString(),
        status: 'Under Review',
      });
      setUploadSuccess('Documents Submitted Successfully!');
      toast('Documents Submitted Successfully! Your documents are now under review.');
      await loadData();
    } catch (err) {
      setUploadError(
        err.isNetworkError
          ? 'Network error while submitting documents. Please check your connection and retry.'
          : (err.message || 'Failed to submit verification.')
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="doc-verify-shell" aria-label="Documents & Verification">
      {/* 1. PAGE HEADING & STATUS BADGE */}
      <div className="doc-verify-header">
        <div className="doc-verify-header-left">
          <div className="doc-verify-header-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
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

      {/* CENTER WORKSPACE + INDEPENDENT RIGHT PANEL */}
      <div className="doc-verify-grid">
        <div className="doc-main-col">
          {/* 3-STEP HORIZONTAL PROGRESS STEPPER */}
          <div className="doc-stepper-bar" aria-label="Verification Steps">
            <div className={`doc-stepper-item ${isVerified || isUnderReview ? 'is-done' : 'is-active'}`}>
              <span className="doc-stepper-num" aria-hidden="true">
                {isVerified || isUnderReview ? '✓' : '1'}
              </span>
              <div className="doc-stepper-copy">
                <strong>Upload Documents</strong>
                <small>Add required documents</small>
              </div>
            </div>

            <span className="doc-stepper-arrow" aria-hidden="true">›</span>

            <div className={`doc-stepper-item ${isVerified ? 'is-done' : (isUnderReview || isResubmission) ? 'is-active' : ''}`}>
              <span className="doc-stepper-num" aria-hidden="true">
                {isVerified ? '✓' : '2'}
              </span>
              <div className="doc-stepper-copy">
                <strong>Review &amp; Verify</strong>
                <small>We verify your documents</small>
              </div>
            </div>

            <span className="doc-stepper-arrow" aria-hidden="true">›</span>

            <div className={`doc-stepper-item ${isVerified ? 'is-done' : ''}`}>
              <span className="doc-stepper-num" aria-hidden="true">
                {isVerified ? '✓' : '3'}
              </span>
              <div className="doc-stepper-copy">
                <strong>Get Verified</strong>
                <small>Start booking rides</small>
              </div>
            </div>
          </div>

          <IdentityTypeSelector
            identityType={identityType}
            onSelectIdentity={handleSelectIdentity}
          />

          {hiddenAlternateDocNotice && (
            <div className="doc-info-notice" role="status">
              {hiddenAlternateDocNotice}
            </div>
          )}

          <div className="doc-main-card">
            <div className="doc-section-block">
              <div className="doc-upload-section-head">
                <span className="doc-upload-section-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M16 16l-4-4-4 4" />
                    <path d="M12 12v9" />
                    <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
                  </svg>
                </span>
                <h3 className="doc-section-heading" style={{ margin: 0 }}>Upload Required Documents</h3>
              </div>

              {uploadError && (
                <div className="doc-error-alert" role="alert" style={{ marginTop: '12px', marginBottom: '12px' }}>
                  <span>{uploadError}</span>
                </div>
              )}
              {uploadSuccess && (
                <div className="doc-success-alert" role="status" style={{ marginTop: '12px', marginBottom: '12px' }}>
                  <span>✓ {uploadSuccess}</span>
                </div>
              )}

              <div className="doc-cards-grid" style={{ marginTop: '14px' }}>
                {requiredSlots.map((slot) => (
                  <DocumentUploadCard
                    key={slot.documentKind}
                    slot={slot}
                    doc={docByKind[slot.documentKind]}
                    slotVerif={slot.verifKind === 'IDENTITY' ? idVerif : dlVerif}
                    thumbUrl={docByKind[slot.documentKind] ? thumbUrls[docByKind[slot.documentKind].id] : ''}
                    loading={loading}
                    isUploadingThis={uploadingKind === slot.documentKind}
                    uploadProgress={uploadProgress}
                    deletingId={deletingId}
                    isUnderReview={isUnderReview}
                    formatUploadDate={formatUploadDate}
                    onFileSelected={handleFileSelected}
                    onPreview={handleViewDocument}
                    onRequestDelete={setConfirmDeleteDoc}
                  />
                ))}
              </div>
            </div>

            {(submissionReceipt || isUnderReview) && (
              <div className="doc-submission-banner" role="status" aria-live="polite">
                <div className="doc-submission-banner-head">
                  <span className="doc-submission-check" aria-hidden="true">✓</span>
                  <div>
                    <strong>Documents Submitted Successfully!</strong>
                    <p>Your identity documents have been received by RYVON and are awaiting verification.</p>
                  </div>
                </div>
                <div className="doc-submission-badges">
                  <span className="doc-sub-badge is-green">✓ Documents Submitted</span>
                  <span className="doc-sub-badge is-green">✓ Submission Received</span>
                  <span className="doc-sub-badge is-amber">⏳ Verification Under Review</span>
                </div>
                <div className="doc-submission-meta">
                  <span>
                    <strong>Submission Date:</strong>{' '}
                    {formatUploadDate(submissionReceipt?.submittedAt || dlVerif?.consentedAt || dlVerif?.updatedAt)}
                  </span>
                  <span>
                    <strong>Reference ID:</strong>{' '}
                    <code>{String(submissionReceipt?.referenceId || dlVerif?.id || 'PENDING').slice(0, 14)}</code>
                  </span>
                  <span>
                    <strong>Current Status:</strong> Under Review
                  </span>
                </div>
                {submissionReceipt && (
                  <button
                    type="button"
                    className="doc-action-chip"
                    onClick={() => setSubmissionReceipt(null)}
                    style={{ width: 'fit-content', marginTop: '4px' }}
                  >
                    ← Return to Documents &amp; Verification
                  </button>
                )}
              </div>
            )}

            {uploadedRequiredCount >= 2 && !isVerified && !isUnderReview && (
              <div className="doc-submit-wrap">
                <label className="doc-inline-consent-row">
                  <input
                    type="checkbox"
                    checked={consentGiven}
                    onChange={(e) => setConsentGiven(e.target.checked)}
                  />
                  <span>
                    I confirm my uploaded documents are genuine and consent (dpdp-kyc-v2026.1) to RYVON reviewing them for rental eligibility. Original documents will be checked at pickup.
                  </span>
                </label>
                <button
                  type="button"
                  className="doc-submit-btn"
                  onClick={handleDirectSubmit}
                  disabled={submitting || Boolean(uploadingKind)}
                >
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <polyline points="9 12 11 14 15 10" />
                  </svg>
                  <span>{submitting ? 'Submitting Documents...' : 'Submit for Verification'}</span>
                </button>
              </div>
            )}
          </div>

          {/* 4. BOTTOM DOCUMENT UPLOAD GUIDELINES */}
          <div className="doc-note-banner">
            <span className="doc-note-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="16" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12.01" y2="8" />
              </svg>
            </span>
            <span>
              <strong>Note:</strong> Upload clear, valid, and non-edited documents. Only PDF, JPG, JPEG or PNG (Max 5 MB each) are allowed.
            </span>
          </div>
        </div>

        {/* INDEPENDENT RIGHT PANEL */}
        <aside className="doc-right-stack">
          <VerificationProgress
            progressPct={progressPct}
            progressSubLabel={progressSubLabel}
            uploadedRequiredCount={uploadedRequiredCount}
            isUnderReview={isUnderReview}
            isVerified={isVerified}
            isResubmission={isResubmission}
          />
          <DocumentSecurityCard />
          <NeedHelpCard />
        </aside>
      </div>

      <DocumentPreviewModal
        key={previewDoc?.id || 'closed'}
        previewDoc={previewDoc}
        previewBlobUrl={previewBlobUrl}
        previewError={previewError}
        formatUploadDate={formatUploadDate}
        onClose={handleClosePreview}
      />

      <DocumentDeleteConfirmation
        confirmDeleteDoc={confirmDeleteDoc}
        deletingId={deletingId}
        onCancel={() => setConfirmDeleteDoc(null)}
        onConfirm={handleConfirmDeleteDocument}
      />
    </section>
  );
}
