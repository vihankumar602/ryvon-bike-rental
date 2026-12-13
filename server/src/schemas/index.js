const { z } = require('zod');
const { parseDateOnly } = require('../utils/dates');

const dateOnly = z
  .string({ required_error: 'Date is required' })
  .refine((s) => parseDateOnly(s) !== null, 'Must be a valid date in YYYY-MM-DD format');

// bcrypt only uses the first 72 BYTES of a password; reject longer ones instead of silently truncating.
const password = z
  .string({ required_error: 'Password is required' })
  .min(8, 'Password must be at least 8 characters')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= 72, 'Password must be at most 72 bytes');

const email = z.string({ required_error: 'Email is required' }).trim().toLowerCase().email('Invalid email address').max(254);
const phone = z.string().trim().regex(/^[+0-9 ()-]{7,20}$/, 'Invalid phone number');
const licenseNumber = z.string().trim().regex(/^[A-Za-z0-9 -]{5,30}$/, 'Invalid licence number');

const register = z.object({
  name: z.string({ required_error: 'Name is required' }).trim().min(2, 'Name is too short').max(80),
  email,
  password,
  phone: phone.optional(),
  licenseNumber: licenseNumber.optional(),
  rememberMe: z.boolean().optional(),
});

const login = z.object({
  email,
  password: z.string({ required_error: 'Password is required' }).min(1).max(200),
  totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
  rememberMe: z.boolean().optional(),
});

const changePassword = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: password,
});

const forgotPassword = z.object({ email });

const resetPasswordConfirm = z.object({
  token: z.string().trim().min(16).max(128),
  newPassword: password,
});

const verifyTokenConfirm = z.object({
  token: z.string().trim().min(4).max(128),
});

const verifyPhoneRequest = z.object({
  phone,
});

const mfaVerify = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter a 6-digit authenticator code'),
});

const mfaChallengeLogin = z.object({
  challengeToken: z.string().min(20),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter a 6-digit authenticator code'),
});

const avatarValue = z
  .string()
  .trim()
  .max(220000, 'Avatar image too large (max ~160 KB)')
  .refine(
    (v) => /^https:\/\/.+/.test(v) || /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v),
    'Avatar must be an https URL or compressed JPEG/PNG/WebP image'
  );

const updateProfile = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    phone: phone.nullable().optional(),
    licenseNumber: licenseNumber.nullable().optional(),
    location: z.string().trim().max(120).nullable().optional(),
    gender: z.enum(['Male', 'Female', 'Non-Binary', 'Prefer not to say']).nullable().optional(),
    emergencyName: z.string().trim().min(2).max(80).nullable().optional(),
    emergencyRelation: z.string().trim().min(2).max(60).nullable().optional(),
    emergencyPhone: phone.nullable().optional(),
    notifySms: z.boolean().optional(),
    notifyEmail: z.boolean().optional(),
    avatar: avatarValue.nullable().optional(),
  })
  .refine((o) => Object.keys(o).length > 0, 'Provide at least one field to update');

const PICKUP_TIMES = ['09:00 AM', '11:00 AM', '02:00 PM', '06:00 PM'];
const PAYMENT_MODES = ['Instant UPI', 'Credit/Debit Card', 'Net Banking', 'Pay at Hub'];

const bookingBase = {
  bikeId: z.string({ required_error: 'bikeId is required' }).trim().min(1).max(64),
  startDate: dateOnly,
  endDate: dateOnly,
  extras: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  couponCode: z.string().trim().toUpperCase().max(20).optional(),
};

const quoteBooking = z.object(bookingBase);

const createBooking = z.object({
  ...bookingBase,
  pickupTime: z.enum(PICKUP_TIMES).default('09:00 AM'),
  pickupHub: z.string({ required_error: 'pickupHub is required' }).trim().min(2).max(100),
  destination: z.string().trim().max(120).optional(),
  source: z.string().trim().max(120).optional(),
  paymentMode: z.enum(PAYMENT_MODES).default('Instant UPI'),
  agreementVersion: z.string().trim().min(1).max(30).optional(),
  acceptAgreement: z.boolean().optional(),
});

