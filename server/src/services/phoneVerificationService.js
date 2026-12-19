const prisma = require('../db');
const smsOtpProvider = require('../adapters/smsOtpProvider');
const { AppError, badRequest, conflict, serviceUnavailable } = require('../utils/errors');

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RESEND_COOLDOWN_MS = 45 * 1000; // 45 seconds (within 30-60s requirement)
const MAX_OTP_ATTEMPTS = 5;

/**
 * Strictly validates an Indian 10-digit mobile number (starting with 6-9, digits only).
 * Supports optional +91 country code prefix without letters, spaces, or special symbols.
 */
function validateIndianMobileNumber(rawPhone, rawCountryCode = '+91') {
  const cc = String(rawCountryCode || '+91').trim();
  if (cc !== '+91') {
    return { valid: false, message: 'Only Indian mobile numbers (+91) are supported.' };
  }

  const input = String(rawPhone ?? '').trim();
  if (!input) {
    return { valid: false, message: 'Please enter your 10-digit Indian mobile number.' };
  }
  if (/[a-zA-Z]/.test(input)) {
    return { valid: false, message: 'Mobile number cannot contain letters.' };
  }
  if (input.startsWith('-')) {
    return { valid: false, message: 'Mobile number cannot be negative.' };
  }

  const withoutPrefix = input.startsWith('+91') ? input.slice(3) : input;
  if (/[^0-9]/.test(withoutPrefix)) {
    return { valid: false, message: 'Mobile number must contain digits only (no spaces or special characters).' };
  }
  if (withoutPrefix.length < 10) {
    return { valid: false, message: 'Mobile number must be exactly 10 digits.' };
  }
  if (withoutPrefix.length > 10) {
    return { valid: false, message: 'Mobile number cannot exceed 10 digits.' };
  }
  if (!/^[6-9]\d{9}$/.test(withoutPrefix)) {
    return { valid: false, message: 'Enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.' };
  }

  return {
    valid: true,
    mobile10: withoutPrefix,
    countryCode: '+91',
    e164: `+91${withoutPrefix}`,
  };
}

function maskIndianPhone(mobile10) {
  const clean = String(mobile10 || '').replace(/\D/g, '');
  if (clean.length < 4) return '******';
  return `${'*'.repeat(Math.max(6, clean.length - 4))}${clean.slice(-4)}`;
}

async function ensurePhoneNotDuplicate(userId, mobile10) {
  const variants = [mobile10, `+91${mobile10}`, `+91 ${mobile10}`, `91${mobile10}`];
  const existing = await prisma.user.findFirst({
    where: {
      id: { not: userId },
      phoneVerified: true,
      phone: { in: variants },
    },
    select: { id: true },
  });
  if (existing) {
    throw conflict('DUPLICATE_PHONE_NUMBER', 'This mobile number is already verified with another account.');
  }
}

async function sendOtp({ user, phone, countryCode = '+91' }) {
  const parsed = validateIndianMobileNumber(phone, countryCode);
  if (!parsed.valid) {
    throw badRequest(parsed.message);
  }

  await ensurePhoneNotDuplicate(user.id, parsed.mobile10);

  const now = new Date();
  const latestPending = await prisma.phoneVerification.findFirst({
    where: {
      userId: user.id,
      phone: parsed.mobile10,
      status: 'PENDING',
    },
    orderBy: { createdAt: 'desc' },
  });

  if (latestPending && latestPending.resendAvailableAt > now && latestPending.expiresAt > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((latestPending.resendAvailableAt.getTime() - now.getTime()) / 1000));
    throw new AppError(
      429,
      'OTP_COOLDOWN',
      `Please wait ${retryAfterSeconds} seconds before requesting another OTP.`,
      { retryAfterSeconds }
    );
  }

  const providerRes = await smsOtpProvider.sendOtp({
    userId: user.id,
    mobile10: parsed.mobile10,
    countryCode: '+91',
  });

  if (!providerRes.ok) {
    throw serviceUnavailable(providerRes.code || 'SMS_PROVIDER_UNAVAILABLE', providerRes.message);
  }

  const expiresAt = new Date(now.getTime() + OTP_TTL_MS);
  const resendAvailableAt = new Date(now.getTime() + RESEND_COOLDOWN_MS);

  const [, txn, updatedUser] = await prisma.$transaction([
    prisma.phoneVerification.updateMany({
      where: { userId: user.id, status: 'PENDING' },
      data: { status: 'EXPIRED', failureReason: 'SUPERSEDED_BY_NEW_OTP' },
    }),
    prisma.phoneVerification.create({
      data: {
        userId: user.id,
        phone: parsed.mobile10,
        countryCode: '+91',
        status: 'PENDING',
        provider: providerRes.provider,
        providerReference: providerRes.providerReference || null,
        otpHash: providerRes.otpHash || null,
        attempts: 0,
        maxAttempts: MAX_OTP_ATTEMPTS,
        resendAvailableAt,
        expiresAt,
      },
    }),
    prisma.user.update({
      where: { id: user.id },
      data: {
        phone: parsed.mobile10,
        phoneCountryCode: '+91',
        phoneVerified: false,
        phoneVerifiedAt: null,
        phoneVerificationStatus: 'PENDING',
        phoneProviderRef: providerRes.providerReference || null,
      },
    }),
  ]);

  return {
    transaction: txn,
    user: updatedUser,
    phoneMasked: maskIndianPhone(parsed.mobile10),
    cooldownSeconds: Math.floor(RESEND_COOLDOWN_MS / 1000),
  };
}

