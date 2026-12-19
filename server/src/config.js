const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
if (!process.env.DATABASE_URL) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
}
if (!process.env.DATABASE_URL) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '..', '.env') });
}
const { z } = require('zod');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string({ required_error: 'DATABASE_URL is required' })
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgresql:// URL'),
  JWT_SECRET: z
    .string({ required_error: 'JWT_SECRET is required' })
    .min(32, 'JWT_SECRET must be at least 32 characters (see .env.example)'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  HOLD_TTL_MINUTES: z.coerce.number().int().min(5).max(120).default(15),
  BCRYPT_ROUNDS: z.coerce.number().int().min(10).max(15).default(12),
  CORS_ORIGINS: z.string().default(''),
  TRUST_PROXY: z.string().default(''),
  BUSINESS_TIMEZONE: z.string().default('Asia/Kolkata'),
  MAX_BOOKING_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),
  API_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  FRONTEND_DIR: z.string().default(path.join(__dirname, '..', '..')),

  // Explicit sandbox toggle (NEVER permitted in NODE_ENV=production)
  SANDBOX_MODE: z.enum(['true', 'false']).default('false'),

  // Provider configuration (leave empty to fail closed / disable provider in production)
  KYC_PROVIDER: z.enum(['unconfigured', 'sandbox', 'karza', 'signzy', 'digilocker', 'apisetu']).default('unconfigured'),
  KYC_PROVIDER_API_KEY: z.string().default(''),
  KYC_PROVIDER_BASE_URL: z.string().default(''),
  AADHAAR_OVSE_ENABLED: z.enum(['true', 'false']).default('false'),

  AADHAAR_PROVIDER: z.enum(['unconfigured', 'sandbox', 'uidai_offline', 'uidai_aua', 'digilocker']).default('unconfigured'),
  AADHAAR_API_BASE_URL: z.string().default(''),
  AADHAAR_CLIENT_ID: z.string().default(''),
  AADHAAR_CLIENT_SECRET: z.string().default(''),
  UIDAI_OFFLINE_CERT_PEM: z.string().default(''),
  UIDAI_PDF_CA_PEM: z.string().default(''),

  DL_PROVIDER: z.enum(['', 'unconfigured', 'sandbox', 'karza', 'signzy', 'apisetu', 'digilocker']).default(''),
  DL_VERIFICATION_PROVIDER: z.enum(['', 'unconfigured', 'sandbox', 'karza', 'signzy', 'apisetu', 'digilocker']).default(''),
  DL_API_BASE_URL: z.string().default(''),
  DL_API_KEY: z.string().default(''),
  DL_VERIFICATION_API_KEY: z.string().default(''),
  DL_CLIENT_ID: z.string().default(''),
  DL_CLIENT_SECRET: z.string().default(''),
  DL_QR_PUBLIC_KEY_PEM: z.string().default(''),

  PASSPORT_PROVIDER: z.enum(['unconfigured', 'sandbox', 'karza', 'signzy', 'digilocker']).default('unconfigured'),
  PASSPORT_VERIFICATION_PROVIDER: z.enum(['', 'unconfigured', 'sandbox', 'karza', 'signzy', 'digilocker']).default(''),
  PASSPORT_API_BASE_URL: z.string().default(''),
  PASSPORT_API_KEY: z.string().default(''),
  PASSPORT_VERIFICATION_API_KEY: z.string().default(''),

  DIGILOCKER_CLIENT_ID: z.string().default(''),
  DIGILOCKER_CLIENT_SECRET: z.string().default(''),
  DIGILOCKER_REDIRECT_URI: z.string().default(''),
  DIGILOCKER_BASE_URL: z.string().default('https://digilocker.meripehchaan.gov.in'),
  DIGILOCKER_SCOPE: z.string().default(''),
  DIGILOCKER_CA_PEM: z.string().default(''),
  KYC_ENCRYPTION_KEY: z.string().default(''),
  OCR_PROVIDER: z.enum(['tesseract', 'google_vision']).default('tesseract'),
  GOOGLE_VISION_API_KEY: z.string().default(''),

  PAYMENT_PROVIDER: z.enum(['unconfigured', 'sandbox', 'razorpay', 'stripe']).default('unconfigured'),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  STRIPE_SECRET_KEY: z.string().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().default(''),

  EMAIL_PROVIDER: z.enum(['unconfigured', 'sandbox', 'resend', 'smtp']).default('unconfigured'),
  EMAIL_FROM: z.string().default(''),
  RESEND_API_KEY: z.string().default(''),
  SMS_PROVIDER: z.enum(['unconfigured', 'sandbox', 'msg91', 'twilio']).default('unconfigured'),
  SMS_API_KEY: z.string().default(''),
  SMS_SENDER_ID: z.string().default(''),
  MSG91_AUTH_KEY: z.string().default(''),
  MSG91_TEMPLATE_ID: z.string().default(''),
  MSG91_SENDER_ID: z.string().default(''),
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_VERIFY_SERVICE_SID: z.string().default(''),

  STORAGE_PROVIDER: z.enum(['unconfigured', 'local_private', 's3']).default('unconfigured'),
  STORAGE_BUCKET: z.string().default(''),
  STORAGE_REGION: z.string().default(''),
  STORAGE_ACCESS_KEY_ID: z.string().default(''),
  STORAGE_SECRET_ACCESS_KEY: z.string().default(''),
  STORAGE_ENDPOINT: z.string().default(''),
  LOCAL_VAULT_DIR: z.string().default(path.join(__dirname, '..', '..', '.private_vault')),

  SUPPORT_INBOX_ENABLED: z.enum(['true', 'false']).default('true'),
  STAFF_MFA_REQUIRED: z.enum(['true', 'false']).default('true'),
  MFA_ENCRYPTION_KEY: z.string().default(''),
  DOCUMENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  APP_PUBLIC_URL: z.string().default(''),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
  console.error(`Invalid environment configuration:\n${lines.join('\n')}\nCopy .env.example to .env and fill it in.`);
  process.exit(1);
}

