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
  KYC_PROVIDER: z.enum(['unconfigured', 'sandbox', 'karza', 'signzy', 'digilocker']).default('unconfigured'),
  KYC_PROVIDER_API_KEY: z.string().default(''),
  KYC_PROVIDER_BASE_URL: z.string().default(''),
  AADHAAR_OVSE_ENABLED: z.enum(['true', 'false']).default('false'),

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
if (isProd && (env.SANDBOX_MODE === 'true' || env.KYC_PROVIDER === 'sandbox' || env.PAYMENT_PROVIDER === 'sandbox')) {
  console.error('Refusing startup: SANDBOX_MODE or sandbox providers cannot be enabled when NODE_ENV=production.');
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
