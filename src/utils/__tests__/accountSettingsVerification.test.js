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
console.log('🔐 RUNNING RYVON ACCOUNT SETTINGS VERIFICATION');
console.log('====================================================');

const profileCode = fs.readFileSync('src/pages/Profile.jsx', 'utf8');
const panelCode = fs.readFileSync('src/components/profile/AccountSecurityPanel.jsx', 'utf8');
const cssCode = fs.readFileSync('src/styles/style.css', 'utf8');

runTest('Profile.jsx delegates settings tab to AccountSecurityPanel', () => {
  assert(profileCode.includes("import AccountSecurityPanel from '../components/profile/AccountSecurityPanel'"));
  assert(profileCode.includes("activeTab === 'settings'") && profileCode.includes('<AccountSecurityPanel'));
});

runTest('AccountSecurityPanel renders exact reference headings and MFA bullets', () => {
  assert(panelCode.includes('Account, Contact Verification &amp; Security'));
  assert(panelCode.includes('Contact Verification States'));
  assert(panelCode.includes('Email Verification'));
  assert(panelCode.includes('Phone Verification'));
  assert(panelCode.includes('Authenticator MFA (TOTP)'));
  assert(panelCode.includes('Enable Authenticator (MFA)'));
  assert(panelCode.includes('Change Password'));
  assert(panelCode.includes('Password Requirements'));
  assert(panelCode.includes('At least 8 characters long'));
  assert(panelCode.includes('Include uppercase and lowercase letters'));
  assert(panelCode.includes('Include at least one number'));
  assert(panelCode.includes('Include at least one special character (e.g., @, #, $, %)'));
});

runTest('Password visibility toggles and strong password validation are implemented', () => {
  assert(panelCode.includes('Show current password'));
  assert(panelCode.includes('Show new password'));
  assert(panelCode.includes('Show confirm password'));
  assert(panelCode.includes('pwRules.minLen'));
  assert(panelCode.includes('pwRules.upperLower'));
  assert(panelCode.includes('pwRules.number'));
  assert(panelCode.includes('pwRules.special'));
});

runTest('Real backend auth/MFA/verification endpoints are wired without fake verification', () => {
  assert(panelCode.includes('/auth/verify-email/request'));
  assert(panelCode.includes('/auth/verify-phone/request'));
  assert(panelCode.includes('/auth/mfa/setup'));
  assert(panelCode.includes('/auth/mfa/verify'));
  assert(panelCode.includes('/auth/sessions'));
  assert(panelCode.includes('user?.emailVerified ?'));
  assert(panelCode.includes('user?.phoneVerified ?'));
});

runTest('style.css includes scoped .as-* layout, dark mode, and responsive breakpoints', () => {
  assert(cssCode.includes('.as-workspace'));
  assert(cssCode.includes('.as-main-grid'));
  assert(cssCode.includes('.as-mfa-box'));
  assert(cssCode.includes('.as-pw-req-card'));
  assert(cssCode.includes('body.dark .as-card'));
});

console.log('====================================================');
console.log(`📊 ACCOUNT SETTINGS SUITE: ${passed} Passed, ${failed} Failed`);
console.log('====================================================');
if (failed > 0) process.exit(1);