try {
  new Intl.DateTimeFormat('en-CA', { timeZone: parsed.data.BUSINESS_TIMEZONE });
} catch {
  console.error(`Invalid BUSINESS_TIMEZONE: ${parsed.data.BUSINESS_TIMEZONE}`);
  process.exit(1);
}

const env = parsed.data;
const isProd = env.NODE_ENV === 'production';

// Safety invariant: production must NEVER silently fall back to sandbox/mock verification or payment.
if (
  isProd &&
  (env.SANDBOX_MODE === 'true' ||
    env.KYC_PROVIDER === 'sandbox' ||
    env.AADHAAR_PROVIDER === 'sandbox' ||
    env.DL_PROVIDER === 'sandbox' ||
    env.DL_VERIFICATION_PROVIDER === 'sandbox' ||
    env.PASSPORT_PROVIDER === 'sandbox' ||
    env.PASSPORT_VERIFICATION_PROVIDER === 'sandbox' ||
    env.SMS_PROVIDER === 'sandbox' ||
    env.PAYMENT_PROVIDER === 'sandbox' ||
    /(?:localhost|127\.0\.0\.1|preproduction\.|testapi\.|sandbox\.)/i.test(env.DL_API_BASE_URL || ''))
) {
  console.error('Refusing startup: SANDBOX_MODE, sandbox providers, or UAT/sandbox DL URLs cannot be enabled when NODE_ENV=production.');
  process.exit(1);
}

