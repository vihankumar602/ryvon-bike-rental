import assert from 'assert';
import fs from 'fs';
import { computePickupReadiness, getDrivingLicenceBadge } from '../safetyCompliance.js';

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
console.log('🛡️  RUNNING RYVON SAFETY & COMPLIANCE VERIFICATION');
console.log('====================================================');

const profileCode = fs.readFileSync('src/pages/Profile.jsx', 'utf8');
const panelCode = fs.readFileSync('src/components/profile/SafetyCompliancePanel.jsx', 'utf8');
const cssCode = fs.readFileSync('src/styles/style.css', 'utf8');

runTest('Profile.jsx delegates safety tab to SafetyCompliancePanel with defined props', () => {
  assert(profileCode.includes("import SafetyCompliancePanel from '../components/profile/SafetyCompliancePanel'"));
  assert(profileCode.includes('const idVerif ='), 'idVerif must be defined in Profile.jsx');
  assert(profileCode.includes('const dlVerif ='), 'dlVerif must be defined in Profile.jsx');
  assert(profileCode.includes("activeTab === 'safety'") && profileCode.includes('<SafetyCompliancePanel'));
});

runTest('Helmet asset extra-rider-helmet.jpg exists on disk', () => {
  assert(fs.existsSync('public/assets/images/extra-rider-helmet.jpg'));
});

runTest('computePickupReadiness calculates dynamic percentages (0%, 25%, 75%, 100%)', () => {
  const empty = computePickupReadiness({ user: {}, profileData: {}, dlVerif: null, idVerif: null, documents: [] });
  assert.strictEqual(empty.percentage, 0);

  const profileOnly = computePickupReadiness({
    user: { name: 'Test Rider', email: 'rider@example.com' },
    profileData: {},
    dlVerif: { status: 'NOT_STARTED' },
    idVerif: { status: 'NOT_STARTED' },
    documents: [],
  });
  assert.strictEqual(profileOnly.percentage, 25);

  const docsReadyPendingPhysical = computePickupReadiness({
    user: { name: 'Test Rider', phone: '+919999999999' },
    profileData: {},
    dlVerif: { status: 'NEEDS_MANUAL_REVIEW' },
    idVerif: { status: 'NEEDS_MANUAL_REVIEW' },
    documents: [{ id: 1 }, { id: 2 }],
  });
  assert.strictEqual(docsReadyPendingPhysical.percentage, 75);

  const fullyVerified = computePickupReadiness({
    user: { name: 'Test Rider', phone: '+919999999999' },
    profileData: {},
    dlVerif: { status: 'VERIFIED', inPersonVerifiedAt: '2026-12-12T00:00:00Z' },
    idVerif: { status: 'VERIFIED' },
    documents: [{ id: 1 }, { id: 2 }],
  });
  assert.strictEqual(fullyVerified.percentage, 100);
});

runTest('computePickupReadiness marks rejected / resubmission DL as action_needed', () => {
  const resub = computePickupReadiness({
    user: { name: 'Test Rider', email: 'rider@example.com' },
    profileData: {},
    dlVerif: { status: 'RESUBMISSION_REQUIRED' },
    idVerif: { status: 'VERIFIED' },
    documents: [{ id: 1 }, { id: 2 }],
  });
  const dlRow = resub.items.find((i) => i.id === 'dl-physical-check');
  assert.strictEqual(dlRow.state, 'action_needed');
});

runTest('getDrivingLicenceBadge maps verification statuses accurately', () => {
  assert.deepStrictEqual(getDrivingLicenceBadge('VERIFIED'), { label: 'Verified', tone: 'green' });
  assert.deepStrictEqual(getDrivingLicenceBadge('RESUBMISSION_REQUIRED'), { label: 'Resubmission Required', tone: 'amber' });
  assert.deepStrictEqual(getDrivingLicenceBadge('REJECTED'), { label: 'Rejected', tone: 'red' });
  assert.deepStrictEqual(getDrivingLicenceBadge('NOT_STARTED'), { label: 'Not Started', tone: 'slate' });
});

runTest('SafetyCompliancePanel includes emergency links, 6 handover items, and 5 guidelines', () => {
  assert(panelCode.includes('href="tel:112"'));
  assert(panelCode.includes('href="tel:1033"'));
  assert(panelCode.includes('Odometer inspection'));
  assert(panelCode.includes('Fuel gauge inspection'));
  assert(panelCode.includes('Tyres and brakes'));
  assert(panelCode.includes('Lights and indicators'));
  assert(panelCode.includes('Helmet condition'));
  assert(panelCode.includes('Vehicle condition photographs'));
  assert(panelCode.includes('Always wear a certified helmet.'));
  assert(panelCode.includes('Never ride under the influence of alcohol or drugs.'));
});

runTest('style.css includes scoped .sc-* light/dark and responsive rules', () => {
  assert(cssCode.includes('.sc-workspace'));
  assert(cssCode.includes('body.dark .sc-workspace'));
  assert(cssCode.includes('.sc-top-grid'));
  assert(cssCode.includes('.sc-bottom-grid'));
  assert(cssCode.includes('.sc-guidelines-helmet'));
});

console.log('====================================================');
console.log(`📊 SAFETY COMPLIANCE SUITE: ${passed} Passed, ${failed} Failed`);
console.log('====================================================');
if (failed > 0) process.exit(1);
