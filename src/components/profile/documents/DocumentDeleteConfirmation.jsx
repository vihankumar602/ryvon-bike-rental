import React from 'react';

export default function DocumentDeleteConfirmation({
  confirmDeleteDoc,
  deletingId,
  onCancel,
  onConfirm,
}) {
  if (!confirmDeleteDoc) return null;

  return (
    <div
      className="profile-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm Document Deletion"
      onClick={() => !deletingId && onCancel()}
    >
      <div className="profile-modal-dialog" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
        <div className="profile-modal-header">
          <h3 className="profile-modal-title">Delete Document?</h3>
          <button
            type="button"
            className="btn-modal-close-x"
            onClick={() => !deletingId && onCancel()}
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <p style={{ margin: '0 0 18px', fontSize: '13px', color: 'var(--ink-soft, #64748b)', lineHeight: 1.5 }}>
          Are you sure you want to delete <strong>{confirmDeleteDoc.originalName}</strong>? This removes the file from your verification vault and updates your progress immediately.
        </p>
        <div className="profile-modal-actions-row">
          <button type="button" className="btn-modal-cancel" disabled={Boolean(deletingId)} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn-modal-save" disabled={Boolean(deletingId)} onClick={onConfirm}>
            {deletingId ? 'Deleting...' : 'Confirm Delete'}
          </button>
        </div>
      </div>
    </div>
  );
}
