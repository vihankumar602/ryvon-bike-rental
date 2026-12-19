const router = require('express').Router();
const prisma = require('../db');
const config = require('../config');

async function checkDatabase() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { up: true };
  } catch {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { up: true };
    } catch (retryErr) {
      return { up: false, error: retryErr.message };
    }
  }
}

router.get('/', async (_req, res) => {
  const db = await checkDatabase();
  if (!db.up) {
    console.error('[health] database check failed:', db.error);
    return res.status(503).json({ error: { code: 'DB_DOWN', message: 'Database unavailable' } });
  }
  return res.json({ data: { status: 'ok', database: 'up' } });
});

router.get('/ready', async (_req, res) => {
  const db = await checkDatabase();
  const capabilities = {
    environment: config.env,
    sandboxMode: Boolean(config.sandboxMode && !config.isProd),
    database: db.up ? 'up' : 'down',
    payments:
      config.paymentProvider === 'razorpay' && config.razorpayKeyId
        ? 'razorpay'
        : config.paymentProvider === 'sandbox' && !config.isProd
          ? 'sandbox'
          : 'unconfigured',
    kycDl: config.dlProvider || config.kycProvider || 'none',
    aadhaarProvider: config.aadhaarProvider || 'unconfigured',
    passportProvider: config.passportProvider || 'unconfigured',
    digilockerConfigured: Boolean(config.digilockerClientId && config.digilockerClientSecret && config.digilockerRedirectUri),
    aadhaarOvse: Boolean(config.aadhaarOvseEnabled),
    email: config.emailProvider || 'none',
    sms: config.smsProvider || 'none',
    storage: config.storageProvider || 'unconfigured',
    supportInbox: Boolean(config.supportInboxEnabled),
    staffMfaRequired: Boolean(config.staffMfaRequired),
    oauthConfigured: false,
  };

  if (!db.up) {
    return res.status(503).json({ data: { status: 'not_ready', capabilities } });
  }
  return res.json({ data: { status: 'ready', capabilities } });
});

module.exports = router;
