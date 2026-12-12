import assert from 'assert';
import fs from 'fs';
import path from 'path';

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
console.log('🎛️ RUNNING RYVON RIDE PREFERENCES VERIFICATION SUITE');
console.log('====================================================');

const profileCode = fs.readFileSync('src/pages/Profile.jsx', 'utf8');
const panelCode = fs.readFileSync('src/components/profile/RiderPreferencesPanel.jsx', 'utf8');
const cssCode = fs.readFileSync('src/styles/style.css', 'utf8');

runTest('Profile.jsx delegates preferences tab to RiderPreferencesPanel', () => {
  assert(profileCode.includes("import RiderPreferencesPanel from '../components/profile/RiderPreferencesPanel'"), 'Imports RiderPreferencesPanel');
  assert(profileCode.includes("activeTab === 'preferences'") && profileCode.includes('<RiderPreferencesPanel'), 'Renders RiderPreferencesPanel on preferences tab');
});

runTest('All 4 PERSONAS use existing high-resolution photographs (> 100 KB) in public/assets/images', () => {
  const imgMatches = [...profileCode.matchAll(/img:\s*['"](\/assets\/images\/[^'"]+)['"]/g)].map((m) => m[1]);
  assert.strictEqual(imgMatches.length, 4, `Expected 4 persona images, found ${imgMatches.length}`);
  for (const rel of imgMatches) {
    const diskPath = path.join('public', rel.replace(/^\//, ''));
    assert(fs.existsSync(diskPath), `Image missing on disk: ${diskPath}`);
    const size = fs.statSync(diskPath).size;
    assert(size > 100000, `Persona image too small (${size} bytes): ${diskPath}`);
  }
});

runTest('RiderPreferencesPanel renders exact headings, 4 personas, and 3 notification options', () => {
  assert(panelCode.includes('Rider Ecosystem &amp; Ride Preferences'), 'Main heading present');
  assert(panelCode.includes('Calibrate your riding persona and notification preferences.'), 'Subtitle present');
  assert(panelCode.includes('Notification Channels'), 'Notification heading present');
  assert(panelCode.includes("Choose how you&apos;d like to receive ride, booking, and service updates."), 'Notification subtitle present');
  assert(panelCode.includes('SMS Handover Codes'), 'SMS option present');
  assert(panelCode.includes('WhatsApp Route Dispatches'), 'WhatsApp option present');
  assert(panelCode.includes('Booking &amp; Receipt Emails'), 'Email option present');
});

runTest('Stylesheet defines 4-col desktop, yellow selection, object-fit cover, and tablet/mobile breakpoints', () => {
  assert(cssCode.includes('.pref-personas-grid') && cssCode.includes('repeat(4, minmax(0, 1fr))'), '4-col desktop grid');
  assert(cssCode.includes('.pref-persona-card.is-selected') && cssCode.includes('#ffc400'), 'RYVON yellow selected border');
  assert(cssCode.includes('.pref-persona-img') && cssCode.includes('object-fit: cover'), 'object-fit cover on persona images');
  assert(cssCode.includes('@media (max-width: 1120px)') && cssCode.includes('repeat(2, minmax(0, 1fr))'), '2-col tablet breakpoint');
  assert(cssCode.includes('@media (max-width: 600px)'), 'Mobile breakpoint present');
});

console.log('====================================================');
console.log(`🏁 TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('====================================================');

if (failed > 0) process.exit(1);
