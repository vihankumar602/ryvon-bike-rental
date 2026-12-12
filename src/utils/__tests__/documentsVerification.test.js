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

runTest('DocumentPreviewModal supports image zoom controls and scrollable PDF viewer with download', () => {
  assert(previewModal.includes('aria-label="Zoom in"'));
  assert(previewModal.includes('aria-label="Zoom out"'));
  assert(previewModal.includes('aria-label="Reset zoom"'));
  assert(previewModal.includes('Download PDF'));
  assert(previewModal.includes('<iframe'));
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
});

console.log('====================================================');
console.log(`📊 DOCUMENTS SUITE: ${passed} Passed, ${failed} Failed`);
console.log('====================================================');
if (failed > 0) process.exit(1);
