import React, { useState } from 'react';
import VerificationDetailsPanel from './VerificationDetailsPanel';

export default function DocumentPreviewModal({
  previewDoc,
  previewBlobUrl,
  previewError,
  previewSlot,
  previewSlotVerif,
  previewDlSummary,
  formatUploadDate,
  onClose,
}) {
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);

  if (!previewDoc) return null;

  const isPdf = previewDoc.mimeType === 'application/pdf';

  return (
    <div
      className="profile-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Document Preview"
      onClick={onClose}
    >
      <div
        className={`profile-modal-dialog doc-preview-dialog ${isFullscreen ? 'is-fullscreen' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="profile-modal-header doc-preview-modal-header">
          <div className="doc-preview-title-wrap">
            <h3 className="profile-modal-title">{previewDoc.originalName}</h3>
            <p className="doc-preview-submeta">
              {Math.max(1, Math.round((previewDoc.sizeBytes || 0) / 1024))} KB • Uploaded {formatUploadDate(previewDoc.createdAt)}
            </p>
          </div>
          <div className="doc-preview-toolbar">
            {!isPdf && previewBlobUrl && !previewError && (
              <>
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                  aria-label="Zoom out"
                >
                  −
                </button>
                <span className="doc-zoom-label">{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.25).toFixed(2))))}
                  aria-label="Zoom in"
                >
                  +
                </button>
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => setRotation((r) => (r + 90) % 360)}
                  aria-label="Rotate image"
                >
                  ↻ Rotate
                </button>
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => {
                    setZoom(1);
                    setRotation(0);
                  }}
                  aria-label="Reset zoom"
                >
                  Reset
                </button>
              </>
            )}
            <button
              type="button"
              className="doc-action-chip"
              onClick={() => setIsFullscreen((prev) => !prev)}
              aria-label={isFullscreen ? 'Exit full screen' : 'Full screen preview'}
            >
              {isFullscreen ? '🗗 Exit Full' : '⛶ Full Screen'}
            </button>
            {previewBlobUrl && !previewError && (
              <a
                href={previewBlobUrl}
                download={previewDoc.originalName || (isPdf ? 'document.pdf' : 'document-image')}
                className="doc-action-chip"
              >
                ⬇ {isPdf ? 'Download PDF' : 'Download'}
              </a>
            )}
            <button type="button" className="btn-modal-close-x" onClick={onClose} aria-label="Close Preview">
              ✕
            </button>
          </div>
        </div>

        {previewError ? (
          <div className="doc-error-alert" role="alert">{previewError}</div>
        ) : !previewBlobUrl ? (
          <p className="doc-preview-loading">Loading document preview...</p>
        ) : isPdf ? (
          <iframe
            title={previewDoc.originalName}
            src={previewBlobUrl}
            className="doc-preview-iframe"
          />
        ) : (
          <div className="doc-preview-img-stage">
            <img
              src={previewBlobUrl}
              alt={previewDoc.originalName}
              style={{ transform: `scale(${zoom}) rotate(${rotation}deg)` }}
              className="doc-preview-img"
            />
          </div>
        )}

        <div className="doc-preview-details-wrap">
          <VerificationDetailsPanel
            items={[
              {
                slot: previewSlot || { title: previewDoc.documentKind, documentKind: previewDoc.documentKind, verifKind: previewDoc.documentKind?.includes('LICENCE') ? 'DRIVING_LICENCE' : 'IDENTITY' },
                doc: previewDoc,
                slotVerif: previewSlotVerif || null,
                dlSummary: previewDlSummary || null,
              },
            ]}
            formatUploadDate={formatUploadDate}
            defaultExpanded={false}
            title="Verification Details"
          />
        </div>
      </div>
    </div>
  );
}
