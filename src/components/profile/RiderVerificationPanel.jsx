import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import api, { API_BASE_URL } from '../../utils/api';
import { prepareUploadPayloadFromFile } from '../../utils/imageUploadPrep';
import { useToast } from '../../context/ToastContext';
import IdentityTypeSelector from './documents/IdentityTypeSelector';
import DocumentUploadCard from './documents/DocumentUploadCard';
import DocumentPreviewModal from './documents/DocumentPreviewModal';
import DocumentDeleteConfirmation from './documents/DocumentDeleteConfirmation';
import QrScannerModal from './documents/QrScannerModal';
import VerificationProgress from './documents/VerificationProgress';
import DocumentSecurityCard from './documents/DocumentSecurityCard';
import NeedHelpCard from './documents/NeedHelpCard';
import DigiLockerVerificationCard from './documents/DigiLockerVerificationCard';
import VerificationDetailsPanel from './documents/VerificationDetailsPanel';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXT_RE = /\.(pdf|jpe?g|png|webp)$/i;

const STATUS_META = {
  VERIFIED: { label: 'Verified', badgeCls: 'is-green' },
  AUTHENTICATED: { label: 'Authenticated', badgeCls: 'is-green' },
  DOCUMENT_RECOGNIZED: { label: 'Document Recognized', badgeCls: 'is-amber' },
  QR_DETECTED: { label: 'QR Detected — Auth Pending', badgeCls: 'is-amber' },
  PENDING_VERIFICATION: { label: 'Pending Verification', badgeCls: 'is-amber' },
  AUTHENTICITY_PENDING: { label: 'Authenticity Pending', badgeCls: 'is-amber' },
  UPLOADED: { label: 'Uploaded', badgeCls: 'is-amber' },
  DOCUMENT_UPLOADED: { label: 'Uploaded', badgeCls: 'is-amber' },
  PROCESSING: { label: 'Processing', badgeCls: 'is-processing' },
  PENDING_OFFICIAL_VERIFICATION: { label: 'Official Verification Pending', badgeCls: 'is-amber' },
  PENDING_ISSUER_VERIFICATION: { label: 'Pending Issuer Verification', badgeCls: 'is-amber' },
  PENDING_MANUAL_REVIEW: { label: 'Manual Review Required', badgeCls: 'is-amber' },
  MANUAL_REVIEW_REQUIRED: { label: 'Manual Review Required', badgeCls: 'is-amber' },
  PENDING_CONFIGURATION: { label: 'Official Auth Pending', badgeCls: 'is-amber' },
  TEMPORARILY_UNAVAILABLE: { label: 'Verification Unavailable', badgeCls: 'is-amber' },
  VERIFICATION_UNAVAILABLE: { label: 'Verification Unavailable', badgeCls: 'is-amber' },
  NEEDS_MANUAL_REVIEW: { label: 'Manual Review Required', badgeCls: 'is-amber' },
  PENDING_PROVIDER: { label: 'Pending Issuer Verification', badgeCls: 'is-amber' },
  PROVIDER_UNAVAILABLE: { label: 'Verification Unavailable', badgeCls: 'is-amber' },
  DOCUMENT_TYPE_MISMATCH: { label: 'Invalid Document Type', badgeCls: 'is-red' },
  INVALID_DOCUMENT_TYPE: { label: 'Invalid Document Type', badgeCls: 'is-red' },
  INVALID_DOCUMENT: { label: 'Invalid Document', badgeCls: 'is-red' },
  NEEDS_REVIEW: { label: 'Needs Review', badgeCls: 'is-amber' },
  DOCUMENT_REJECTED: { label: 'Rejected', badgeCls: 'is-red' },
  RESUBMISSION_REQUIRED: { label: 'Rejected', badgeCls: 'is-red' },
  REJECTED: { label: 'Rejected', badgeCls: 'is-red' },
  EXPIRED: { label: 'Expired', badgeCls: 'is-red' },
  CONSENT_REQUIRED: { label: 'Consent Required', badgeCls: 'is-amber' },
  NOT_UPLOADED: { label: 'Not Started', badgeCls: 'is-slate' },
  NOT_STARTED: { label: 'Not Started', badgeCls: 'is-slate' },
};

function inferMimeFromName(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return '';
}

