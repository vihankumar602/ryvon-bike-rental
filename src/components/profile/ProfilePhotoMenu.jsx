import React, { useState, useRef, useEffect } from 'react';

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_AVATAR_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_RYVON_AVATAR = '/assets/images/rider-profile-avatar-hd.jpg';

function compressImageToDataUrl(objectUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const size = 220;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minDim = Math.min(img.width, img.height);
        const sx = Math.max(0, (img.width - minDim) / 2);
        const sy = Math.max(0, (img.height - minDim) / 2);
        ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Could not decode selected image file.'));
    img.src = objectUrl;
  });
}

export default function ProfilePhotoMenu({
  currentAvatar,
  displayName,
  onSaveAvatar,
  onToast,
}) {
  const isUsingDefault = !currentAvatar;
  const avatarSrc = currentAvatar || DEFAULT_RYVON_AVATAR;

  const [menuOpen, setMenuOpen] = useState(false);
  const [modalMode, setModalMode] = useState(null); // null | 'preview' | 'confirm-remove'
  const [previewUrl, setPreviewUrl] = useState('');
  const [selectedFileMeta, setSelectedFileMeta] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [saving, setSaving] = useState(false);

  const containerRef = useRef(null);
  const fileInputRef = useRef(null);

  // Revoke temporary object URL on replace or unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  // Close popover menu on outside click or Escape key
  useEffect(() => {
    if (!menuOpen && !modalMode) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        if (modalMode && !saving) handleCancelModal();
      }
    };
    const handleClickOutside = (e) => {
      if (menuOpen && containerRef.current && !containerRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [menuOpen, modalMode, saving]);

  const clearPreview = () => {
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setSelectedFileMeta(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleCancelModal = () => {
    if (saving) return;
    setModalMode(null);
    setErrorMsg('');
    clearPreview();
  };

  const handleOpenUploadPicker = () => {
    setErrorMsg('');
    setMenuOpen(false);
    if (fileInputRef.current) fileInputRef.current.click();
  };

  const handleFileSelected = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const extOk = /\.(jpe?g|png|webp)$/i.test(file.name || '');
    if (!ALLOWED_TYPES.has(file.type) || !extOk) {
      clearPreview();
      setErrorMsg('Invalid format. Only JPG, JPEG, PNG, or WEBP images are allowed.');
      setModalMode('preview');
      return;
    }

    if (file.size > MAX_AVATAR_BYTES) {
      clearPreview();
      setErrorMsg('Image exceeds the maximum 5 MB file size limit.');
      setModalMode('preview');
      return;
    }

    const nextObjectUrl = URL.createObjectURL(file);
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return nextObjectUrl;
    });
    setSelectedFileMeta({
      name: file.name,
      sizeLabel: `${Math.max(1, Math.round(file.size / 1024))} KB`,
    });
    setErrorMsg('');
    setModalMode('preview');
  };

  const handleConfirmUpload = async () => {
    if (!previewUrl || saving) return;
    setSaving(true);
    setErrorMsg('');
    try {
      const compressedDataUrl = await compressImageToDataUrl(previewUrl);
      await onSaveAvatar(compressedDataUrl);
      localStorage.removeItem('ryvon-rider-avatar');
      setModalMode(null);
      clearPreview();
      if (onToast) onToast('Profile photo updated.');
    } catch (err) {
      setErrorMsg(err?.message || 'Unable to save profile photo. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleUseDefaultAvatar = async () => {
    setMenuOpen(false);
    if (isUsingDefault) {
      if (onToast) onToast('Default RYVON avatar is already active.');
      return;
    }
    setSaving(true);
    try {
      await onSaveAvatar(null);
      localStorage.removeItem('ryvon-rider-avatar');
      if (onToast) onToast('Default RYVON rider avatar applied.');
    } catch (err) {
      if (onToast) onToast(`⚠️ ${err?.message || 'Could not switch to default avatar.'}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRequestRemovePhoto = () => {
    if (isUsingDefault) return;
    setMenuOpen(false);
    setErrorMsg('');
    setModalMode('confirm-remove');
  };

  const handleConfirmRemove = async () => {
    if (saving) return;
    setSaving(true);
    setErrorMsg('');
    try {
      await onSaveAvatar(null);
      localStorage.removeItem('ryvon-rider-avatar');
      setModalMode(null);
      if (onToast) onToast('Profile photo removed. Default RYVON avatar restored.');
    } catch (err) {
      setErrorMsg(err?.message || 'Could not remove profile photo. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rider-avatar-circle-wrap" ref={containerRef}>
      <img
        src={avatarSrc}
        alt={displayName}
        className="rider-avatar-img"
        onError={(e) => {
          e.currentTarget.onerror = null;
          e.currentTarget.src = '/assets/images/rider-profile-avatar.jpg';
        }}
      />

      <button
        type="button"
        className="rider-avatar-camera-btn"
        onClick={() => setMenuOpen((prev) => !prev)}
        title="Manage profile photo"
        aria-label="Manage profile photo"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={saving}
      >
        📷
      </button>

      <input
        type="file"
        ref={fileInputRef}
        style={{ display: 'none' }}
        accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
        onChange={handleFileSelected}
        aria-hidden="true"
      />

      {/* Dropdown Menu */}
      {menuOpen && (
        <div className="avatar-menu-popover" role="menu" aria-label="Profile photo options">
          <button
            type="button"
            role="menuitem"
            className="avatar-menu-item"
            onClick={handleOpenUploadPicker}
          >
            <span className="avatar-menu-ico" aria-hidden="true">📷</span>
            <span>Upload Photo</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="avatar-menu-item"
            onClick={handleUseDefaultAvatar}
          >
            <span className="avatar-menu-ico" aria-hidden="true">🏍️</span>
            <span>Use Default Avatar</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="avatar-menu-item is-danger"
            disabled={isUsingDefault}
            onClick={handleRequestRemovePhoto}
            title={isUsingDefault ? 'Already using the default RYVON avatar' : 'Remove uploaded photo'}
          >
            <span className="avatar-menu-ico" aria-hidden="true">🗑️</span>
            <span>Remove Photo</span>
          </button>
        </div>
      )}

      {/* Preview / Validation Modal */}
      {modalMode === 'preview' && (
        <div
          className="profile-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Preview Profile Photo"
          onClick={handleCancelModal}
        >
          <div className="profile-modal-dialog avatar-photo-modal" onClick={(e) => e.stopPropagation()}>
            <div className="profile-modal-header">
              <h3 className="profile-modal-title">Upload Profile Photo</h3>
              <button
                type="button"
                className="btn-modal-close-x"
                onClick={handleCancelModal}
                aria-label="Close"
                disabled={saving}
              >
                ✕
              </button>
            </div>

            {errorMsg && (
              <div role="alert" className="avatar-modal-error">
                {errorMsg}
              </div>
            )}

            <div className="avatar-preview-stage">
              <div className="avatar-preview-ring">
                <img
                  src={previewUrl || avatarSrc}
                  alt="Selected profile preview"
                  className="avatar-preview-img"
                />
              </div>
              {selectedFileMeta ? (
                <p className="avatar-preview-meta">
                  <strong>{selectedFileMeta.name}</strong> ({selectedFileMeta.sizeLabel})
                </p>
              ) : (
                <p className="avatar-preview-meta">
                  Supported formats: JPG, JPEG, PNG, WEBP (Max 5 MB)
                </p>
              )}
            </div>

            <div className="profile-modal-actions-row">
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={handleCancelModal}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={handleOpenUploadPicker}
                disabled={saving}
              >
                Choose Another
              </button>
              <button
                type="button"
                className="btn-modal-save"
                onClick={handleConfirmUpload}
                disabled={!previewUrl || saving}
              >
                {saving ? 'Saving...' : 'Confirm & Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Remove Modal */}
      {modalMode === 'confirm-remove' && (
        <div
          className="profile-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Remove Profile Photo"
          onClick={handleCancelModal}
        >
          <div className="profile-modal-dialog avatar-photo-modal" onClick={(e) => e.stopPropagation()}>
            <div className="profile-modal-header">
              <h3 className="profile-modal-title">Remove Profile Photo</h3>
              <button
                type="button"
                className="btn-modal-close-x"
                onClick={handleCancelModal}
                aria-label="Close"
                disabled={saving}
              >
                ✕
              </button>
            </div>

            {errorMsg && (
              <div role="alert" className="avatar-modal-error">
                {errorMsg}
              </div>
            )}

            <p style={{ margin: '0 0 18px', fontSize: '13.5px', color: 'var(--ink-soft, #64748b)', lineHeight: 1.5 }}>
              Are you sure you want to remove your uploaded profile photo? Your account will restore the default RYVON rider avatar.
            </p>

            <div className="profile-modal-actions-row">
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={handleCancelModal}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-modal-save"
                onClick={handleConfirmRemove}
                disabled={saving}
              >
                {saving ? 'Removing...' : 'Confirm Remove'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
