import React, { useRef, useState } from 'react';
import SampleDocumentCard from './SampleDocumentCard';

function CompactThumbnail({ doc, thumbUrl }) {
  if (doc?.mimeType === 'application/pdf') {
    return (
      <div className="doc-mini-file-badge is-pdf" aria-hidden="true">
        PDF
      </div>
    );
  }
  if (thumbUrl) {
    return (
      <img
        src={thumbUrl}
        alt=""
        className="doc-mini-file-thumb"
        aria-hidden="true"
      />
    );
  }
  return (
    <div className="doc-mini-file-badge" aria-hidden="true">
      DOC
    </div>
  );
}

function resolveStatusInfo({ doc, slot, slotVerif, isDlSlot, isUploadingThis, docInvalid, needsResubmit, slotError, slotStage, slotSuccess }) {
  const uiStatus = String(doc?.uiStatus || '').toUpperCase();
  const docStatus = String(doc?.verificationStatus || '').toUpperCase();
  const docWorkflowState = String(doc?.extractedIdentityMasked?.workflowState || '').toUpperCase();
  const vStatus = String(slotVerif?.status || '').toUpperCase();
  const slotName = slot?.title || slot?.shortLabel || 'document';

  let badge = { pillText: 'Not Uploaded', text: 'Not Uploaded', cls: 'is-slate', icon: '•' };
  let banner = { tone: 'is-idle', icon: '◷', text: 'Ready to upload a clear PDF, JPG, PNG, or WEBP.' };

  const isSignatureFailure = [
    'INVALID_SIGNATURE',
    'INVALID_PDF_SIGNATURE',
    'UNTRUSTED_PDF_SIGNER',
    'SIGNER_CERTIFICATE_EXPIRED',
  ].includes(docWorkflowState) || ['INVALID_SIGNATURE', 'INVALID_PDF_SIGNATURE'].includes(String(doc?.extractedIdentityMasked?.reasonCode || '').toUpperCase());

  const isProviderUnavailable =
    ['PENDING_CONFIGURATION', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE'].includes(docStatus) ||
    ['PENDING_CONFIGURATION', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE'].includes(vStatus) ||
    ['PENDING_CONFIGURATION', 'PROVIDER_UNAVAILABLE'].includes(docWorkflowState);

  if (isUploadingThis || uiStatus === 'PROCESSING') {
    badge = { pillText: 'Processing', text: 'Processing', cls: 'is-processing', icon: '↻' };
    banner = {
      tone: 'is-processing',
      icon: '↻',
      text: slotStage || 'Analyzing document type and checking authenticity...',
    };
  } else if (uiStatus === 'VERIFIED' || (vStatus === 'VERIFIED' && !docInvalid && !needsResubmit)) {
    badge = {
      pillText: '✓ Verified',
      text: isDlSlot ? '✓ Driving Licence Verified' : '✓ Verified',
      cls: 'is-verified',
      icon: '✓',
    };
    banner = {
      tone: 'is-verified',
      icon: '✓',
      text: slotSuccess || 'Document Authenticated Successfully ✓',
    };
  } else if (docStatus === 'EXPIRED' || uiStatus === 'EXPIRED' || vStatus === 'EXPIRED') {
    badge = {
      pillText: '⚠ Expired',
      text: '⚠ Authentic Licence – Expired',
      cls: 'is-rejected',
      icon: '⚠',
    };
    banner = {
      tone: 'is-rejected',
      icon: '⚠',
      text: slotError || doc?.rejectionReason || 'This document has expired.',
    };
  } else if (
    uiStatus === 'MANUAL_REVIEW_REQUIRED' ||
    docWorkflowState === 'NEEDS_REVIEW' ||
    docStatus === 'NEEDS_REVIEW' ||
    vStatus === 'PENDING_MANUAL_REVIEW' ||
    vStatus === 'MANUAL_REVIEW_REQUIRED'
  ) {
    badge = {
      pillText: '⚠ Manual Review',
      text: '⚠ Manual Review Required',
      cls: 'is-review',
      icon: '⚠',
    };
    banner = {
      tone: 'is-review',
      icon: '⚠',
      text: slotError || doc?.rejectionReason || 'Additional Verification Required',
    };
  } else if (isSignatureFailure) {
    badge = {
      pillText: '⚠ Invalid Signature',
      text: '✕ Digital Signature Validation Failed',
      cls: 'is-rejected',
      icon: '⚠',
    };
    banner = {
      tone: 'is-rejected',
      icon: '⚠',
      text: slotError || doc?.rejectionReason || 'Digital signature authentication failed.',
    };
  } else if (slotError || docInvalid || needsResubmit || uiStatus === 'REJECTED' || uiStatus === 'INVALID_DOCUMENT') {
    const isMismatch =
      docWorkflowState === 'DOCUMENT_TYPE_MISMATCH' ||
      docStatus === 'INVALID_DOCUMENT_TYPE' ||
      doc?.classificationStatus === 'INVALID_DOCUMENT_TYPE';
    badge = {
      pillText: isMismatch ? '✕ Wrong Document' : '✕ Invalid',
      text: isMismatch ? 'Document Not Recognized' : isDlSlot ? '✕ Invalid Driving Licence' : '✕ Rejected',
      cls: 'is-rejected',
      icon: '✕',
    };
    banner = {
      tone: 'is-rejected',
      icon: '✕',
      text: slotError || (isMismatch ? 'Invalid Document Type. Please upload the correct identity document.' : (doc?.rejectionReason || 'Invalid Document — Please upload the correct document.')),
    };
  } else if (isProviderUnavailable) {
    badge = {
      pillText: '⚠ Service Unavailable',
      text: '⚠ Official Verification Service Currently Unavailable',
      cls: 'is-pending',
      icon: '⚠',
    };
    banner = {
      tone: 'is-pending',
      icon: '⚠',
      text: slotStage || 'Document recognized. Official authentication is temporarily unavailable. Please try again later.',
    };
  } else if (
    doc ||
    uiStatus === 'PENDING_OFFICIAL_VERIFICATION' ||
    uiStatus === 'DOCUMENT_RECOGNIZED' ||
    uiStatus === 'UPLOADED'
  ) {
    badge = {
      pillText: 'ℹ Verification Pending',
      text: '◷ Official Verification Pending',
      cls: 'is-recognized',
      icon: 'ℹ',
    };
    banner = {
      tone: 'is-recognized',
      icon: 'ℹ',
      text: slotStage || 'Document recognized successfully. Authenticity verification is in progress.',
    };
  }

  return { badge, banner };
}

export default function DocumentUploadCard({
  slot,
  doc,
  slotVerif,
  dlMethod = 'PHOTO_PDF',
  onSelectDlMethod,
  onVerifyDlNumber,
  dlNumberVerifying = false,
  slotError,
  slotSuccess,
  slotStage,
  thumbUrl,
  loading,
  isUploadingThis,
  uploadProgress,
  deletingId,
  inspectingId,
  formatUploadDate,
  onFileSelected,
  onPreview,
  onRequestDelete,
  onRetryVerification,
  onOpenQrScanner,
}) {
  const [isDragging, setIsDragging] = useState(false);
  const [numInput, setNumInput] = useState('');
  const [numDob, setNumDob] = useState('');
  const uploadInputRef = useRef(null);
  const replaceInputRef = useRef(null);

  const isDlSlot = slot?.verifKind === 'DRIVING_LICENCE';
  const verifTime = slotVerif?.updatedAt || slotVerif?.consentedAt ? new Date(slotVerif.updatedAt || slotVerif.consentedAt).getTime() : 0;
  const docTime = doc?.createdAt ? new Date(doc.createdAt).getTime() : 0;
  const replacedAfterReview = Boolean(doc && verifTime > 0 && docTime > verifTime);

  const docInvalid = Boolean(
    doc &&
      (doc.verificationStatus === 'REJECTED' ||
        doc.verificationStatus === 'DOCUMENT_REJECTED' ||
        doc.verificationStatus === 'DOCUMENT_TYPE_MISMATCH' ||
        doc.verificationStatus === 'INVALID_DOCUMENT_TYPE' ||
        doc.verificationStatus === 'NEEDS_REVIEW' ||
        doc.verificationStatus === 'EXPIRED' ||
        doc.documentStatus === 'INVALID_DOCUMENT_TYPE' ||
        doc.documentStatus === 'NEEDS_REVIEW' ||
        (doc.expectedDocumentType && doc.detectedDocumentType && doc.expectedDocumentType !== doc.detectedDocumentType) ||
        doc.extractedIdentityMasked?.rejected ||
        (doc.extractedIdentityMasked && (doc.extractedIdentityMasked.inspectorVersion || 0) < 3) ||
        !doc.extractedIdentityMasked)
  );
  const needsResubmit =
    docInvalid ||
    (!replacedAfterReview &&
      ['RESUBMISSION_REQUIRED', 'REJECTED', 'EXPIRED', 'DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH', 'INVALID_DOCUMENT_TYPE', 'NEEDS_REVIEW'].includes(
        slotVerif?.status
      ));

  const { badge, banner } = resolveStatusInfo({
    doc,
    slot,
    slotVerif,
    isDlSlot,
    isUploadingThis,
    docInvalid,
    needsResubmit,
    slotError,
    slotStage,
    slotSuccess,
  });

  const maskedRef =
    doc?.maskedDocumentReference ||
    doc?.extractedIdentityMasked?.maskedReference ||
    slotVerif?.documentRefMasked ||
    '';

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isUploadingThis) setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (isUploadingThis) return;
    const droppedFile = e.dataTransfer?.files?.[0];
    if (droppedFile) {
      onFileSelected(slot.documentKind, droppedFile, doc || null);
    }
  };

  const showUploadedSummary = (!isDlSlot || dlMethod === 'PHOTO_PDF') && (doc || (slotVerif?.status === 'VERIFIED' && !replacedAfterReview));

  return (
    <div className={`doc-upload-card ${needsResubmit || slotError ? 'is-resubmission' : ''}`}>
      {/* Fixed Header Row with Non-Overlapping Dedicated Badge Areas */}
      <div className="doc-card-top-graphic-row">
        <SampleDocumentCard documentKind={slot.documentKind} />

        <div className="doc-card-meta-copy">
          <div className="doc-card-title-row">
            <strong className="doc-card-title-name">{slot.title}</strong>
            <span className="doc-mandatory-badge">Mandatory</span>
          </div>
          <small className="doc-card-short-desc">{slot.description}</small>
          <div className="doc-card-badge-row">
            <span className={`doc-file-status-pill ${badge.cls}`} title={badge.text} aria-label={badge.text}>
              {badge.pillText}
            </span>
          </div>
        </div>
      </div>

      {/* Driving Licence Verification Sub-Method Tabs (kept compact, fixed height row) */}
      <div className="doc-dl-methods-slot">
        {isDlSlot && typeof onSelectDlMethod === 'function' ? (
          <div role="tablist" aria-label="Driving Licence Verification Method" className="doc-dl-methods-row">
            <button
              type="button"
              role="tab"
              aria-selected={dlMethod === 'PHOTO_PDF'}
              className={`doc-method-pill ${dlMethod === 'PHOTO_PDF' ? 'is-active' : ''}`}
              onClick={() => onSelectDlMethod('PHOTO_PDF')}
            >
              <span>Upload Photo / PDF</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dlMethod === 'NUMBER'}
              className={`doc-method-pill ${dlMethod === 'NUMBER' ? 'is-active' : ''}`}
              onClick={() => onSelectDlMethod('NUMBER')}
            >
              <span>Enter Licence Number</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dlMethod === 'QR'}
              className={`doc-method-pill ${dlMethod === 'QR' ? 'is-active' : ''}`}
              onClick={() => onSelectDlMethod('QR')}
            >
              <span>Scan / Upload QR</span>
            </button>
          </div>
        ) : (
          <div className="doc-slot-spacer-row" aria-hidden="true" />
        )}
      </div>

      {/* Compact Single-Line Status Banner ABOVE Upload Box */}
      <div className={`doc-compact-status-banner ${banner.tone}`} role={slotError || docInvalid ? 'alert' : 'status'} title={banner.text}>
        <span className="doc-compact-status-icon" aria-hidden="true">
          {banner.icon}
        </span>
        <span className="doc-compact-status-text">{banner.text}</span>
        {isUploadingThis && uploadProgress >= 0 && (
          <strong className="doc-compact-progress-pct">{uploadProgress}%</strong>
        )}
      </div>

      {/* Fixed-Height Bottom Stage Slot (Analyzing Progress / Dropzone / Compact Uploaded Row / DL Number / QR) */}
      <div className="doc-stage-slot">
        {isUploadingThis ? (
          <div className="doc-analyzing-box" role="status" aria-live="polite">
            <div className="doc-analyzing-head">
              <span className="doc-analyzing-spinner" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  <path d="M9 12l2 2 4-4" />
                </svg>
              </span>
              <strong>Analyzing document type and checking authenticity...</strong>
            </div>
            <p className="doc-analyzing-stage">
              {slotStage || 'Uploading document securely...'}
            </p>
            <div className="doc-analyzing-meter-row">
              <div
                className="doc-upload-progress-track is-inline"
                role="progressbar"
                aria-valuenow={uploadProgress >= 0 ? uploadProgress : undefined}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`doc-upload-progress-fill ${uploadProgress < 0 ? 'is-indeterminate' : ''}`}
                  style={uploadProgress >= 0 ? { width: `${uploadProgress}%` } : undefined}
                />
              </div>
              <strong className="doc-analyzing-pct">
                {uploadProgress >= 0 ? `${uploadProgress}%` : 'Inspecting'}
              </strong>
            </div>
          </div>
        ) : isDlSlot && dlMethod === 'NUMBER' ? (
          <div className="doc-compact-submethod-box">
            <strong className="doc-submethod-heading">Verify Using Driving Licence Number</strong>
            <div className="doc-submethod-inputs">
              <input
                type="text"
                placeholder="DL No. (e.g. PB11 20260002238)"
                value={numInput}
                onChange={(e) => setNumInput(e.target.value.toUpperCase())}
                aria-label="Enter Driving Licence Number"
                className="doc-compact-input"
              />
              <input
                type="date"
                value={numDob}
                onChange={(e) => setNumDob(e.target.value)}
                aria-label="Date of Birth for Licence Verification"
                className="doc-compact-input"
              />
            </div>
            <div className="doc-submethod-actions">
              <button
                type="button"
                className="doc-choose-file-btn"
                disabled={dlNumberVerifying}
                onClick={() => onVerifyDlNumber && onVerifyDlNumber({ licenceNumber: numInput, dateOfBirth: numDob, documentKind: slot.documentKind })}
              >
                {dlNumberVerifying ? 'Checking...' : 'Verify Licence Number'}
              </button>
            </div>
          </div>
        ) : isDlSlot && dlMethod === 'QR' ? (
          <div className="doc-compact-submethod-box">
            <strong className="doc-submethod-heading">Verify Using QR Code</strong>
            <p className="doc-submethod-hint">
              Scan your licence QR or upload a clear QR photograph. Signature and issuer records are validated automatically.
            </p>
            <div className="doc-submethod-actions">
              <button
                type="button"
                className="doc-choose-file-btn"
                onClick={() => onOpenQrScanner && onOpenQrScanner(slot, 'camera')}
              >
                📷 Scan QR with Camera
              </button>
              <button
                type="button"
                className="doc-scan-qr-btn"
                onClick={() => onOpenQrScanner && onOpenQrScanner(slot, 'upload')}
              >
                🖼️ Upload / Crop QR
              </button>
            </div>
          </div>
        ) : showUploadedSummary ? (
          <div className="doc-uploaded-compact-box">
            <div className="doc-uploaded-compact-row">
              <CompactThumbnail doc={doc} thumbUrl={thumbUrl} />
              <div className="doc-uploaded-compact-copy">
                <div className="doc-uploaded-compact-top">
                  <strong className="doc-file-name" title={doc?.originalName || slot.title}>
                    {doc?.originalName || `Verified via ${slotVerif?.providerName || 'Trusted Issuer'}`}
                  </strong>
                  {doc?.createdAt && (
                    <span className="doc-uploaded-compact-date">{formatUploadDate(doc.createdAt)}</span>
                  )}
                </div>
                <p className="doc-uploaded-compact-sub">
                  {badge.cls === 'is-verified'
                    ? 'Verified'
                    : badge.cls === 'is-rejected'
                      ? 'Action required'
                      : 'Document uploaded successfully.'}
                  {maskedRef ? ` • Reference: ${maskedRef}` : ''}
                </p>
              </div>
            </div>

            <div className="doc-compact-actions-row">
              {doc && (
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => onPreview(doc)}
                >
                  👁️ Preview
                </button>
              )}

              <button
                type="button"
                className="doc-action-chip"
                disabled={isUploadingThis}
                onClick={() => (doc ? replaceInputRef.current?.click() : uploadInputRef.current?.click())}
              >
                🔄 {isUploadingThis ? 'Replacing...' : 'Replace'}
              </button>
              <input
                ref={doc ? replaceInputRef : uploadInputRef}
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,.webp"
                disabled={isUploadingThis}
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onFileSelected(slot.documentKind, file, doc || null);
                  e.target.value = '';
                }}
              />

              {doc && typeof onRetryVerification === 'function' && !docInvalid && badge.cls !== 'is-verified' && (
                <button
                  type="button"
                  className="doc-action-chip"
                  disabled={inspectingId === doc.id || isUploadingThis}
                  onClick={() => onRetryVerification(doc)}
                >
                  🔁 {inspectingId === doc.id ? 'Checking...' : 'Re-verify'}
                </button>
              )}

              {doc && (
                <button
                  type="button"
                  className="doc-action-chip danger"
                  disabled={deletingId === doc.id || isUploadingThis}
                  onClick={() => onRequestDelete(doc)}
                >
                  🗑️ Delete
                </button>
              )}
            </div>
          </div>
        ) : (
          <div
            className={`doc-dropzone-centered ${isDragging ? 'is-drag-over' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={() => !isUploadingThis && uploadInputRef.current?.click()}
            role="button"
            tabIndex={0}
            aria-label={`Upload ${slot.title}`}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && !isUploadingThis) {
                e.preventDefault();
                uploadInputRef.current?.click();
              }
            }}
          >
            <span className="doc-dropzone-cloud-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 16l-4-4-4 4" />
                <path d="M12 12v9" />
                <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
              </svg>
            </span>
            <strong className="doc-dropzone-main-label">
              {loading ? 'Checking vault...' : `Drag & drop your ${slot.shortLabel} here`}
            </strong>
            <small className="doc-dropzone-sub-label">
              or click to browse (PDF, JPG, JPEG, PNG, WEBP – Max 5 MB)
            </small>
            <div className="doc-dropzone-actions-row">
              <span className="doc-choose-file-btn">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
                <span>{isUploadingThis ? 'Analyzing...' : 'Choose File'}</span>
              </span>
              {typeof onOpenQrScanner === 'function' && (
                <button
                  type="button"
                  className="doc-scan-qr-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenQrScanner(slot);
                  }}
                >
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="7" height="7" rx="1" />
                    <rect x="14" y="3" width="7" height="7" rx="1" />
                    <rect x="3" y="14" width="7" height="7" rx="1" />
                    <path d="M14 14h3v3h-3zM18 18h3v3h-3zM14 20h3" />
                  </svg>
                  <span>Scan QR</span>
                </button>
              )}
            </div>

            <input
              ref={uploadInputRef}
              type="file"
              accept=".pdf,.jpg,.jpeg,.png,.webp"
              disabled={isUploadingThis}
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onFileSelected(slot.documentKind, file, null);
                e.target.value = '';
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
