import React, { useState } from 'react';

export default function DocumentPreviewModal({
  previewDoc,
  previewBlobUrl,
  previewError,
  formatUploadDate,
  onClose,
}) {
  const [zoom, setZoom] = useState(1);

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
      <div className="profile-modal-dialog doc-preview-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="profile-modal-header">
          <div>
            <h3 className="profile-modal-title">{previewDoc.originalName}</h3>
            <p style={{ margin: '2px 0 0', fontSize: '11.5px', color: 'var(--ink-soft, #64748b)' }}>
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
                  onClick={() => setZoom(1)}
                  aria-label="Reset zoom"
                >
                  Reset
                </button>
              </>
            )}
            {isPdf && previewBlobUrl && !previewError && (
              <a
                href={previewBlobUrl}
                download={previewDoc.originalName || 'document.pdf'}
                className="doc-action-chip"
              >
                ⬇ Download PDF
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
          <p className="muted" style={{ fontSize: '13px', padding: '16px 0' }}>Loading document preview...</p>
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
              style={{ transform: `scale(${zoom})` }}
              className="doc-preview-img"
            />
          </div>
        )}
      </div>
    </div>
  );
}