const BOOKING_STATUS_FILTER = ['Upcoming', 'Active', 'Completed', 'Cancelled'];
const listBookingsQuery = z.object({
  status: z.enum(BOOKING_STATUS_FILTER).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const bookingIdParam = z.object({ id: z.string().regex(/^RDS-\d{4}-\d{6}$/, 'Invalid booking id') });
const bikeIdParam = z.object({ id: z.string().trim().min(1).max(64) });
const uuidParam = z.object({ id: z.string().uuid('Invalid identifier') });

const listBikesQuery = z.object({
  type: z.string().trim().max(40).optional(),
  brand: z.string().trim().max(40).optional(),
  search: z.string().trim().max(60).optional(),
  available: z.enum(['true', 'false']).optional(),
  sort: z.enum(['price_asc', 'price_desc', 'rating']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

const availabilityQuery = z.object({
  start: dateOnly,
  end: dateOnly,
  hub: z.string().trim().max(100).optional(),
});

const emptyToUndefined = (v) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v);

// Verification schemas
const submitVerification = z.object({
  kind: z.enum(['IDENTITY', 'DRIVING_LICENCE']).default('DRIVING_LICENCE'),
  riderResidency: z.enum(['INDIAN', 'FOREIGN']),
  issuingCountry: z.string().trim().min(2).max(10).default('IN'),
  documentType: z.enum(['DRIVING_LICENCE', 'PASSPORT', 'IDP', 'AADHAAR_OFFLINE_XML', 'NATIONAL_ID']).default('DRIVING_LICENCE'),
  documentReference: z.preprocess(emptyToUndefined, z.string().trim().min(4).max(64).optional()),
  documentIds: z.array(z.string().uuid()).min(1).max(4).optional(),
  submissionMode: z.enum(['DOCUMENTS', 'PROVIDER']).optional(),
  licenceClass: z.preprocess(emptyToUndefined, z.string().trim().max(40).optional()),
  dateOfBirth: dateOnly.optional(),
  validFrom: dateOnly.optional(),
  expiresAt: dateOnly.optional(),
  hasIdp: z.boolean().optional(),
  idpReference: z.preprocess(emptyToUndefined, z.string().trim().max(40).optional()),
  hasHomeMotorcycleEndorsement: z.boolean().optional(),
  intendedStayDays: z.coerce.number().int().min(1).max(730).optional(),
  consentGiven: z.boolean(),
  consentVersion: z.string().trim().min(1).max(32).default('dpdp-kyc-v2026.1'),
  consentPurpose: z.string().trim().min(5).max(300).default('Verify rider identity and motorcycle driving eligibility prior to vehicle rental handover.'),
});

const uploadDocument = z.object({
  verificationId: z.string().uuid().optional(),
  documentKind: z.enum(['DRIVING_LICENCE_FRONT', 'DRIVING_LICENCE_BACK', 'FOREIGN_DRIVING_LICENCE', 'AADHAAR_CARD', 'PASSPORT', 'IDP', 'OTHER_ELIGIBILITY']),
  originalName: z.string().trim().min(1).max(120),
  mimeType: z.enum(['image/jpeg', 'image/png', 'application/pdf']),
  base64Data: z.string().min(12).max(7500000), // ~5MB binary encoded as base64
});

const reviewVerification = z.object({
  status: z.enum(['VERIFIED', 'REJECTED', 'RESUBMISSION_REQUIRED', 'NEEDS_MANUAL_REVIEW', 'EXPIRED']),
  reasonCode: z.string().trim().min(2).max(80),
  reviewerNotes: z.string().trim().max(500).optional(),
  inPersonVerified: z.boolean().optional(),
});

// Assets & Operations schemas
const createAsset = z.object({
  bikeModelId: z.string().trim().min(1).max(64),
  registrationNumber: z.string().trim().min(4).max(30),
  vinOrFrameNo: z.string().trim().max(50).optional(),
  hubName: z.string().trim().min(2).max(100),
  conditionGrade: z.enum(['A', 'B', 'C']).default('A'),
  odometerKm: z.coerce.number().int().min(0).default(0),
  insuranceExpiresAt: dateOnly.optional(),
  pucExpiresAt: dateOnly.optional(),
  fitnessExpiresAt: dateOnly.optional(),
  nextServiceDueKm: z.coerce.number().int().min(0).optional(),
});

const updateAsset = z.object({
  hubName: z.string().trim().min(2).max(100).optional(),
  status: z.enum(['ACTIVE', 'MAINTENANCE', 'INACTIVE', 'RETIRED']).optional(),
  conditionGrade: z.enum(['A', 'B', 'C']).optional(),
  odometerKm: z.coerce.number().int().min(0).optional(),
  insuranceExpiresAt: dateOnly.nullable().optional(),
  pucExpiresAt: dateOnly.nullable().optional(),
  notes: z.string().trim().max(500).optional(),
});

const createMaintenance = z.object({
  type: z.string().trim().min(2).max(80),
  description: z.string().trim().min(4).max(500),
  blocksRental: z.boolean().default(true),
});

const operatorBookingAction = z.object({
  action: z.enum(['APPROVE', 'REJECT', 'RESCHEDULE', 'CANCEL']),
  reasonCode: z.string().trim().min(2).max(120),
  newStartDate: dateOnly.optional(),
  newEndDate: dateOnly.optional(),
});

const createChecklist = z.object({
  phase: z.enum(['PRE_HANDOVER', 'RETURN']),
  odometerKm: z.coerce.number().int().min(0).max(2000000),
  fuelPercent: z.coerce.number().int().min(0).max(100),
  accessories: z.array(z.string().trim().max(60)).max(20).default([]),
  damageNotes: z.string().trim().max(1000).optional(),
  photoRefs: z.array(z.string().trim().max(300)).max(12).default([]),
  inPersonIdMatched: z.boolean().default(false),
  riderAcknowledged: z.boolean().default(false),
});

// Payment schemas
const createPaymentOrder = z.object({
  bookingId: z.string().regex(/^RDS-\d{4}-\d{6}$/),
  includeDeposit: z.boolean().default(true),
});

const verifyPayment = z.object({
  bookingId: z.string().regex(/^RDS-\d{4}-\d{6}$/),
  providerOrderId: z.string().min(4).max(128),
  providerPaymentId: z.string().min(4).max(128),
  signature: z.string().min(8).max(256),
});

const requestRefund = z.object({
  transactionId: z.string().uuid(),
  amountInr: z.coerce.number().int().min(1).optional(),
  reason: z.string().trim().min(3).max(250),
});

// Support schemas
const createTicket = z.object({
  contactName: z.string().trim().min(2).max(80),
  contactEmail: email,
  contactPhone: phone.optional(),
  bookingId: z.string().regex(/^RDS-\d{4}-\d{6}$/).optional(),
  category: z.string().trim().min(2).max(80),
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(5).max(2000),
});

const replyTicket = z.object({
  body: z.string().trim().min(1).max(2000),
  internalNote: z.boolean().default(false),
  status: z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_RIDER', 'RESOLVED', 'CLOSED']).optional(),
});

module.exports = {
  register,
  login,
  changePassword,
  forgotPassword,
  resetPasswordConfirm,
  verifyTokenConfirm,
  verifyPhoneRequest,
  mfaVerify,
  mfaChallengeLogin,
  updateProfile,
  quoteBooking,
  createBooking,
  listBookingsQuery,
  bookingIdParam,
  bikeIdParam,
  uuidParam,
  listBikesQuery,
  availabilityQuery,
  submitVerification,
  uploadDocument,
  reviewVerification,
  createAsset,
  updateAsset,
  createMaintenance,
  operatorBookingAction,
  createChecklist,
  createPaymentOrder,
  verifyPayment,
  requestRefund,
  createTicket,
  replyTicket,
  PICKUP_TIMES,
  PAYMENT_MODES,
};