async function verifyOtp({ user, phone, otp }) {
  const cleanOtp = String(otp || '').trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    throw badRequest('Enter a valid 6-digit numeric OTP.');
  }

  let mobileFilter;
  if (phone) {
    const parsed = validateIndianMobileNumber(phone, '+91');
    if (!parsed.valid) throw badRequest(parsed.message);
    mobileFilter = parsed.mobile10;
  }

  const pending = await prisma.phoneVerification.findFirst({
    where: {
      userId: user.id,
      status: 'PENDING',
      ...(mobileFilter ? { phone: mobileFilter } : {}),
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!pending) {
    throw badRequest('No active OTP verification request found. Please send a new OTP.');
  }

  const now = new Date();
  if (pending.expiresAt <= now) {
    await prisma.$transaction([
      prisma.phoneVerification.update({
        where: { id: pending.id },
        data: { status: 'EXPIRED', failureReason: 'OTP_EXPIRED' },
      }),
      prisma.user.update({
        where: { id: user.id },
        data: { phoneVerificationStatus: 'EXPIRED', phoneVerified: false, phoneVerifiedAt: null },
      }),
    ]);
    const err = badRequest('OTP has expired (5-minute limit). Please request a new OTP.');
    err.code = 'OTP_EXPIRED';
    throw err;
  }

  if (pending.attempts >= pending.maxAttempts) {
    await prisma.$transaction([
      prisma.phoneVerification.update({
        where: { id: pending.id },
        data: { status: 'FAILED', failureReason: 'MAX_OTP_ATTEMPTS' },
      }),
      prisma.user.update({
        where: { id: user.id },
        data: { phoneVerificationStatus: 'FAILED', phoneVerified: false, phoneVerifiedAt: null },
      }),
    ]);
    throw new AppError(429, 'MAX_OTP_ATTEMPTS', 'Maximum OTP attempts exceeded. Please request a new OTP.');
  }

  await ensurePhoneNotDuplicate(user.id, pending.phone);

  const checkRes = await smsOtpProvider.verifyOtp({
    userId: user.id,
    mobile10: pending.phone,
    countryCode: pending.countryCode || '+91',
    otp: cleanOtp,
    provider: pending.provider,
    providerReference: pending.providerReference,
    otpHash: pending.otpHash,
  });

  if (!checkRes.ok) {
    if (checkRes.reasonCode === 'SMS_PROVIDER_UNAVAILABLE') {
      throw serviceUnavailable('SMS_PROVIDER_UNAVAILABLE', checkRes.message);
    }
    if (checkRes.reasonCode === 'OTP_EXPIRED') {
      await prisma.$transaction([
        prisma.phoneVerification.update({
          where: { id: pending.id },
          data: { status: 'EXPIRED', failureReason: 'OTP_EXPIRED' },
        }),
        prisma.user.update({
          where: { id: user.id },
          data: { phoneVerificationStatus: 'EXPIRED', phoneVerified: false, phoneVerifiedAt: null },
        }),
      ]);
      const err = badRequest(checkRes.message);
      err.code = 'OTP_EXPIRED';
      throw err;
    }

    const nextAttempts = pending.attempts + 1;
    const lockedOut = checkRes.reasonCode === 'MAX_OTP_ATTEMPTS' || nextAttempts >= pending.maxAttempts;
    await prisma.$transaction([
      prisma.phoneVerification.update({
        where: { id: pending.id },
        data: {
          attempts: nextAttempts,
          ...(lockedOut ? { status: 'FAILED', failureReason: 'MAX_OTP_ATTEMPTS' } : {}),
        },
      }),
      ...(lockedOut
        ? [
            prisma.user.update({
              where: { id: user.id },
              data: { phoneVerificationStatus: 'FAILED', phoneVerified: false, phoneVerifiedAt: null },
            }),
          ]
        : []),
    ]);

    if (lockedOut) {
      throw new AppError(429, 'MAX_OTP_ATTEMPTS', 'Too many incorrect OTP attempts. Please request a new OTP.');
    }

    const remaining = pending.maxAttempts - nextAttempts;
    const err = badRequest(`Incorrect OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`);
    err.code = 'INVALID_OTP';
    err.details = { attemptsRemaining: remaining };
    throw err;
  }

  const verifiedAt = new Date();
  const [updatedTxn, updatedUser] = await prisma.$transaction([
    prisma.phoneVerification.update({
      where: { id: pending.id },
      data: { status: 'VERIFIED', verifiedAt, failureReason: null },
    }),
    prisma.user.update({
      where: { id: user.id },
      data: {
        phone: pending.phone,
        phoneCountryCode: pending.countryCode || '+91',
        phoneVerified: true,
        phoneVerifiedAt: verifiedAt,
        phoneVerificationStatus: 'VERIFIED',
        phoneProviderRef: pending.providerReference || null,
      },
    }),
  ]);

  return { transaction: updatedTxn, user: updatedUser };
}

async function getVerificationStatus(user) {
  const providerStatus = smsOtpProvider.getSmsOtpProviderStatus();
  let activeTxn = await prisma.phoneVerification.findFirst({
    where: { userId: user.id, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });

  const now = new Date();
  let derivedStatus = user.phoneVerificationStatus || (user.phoneVerified ? 'VERIFIED' : user.phone ? 'PENDING' : 'NOT_ADDED');

  if (activeTxn && activeTxn.expiresAt <= now) {
    activeTxn = await prisma.phoneVerification.update({
      where: { id: activeTxn.id },
      data: { status: 'EXPIRED', failureReason: 'OTP_EXPIRED' },
    });
    if (!user.phoneVerified) {
      derivedStatus = 'EXPIRED';
      await prisma.user.update({
        where: { id: user.id },
        data: { phoneVerificationStatus: 'EXPIRED' },
      }).catch(() => {});
    }
    activeTxn = null;
  }

  return {
    phone: user.phone || null,
    phoneMasked: user.phone ? maskIndianPhone(user.phone) : null,
    countryCode: user.phoneCountryCode || '+91',
    status: user.phoneVerified ? 'VERIFIED' : derivedStatus,
    phoneVerified: Boolean(user.phoneVerified),
    phoneVerifiedAt: user.phoneVerifiedAt ? user.phoneVerifiedAt.toISOString() : null,
    smsConfigured: providerStatus.configured,
    smsProvider: providerStatus.provider,
    activeTransaction: activeTxn
      ? {
          id: activeTxn.id,
          phoneMasked: maskIndianPhone(activeTxn.phone),
          expiresAt: activeTxn.expiresAt.toISOString(),
          resendAvailableAt: activeTxn.resendAvailableAt.toISOString(),
          attemptsRemaining: Math.max(0, activeTxn.maxAttempts - activeTxn.attempts),
        }
      : null,
  };
}

async function changeNumber({ user, phone, countryCode = '+91' }) {
  const parsed = validateIndianMobileNumber(phone, countryCode);
  if (!parsed.valid) {
    throw badRequest(parsed.message);
  }

  await ensurePhoneNotDuplicate(user.id, parsed.mobile10);

  const [, updatedUser] = await prisma.$transaction([
    prisma.phoneVerification.updateMany({
      where: { userId: user.id, status: 'PENDING' },
      data: { status: 'EXPIRED', failureReason: 'PHONE_NUMBER_CHANGED' },
    }),
    prisma.user.update({
      where: { id: user.id },
      data: {
        phone: parsed.mobile10,
        phoneCountryCode: '+91',
        phoneVerified: false,
        phoneVerifiedAt: null,
        phoneVerificationStatus: 'PENDING',
        phoneProviderRef: null,
      },
    }),
  ]);

  return updatedUser;
}

module.exports = {
  OTP_TTL_MS,
  RESEND_COOLDOWN_MS,
  MAX_OTP_ATTEMPTS,
  validateIndianMobileNumber,
  maskIndianPhone,
  sendOtp,
  verifyOtp,
  getVerificationStatus,
  changeNumber,
};