export async function resolveAndValidateDocumentFile(file) {
  if (!file || file.size === 0) {
    return { error: 'Invalid or corrupted document (empty file).', resolvedMime: '' };
  }
  if (!ALLOWED_EXT_RE.test(file.name || '')) {
    return { error: 'Unsupported file format. Only PDF, JPG, JPEG, PNG, or WEBP files are allowed.', resolvedMime: '' };
  }
  const rawType = file.type === 'application/x-pdf' ? 'application/pdf' : file.type;
  const resolvedMime = rawType || inferMimeFromName(file.name);
  if (!ALLOWED_MIME.has(resolvedMime)) {
    return { error: 'Unsupported file format. Only PDF, JPG, JPEG, PNG, or WEBP files are allowed.', resolvedMime: '' };
  }
  const maxRawLimit = resolvedMime === 'application/pdf' ? MAX_FILE_BYTES : 20 * 1024 * 1024;
  if (file.size > maxRawLimit) {
    return {
      error: resolvedMime === 'application/pdf'
        ? 'PDF exceeds 5 MB maximum size limit.'
        : 'Image exceeds 20 MB maximum size limit.',
      resolvedMime: '',
    };
  }
  try {
    const headerBuf = await file.slice(0, 12).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const isWebp =
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if ((resolvedMime === 'application/pdf' && !isPdf) ||
        (resolvedMime === 'image/jpeg' && !isJpeg) ||
        (resolvedMime === 'image/png' && !isPng) ||
        (resolvedMime === 'image/webp' && !isWebp)) {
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

function slotDisplayNameForError(documentKind) {
  if (documentKind === 'AADHAAR_CARD') return 'Aadhaar Card';
  if (documentKind === 'PASSPORT') return 'Passport';
  if (documentKind === 'DRIVING_LICENCE_FRONT' || documentKind === 'DRIVING_LICENCE_BACK' || documentKind === 'FOREIGN_DRIVING_LICENCE') {
    return 'Driving Licence';
  }
  return 'government document';
}

export function formatVerificationError(err, actionContext = 'upload', documentKind = '') {
  const code = err?.code || '';
  const status = err?.status || 0;

  if (err?.isTimeout || code === 'REQUEST_TIMEOUT') {
    return {
      message: 'Document verification took longer than expected and timed out. Official checks may still be in progress — please click Retry / Re-verify.',
      stage: 'Verification timed out — please retry',
    };
  }
  if (err?.isNetworkError) {
    return {
      message: 'Unable to reach RYVON verification service — the API server may be starting up or temporarily unreachable. Ensure both frontend and backend servers are running, then retry.',
      stage: 'Backend server unreachable — please retry',
    };
  }
  if (status === 401 || status === 403 || ['UNAUTHORIZED', 'FORBIDDEN', 'SESSION_EXPIRED'].includes(code)) {
    return {
      message: 'Your session has expired. Please log in again.',
      stage: 'Session expired',
    };
  }
  if (status === 413 || ['FILE_TOO_LARGE', 'PAYLOAD_TOO_LARGE'].includes(code)) {
    return {
      message: err?.message || 'Unsupported file. Document exceeds the 5 MB limit.',
      stage: 'File too large',
    };
  }
  if (['STORAGE_UNAVAILABLE', 'STORAGE_NOT_CONFIGURED'].includes(code)) {
    return {
      message: 'Unable to store your document. Please try again.',
      stage: 'Storage error',
    };
  }
  if (['PENDING_CONFIGURATION', 'DIGILOCKER_NOT_CONFIGURED', 'AADHAAR_PROVIDER_NOT_CONFIGURED', 'INVALID_PROVIDER_CREDENTIALS'].includes(code)) {
    return {
      message: 'This verification method is not yet configured for production.',
      stage: 'Pending configuration',
    };
  }
  if (
    status === 503 &&
    ['OCR_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE'].includes(code)
  ) {
    return {
      message: 'Document recognized. Official authentication is temporarily unavailable. Please try again later.',
      stage: 'Official authentication temporarily unavailable',
    };
  }
  if (
    status >= 500 ||
    ['DATABASE_UNAVAILABLE', 'DATABASE_SCHEMA_OUT_OF_SYNC', 'INTERNAL_ERROR'].includes(code)
  ) {
    return {
      message: actionContext === 'load'
        ? 'Unable to load verification records due to a server error. Please click Retry.'
        : 'Server encountered an unexpected error while processing your upload. Please try again.',
      stage: '',
    };
  }
  if (code === 'DOCUMENT_BLURRY' || code === 'UNREADABLE_OR_BLANK_DOCUMENT' || code === 'BLANK_OR_UNREADABLE_DOCUMENT') {
    return {
      message: err?.message || 'Document could not be read. Please upload a clearer image.',
      stage: 'Unable to Read Document: Please upload a clearer image.',
    };
  }
  if (code === 'AMBIGUOUS_DOCUMENT_NEEDS_REVIEW') {
    return {
      message: err?.message || 'Document signals are ambiguous and require manual review.',
      stage: 'Additional Verification Required',
    };
  }
  if (['INVALID_PDF_SIGNATURE', 'INVALID_SIGNATURE', 'UNTRUSTED_PDF_SIGNER', 'SIGNER_CERTIFICATE_EXPIRED', 'REPLAYED_QR_CREDENTIAL'].includes(code)) {
    return {
      message: err?.message || 'Digital signature authentication failed.',
      stage: 'Digital signature authentication failed.',
    };
  }
  if (['INVALID_AADHAAR_CHECKSUM', 'INVALID_MRZ_CHECKSUM', 'INVALID_PASSPORT_FORMAT', 'INVALID_DL_FORMAT'].includes(code)) {
    return {
      message: err?.message || 'Invalid Document: Document authenticity verification failed.',
      stage: 'Invalid format / checksum',
    };
  }
  if (code === 'UNSUPPORTED_DOCUMENT' || code === 'UNSUPPORTED_PASSPORT_COUNTRY') {
    return {
      message: err?.message || 'This document format or issuing country is not currently supported.',
      stage: 'Unsupported document',
    };
  }
  if (
    status === 415 ||
    [
      'UNSUPPORTED_EXTENSION',
      'INVALID_FILE_SIGNATURE',
      'CORRUPTED_DOCUMENT',
      'EMPTY_DOCUMENT',
      'MALICIOUS_DOCUMENT',
      'ENCRYPTED_DOCUMENT_UNSUPPORTED',
      'IMAGE_RESOLUTION_TOO_LOW',
    ].includes(code)
  ) {
    return {
      message: err?.message || 'Invalid Document: Document authenticity verification failed.',
      stage: 'Invalid Document — Please upload the correct document.',
    };
  }
  if (['INVALID_DOCUMENT_TYPE', 'DOCUMENT_TYPE_MISMATCH', 'CODE_OR_APP_SCREENSHOT', 'SCREENSHOT_REJECTED', 'UNRECOGNIZED_DOCUMENT'].includes(code)) {
    const slotTitle = slotDisplayNameForError(documentKind);
    const baseHeader = `Invalid Document Type — Please upload a valid ${slotTitle}.`;
    const backendDetail = err?.message ? ` (${err.message})` : '';
    return {
      message: documentKind ? `${baseHeader}${backendDetail}` : (err?.message || baseHeader),
      stage: baseHeader,
    };
  }
  return {
    message: err?.message || 'Unable to process verification request.',
    stage: actionContext === 'verify' ? 'Your document could not be authenticated. Please upload a valid document.' : '',
  };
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
  const [verificationMethod, setVerificationMethod] = useState('MANUAL'); // DIGILOCKER | MANUAL
  const [identityType, setIdentityType] = useState('INDIAN'); // INDIAN | FOREIGN
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [verifications, setVerifications] = useState([]);
  const [documents, setDocuments] = useState([]);
  const [verificationSummary, setVerificationSummary] = useState(null);
  const [activeSubmission, setActiveSubmission] = useState(null);
  const [capabilities, setCapabilities] = useState(null);
  const [dlSummary, setDlSummary] = useState(null);
  const [dlMethod, setDlMethod] = useState('PHOTO_PDF');
  const [dlNumberVerifying, setDlNumberVerifying] = useState(false);
  const [qrScannerMode, setQrScannerMode] = useState('camera');
  const [thumbUrls, setThumbUrls] = useState({});
  const [thumbFailedIds, setThumbFailedIds] = useState({});

  const [uploadingKind, setUploadingKind] = useState('');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [uploadSuccess, setUploadSuccess] = useState('');
  const [slotErrors, setSlotErrors] = useState({});
  const [slotSuccesses, setSlotSuccesses] = useState({});
  const [slotStages, setSlotStages] = useState({});
  const [deletingId, setDeletingId] = useState('');
  const [inspectingId, setInspectingId] = useState('');
  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState(null);
  const [confirmReviewOpen, setConfirmReviewOpen] = useState(false);
  const [qrScannerSlot, setQrScannerSlot] = useState(null);

  const setSlotFeedback = useCallback((kind, { error = undefined, success = undefined, stage = undefined } = {}) => {
    if (!kind) return;
    if (error !== undefined) setSlotErrors((p) => ({ ...p, [kind]: error }));
    if (success !== undefined) setSlotSuccesses((p) => ({ ...p, [kind]: success }));
    if (stage !== undefined) setSlotStages((p) => ({ ...p, [kind]: stage }));
  }, []);

  // Preview Modal state
  const [previewDoc, setPreviewDoc] = useState(null);
  const [previewError, setPreviewError] = useState('');
  const [previewBlobUrl, setPreviewBlobUrl] = useState('');

  // Inline submission & real KYC verification state
  const [consentGiven, setConsentGiven] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submissionReceipt, setSubmissionReceipt] = useState(null);
  const [stageMessage, setStageMessage] = useState('');
  const [dlNumberInput, setDlNumberInput] = useState('');
  const [dobInput, setDobInput] = useState('');
  const [passportNumberInput, setPassportNumberInput] = useState('');
  const [passportCountryInput, setPassportCountryInput] = useState('US');
  const [passportExpiryInput, setPassportExpiryInput] = useState('');
  const [showAadhaarOffline, setShowAadhaarOffline] = useState(false);
  const [aadhaarMethod, setAadhaarMethod] = useState('OFFLINE_XML_ZIP');
  const [aadhaarPayload, setAadhaarPayload] = useState('');
  const [aadhaarZipBase64, setAadhaarZipBase64] = useState('');
  const [aadhaarZipName, setAadhaarZipName] = useState('');
  const [aadhaarShareCode, setAadhaarShareCode] = useState('');
  const [digilockerLoading, setDigilockerLoading] = useState(false);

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
      setVerificationSummary(data?.verificationSummary || null);
      setActiveSubmission(data?.submission || null);
      setCapabilities(data?.capabilities || null);
      setDlSummary(data?.drivingLicenceSummary || null);
      if (onUpdatedRef.current) onUpdatedRef.current(vList, dList);
    } catch (err) {
      const formatted = formatVerificationError(err, 'load');
      setLoadError(formatted.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    try {
      const qs = new URLSearchParams(window.location.search);
      const dlStatus = qs.get('digilocker');
      if (dlStatus === 'connected') {
        setVerificationMethod('DIGILOCKER');
        setUploadSuccess('DigiLocker connected. You can now authenticate your issued documents directly.');
        toast('DigiLocker connected successfully.');
      } else if (dlStatus === 'error') {
        setVerificationMethod('DIGILOCKER');
        setUploadError(`DigiLocker authorization failed: ${qs.get('reason') || 'access denied'}.`);
      }
    } catch {
      // ignore query parsing errors
    }
  }, [loadData, toast]);

  // Fetch authenticated image thumbnails securely and revoke old blob URLs cleanly
  useEffect(() => {
    let cancelled = false;
    const imageDocs = documents.filter((d) => d.mimeType === 'image/jpeg' || d.mimeType === 'image/png' || d.mimeType === 'image/webp');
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
      const nextFailed = {};
      for (const d of imageDocs) {
        let fetched = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            fetched = await fetchAuthorizedDocResource(d.id);
            break;
          } catch {
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 350));
            }
          }
        }
        if (cancelled) {
          if (fetched?.type === 'blobUrl') URL.revokeObjectURL(fetched.url);
          return;
        }
        if (fetched?.url) {
          nextMap[d.id] = fetched.url;
        } else {
          nextFailed[d.id] = true;
        }
      }
      if (!cancelled) {
        setThumbFailedIds(nextFailed);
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

  const reloadDocumentThumbnail = useCallback(async (docId) => {
    if (!docId) return;
    setThumbFailedIds((prev) => {
      const copy = { ...prev };
      delete copy[docId];
      return copy;
    });
    try {
      const res = await fetchAuthorizedDocResource(docId);
      setThumbUrls((prev) => {
        const old = prev[docId];
        if (old && old.startsWith('blob:')) URL.revokeObjectURL(old);
        const next = { ...prev, [docId]: res.url };
        thumbUrlsRef.current = next;
        return next;
      });
    } catch {
      setThumbFailedIds((prev) => ({ ...prev, [docId]: true }));
    }
  }, []);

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
          title: 'Passport',
          shortLabel: 'Passport',
          description: 'Valid international Passport (ICAO MRZ / e-Passport).',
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

  const isDocSlotInvalid = (d) =>
    Boolean(
      d &&
        (d.verificationStatus === 'REJECTED' ||
          d.verificationStatus === 'DOCUMENT_REJECTED' ||
          d.verificationStatus === 'DOCUMENT_TYPE_MISMATCH' ||
          d.verificationStatus === 'INVALID_DOCUMENT_TYPE' ||
          d.verificationStatus === 'NEEDS_REVIEW' ||
          d.verificationStatus === 'EXPIRED' ||
          d.documentStatus === 'INVALID_DOCUMENT_TYPE' ||
          d.documentStatus === 'NEEDS_REVIEW' ||
          (d.expectedDocumentType && d.detectedDocumentType && d.expectedDocumentType !== d.detectedDocumentType) ||
          d.extractedIdentityMasked?.rejected ||
          (d.extractedIdentityMasked && (d.extractedIdentityMasked.inspectorVersion || 0) < 3) ||
          !d.extractedIdentityMasked)
    );

  const rawDlVerif = verifications.find((v) => v.kind === 'DRIVING_LICENCE');
  const rawIdVerif = verifications.find((v) => v.kind === 'IDENTITY');
  // Strictly isolate verification status by selected identityType (never show Foreigner IDP rejection under Indian Resident)
  const dlVerif = rawDlVerif && (!rawDlVerif.riderResidency || rawDlVerif.riderResidency === identityType) ? rawDlVerif : null;
  const idVerif = rawIdVerif && (!rawIdVerif.riderResidency || rawIdVerif.riderResidency === identityType) ? rawIdVerif : null;

  const isSlotVerifiedThroughEitherMethod = (slotObj) => {
    const slotDoc = docByKind[slotObj.documentKind];
    const slotV = slotObj.verifKind === 'IDENTITY' ? idVerif : dlVerif;
    if (!slotV || slotV.status !== 'VERIFIED') return false;
    if (!slotDoc) return true;
    const vTime = slotV.updatedAt || slotV.consentedAt ? new Date(slotV.updatedAt || slotV.consentedAt).getTime() : 0;
    const dTime = slotDoc.createdAt ? new Date(slotDoc.createdAt).getTime() : 0;
    return vTime >= dTime;
  };

  const validUploadedCount = useMemo(
    () =>
      requiredSlots.filter((s) => {
        const slotDoc = docByKind[s.documentKind];
        const slotV = s.verifKind === 'IDENTITY' ? idVerif : dlVerif;
        return (slotDoc && !isDocSlotInvalid(slotDoc)) || slotV?.status === 'VERIFIED';
      }).length,
    [requiredSlots, docByKind, idVerif, dlVerif]
  );

  const hasInvalidSlotDoc = useMemo(
    () =>
      requiredSlots.some((s) => {
        const slotDoc = docByKind[s.documentKind];
        if (!isDocSlotInvalid(slotDoc)) return false;
        // If user later completed official verification via DigiLocker or API, do not hold an older stale upload against them
        return !isSlotVerifiedThroughEitherMethod(s);
      }),
    [requiredSlots, docByKind, dlVerif, idVerif]
  );

  const uploadedRequiredCount = validUploadedCount;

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
  const currentResidencySummary = verificationSummary?.[identityType] || null;
  const dlDoc = docByKind[identityType === 'FOREIGN' ? 'FOREIGN_DRIVING_LICENCE' : 'DRIVING_LICENCE_FRONT'] || null;
  const idDoc = docByKind[identityType === 'FOREIGN' ? 'PASSPORT' : 'AADHAAR_CARD'] || null;

  const isSlotDocVerified = (docItem, slotVerif) => {
    if (docItem) {
      if (isDocSlotInvalid(docItem)) return false;
      if (docItem.uiStatus === 'VERIFIED' || docItem.verificationStatus === 'VERIFIED') return true;
      const vTime = slotVerif?.updatedAt || slotVerif?.consentedAt ? new Date(slotVerif.updatedAt || slotVerif.consentedAt).getTime() : 0;
      const dTime = docItem.createdAt ? new Date(docItem.createdAt).getTime() : 0;
      return Boolean(slotVerif?.status === 'VERIFIED' && vTime >= dTime);
    }
    return Boolean(slotVerif?.status === 'VERIFIED');
  };

  const dlSlotVerified = currentResidencySummary
    ? currentResidencySummary.drivingLicence?.status === 'VERIFIED'
    : isSlotDocVerified(dlDoc, dlVerif);
  const idSlotVerified = currentResidencySummary
    ? currentResidencySummary.identity?.status === 'VERIFIED'
    : isSlotDocVerified(idDoc, idVerif);

  const verifiedSlotCount = (dlSlotVerified && !hasInvalidSlotDoc ? 1 : 0) + (idSlotVerified && !hasInvalidSlotDoc ? 1 : 0);
  const isVerified = !hasInvalidSlotDoc && dlSlotVerified && idSlotVerified;
  const isSubmittedForReview = Boolean(
    submissionReceipt ||
      (activeSubmission &&
        activeSubmission.status === 'SUBMITTED_FOR_REVIEW' &&
        (!activeSubmission.riderResidency || activeSubmission.riderResidency === identityType))
  );
  const summaryProgressText =
    verifiedSlotCount === 2
      ? '2/2 — All documents verified'
      : verifiedSlotCount === 1
        ? '1/2 — One document verified'
        : '0/2 — No documents verified';
  const canSubmitForReview = Boolean(
    verifiedSlotCount === 2 &&
      !hasInvalidSlotDoc &&
      consentGiven &&
      !isSubmittedForReview &&
      !submitting &&
      !uploadingKind
  );

  const getSlotReadableStatus = (slotObj, slotDoc, slotVerif) => {
    const raw = currentResidencySummary
      ? (slotObj.verifKind === 'DRIVING_LICENCE' ? currentResidencySummary.drivingLicence?.status : currentResidencySummary.identity?.status)
      : null;
    const effective = raw || (slotDoc
      ? (isDocSlotInvalid(slotDoc)
          ? (slotDoc.verificationStatus === 'EXPIRED' ? 'EXPIRED' : 'INVALID_DOCUMENT')
          : isSlotDocVerified(slotDoc, slotVerif)
            ? 'VERIFIED'
            : 'DOCUMENT_RECOGNIZED')
      : (slotVerif?.status === 'VERIFIED' ? 'VERIFIED' : 'NOT_UPLOADED'));
    if (effective === 'VERIFIED') return { text: '✓ Verified', cls: 'is-green' };
    if (effective === 'EXPIRED') return { text: 'Expired', cls: 'is-red' };
    if (effective === 'MANUAL_REVIEW_REQUIRED') return { text: 'Manual Review Required', cls: 'is-review' };
    if (effective === 'REJECTED' || effective === 'INVALID_DOCUMENT') return { text: 'Rejected', cls: 'is-red' };
    if (effective === 'VERIFICATION_FAILED') return { text: 'Verification Failed', cls: 'is-red' };
    if (effective === 'PROCESSING' || effective === 'UPLOADED') return { text: 'Processing', cls: 'is-processing' };
    if (effective === 'PENDING_OFFICIAL_VERIFICATION' || effective === 'DOCUMENT_RECOGNIZED' || effective === 'UNVERIFIED') {
      return { text: 'Official Verification Pending', cls: 'is-amber' };
    }
    return { text: 'Not Uploaded', cls: 'is-slate' };
  };

  const primaryStatus = useMemo(() => {
    if (hasInvalidSlotDoc) return 'DOCUMENT_TYPE_MISMATCH';
    if (isSubmittedForReview) return 'SUBMITTED_FOR_REVIEW';
    if (isVerified) return 'VERIFIED';
    const docForKind = (verif) => {
      if (!verif) return null;
      return requiredSlots.find((s) => (s.verifKind === 'DRIVING_LICENCE' ? verif.kind === 'DRIVING_LICENCE' : verif.kind === 'IDENTITY'));
    };
    const effectiveVerifStatus = (verif) => {
      if (!verif) return null;
      const matchingSlot = docForKind(verif);
      const slotDoc = matchingSlot ? docByKind[matchingSlot.documentKind] : null;
      const vTime = verif.updatedAt || verif.consentedAt ? new Date(verif.updatedAt || verif.consentedAt).getTime() : 0;
      const dTime = slotDoc?.createdAt ? new Date(slotDoc.createdAt).getTime() : 0;
      if (slotDoc && vTime > 0 && dTime > vTime && ['REJECTED', 'DOCUMENT_REJECTED', 'RESUBMISSION_REQUIRED', 'EXPIRED'].includes(verif.status)) {
        return slotDoc.extractedIdentityMasked?.workflowState || 'DOCUMENT_RECOGNIZED';
      }
      return verif.status;
    };
    const statuses = [effectiveVerifStatus(dlVerif), effectiveVerifStatus(idVerif)].filter(Boolean);
    const expired = statuses.find((s) => s === 'EXPIRED');
    if (expired) return expired;
    const rejected = statuses.find((s) => ['REJECTED', 'DOCUMENT_REJECTED', 'RESUBMISSION_REQUIRED'].includes(s));
    if (rejected) return rejected;
    const providerPending = statuses.find((s) => ['PENDING_CONFIGURATION', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE'].includes(s));
    if (providerPending) return providerPending;
    const reviewPending = statuses.find((s) => ['PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW', 'PENDING_ISSUER_VERIFICATION', 'PENDING_PROVIDER', 'AUTHENTICITY_PENDING', 'PROCESSING'].includes(s));
    if (reviewPending) return reviewPending;
    if (verifiedSlotCount === 1) return 'PENDING_ISSUER_VERIFICATION';
    const hasRecognizedDoc = requiredSlots.some((s) => docByKind[s.documentKind]?.extractedIdentityMasked?.workflowState === 'DOCUMENT_RECOGNIZED');
    return uploadedRequiredCount > 0 ? (hasRecognizedDoc ? 'DOCUMENT_RECOGNIZED' : 'UPLOADED') : 'NOT_STARTED';
  }, [hasInvalidSlotDoc, isSubmittedForReview, isVerified, dlVerif, idVerif, verifiedSlotCount, uploadedRequiredCount, requiredSlots, docByKind]);

  const statusDisplay = primaryStatus === 'SUBMITTED_FOR_REVIEW'
    ? { label: 'Submitted for Review', badgeCls: 'is-green' }
    : (STATUS_META[primaryStatus] || (uploadedRequiredCount > 0 ? STATUS_META.UPLOADED : STATUS_META.NOT_STARTED));
  const isResubmission = hasInvalidSlotDoc || ['REJECTED', 'EXPIRED', 'RESUBMISSION_REQUIRED', 'DOCUMENT_REJECTED', 'DOCUMENT_TYPE_MISMATCH'].includes(primaryStatus);
  const isUnderReview =
    !isVerified &&
    !isResubmission &&
    !isSubmittedForReview &&
    ['PENDING_MANUAL_REVIEW', 'MANUAL_REVIEW_REQUIRED', 'NEEDS_MANUAL_REVIEW', 'PROCESSING', 'PENDING_PROVIDER', 'PENDING_ISSUER_VERIFICATION', 'AUTHENTICITY_PENDING', 'PENDING_CONFIGURATION', 'TEMPORARILY_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'VERIFICATION_UNAVAILABLE', 'DOCUMENT_RECOGNIZED'].includes(primaryStatus);

  const progressPct = useMemo(() => {
    if (verifiedSlotCount >= 2) return 100;
    if (verifiedSlotCount === 1) return 50;
    return 0;
  }, [verifiedSlotCount]);

  const progressSubLabel = useMemo(() => {
    if (isSubmittedForReview) return 'Submitted';
    if (verifiedSlotCount >= 2) return '2/2 Verified';
    if (verifiedSlotCount === 1) return '1/2 Verified';
    return '0/2 Verified';
  }, [isSubmittedForReview, verifiedSlotCount]);

  const handleFileSelected = async (documentKind, file, existingDocToReplace = null) => {
    if (!file || uploadingKind) return;
    // Clear only this document slot's messages and any stale global alert so unrelated errors never bleed across cards
    setSlotFeedback(documentKind, { error: '', success: '', stage: '' });
    setUploadError('');
    setUploadSuccess('');

    if (
      existingDocToReplace &&
      existingDocToReplace.originalName === file.name &&
      existingDocToReplace.sizeBytes === file.size
    ) {
      setSlotFeedback(documentKind, {
        error: 'This exact file is already uploaded in this slot. Choose a different file to replace it.',
      });
      return;
    }

    const { error: validationMsg, resolvedMime } = await resolveAndValidateDocumentFile(file);
    if (validationMsg) {
      setSlotFeedback(documentKind, { error: validationMsg });
      return;
    }

    setUploadingKind(documentKind);
    setUploadProgress(5);
    setSlotFeedback(documentKind, { stage: 'Uploading document securely.' });
    let inspectionTicker = null;
    const clearInspectionTicker = () => {
      if (inspectionTicker) {
        clearInterval(inspectionTicker);
        inspectionTicker = null;
      }
    };
    try {
      const prepared = await prepareUploadPayloadFromFile(file, {
        extractQrFirst: false,
        maxDimension: 2000,
        targetMaxBytes: 2.8 * 1024 * 1024,
      });
      if (prepared.blob && prepared.blob.size > MAX_FILE_BYTES) {
        setSlotFeedback(documentKind, { error: 'Document still exceeds 5 MB maximum limit after optimization.' });
        setUploadingKind('');
        setUploadProgress(0);
        return;
      }

      setUploadProgress(5);
      const targetVerif = documentKind === 'AADHAAR_CARD' || documentKind === 'PASSPORT' ? idVerif : dlVerif;
      const formData = new FormData();
      if (targetVerif?.id) formData.append('verificationId', targetVerif.id);
      formData.append('documentKind', documentKind);
      formData.append('originalName', prepared.originalName || file.name);
      formData.append('mimeType', prepared.mimeType || resolvedMime);
      formData.append('file', prepared.blob || file, prepared.originalName || file.name);

      setSubmissionReceipt(null);
      setActiveSubmission(null);

      const uploadEndpoint = existingDocToReplace?.id
        ? `/verification/documents/${encodeURIComponent(existingDocToReplace.id)}/replace`
        : '/verification/documents/upload';

      let serverStageStarted = false;
      const uploadedDoc = await api.postFormData(uploadEndpoint, formData, {
        timeoutMs: 120000,
        onUploadProgress: (ratio, meta = {}) => {
          if (!meta.uploadCompleted) {
            // Track genuine XHR transfer progress only — never fabricate backend processing percentages
            const xferPct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
            setUploadProgress(xferPct);
            setSlotFeedback(documentKind, { stage: `Uploading document securely (${xferPct}%)...` });
            return;
          }
          if (!serverStageStarted) {
            serverStageStarted = true;
            setUploadProgress(-1); // Indeterminate server inspection mode (no fabricated %)
            setSlotFeedback(documentKind, { stage: 'Analyzing document type, OCR, QR & authenticity...' });
          }
        },
      });
      clearInspectionTicker();

      setUploadProgress(100);
      setSlotFeedback(documentKind, { stage: 'Verification pipeline complete.' });
      const warnings = uploadedDoc?.extractedIdentityMasked?.warnings || [];
      const docStatus = String(uploadedDoc?.verificationStatus || '').toUpperCase();
      const wfState = String(uploadedDoc?.workflowState || uploadedDoc?.extractedIdentityMasked?.workflowState || '').toUpperCase();
      const isDlDoc = documentKind === 'DRIVING_LICENCE_FRONT' || documentKind === 'DRIVING_LICENCE_BACK' || documentKind === 'FOREIGN_DRIVING_LICENCE';

      if (docStatus === 'VERIFIED') {
        const okMsg = 'Document Authenticated Successfully ✓';
        setSlotFeedback(documentKind, { stage: okMsg, success: okMsg, error: '' });
        toast(isDlDoc ? '✓ Driving Licence Verified Successfully.' : okMsg);
      } else if (docStatus === 'REJECTED' || wfState === 'REVOKED' || wfState === 'DOCUMENT_REJECTED' || docStatus === 'INVALID_DOCUMENT_TYPE') {
        const failMsg = uploadedDoc?.message || 'Invalid Document Type. Please upload the correct identity document.';
        setSlotFeedback(documentKind, { stage: isDlDoc ? '✕ Invalid Driving Licence.' : 'Invalid Document Type. Please upload the correct identity document.', error: failMsg, success: '' });
        toast(failMsg);
      } else if (docStatus === 'EXPIRED' || wfState === 'EXPIRED') {
        const expMsg = 'This document has expired.';
        setSlotFeedback(documentKind, { stage: expMsg, error: uploadedDoc?.message || expMsg, success: '' });
        toast(expMsg);
      } else if (wfState === 'UNSUPPORTED_QR_FORMAT') {
        const unsupMsg = 'No supported QR credential detected.';
        setSlotFeedback(documentKind, { stage: unsupMsg, success: '', error: '' });
        toast(unsupMsg);
      } else if (['PENDING_CONFIGURATION', 'PROVIDER_UNAVAILABLE', 'TEMPORARILY_UNAVAILABLE'].includes(docStatus) || ['PENDING_CONFIGURATION', 'PROVIDER_UNAVAILABLE'].includes(wfState)) {
        const unavailMsg = 'Document recognized. Official authentication is temporarily unavailable. Please try again later.';
        setSlotFeedback(documentKind, { stage: unavailMsg, success: '', error: '' });
        toast(unavailMsg);
      } else if (docStatus === 'PENDING_MANUAL_REVIEW' || wfState === 'PENDING_MANUAL_REVIEW' || warnings.length > 0) {
        setSlotFeedback(documentKind, {
          stage: uploadedDoc?.message || 'Additional Verification Required',
          success: '',
          error: '',
        });
        toast('Additional Verification Required.');
      } else {
        const msg = isDlDoc
          ? 'Document recognized successfully. Authenticity verification is in progress.'
          : 'Document Recognized: Official verification pending.';
        setSlotFeedback(documentKind, {
          stage: msg,
          success: '',
          error: '',
        });
        toast(msg);
      }
      await loadData();
    } catch (err) {
      clearInspectionTicker();
      const formatted = formatVerificationError(err, 'upload', documentKind);
      setSlotFeedback(documentKind, { stage: formatted.stage, error: formatted.message, success: '' });
      toast(formatted.message);
    } finally {
      clearInspectionTicker();
      setUploadingKind('');
      setUploadProgress(0);
    }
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
      setPreviewBlobUrl(res.url);
    } catch (err) {
      setPreviewError(err.message || 'Unable to preview document.');
    }
  };

  const handleDownloadVerifiedDoc = async (doc) => {
    const res = await fetchAuthorizedDocResource(doc.id);
    if (res.type === 'signedUrl') {
      window.open(res.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const a = document.createElement('a');
    a.href = res.url;
    a.download = doc.originalName || `${doc.documentKind || 'verified-document'}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(res.url), 1000);
  };

  const handleClosePreview = () => {
    setPreviewDoc(null);
    setPreviewError('');
    if (previewBlobUrl && previewBlobUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewBlobUrl);
    }
    setPreviewBlobUrl('');
  };

  const handleVerifyDlNumber = async ({ licenceNumber, dateOfBirth, documentKind }) => {
    const cleanNum = String(licenceNumber || '').trim();
    if (!cleanNum) {
      setSlotFeedback(documentKind, { error: 'Please enter your Driving Licence number.', success: '' });
      return;
    }
    if (dlNumberVerifying) return;
    setDlNumberVerifying(true);
    setSlotFeedback(documentKind, { error: '', success: '', stage: 'Validating format & checking official records...' });
    try {
      const res = await api.post('/verification/driving-licence/verify', {
        method: 'NUMBER',
        licenceNumber: cleanNum,
        dateOfBirth: dateOfBirth || undefined,
        countryCode: identityType === 'FOREIGN' ? (passportCountryInput || 'US') : 'IN',
        documentKind,
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
      });
      const out = res?.outcome || res;
      if (out?.status === 'VERIFIED') {
        setSlotFeedback(documentKind, { error: '', success: out.message || 'Driving Licence Verified.', stage: '✓ Driving Licence Verified' });
        toast('Driving Licence verified cleanly.');
      } else if (out?.status === 'REJECTED' || out?.status === 'EXPIRED') {
        setSlotFeedback(documentKind, { error: out.message || 'Invalid Driving Licence.', success: '', stage: '✕ Invalid Driving Licence' });
      } else {
        setSlotFeedback(documentKind, { error: '', success: '', stage: out.message || 'Verification Pending' });
      }
      await loadData();
    } catch (err) {
      const formatted = formatVerificationError(err, 'verify');
      setSlotFeedback(documentKind, { error: formatted.message, success: '', stage: formatted.stage });
    } finally {
      setDlNumberVerifying(false);
    }
  };

  const handleConfirmDeleteDocument = async () => {
    if (!confirmDeleteDoc || deletingId) return;
    const deletedKind = confirmDeleteDoc.documentKind;
    setDeletingId(confirmDeleteDoc.id);
    setSlotFeedback(deletedKind, { error: '', success: '', stage: '' });
    setUploadError('');
    setUploadSuccess('');
    try {
      await api.delete(`/verification/documents/${encodeURIComponent(confirmDeleteDoc.id)}`);
      setConfirmDeleteDoc(null);
      setSubmissionReceipt(null);
      setActiveSubmission(null);
      setConfirmReviewOpen(false);
      toast('Document deleted. Verification status has been reset.');
      await loadData();
    } catch (err) {
      setSlotFeedback(deletedKind, { error: err.message || 'Failed to delete document.' });
    } finally {
      setDeletingId('');
    }
  };

  const handleInspectDocument = async (docItem) => {
    if (!docItem?.id || inspectingId) return;
    const slotKind = docItem.documentKind;
    setInspectingId(docItem.id);
    setSlotFeedback(slotKind, { error: '', success: '', stage: 'Running document inspection & issuer check...' });
    setUploadError('');
    try {
      const inspected = await api.post(`/verification/documents/${encodeURIComponent(docItem.id)}/inspect`, {}, { timeoutMs: 120000 });
      const uiStatus = inspected?.uiStatus || inspected?.documentStatus || '';
      if (uiStatus === 'VERIFIED' || inspected?.verificationStatus === 'VERIFIED') {
        const msg = '✓ Document verified successfully.';
        setSlotFeedback(slotKind, { stage: msg, success: msg, error: '' });
        toast(msg);
      } else if (uiStatus === 'EXPIRED' || inspected?.verificationStatus === 'EXPIRED') {
        const msg = inspected?.message || 'Document is expired.';
        setSlotFeedback(slotKind, { stage: msg, error: msg, success: '' });
      } else if (uiStatus === 'INVALID_DOCUMENT' || inspected?.verificationStatus === 'REJECTED') {
        const msg = inspected?.message || 'Invalid document detected.';
        setSlotFeedback(slotKind, { stage: msg, error: msg, success: '' });
      } else {
        setSlotFeedback(slotKind, { stage: inspected?.message || 'Official verification is still pending.', error: '', success: '' });
      }
      await loadData();
    } catch (err) {
      const formatted = formatVerificationError(err, 'verify');
      setSlotFeedback(slotKind, { stage: formatted.stage, error: formatted.message, success: '' });
    } finally {
      setInspectingId('');
    }
  };

  const handleConnectDigilocker = async () => {
    if (digilockerLoading) return;
    setUploadError('');
    setUploadSuccess('');
    if (!consentGiven) {
      setUploadError('Please confirm the verification consent checkbox before connecting DigiLocker.');
      return;
    }
    setDigilockerLoading(true);
    setStageMessage('Checking issuer information');
    try {
      const res = await api.post('/verification/digilocker/authorize', { consentGiven: true });
      if (res?.authorizationUrl) {
        window.location.assign(res.authorizationUrl);
        return;
      }
      setUploadError('DigiLocker authorization URL was not returned.');
    } catch (err) {
      const formatted = formatVerificationError(err, 'verify');
      setStageMessage(formatted.stage);
      setUploadError(formatted.message);
    } finally {
      setDigilockerLoading(false);
    }
  };

  const handleDigilockerVerifyDoc = async (docKind) => {
    if (digilockerLoading) return;
    setUploadError('');
    setUploadSuccess('');
    setDigilockerLoading(true);
    try {
      setStageMessage('Authenticating document');
      const endpoint =
        docKind === 'AADHAAR'
          ? '/verification/aadhaar'
          : docKind === 'PASSPORT'
            ? '/verification/passport'
            : '/verification/driving-licence';
      setStageMessage('Checking issuer information');
      const res = await api.post(endpoint, {
        method: 'DIGILOCKER',
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
      });
      setStageMessage('Matching identity details');
      const finalStatus = res?.status;
      if (finalStatus === 'VERIFIED') {
        setStageMessage('Your document has been successfully authenticated.');
        setUploadSuccess('Your document has been successfully authenticated.');
        toast('Your document has been successfully authenticated.');
      } else {
        setStageMessage('Your document could not be authenticated. Please upload a valid document.');
        setUploadError(res?.reviewerNotes || 'Your document could not be authenticated. Please upload a valid document.');
      }
      await loadData();
    } catch (err) {
      const formatted = formatVerificationError(err, 'verify');
      setStageMessage(formatted.stage);
      setUploadError(formatted.message);
    } finally {
      setDigilockerLoading(false);
    }
  };

  const handleDisconnectDigilocker = async () => {
    setDigilockerLoading(true);
    try {
      await api.post('/verification/digilocker/revoke', {});
      toast('DigiLocker session disconnected.');
      await loadData();
    } catch (err) {
      setUploadError(err.message || 'Failed to disconnect DigiLocker.');
    } finally {
      setDigilockerLoading(false);
    }
  };

  const handleAadhaarZipSelected = (file) => {
    if (!file) return;
    setSlotFeedback('AADHAAR_CARD', { error: '', success: '' });
    if (!/\.zip$/i.test(file.name)) {
      setSlotFeedback('AADHAAR_CARD', { error: 'Please select a valid UIDAI Offline e-KYC .zip file.' });
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setSlotFeedback('AADHAAR_CARD', { error: 'Aadhaar Offline XML ZIP must not exceed 2 MB.' });
      return;
    }
    const reader = new FileReader();
    reader.onload = (evt) => {
      setAadhaarZipBase64(String(evt.target?.result || ''));
      setAadhaarZipName(file.name);
    };
    reader.onerror = () => {
      setSlotFeedback('AADHAAR_CARD', { error: 'Unable to read the selected Aadhaar ZIP file.' });
    };
    reader.readAsDataURL(file);
  };

  const handleVerifyAadhaarOffline = async () => {
    if (submitting) return;
    if (aadhaarMethod === 'OFFLINE_XML_ZIP') {
      if (!aadhaarZipBase64) {
        setSlotFeedback('AADHAAR_CARD', { error: 'Upload your downloaded UIDAI Offline e-KYC .zip file first.' });
        return;
      }
      if (!/^\d{4}$/.test(aadhaarShareCode.trim())) {
        setSlotFeedback('AADHAAR_CARD', { error: 'Enter the 4-digit numeric Share Code set while downloading from UIDAI.' });
        return;
      }
    } else if (!aadhaarPayload.trim()) {
      setSlotFeedback('AADHAAR_CARD', { error: 'Paste your UIDAI Offline e-KYC XML or Secure QR payload first.' });
      return;
    }
    if (!consentGiven) {
      setSlotFeedback('AADHAAR_CARD', { error: 'Please confirm the verification consent checkbox before verifying Aadhaar.' });
      return;
    }
    setSlotFeedback('AADHAAR_CARD', { error: '', success: '', stage: 'Authenticating Aadhaar document...' });
    setSubmitting(true);
    try {
      const body = {
        method: aadhaarMethod,
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
        dateOfBirth: dobInput || undefined,
        documentId: docByKind.AADHAAR_CARD?.id,
        ...(aadhaarMethod === 'OFFLINE_XML_ZIP'
          ? { zipBase64: aadhaarZipBase64, shareCode: aadhaarShareCode.trim() }
          : aadhaarMethod === 'SECURE_QR'
            ? { qrPayload: aadhaarPayload.trim() }
            : { xmlContent: aadhaarPayload.trim() }),
      };
      setSlotFeedback('AADHAAR_CARD', { stage: 'Matching identity details...' });
      const res = await api.post('/verification/aadhaar', body);
      if (res?.status === 'VERIFIED') {
        setSlotFeedback('AADHAAR_CARD', {
          stage: 'Your Aadhaar document has been successfully authenticated.',
          success: 'Your Aadhaar document has been successfully authenticated.',
          error: '',
        });
      } else {
        setSlotFeedback('AADHAAR_CARD', {
          stage: 'Your document could not be authenticated. Please upload a valid document.',
          error: res?.reviewerNotes || 'Your document could not be authenticated. Please upload a valid document.',
        });
      }
      await loadData();
    } catch (err) {
      const formatted = formatVerificationError(err, 'verify');
      setSlotFeedback('AADHAAR_CARD', { stage: formatted.stage, error: formatted.message });
    } finally {
      setAadhaarShareCode(''); // Never retain Share Code in memory after verification attempt
      setSubmitting(false);
    }
  };

  const handleDirectSubmit = async () => {
    if (submitting || uploadingKind) return;
    setUploadError('');
    setUploadSuccess('');

    if (hasInvalidSlotDoc) {
      setUploadError('Invalid or rejected documents cannot be submitted. Please replace the flagged document(s) first.');
      return;
    }

    const missing = requiredSlots
      .filter((s) => {
        const slotDoneViaProvider = s.verifKind === 'IDENTITY' ? idSlotVerified : dlSlotVerified;
        return !docByKind[s.documentKind] && !slotDoneViaProvider;
      })
      .map((s) => s.title);
    if (missing.length > 0) {
      setUploadError(`Missing verified document${missing.length > 1 ? 's' : ''}: ${missing.join(' and ')}.`);
      return;
    }

    if (!consentGiven) {
      setUploadError('Please confirm the verification consent checkbox before submitting.');
      return;
    }

    if (!allDocsVerifiedCheck()) {
      setUploadError('Both mandatory documents must be verified before clicking Submit for Review.');
      return;
    }

    const dlDoc = docByKind[identityType === 'FOREIGN' ? 'FOREIGN_DRIVING_LICENCE' : 'DRIVING_LICENCE_FRONT'];
    const idDoc = docByKind[identityType === 'FOREIGN' ? 'PASSPORT' : 'AADHAAR_CARD'];
    const docIdsPayload = [dlDoc?.id, idDoc?.id].filter(Boolean);

    setSubmitting(true);
    try {
      setStageMessage('Submitting verified documents for final review...');
      const cleanDl = dlNumberInput.trim();
      const cleanPassport = passportNumberInput.trim();
      const res = await api.post('/verification/submit', {
        kind: 'DRIVING_LICENCE',
        submissionMode: 'DOCUMENTS',
        riderResidency: identityType,
        issuingCountry: identityType === 'INDIAN' ? 'IN' : (passportCountryInput || 'US'),
        documentType: 'DRIVING_LICENCE',
        ...(cleanDl ? { documentReference: cleanDl } : {}),
        dateOfBirth: dobInput || undefined,
        passportNumber: cleanPassport || undefined,
        nationality: identityType === 'FOREIGN' ? (passportCountryInput || 'US') : 'IN',
        passportExpiryDate: passportExpiryInput || undefined,
        ...(docIdsPayload.length > 0 ? { documentIds: docIdsPayload } : {}),
        consentGiven: true,
        consentVersion: 'dpdp-kyc-v2026.1',
        consentPurpose: 'Verify rider identity and motorcycle driving eligibility prior to vehicle rental handover.',
      });
      setConfirmReviewOpen(false);
      setStageMessage('Documents submitted successfully. Your verification request is now under review.');
      setUploadSuccess('Documents submitted successfully. Your verification request is now under review.');
      setSubmissionReceipt({
        referenceId: res?.referenceId || res?.submissionRef || res?.submission?.submissionReference || 'SUBMITTED',
        submittedAt: res?.submittedAt || res?.submission?.submittedAt || new Date().toISOString(),
        status: 'Submitted for Review',
      });
      toast('Documents submitted successfully.');
      await loadData();
    } catch (err) {
      setConfirmReviewOpen(false);
      const formatted = formatVerificationError(err, 'submit');
      setStageMessage(formatted.stage);
      setUploadError(formatted.message);
    } finally {
      setSubmitting(false);
    }
  };

  function allDocsVerifiedCheck() {
    return verifiedSlotCount === 2 && !hasInvalidSlotDoc;
  }

  function renderSummaryDocIcon(documentKind) {
    if (documentKind === 'AADHAAR_CARD') {
      return (
        <span className="doc-summary-doc-icon is-aadhaar" aria-hidden="true">
          <svg viewBox="0 0 36 24" width="32" height="22" fill="none">
            <rect x="0.5" y="0.5" width="35" height="23" rx="3" fill="#ffffff" stroke="#e2e8f0" />
            <path d="M9 14c0-4.4 4-8 9-8s9 3.6 9 8" stroke="#facc15" strokeWidth="3.2" strokeLinecap="round" />
            <path d="M12.5 14.5c0-2.8 2.5-5 5.5-5s5.5 2.2 5.5 5" stroke="#dc2626" strokeWidth="1.6" strokeLinecap="round" />
            <path d="M15.2 14.8c0-1.4 1.3-2.5 2.8-2.5s2.8 1.1 2.8 2.5" stroke="#dc2626" strokeWidth="1.4" strokeLinecap="round" />
            <text x="18" y="21" textAnchor="middle" fontSize="5" fontWeight="800" fill="#dc2626" letterSpacing="0.4">AADHAAR</text>
          </svg>
        </span>
      );
    }
    if (documentKind === 'PASSPORT') {
      return (
        <span className="doc-summary-doc-icon" aria-hidden="true">
          <svg viewBox="0 0 36 24" width="32" height="22" fill="none">
            <rect x="0.5" y="0.5" width="35" height="23" rx="3" fill="#1e293b" stroke="#334155" />
            <circle cx="18" cy="11" r="4.5" stroke="#facc15" strokeWidth="1.4" />
            <line x1="13.5" y1="11" x2="22.5" y2="11" stroke="#facc15" strokeWidth="1" />
            <ellipse cx="18" cy="11" rx="2.2" ry="4.5" stroke="#facc15" strokeWidth="1" />
            <rect x="12" y="18" width="12" height="1.6" rx="0.8" fill="#facc15" />
          </svg>
        </span>
      );
    }
    return (
      <span className="doc-summary-doc-icon" aria-hidden="true">
        <svg viewBox="0 0 36 24" width="32" height="22" fill="none">
          <rect x="1" y="1" width="34" height="22" rx="3" fill="#f1f5f9" stroke="#475569" strokeWidth="1.4" />
          <rect x="1" y="1" width="34" height="5" rx="2" fill="#e2e8f0" />
          <circle cx="9.5" cy="12" r="2.2" fill="#334155" />
          <path d="M5.5 18.5c0-2 1.8-3.4 4-3.4s4 1.4 4 3.4" fill="#334155" />
          <rect x="16.5" y="10" width="13" height="2" rx="1" fill="#64748b" />
          <rect x="16.5" y="14" width="10" height="1.8" rx="0.9" fill="#94a3b8" />
          <rect x="16.5" y="17.8" width="13" height="1.6" rx="0.8" fill="#cbd5e1" />
        </svg>
      </span>
    );
  }

  function renderGreenCircleCheck() {
    return (
      <span className="doc-circle-check-icon" aria-hidden="true">
        <svg viewBox="0 0 18 18" width="15" height="15" fill="none">
          <circle cx="9" cy="9" r="8.5" fill="#16a34a" />
          <path d="M5.5 9.2l2.3 2.3 4.8-5" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  function renderDocumentVerificationSummaryCard() {
    const allTwoVerified = verifiedSlotCount === 2 && !hasInvalidSlotDoc;
    return (
      <div className="doc-summary-card" aria-label="Document Verification Summary">
        <div className="doc-summary-header">
          <strong className="doc-summary-title">DOCUMENT VERIFICATION SUMMARY</strong>
          <span className={`doc-summary-progress-pill ${allTwoVerified ? 'is-verified' : 'is-amber'}`}>
            {allTwoVerified && renderGreenCircleCheck()}
            <span>{summaryProgressText}</span>
          </span>
        </div>

        <div className="doc-summary-rows-list">
          {requiredSlots.map((slot) => {
            const sDoc = docByKind[slot.documentKind] || null;
            const sVerif = slot.verifKind === 'IDENTITY' ? idVerif : dlVerif;
            const badge = getSlotReadableStatus(slot, sDoc, sVerif);
            const rowIsVerified = badge.cls === 'is-green';
            const displayDetail = sDoc?.originalName
              ? `(${sDoc.originalName})`
              : rowIsVerified
                ? `(${sVerif?.providerName ? `Verified via ${sVerif.providerName}` : 'Verified via Official Issuer'})`
                : '';

            return (
              <div key={slot.documentKind} className="doc-summary-row">
                <div className="doc-summary-row-left">
                  {renderSummaryDocIcon(slot.documentKind)}
                  <span className="doc-summary-row-text" title={sDoc?.originalName || slot.title}>
                    <strong>{slot.title}:</strong>{' '}
                    {displayDetail && <span className="doc-summary-filename">{displayDetail}</span>}
                  </span>
                </div>

                <div className="doc-summary-row-actions">
                  {rowIsVerified ? (
                    <span className="doc-status-tag is-green doc-summary-verified-pill">
                      {renderGreenCircleCheck()}
                      <span>Verified</span>
                    </span>
                  ) : (
                    <span className={`doc-status-tag ${badge.cls}`}>{badge.text}</span>
                  )}

                  {sDoc && (
                    <button
                      type="button"
                      className="doc-summary-preview-btn"
                      onClick={() => handleViewDocument(sDoc)}
                    >
                      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                      <span>Preview</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {!isSubmittedForReview && (
          <>
            {allTwoVerified ? (
              <div className="doc-summary-success-bar" role="status">
                {renderGreenCircleCheck()}
                <span>Both mandatory documents have been verified successfully.</span>
              </div>
            ) : (
              <p className="doc-summary-pending-note">
                Both mandatory documents must pass official verification independently before Submit for Review is enabled.
              </p>
            )}

            <label className="doc-inline-consent-row">
              <input
                type="checkbox"
                checked={consentGiven}
                onChange={(e) => setConsentGiven(e.target.checked)}
              />
              <span>
                I confirm my uploaded documents are genuine and consent (dpdp-kyc-v2026.1) to RYVON submitting them for final verification review.
              </span>
            </label>

            <div className="doc-submit-wrap" style={{ marginTop: 0 }}>
              <button
                type="button"
                className="doc-submit-btn"
                onClick={() => setConfirmReviewOpen(true)}
                disabled={!canSubmitForReview}
                aria-disabled={!canSubmitForReview}
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  <polyline points="9 12 11 14 15 10" />
                </svg>
                <span>{submitting ? 'Submitting for Review...' : 'Submit for Review'}</span>
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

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

      {capabilities?.sandboxMode && (
        <div className="doc-info-notice" role="status" style={{ marginBottom: '12px', fontWeight: 600 }}>
          <span>🧪 {capabilities.demoBanner || 'DEMO MODE — SIMULATED VERIFICATION'}</span>
        </div>
      )}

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
            <div className={`doc-stepper-item ${isVerified || isUnderReview || uploadedRequiredCount > 0 ? 'is-done' : 'is-active'}`}>
              <span className="doc-stepper-num" aria-hidden="true">
                {isVerified || isUnderReview || uploadedRequiredCount > 0 ? '✓' : '1'}
              </span>
              <div className="doc-stepper-copy">
                <strong>Upload Documents</strong>
                <small>Add required documents</small>
              </div>
            </div>

            <span className="doc-stepper-arrow" aria-hidden="true">→</span>

            <div className={`doc-stepper-item ${isVerified ? 'is-done' : (isUnderReview || isResubmission || uploadedRequiredCount > 0) ? 'is-active' : ''}`}>
              <span className="doc-stepper-num" aria-hidden="true">
                {isVerified ? '✓' : '2'}
              </span>
              <div className="doc-stepper-copy">
                <strong>Review &amp; Verify</strong>
                <small>We verify your documents</small>
              </div>
            </div>

            <span className="doc-stepper-arrow" aria-hidden="true">→</span>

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

          {/* CHOOSE VERIFICATION METHOD */}
          <section className="doc-section-card" aria-label="Choose Verification Method">
            <div className="doc-section-card-head">
              <span className="doc-section-icon is-layers" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="12 2 2 7 12 12 22 7 12 2" />
                  <polyline points="2 12 12 17 22 12" />
                  <polyline points="2 17 12 22 22 17" />
                </svg>
              </span>
              <div>
                <h3 className="doc-section-heading" style={{ margin: 0 }}>Choose Verification Method</h3>
                <p className="doc-section-sub">Select how you would like to verify your identity and documents.</p>
              </div>
            </div>

            <div className="doc-method-grid" role="radiogroup" aria-label="Verification method selection">
              <button
                type="button"
                role="radio"
                aria-checked={verificationMethod === 'DIGILOCKER'}
                className={`doc-method-card ${verificationMethod === 'DIGILOCKER' ? 'selected' : ''}`}
                onClick={() => {
                  setVerificationMethod('DIGILOCKER');
                  setUploadError('');
                }}
              >
                <div className="doc-method-left">
                  <span className="doc-method-badge is-purple" aria-hidden="true">
                    <svg viewBox="0 0 36 28" width="34" height="26" fill="none">
                      <path d="M10 4h11l5 5v15a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="#7c3aed" />
                      <path d="M21 4v5h5" fill="#ddd6fe" />
                      <path d="M11.5 22c-2 0-3.5-1.5-3.5-3.3 0-1.6 1.2-3 2.8-3.3.6-1.7 2.2-2.9 4.1-2.9 2.4 0 4.4 1.9 4.5 4.2 1.3.4 2.3 1.5 2.3 2.9 0 1.6-1.4 3-3.1 3h-7.1z" fill="#ffffff" />
                    </svg>
                  </span>
                  <span className="doc-method-copy">
                    <strong>Verify via DigiLocker</strong>
                    <small>Get your government-verified documents instantly from DigiLocker.</small>
                  </span>
                </div>
                <span className={`doc-method-radio ${verificationMethod === 'DIGILOCKER' ? 'checked' : ''}`} aria-hidden="true" />
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={verificationMethod === 'MANUAL'}
                className={`doc-method-card ${verificationMethod === 'MANUAL' ? 'selected' : ''}`}
                onClick={() => {
                  setVerificationMethod('MANUAL');
                  setUploadError('');
                }}
              >
                <div className="doc-method-left">
                  <span className="doc-method-badge is-slate" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M16 16l-4-4-4 4" />
                      <path d="M12 12v9" />
                      <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
                    </svg>
                  </span>
                  <span className="doc-method-copy">
                    <strong>Manual Upload</strong>
                    <small>Upload your documents and verify manually with RYVON.</small>
                  </span>
                </div>
                <span className={`doc-method-radio ${verificationMethod === 'MANUAL' ? 'checked' : ''}`} aria-hidden="true" />
              </button>
            </div>
          </section>

          {verificationMethod === 'DIGILOCKER' ? (
            <div className="doc-digilocker-workspace">
              <DigiLockerVerificationCard
                capabilities={capabilities}
                identityType={identityType}
                dlVerif={dlVerif}
                idVerif={idVerif}
                documents={documents}
                consentGiven={consentGiven}
                onSetConsentGiven={setConsentGiven}
                onVerificationRefresh={loadData}
                onDownloadDocument={handleDownloadVerifiedDoc}
                toast={toast}
                offlineAadhaarProps={{
                  showAadhaarOffline,
                  setShowAadhaarOffline,
                  aadhaarMethod,
                  setAadhaarMethod,
                  aadhaarPayload,
                  setAadhaarPayload,
                  aadhaarZipName,
                  handleAadhaarZipSelected,
                  aadhaarShareCode,
                  setAadhaarShareCode,
                  dobInput,
                  setDobInput,
                  submitting,
                  handleVerifyAadhaarOffline,
                }}
              />

              {(verifiedSlotCount > 0 || uploadedRequiredCount > 0 || isSubmittedForReview) && (
                <div className="doc-main-card">
                  {isSubmittedForReview && (
                    <div className="doc-submission-banner" role="status" aria-live="polite" style={{ marginTop: 0 }}>
                      <div className="doc-submission-banner-head">
                        <span className="doc-submission-check" aria-hidden="true">✓</span>
                        <div>
                          <strong>Documents Submitted Successfully!</strong>
                          <p>Documents submitted successfully. Your verification request is now under review.</p>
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
                          {formatUploadDate(submissionReceipt?.submittedAt || activeSubmission?.submittedAt)}
                        </span>
                        <span>
                          <strong>Reference ID:</strong>{' '}
                          <code>{String(submissionReceipt?.referenceId || activeSubmission?.submissionReference || 'SUBMITTED')}</code>
                        </span>
                        <span>
                          <strong>Current Status:</strong> Submitted for Review
                        </span>
                      </div>
                    </div>
                  )}

                  {renderDocumentVerificationSummaryCard()}
                </div>
              )}
            </div>
          ) : (
            <>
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
                  <div className="doc-upload-section-head-row">
                    <div className="doc-upload-section-head">
                      <span className="doc-upload-section-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M16 16l-4-4-4 4" />
                          <path d="M12 12v9" />
                          <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
                        </svg>
                      </span>
                      <h3 className="doc-section-heading" style={{ margin: 0 }}>Upload Required Documents</h3>
                    </div>
                    <span className="doc-mandatory-pill">
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="10" />
                        <line x1="12" y1="16" x2="12" y2="12" />
                        <line x1="12" y1="8" x2="12.01" y2="8" />
                      </svg>
                      Both documents are mandatory
                    </span>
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

                  {stageMessage && (
                    <div className="doc-info-notice" role="status" style={{ marginTop: '10px', marginBottom: '10px', fontSize: '12.5px' }}>
                      <span>Verification Stage: <strong>{stageMessage}</strong></span>
                    </div>
                  )}

                  <div className="doc-cards-grid" style={{ marginTop: '14px' }}>
                    {requiredSlots.map((slot) => (
                      <DocumentUploadCard
                        key={slot.documentKind}
                        slot={slot}
                        doc={docByKind[slot.documentKind]}
                        slotVerif={slot.verifKind === 'IDENTITY' ? idVerif : dlVerif}
                        dlSummary={slot.verifKind === 'DRIVING_LICENCE' ? dlSummary : null}
                        dlMethod={slot.verifKind === 'DRIVING_LICENCE' ? dlMethod : 'PHOTO_PDF'}
                        onSelectDlMethod={slot.verifKind === 'DRIVING_LICENCE' ? setDlMethod : undefined}
                        onVerifyDlNumber={slot.verifKind === 'DRIVING_LICENCE' ? handleVerifyDlNumber : undefined}
                        dlNumberVerifying={slot.verifKind === 'DRIVING_LICENCE' ? dlNumberVerifying : false}
                        slotError={slotErrors[slot.documentKind] || ''}
                        slotSuccess={slotSuccesses[slot.documentKind] || ''}
                        slotStage={slotStages[slot.documentKind] || ''}
                        thumbUrl={docByKind[slot.documentKind] ? thumbUrls[docByKind[slot.documentKind].id] : ''}
                        thumbFailed={docByKind[slot.documentKind] ? Boolean(thumbFailedIds[docByKind[slot.documentKind].id]) : false}
                        loading={loading}
                        isUploadingThis={uploadingKind === slot.documentKind}
                        uploadProgress={uploadProgress}
                        deletingId={deletingId}
                        inspectingId={inspectingId}
                        isUnderReview={isUnderReview}
                        formatUploadDate={formatUploadDate}
                        onFileSelected={handleFileSelected}
                        onPreview={handleViewDocument}
                        onDownload={handleDownloadVerifiedDoc}
                        onRequestDelete={setConfirmDeleteDoc}
                        onRetryThumbnail={reloadDocumentThumbnail}
                        onOpenQrScanner={(s, mode = 'camera') => {
                          setQrScannerMode(mode);
                          setQrScannerSlot(s);
                        }}
                        onRetryVerification={handleInspectDocument}
                      />
                    ))}
                  </div>

                  <VerificationDetailsPanel
                    items={requiredSlots.map((slot) => ({
                      slot,
                      doc: docByKind[slot.documentKind] || null,
                      slotVerif: slot.verifKind === 'IDENTITY' ? idVerif : dlVerif,
                      dlSummary: slot.verifKind === 'DRIVING_LICENCE' ? dlSummary : null,
                    }))}
                    formatUploadDate={formatUploadDate}
                    defaultExpanded={false}
                    title="Verification Details"
                  />
                </div>

                {isSubmittedForReview && (
                  <div className="doc-submission-banner" role="status" aria-live="polite">
                    <div className="doc-submission-banner-head">
                      <span className="doc-submission-check" aria-hidden="true">✓</span>
                      <div>
                        <strong>Documents Submitted Successfully!</strong>
                        <p>Documents submitted successfully. Your verification request is now under review.</p>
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
                        {formatUploadDate(submissionReceipt?.submittedAt || activeSubmission?.submittedAt)}
                      </span>
                      <span>
                        <strong>Reference ID:</strong>{' '}
                        <code>{String(submissionReceipt?.referenceId || activeSubmission?.submissionReference || 'SUBMITTED')}</code>
                      </span>
                      <span>
                        <strong>Current Status:</strong> Submitted for Review
                      </span>
                    </div>
                  </div>
                )}

                {renderDocumentVerificationSummaryCard()}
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
                  <strong>Note:</strong> Upload clear, valid, and non-edited documents. Only PDF, JPG, JPEG, PNG or WEBP (Max 5 MB each) are allowed.
                </span>
              </div>
            </>
          )}
        </div>

        {/* INDEPENDENT RIGHT PANEL */}
        <aside className="doc-right-stack">
          <VerificationProgress
            progressPct={progressPct}
            progressSubLabel={progressSubLabel}
            uploadedRequiredCount={uploadedRequiredCount}
            verifiedCount={verifiedSlotCount}
            isSubmittedForReview={isSubmittedForReview}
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
        previewSlot={requiredSlots.find((s) => s.documentKind === previewDoc?.documentKind) || null}
        previewSlotVerif={previewDoc?.documentKind?.includes('LICENCE') ? dlVerif : idVerif}
        previewDlSummary={previewDoc?.documentKind?.includes('LICENCE') ? dlSummary : null}
        formatUploadDate={formatUploadDate}
        onClose={handleClosePreview}
      />

      <DocumentDeleteConfirmation
        confirmDeleteDoc={confirmDeleteDoc}
        deletingId={deletingId}
        onCancel={() => setConfirmDeleteDoc(null)}
        onConfirm={handleConfirmDeleteDocument}
      />

      {confirmReviewOpen && (
        <div
          className="profile-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Verification Submission"
          onClick={() => !submitting && setConfirmReviewOpen(false)}
        >
          <div className="profile-modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="profile-modal-header">
              <h3 className="profile-modal-title">Confirm Verification Submission</h3>
              <button
                type="button"
                className="btn-modal-close-x"
                onClick={() => !submitting && setConfirmReviewOpen(false)}
                aria-label="Close confirmation dialog"
              >
                ✕
              </button>
            </div>
            <p className="muted" style={{ fontSize: '13px', margin: '0 0 12px' }}>
              Confirm you want to submit both verified documents for final RYVON review.
            </p>
            <div style={{ display: 'grid', gap: '8px', marginBottom: '16px' }}>
              {requiredSlots.map((slot) => {
                const sDoc = docByKind[slot.documentKind] || null;
                return (
                  <div key={slot.documentKind} className="doc-summary-row">
                    <span>
                      <strong>{slot.title}:</strong> {sDoc?.originalName || sDoc?.maskedDocumentReference || 'Issuer Verified'}
                    </span>
                    <span className="doc-status-tag is-green">✓ Verified</span>
                  </div>
                );
              })}
            </div>
            <div className="profile-modal-actions-row">
              <button
                type="button"
                className="btn-modal-cancel"
                disabled={submitting}
                onClick={() => setConfirmReviewOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-modal-save"
                disabled={submitting}
                onClick={handleDirectSubmit}
              >
                {submitting ? 'Submitting...' : 'Confirm & Submit for Review'}
              </button>
            </div>
          </div>
        </div>
      )}

      <QrScannerModal
        isOpen={Boolean(qrScannerSlot)}
        initialMode={qrScannerMode}
        targetSlot={qrScannerSlot?.documentKind || 'AUTO'}
        slotLabel={qrScannerSlot?.title || 'Identity Document'}
        onClose={() => setQrScannerSlot(null)}
        onVerificationRefresh={loadData}
        onSwitchMethod={(nextMethod) => setDlMethod(nextMethod)}
        toast={toast}
      />
    </section>
  );
}
