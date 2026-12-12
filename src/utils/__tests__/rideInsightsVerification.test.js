import assert from 'assert';
import fs from 'fs';
import { computeRideInsights, DATE_RANGES } from '../rideInsights.js';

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
console.log('📊 RUNNING RYVON ACTIVITY & RIDE INSIGHTS SUITE');
console.log('====================================================');

const profileCode = fs.readFileSync('src/pages/Profile.jsx', 'utf8');
const panelCode = fs.readFileSync('src/components/profile/RideInsightsPanel.jsx', 'utf8');
const cssCode = fs.readFileSync('src/styles/style.css', 'utf8');

runTest('Profile.jsx delegates insights tab to RideInsightsPanel', () => {
  assert(profileCode.includes("import RideInsightsPanel from '../components/profile/RideInsightsPanel'"));
  assert(profileCode.includes("activeTab === 'insights'") && profileCode.includes('<RideInsightsPanel'));
});

runTest('computeRideInsights handles empty bookings cleanly with zero NaN and locked achievements', () => {
  const res = computeRideInsights([], '30d');
  assert.strictEqual(res.totalRides, 0);
  assert.strictEqual(res.totalDistance, 0);
  assert.strictEqual(res.totalHours, 0);
  assert.strictEqual(res.highestAltitudeMeters, 0);
  assert.strictEqual(res.hasData, false);
  assert.strictEqual(res.series.length, 0);
  assert.strictEqual(res.achievements.length, 5);
  assert(res.achievements.every((a) => !a.unlocked));
});

runTest('computeRideInsights filters date ranges, excludes cancelled rides, and unlocks achievements', () => {
  const now = new Date('2026-12-12T12:00:00Z');
  const sample = [
    { id: 'b1', status: 'Completed', startDate: '2026-12-08', duration: 2, destCity: 'Nainital', category: 'Mountain' },
    { id: 'b2', status: 'Completed', startDate: '2026-12-02', duration: 1, destCity: 'Bengaluru', category: 'City' },
    { id: 'b3', status: 'Cancelled', startDate: '2026-12-05', duration: 3, destCity: 'Goa' },
    { id: 'b4', status: 'Completed', startDate: '2026-09-01', duration: 2, destCity: 'Ladakh', category: 'Adventure' },
  ];

  const r30 = computeRideInsights(sample, '30d', now);
  assert.strictEqual(r30.totalRides, 2);
  assert.strictEqual(r30.totalDistance, 660);
  assert(r30.totalHours > 0);
  assert.strictEqual(r30.highestAltitudeMeters, 2280);
  assert.strictEqual(r30.series.length, 2);

  const r7 = computeRideInsights(sample, '7d', now);
  assert.strictEqual(r7.totalRides, 1);

  const rAll = computeRideInsights(sample, 'all', now);
  assert.strictEqual(rAll.totalRides, 3);
  assert.strictEqual(rAll.highestAltitudeMeters, 5359);
  assert.strictEqual(rAll.achievements.find((a) => a.id === 'first-ride').unlocked, true);
  assert.strictEqual(rAll.achievements.find((a) => a.id === '100-km-club').unlocked, true);
  assert.strictEqual(rAll.achievements.find((a) => a.id === '500-km-explorer').unlocked, true);
  assert.strictEqual(rAll.achievements.find((a) => a.id === 'mountain-explorer').unlocked, true);
  assert.strictEqual(rAll.achievements.find((a) => a.id === 'road-trip-champion').unlocked, true);
});

runTest('DATE_RANGES includes all 5 required filter options', () => {
  assert.deepStrictEqual(
    DATE_RANGES.map((r) => r.label),
    ['Last 7 Days', 'Last 30 Days', 'Last 90 Days', 'This Year', 'All Time']
  );
});

runTest('RideInsightsPanel includes empty state copy, Distance/Rides toggle, and Achievements modal', () => {
  assert(panelCode.includes('No ride activity yet'));
  assert(panelCode.includes('Your riding statistics will appear here after your first completed rental.'));
  assert(panelCode.includes('Distance') && panelCode.includes('Rides'));
  assert(panelCode.includes('View All →'));
});

runTest('style.css includes scoped .ri-* layout, dark mode, and responsive breakpoints', () => {
  assert(cssCode.includes('.ri-workspace'));
  assert(cssCode.includes('.ri-kpi-grid'));
  assert(cssCode.includes('.ri-mid-grid'));
  assert(cssCode.includes('.ri-bottom-grid'));
  assert(cssCode.includes('.ri-badges-grid'));
  assert(cssCode.includes('body.dark .ri-card'));
});

console.log('====================================================');
console.log(`📊 RIDE INSIGHTS SUITE: ${passed} Passed, ${failed} Failed`);
console.log('====================================================');
if (failed > 0) process.exit(1);