module.exports = {
  env: env.NODE_ENV,
  isProd,
  port: env.PORT,
  databaseUrl: env.DATABASE_URL,
  jwtSecret: env.JWT_SECRET,
  jwtExpiresIn: env.JWT_EXPIRES_IN,
  sessionTtlHours: env.SESSION_TTL_HOURS,
  holdTtlMinutes: env.HOLD_TTL_MINUTES,
  bcryptRounds: env.BCRYPT_ROUNDS,
  corsOrigins: env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: env.TRUST_PROXY,
  timezone: env.BUSINESS_TIMEZONE,
  maxBookingDays: env.MAX_BOOKING_DAYS,
  authRateLimitMax: env.AUTH_RATE_LIMIT_MAX,
  apiRateLimitMax: env.API_RATE_LIMIT_MAX,
  frontendDir: path.resolve(env.FRONTEND_DIR),

  sandboxMode: !isProd && env.SANDBOX_MODE === 'true',
  kycProvider: env.KYC_PROVIDER,
  kycApiKey: env.KYC_PROVIDER_API_KEY,
  kycBaseUrl: env.KYC_PROVIDER_BASE_URL,
  aadhaarOvseEnabled: env.AADHAAR_OVSE_ENABLED === 'true',

  aadhaarProvider: env.AADHAAR_PROVIDER,
  aadhaarBaseUrl: env.AADHAAR_API_BASE_URL,
  aadhaarClientId: env.AADHAAR_CLIENT_ID,
  aadhaarClientSecret: env.AADHAAR_CLIENT_SECRET,
  uidaiOfflineCertPem: env.UIDAI_OFFLINE_CERT_PEM,
  uidaiPdfCaPem: env.UIDAI_PDF_CA_PEM,

  dlProvider: env.DL_VERIFICATION_PROVIDER || env.DL_PROVIDER || env.KYC_PROVIDER,
  dlBaseUrl: env.DL_API_BASE_URL || env.KYC_PROVIDER_BASE_URL,
  dlApiKey: env.DL_VERIFICATION_API_KEY || env.DL_API_KEY || env.KYC_PROVIDER_API_KEY,
  dlClientId: env.DL_CLIENT_ID,
  dlClientSecret: env.DL_CLIENT_SECRET,
  dlQrPublicKeyPem: env.DL_QR_PUBLIC_KEY_PEM,

  passportProvider: env.PASSPORT_VERIFICATION_PROVIDER || env.PASSPORT_PROVIDER,
  passportBaseUrl: env.PASSPORT_API_BASE_URL,
  passportApiKey: env.PASSPORT_VERIFICATION_API_KEY || env.PASSPORT_API_KEY,

  digilockerClientId: env.DIGILOCKER_CLIENT_ID,
  digilockerClientSecret: env.DIGILOCKER_CLIENT_SECRET,
  digilockerRedirectUri: env.DIGILOCKER_REDIRECT_URI,
  digilockerBaseUrl: env.DIGILOCKER_BASE_URL,
  digilockerScope: env.DIGILOCKER_SCOPE,
  digilockerCaPem: env.DIGILOCKER_CA_PEM,
  kycEncryptionKey: env.KYC_ENCRYPTION_KEY || env.MFA_ENCRYPTION_KEY || env.JWT_SECRET,
  ocrProvider: env.OCR_PROVIDER,
  googleVisionApiKey: env.GOOGLE_VISION_API_KEY,

  paymentProvider: env.PAYMENT_PROVIDER,
  razorpayKeyId: env.RAZORPAY_KEY_ID,
  razorpayKeySecret: env.RAZORPAY_KEY_SECRET,
  razorpayWebhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
  stripeSecretKey: env.STRIPE_SECRET_KEY,
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,

  emailProvider: env.EMAIL_PROVIDER,
  emailFrom: env.EMAIL_FROM,
  resendApiKey: env.RESEND_API_KEY,
  smsProvider: env.SMS_PROVIDER,
  smsApiKey: env.SMS_API_KEY,
  smsSenderId: env.SMS_SENDER_ID,
  msg91AuthKey: env.MSG91_AUTH_KEY || env.SMS_API_KEY,
  msg91TemplateId: env.MSG91_TEMPLATE_ID,
  msg91SenderId: env.MSG91_SENDER_ID || env.SMS_SENDER_ID,
  twilioAccountSid: env.TWILIO_ACCOUNT_SID,
  twilioAuthToken: env.TWILIO_AUTH_TOKEN,
  twilioVerifyServiceSid: env.TWILIO_VERIFY_SERVICE_SID,

  storageProvider: env.STORAGE_PROVIDER,
  storageBucket: env.STORAGE_BUCKET,
  storageRegion: env.STORAGE_REGION,
  storageAccessKeyId: env.STORAGE_ACCESS_KEY_ID,
  storageSecretAccessKey: env.STORAGE_SECRET_ACCESS_KEY,
  storageEndpoint: env.STORAGE_ENDPOINT,
  localVaultDir: path.resolve(env.LOCAL_VAULT_DIR),

  supportInboxEnabled: env.SUPPORT_INBOX_ENABLED === 'true',
  staffMfaRequired: env.STAFF_MFA_REQUIRED === 'true',
  mfaEncryptionKey: env.MFA_ENCRYPTION_KEY || env.JWT_SECRET,
  documentRetentionDays: env.DOCUMENT_RETENTION_DAYS,
  appPublicUrl: env.APP_PUBLIC_URL,
};
