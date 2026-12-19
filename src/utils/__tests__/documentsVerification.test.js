import assert from 'assert';
import fs from 'fs';

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}\n     -> ${err.message}`);
    failed++;
  }
}

console.log('====================================================');
console.log('📄 RUNNING RYVON DOCUMENTS & VERIFICATION SUITE');
console.log('====================================================');

const panel = fs.readFileSync('src/components/profile/RiderVerificationPanel.jsx', 'utf8');
const sampleCard = fs.readFileSync('src/components/profile/documents/SampleDocumentCard.jsx', 'utf8');
const uploadCard = fs.readFileSync('src/components/profile/documents/DocumentUploadCard.jsx', 'utf8');
const previewModal = fs.readFileSync('src/components/profile/documents/DocumentPreviewModal.jsx', 'utf8');
const deleteModal = fs.readFileSync('src/components/profile/documents/DocumentDeleteConfirmation.jsx', 'utf8');
const progressCard = fs.readFileSync('src/components/profile/documents/VerificationProgress.jsx', 'utf8');
const securityCard = fs.readFileSync('src/components/profile/documents/DocumentSecurityCard.jsx', 'utf8');
const helpCard = fs.readFileSync('src/components/profile/documents/NeedHelpCard.jsx', 'utf8');
const identitySel = fs.readFileSync('src/components/profile/documents/IdentityTypeSelector.jsx', 'utf8');
const detailsPanel = fs.readFileSync('src/components/profile/documents/VerificationDetailsPanel.jsx', 'utf8');
const css = fs.readFileSync('src/styles/style.css', 'utf8');

runTest('Modular subcomponents exist and are imported by RiderVerificationPanel', () => {
  assert(panel.includes("import IdentityTypeSelector from './documents/IdentityTypeSelector'"));
  assert(panel.includes("import DocumentUploadCard from './documents/DocumentUploadCard'"));
  assert(panel.includes("import DocumentPreviewModal from './documents/DocumentPreviewModal'"));
  assert(panel.includes("import DocumentDeleteConfirmation from './documents/DocumentDeleteConfirmation'"));
  assert(panel.includes("import VerificationProgress from './documents/VerificationProgress'"));
  assert(panel.includes("import DocumentSecurityCard from './documents/DocumentSecurityCard'"));
  assert(panel.includes("import NeedHelpCard from './documents/NeedHelpCard'"));
});

runTest('3-step horizontal stepper and Need Help card match reference structure', () => {
  assert(panel.includes('Upload Documents'));
  assert(panel.includes('Review &amp; Verify'));
  assert(panel.includes('Get Verified'));
  assert(helpCard.includes('Need Help?'));
  assert(helpCard.includes('Contact Support'));
  assert(securityCard.includes('Your Document Security'));
});

runTest('SampleDocumentCard uses the 3 exact supplied document symbol images with object-fit: contain', () => {
  assert(sampleCard.includes('/assets/documents/driving-licence-symbol.png'));
  assert(sampleCard.includes('/assets/documents/aadhaar-symbol.jpg'));
  assert(sampleCard.includes('/assets/documents/passport-symbol.jpg'));
  assert(fs.existsSync('public/assets/documents/driving-licence-symbol.png'));
  assert(fs.existsSync('public/assets/documents/aadhaar-symbol.jpg'));
  assert(fs.existsSync('public/assets/documents/passport-symbol.jpg'));
  assert(css.includes('object-fit: contain'));
  assert(panel.includes('FOREIGN_DRIVING_LICENCE'), 'Indian and Foreigner document slots are isolated');
});

runTest('IdentityTypeSelector supports Indian Resident & Foreigner / International Rider', () => {
  assert(identitySel.includes('Indian Resident'));
  assert(identitySel.includes('Foreigner / International Rider'));
  assert(identitySel.includes('Verify using Driving Licence &amp; Aadhaar Card'));
  assert(identitySel.includes('Verify using Passport &amp; Driving Licence'));
});

runTest('DocumentUploadCard implements drag-and-drop, Choose File, progress, Preview, Replace & Delete', () => {
  assert(uploadCard.includes('onDragOver={handleDragOver}'));
  assert(uploadCard.includes('onDrop={handleDrop}'));
  assert(uploadCard.includes('Choose File'));
  assert(uploadCard.includes('doc-upload-progress-fill'));
  assert(uploadCard.includes('Preview'));
  assert(uploadCard.includes('Replace'));
  assert(uploadCard.includes('Delete'));
});

runTest('DocumentPreviewModal supports zoom, rotation, fullscreen, PDF viewer, download & collapsible Verification Details', () => {
  assert(previewModal.includes('aria-label="Zoom in"'));
  assert(previewModal.includes('aria-label="Zoom out"'));
  assert(previewModal.includes('aria-label="Rotate image"'));
  assert(previewModal.includes('Full Screen'));
  assert(previewModal.includes('aria-label="Reset zoom"'));
  assert(previewModal.includes('Download PDF'));
  assert(previewModal.includes('<iframe'));
  assert(previewModal.includes('VerificationDetailsPanel'));
});

runTest('Delete confirmation, VerificationProgress & Security card follow strict truth/privacy rules', () => {
  assert(deleteModal.includes('Confirm Delete'));
  assert(progressCard.includes('Verification Progress'));
  assert(progressCard.includes('Documents Verified'));
  assert(progressCard.includes('Your identity documents have been successfully verified. You can now book and ride.'));
  assert(!securityCard.toLowerCase().includes('end-to-end encrypted'));
  assert(!panel.toLowerCase().includes('end-to-end encrypted'));
});

runTest('File validation enforces PDF/JPG/JPEG/PNG, 5 MB limit, and magic-byte signatures', () => {
  assert(panel.includes('5 * 1024 * 1024'));
  assert(panel.includes('0x25 && bytes[1] === 0x50'));
  assert(panel.includes('0xff && bytes[1] === 0xd8'));
  assert(panel.includes('0x89 && bytes[1] === 0x50'));
});

runTest('Direct submission removes second popup and provides inline consent + confirmation banner', () => {
  assert(!panel.includes('showSubmitModal'), 'Second submit popup modal must be removed');
  assert(panel.includes('handleDirectSubmit'), 'Direct submission handler present');
  assert(panel.includes('Documents Submitted Successfully!'), 'Success confirmation banner present');
  assert(panel.includes('✓ Documents Submitted'), 'Documents Submitted badge present');
  assert(panel.includes('⏳ Verification Under Review'), 'Verification Under Review badge present');
});

runTest('style.css includes sample cards, dropzone, preview modal, and responsive styles', () => {
  assert(css.includes('.doc-sample-card'));
  assert(css.includes('.doc-dropzone-bar'));
  assert(css.includes('.doc-preview-dialog'));
  assert(css.includes('.dlv-card'));
  assert(css.includes('.dlv-main-grid'));
});

runTest('DigiLockerVerificationCard reproduces 4-step workflow without fake verification', () => {
  assert(panel.includes("import DigiLockerVerificationCard from './documents/DigiLockerVerificationCard'"));
  const dlv = fs.readFileSync('src/components/profile/documents/DigiLockerVerificationCard.jsx', 'utf8');
  assert(dlv.includes('Official DigiLocker Verification'));
  assert(dlv.includes('Enter Mobile Number'));
  assert(dlv.includes('Verify OTP'));
  assert(dlv.includes('DigiLocker Consent'));
  assert(dlv.includes('Fetch &amp; Verify Documents'));
  assert(dlv.includes('View Linked Documents'));
  assert(dlv.includes('Download Verified Documents'));
  assert(dlv.includes('Aadhaar Offline XML / QR'));
  assert(dlv.includes('Official DigiLocker verification is not configured yet.'));
});

runTest('Per-document error handling isolates Aadhaar errors from Driving Licence section', () => {
  assert(panel.includes('const [slotErrors, setSlotErrors] = useState({});'));
  assert(panel.includes('setSlotFeedback'));
  assert(panel.includes("setSlotFeedback('AADHAAR_CARD'"));
  assert(uploadCard.includes('slotError'));
  assert(uploadCard.includes('onRetryVerification'));
});

import {
  SCAN_STAGE_LABELS,
  buildQrResultRows,
  getScannerOutcomePresentation,
} from '../../components/profile/documents/qrScannerHelpers.js';

runTest('QrScannerModal supports Web Worker multi-engine QR decoding, BarcodeDetector, ZXing, Start/Stop/Retry & /verification/qr', () => {
  const qrModal = fs.readFileSync('src/components/profile/documents/QrScannerModal.jsx', 'utf8');
  const qrWorker = fs.readFileSync('src/components/profile/documents/qrDecoder.worker.js', 'utf8');
  const qrEngine = fs.readFileSync('src/components/profile/documents/qrVisionEngine.js', 'utf8');
  const apiClient = fs.readFileSync('src/utils/api.js', 'utf8');

  const imgPrep = fs.readFileSync('src/utils/imageUploadPrep.js', 'utf8');

  assert(qrModal.includes('navigator?.mediaDevices?.getUserMedia'));
  assert(qrModal.includes('qrDecoder.worker.js'));
  assert(qrModal.includes('BarcodeDetector'));
  assert(qrModal.includes('postFormData'));
  assert(qrModal.includes('compressCameraCaptureToBlob'));
  assert(qrModal.includes('prepareUploadPayloadFromFile'));
  assert(imgPrep.includes('compressCameraCaptureToBlob'));
  assert(imgPrep.includes('prepareUploadPayloadFromFile'));
  assert(qrEngine.includes("import jsQR from 'jsqr'"));
  assert(qrEngine.includes("from '@zxing/library'"));
  assert(qrEngine.includes('warpPerspectiveRgba'));
  assert(qrEngine.includes('stretchPercentileLuminanceRgba'));
  assert(qrWorker.includes('decodeQrFromRgbaMultiEngine'));
  assert(qrModal.includes('▶ Start Camera'));
  assert(qrModal.includes('⏹ Stop Camera'));
  assert(qrModal.includes('🔄 Retry Camera'));
  assert(qrModal.includes('NotAllowedError'));
  assert(qrModal.includes('NotFoundError'));
  assert(qrModal.includes('window.isSecureContext'));
  assert(qrModal.includes('/verification/qr'));
  assert(apiClient.includes('json?.outcome !== undefined'));
  assert(apiClient.includes('postFormData'));
  assert(apiClient.includes('AbortController'));
  assert(panel.includes("import QrScannerModal from './documents/QrScannerModal'"));
  assert(panel.includes('postFormData'));
  assert(uploadCard.includes('onOpenQrScanner'));

  assert(css.includes('.qr-vf-laser'));
  assert(css.includes('.qr-vf-bracket'));
  assert(css.includes('ryvonQrScanSweep'));

  assert.equal(SCAN_STAGE_LABELS.initializing_camera, 'INITIALIZING CAMERA');
  assert.equal(SCAN_STAGE_LABELS.camera_ready, 'CAMERA READY');
  assert.equal(SCAN_STAGE_LABELS.detecting_qr, 'SEARCHING FOR QR CODE');
  assert.equal(SCAN_STAGE_LABELS.qr_detected, 'QR CODE DETECTED');
  assert.equal(SCAN_STAGE_LABELS.decoding_qr, 'DECODING QR DATA');
  assert.equal(SCAN_STAGE_LABELS.authenticating_credential, 'VERIFYING WITH ISSUER');
  assert.equal(SCAN_STAGE_LABELS.verification_successful, 'VERIFICATION SUCCESSFUL');
  assert.equal(SCAN_STAGE_LABELS.verification_failed, 'VERIFICATION FAILED');
  assert.equal(SCAN_STAGE_LABELS.not_detected_timeout, 'QR not detected. Adjust the document position and lighting.');
  assert.equal(SCAN_STAGE_LABELS.decode_failed, 'QR detected, but could not be decoded. Please try another angle or upload a clearer image.');

  const g = getScannerOutcomePresentation({ verificationStatus: 'VERIFIED', universalDecision: 'VERIFIED', status: 'VERIFIED' });
  assert.equal(g.tone, 'GREEN');
  assert.equal(g.badge, '✓ VERIFIED — DRIVING LICENCE VERIFIED');

  const r = getScannerOutcomePresentation({ verificationStatus: 'INVALID', universalDecision: 'INVALID', status: 'REJECTED' });
  assert.equal(r.tone, 'RED');
  assert.equal(r.badge, '✕ INVALID — DRIVING LICENCE INVALID');

  const e = getScannerOutcomePresentation({ verificationStatus: 'EXPIRED', universalDecision: 'INVALID', status: 'EXPIRED' });
  assert.equal(e.tone, 'ORANGE');
  assert(e.badge.includes('EXPIRED'));

  const rev = getScannerOutcomePresentation({ verificationStatus: 'REVOKED', status: 'REVOKED' });
  assert.equal(rev.tone, 'RED');
  assert(rev.badge.includes('REVOKED'));

  const unsup = getScannerOutcomePresentation({ verificationStatus: 'UNSUPPORTED', universalDecision: 'UNSUPPORTED', status: 'UNSUPPORTED' });
  assert.equal(unsup.tone, 'GREY');
  assert(unsup.badge.includes('UNSUPPORTED'));

  const unv = getScannerOutcomePresentation({ verificationStatus: 'UNVERIFIED', status: 'UNVERIFIED' });
  assert.equal(unv.tone, 'GREY');
  assert(unv.badge.includes('UNVERIFIED'));

  const p = getScannerOutcomePresentation({ verificationStatus: 'PENDING', universalDecision: 'PENDING', status: 'AUTHENTICITY_PENDING' });
  assert.equal(p.tone, 'BLUE');
  assert(p.badge.includes('PENDING'));

  const u = getScannerOutcomePresentation({ verificationStatus: 'PENDING', universalDecision: 'PENDING', status: 'PROVIDER_UNAVAILABLE' });
  assert.equal(u.tone, 'ORANGE');
  assert(u.badge.includes('SERVICE ERROR'));

  const route404 = getScannerOutcomePresentation({ verificationStatus: 'PENDING', status: 'SERVICE_ERROR', reasonCode: 'ROUTE_NOT_FOUND' });
  assert.equal(route404.tone, 'ORANGE');
  assert(route404.badge.includes('SERVICE ERROR'));

  const unread = getScannerOutcomePresentation({ verificationStatus: 'UNREADABLE', status: 'UNREADABLE', reasonCode: 'QR_UNREADABLE' });
  assert.equal(unread.tone, 'ORANGE');
  assert(unread.badge.includes('UNREADABLE'));
});

runTest('WEBP validation, Driving Licence status indicators, and compact Verification Details panel exist', () => {
  assert(panel.includes("'image/webp'"));
  assert(panel.includes('bytes[8] === 0x57 && bytes[9] === 0x45'));
  assert(uploadCard.includes('✓ Driving Licence Verified'));
  assert(uploadCard.includes('◷ Official Verification Pending'));
  assert(uploadCard.includes('⚠ Authentic Licence – Expired'));
  assert(uploadCard.includes('✕ Invalid Driving Licence'));
  assert(uploadCard.includes('Document Not Recognized'));
  assert(uploadCard.includes('⚠ Manual Review Required'));
  assert(detailsPanel.includes('QR detection result'));
  assert(!uploadCard.includes('QR code detected:'), 'OCR/QR telemetry logs must stay outside compact upload card');
});

runTest('Three independent Driving Licence verification methods & compact fixed-height upload cards are integrated', () => {
  const qrModal = fs.readFileSync('src/components/profile/documents/QrScannerModal.jsx', 'utf8');
  assert(uploadCard.includes('Upload Photo / PDF'));
  assert(uploadCard.includes('Enter Licence Number'));
  assert(uploadCard.includes('Scan / Upload QR'));
  assert(uploadCard.includes('Verify Using Driving Licence Number'));
  assert(uploadCard.includes('Verify Using QR Code'));
  assert(uploadCard.includes('doc-stage-slot'));
  assert(uploadCard.includes('doc-compact-status-banner'));
  assert(uploadCard.includes('doc-uploaded-compact-box'));
  assert(uploadCard.includes('Reference:'));
  assert(panel.includes('/verification/driving-licence/verify'));
  assert(qrModal.includes('Crop / Retake QR Area'));
});

runTest('Strict document-type mismatch, NEEDS_REVIEW, collapsible Verification Details & theme support exist', () => {
  assert(panel.includes('INVALID_DOCUMENT_TYPE'));
  assert(panel.includes('NEEDS_REVIEW'));
  assert(panel.includes('PENDING_OFFICIAL_VERIFICATION'));
  assert(panel.includes('Document Recognized: Official verification pending.'));
  assert(panel.includes('✓ Driving Licence Verified Successfully.'));
  assert(panel.includes('Invalid Document: Document authenticity verification failed.'));
  assert(panel.includes('Unable to Read Document: Please upload a clearer image.'));
  assert(uploadCard.includes('doc.expectedDocumentType && doc.detectedDocumentType && doc.expectedDocumentType !== doc.detectedDocumentType'));
  assert(detailsPanel.includes('Document classification'));
  assert(detailsPanel.includes('Issuing authority'));
  assert(detailsPanel.includes('Signature validation'));
  assert(detailsPanel.includes('Official verification result'));
  assert(detailsPanel.includes('Verification method'));
  assert(detailsPanel.includes('Last checked date'));
  assert(detailsPanel.includes('Failure reason'));
  assert(css.includes('body.dark .doc-verify-shell'));
  assert(css.includes('.doc-stage-slot'));
  assert(css.includes('.doc-preview-dialog.is-fullscreen'));
  assert(panel.includes('DEMO MODE — SIMULATED VERIFICATION'));
  const mismatchPres = getScannerOutcomePresentation({ status: 'INVALID_DOCUMENT_TYPE', reasonCode: 'DOCUMENT_TYPE_MISMATCH' });
  assert.equal(mismatchPres.tone, 'RED');
  assert(mismatchPres.badge.includes('INVALID DOCUMENT TYPE'));
});

runTest('User-controlled verification workflow enforces 2/2 verification gate, confirmation dialog, and never auto-submits', () => {
  assert(panel.includes('DOCUMENT VERIFICATION SUMMARY'));
  assert(panel.includes('Submit for Review'));
  assert(panel.includes('Confirm Verification Submission'));
  assert(panel.includes('Confirm & Submit for Review'));
  assert(panel.includes('/verification/documents/upload'));
  assert(panel.includes('/replace'));
  assert(panel.includes('/inspect'));
  assert(panel.includes('0/2 — No documents verified'));
  assert(panel.includes('1/2 — One document verified'));
  assert(panel.includes('2/2 — All documents verified'));
  assert(panel.includes('Documents submitted successfully. Your verification request is now under review.'));
  assert(uploadCard.includes('Re-verify'));
  assert(uploadCard.includes('Processing'));
});

runTest('Reference verification method selector separates DigiLocker and Manual Upload cleanly', () => {
  assert(panel.includes('Choose Verification Method'));
  assert(panel.includes('Verify via DigiLocker'));
  assert(panel.includes('Manual Upload'));
  assert(panel.includes("verificationMethod === 'DIGILOCKER'"));
  assert(panel.includes('Both documents are mandatory'));
  assert(css.includes('.doc-verify-shell .doc-method-grid'));
  assert(css.includes('.doc-verify-shell .doc-method-card.selected'));
  assert(css.includes('.doc-verify-shell .doc-mandatory-pill'));
  assert(css.includes('.doc-verify-shell .doc-scan-qr-btn'));
  assert(css.includes('.doc-card-title-row'));
  assert(css.includes('.doc-card-badge-row'));
  assert(css.includes('.doc-analyzing-box'));
  assert(css.includes('.qr-auth-result-card'));
  assert(uploadCard.includes('Analyzing document type and checking authenticity...'));
  assert(uploadCard.includes('Document Authenticated Successfully ✓'));
  assert(uploadCard.includes('Document recognized successfully. Authenticity verification is in progress.'));
  assert(uploadCard.includes('This document has expired.'));
  assert(uploadCard.includes('Invalid Document Type. Please upload the correct identity document.'));
  assert(uploadCard.includes('Digital signature authentication failed.'));
  assert(uploadCard.includes('Document recognized. Official authentication is temporarily unavailable. Please try again later.'));
  assert(uploadCard.includes('Additional Verification Required'));
  assert(panel.includes('onUploadProgress'));
  assert(panel.includes('Uploading document securely'));
  assert(detailsPanel.includes('pipelineSteps'));
  assert(css.includes('.doc-upload-progress-fill.is-indeterminate'));
  assert(css.includes('.doc-verif-pipeline-strip'));
  assert(panel.includes('QR_DETECTED'));
  assert(panel.includes('AUTHENTICATED'));
  assert(panel.includes('VERIFICATION_UNAVAILABLE'));
  const apiClientSrc = fs.readFileSync('src/utils/api.js', 'utf8');
  assert(apiClientSrc.includes('isNetworkError = !isAbort'));
  assert(apiClientSrc.includes('isNetworkError = !isTimeout'));
  const qrModal = fs.readFileSync('src/components/profile/documents/QrScannerModal.jsx', 'utf8');
  assert(qrModal.includes('QR AUTHENTICATION RESULT'));
  assert(qrModal.includes('Retry Scan'));
  const qrRowsVerified = buildQrResultRows({
    documentType: 'DRIVING_LICENCE',
    verificationStatus: 'VERIFIED',
    universalDecision: 'VERIFIED',
    qrDetected: true,
    qrDecoded: true,
    issuer: 'Parivahan / Sarathi',
    signatureValid: true,
    issuerAuthenticated: true,
    expiryDate: '2035-01-01',
    licenceStatus: 'ACTIVE',
  });
  assert(qrRowsVerified.some((r) => r.label === 'Document Type' && r.value === 'Driving Licence'));
  assert(qrRowsVerified.some((r) => r.label === 'QR Detection' && r.value === 'Successful'));
  assert(qrRowsVerified.some((r) => r.label === 'Digital Signature' && r.value === 'Valid'));
  assert(qrRowsVerified.some((r) => r.label === 'Official Authentication' && r.value === 'Verified'));
  assert(qrRowsVerified.some((r) => r.label === 'Final Result' && r.value === 'VERIFIED'));
});

runTest('Independent DigiLocker vs Manual Upload workflow & reference Summary / Verification Details styling', () => {
  assert(panel.includes('Both mandatory documents have been verified successfully.'));
  assert(panel.includes('doc-summary-preview-btn'));
  assert(panel.includes('doc-summary-verified-pill'));
  assert(panel.includes('doc-summary-success-bar'));
  assert(panel.includes('renderDocumentVerificationSummaryCard'));
  assert(detailsPanel.includes('doc-verif-shield-icon'));
  assert(css.includes('.doc-summary-preview-btn'));
  assert(css.includes('.doc-summary-success-bar'));
  assert(css.includes('.doc-verif-details-chevron.is-expanded'));

  const digiCard = fs.readFileSync('src/components/profile/documents/DigiLockerVerificationCard.jsx', 'utf8');
  assert(digiCard.includes('dlVerifiedByIssuer && aadhaarVerifiedByUidai'));
  assert(!digiCard.includes('allDocsVerified = allFetched || aadhaarVerifiedByUidai'), 'Single verified doc must not complete allDigiLocker docs');

  const controllerSrc = fs.readFileSync('server/src/controllers/verification.controller.js', 'utf8');
  assert(controllerSrc.includes('function isMatchingVerificationForDocKind'));
  assert(controllerSrc.includes('preCheckSummary[slotKey]?.status === \'VERIFIED\''));
});

console.log('====================================================');
console.log(`📊 DOCUMENTS SUITE: ${passed} Passed, ${failed} Failed`);
console.log('====================================================');
if (failed > 0) process.exit(1);
