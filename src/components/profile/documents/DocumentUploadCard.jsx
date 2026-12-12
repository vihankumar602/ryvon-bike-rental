import React, { useRef, useState } from 'react';
import SampleDocumentCard from './SampleDocumentCard';

function UploadedPreviewSurface({ doc, thumbUrl }) {
  if (doc?.mimeType === 'application/pdf') {
    return (
      <div className="doc-uploaded-pdf-stage" aria-label={`PDF document ${doc.originalName}`}>
        <div className="doc-uploaded-pdf-badge">PDF</div>
        <div className="doc-uploaded-pdf-text">
          <strong>{doc.originalName}</strong>
          <span>Click Preview to open PDF viewer &amp; download</span>
        </div>
      </div>
    );
  }

  if (thumbUrl) {
    return (
      <div className="doc-uploaded-img-stage">
        <img
          src={thumbUrl}
          alt={doc?.originalName || 'Uploaded document preview'}
          className="doc-uploaded-img-full"
        />
      </div>
    );
  }

  return (
    <div className="doc-uploaded-loading-stage" aria-label="Loading preview">
      <span>Loading uploaded preview...</span>
    </div>
  );
}

export default function DocumentUploadCard({
  slot,
  doc,
  slotVerif,
  thumbUrl,
  loading,
  isUploadingThis,
  uploadProgress,
  deletingId,
  isUnderReview,
  formatUploadDate,
  onFileSelected,
  onPreview,
  onRequestDelete,
}) {
  const [isDragging, setIsDragging] = useState(false);
  const uploadInputRef = useRef(null);
  const replaceInputRef = useRef(null);

  const verifTime = slotVerif?.updatedAt || slotVerif?.consentedAt ? new Date(slotVerif.updatedAt || slotVerif.consentedAt).getTime() : 0;
  const docTime = doc?.createdAt ? new Date(doc.createdAt).getTime() : 0;
  const replacedAfterReview = Boolean(doc && verifTime > 0 && docTime > verifTime);

  const needsResubmit = !replacedAfterReview && ['RESUBMISSION_REQUIRED', 'REJECTED', 'EXPIRED'].includes(slotVerif?.status);
  const slotStatus = slotVerif?.status === 'VERIFIED' && !replacedAfterReview
    ? { text: '✓ Verified', cls: 'is-verified' }
    : needsResubmit
      ? { text: 'Resubmission Required', cls: 'is-danger' }
      : isUnderReview && doc && !replacedAfterReview
        ? { text: 'Submitted • Under Review', cls: 'is-review' }
        : { text: '✓ Uploaded', cls: 'is-uploaded' };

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

  return (
    <div className={`doc-upload-card ${needsResubmit ? 'is-resubmission' : ''}`}>
      <div className="doc-card-top-graphic-row">
        <SampleDocumentCard documentKind={slot.documentKind} />

        <div className="doc-card-meta-copy">
          <div className="doc-card-title-line">
            <strong>{slot.title}</strong>
            <span className="doc-mandatory-badge">Mandatory</span>
          </div>
          <small>{slot.description}</small>
        </div>
      </div>

      {needsResubmit && slotVerif?.reviewerNotes && (
        <div className="doc-resubmit-reason" role="alert">
          <strong>Correction required:</strong> {slotVerif.reviewerNotes}
        </div>
      )}

      {isUploadingThis && (
        <div className="doc-upload-progress-wrap" role="status" aria-label="Uploading document">
          <div className="doc-upload-progress-head">
            <span>Validating &amp; uploading {slot.shortLabel}...</span>
            <strong>{uploadProgress}%</strong>
          </div>
          <div className="doc-upload-progress-track">
            <div className="doc-upload-progress-fill" style={{ width: `${uploadProgress}%` }} />
          </div>
        </div>
      )}

      {doc ? (
        <div className="doc-file-preview-box">
          <UploadedPreviewSurface doc={doc} thumbUrl={thumbUrl} />

          <div className="doc-file-meta-bar">
            <div className="doc-file-info">
              <span className={`doc-file-status-pill ${slotStatus.cls}`}>
                {slotStatus.text}
              </span>
              <span className="doc-file-name" title={doc.originalName}>
                {doc.originalName}
              </span>
              <span className="doc-file-meta">
                {Math.max(1, Math.round((doc.sizeBytes || 0) / 1024))} KB • {formatUploadDate(doc.createdAt)}
              </span>
            </div>
          </div>

          <div className="doc-file-actions-bar">
            <button
              type="button"
              className="doc-action-chip"
              onClick={() => onPreview(doc)}
            >
              👁️ Preview
            </button>

            <button
              type="button"
              className="doc-action-chip"
              disabled={isUploadingThis}
              onClick={() => replaceInputRef.current?.click()}
            >
              🔄 {isUploadingThis ? 'Replacing...' : 'Replace'}
            </button>
            <input
              ref={replaceInputRef}
              type="file"
              accept=".pdf,.jpg,.jpeg,.png"
              disabled={isUploadingThis}
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onFileSelected(slot.documentKind, file, doc);
                e.target.value = '';
              }}
            />

            <button
              type="button"
              className="doc-action-chip danger"
              disabled={deletingId === doc.id || isUploadingThis}
              onClick={() => onRequestDelete(doc)}
            >
              🗑️ Delete
            </button>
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
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M16 16l-4-4-4 4" />
              <path d="M12 12v9" />
              <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
            </svg>
          </span>
          <strong className="doc-dropzone-main-label">
            {loading ? 'Checking vault...' : `Drag & drop your ${slot.shortLabel} here`}
          </strong>
          <small className="doc-dropzone-sub-label">
            or click to browse (PDF, JPG, JPEG, PNG – Max 5 MB)
          </small>
          <span className="doc-choose-file-btn">
            {isUploadingThis ? 'Uploading...' : '↑ Choose File'}
          </span>

          <input
            ref={uploadInputRef}
            type="file"
            accept=".pdf,.jpg,.jpeg,.png"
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
  );
}
