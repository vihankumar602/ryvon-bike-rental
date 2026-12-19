const router = require('express').Router();
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimit');
const asyncHandler = require('../utils/asyncHandler');
const { serializeUser } = require('../serializers');
const { recordAudit } = require('../utils/audit');
const phoneService = require('../services/phoneVerificationService');

router.use(requireAuth);

router.get('/verification-status', asyncHandler(async (req, res) => {
  const status = await phoneService.getVerificationStatus(req.user);
  res.json({ data: status });
}));

router.post('/send-otp', authLimiter, requireCsrf, validate({ body: schemas.sendPhoneOtp }), asyncHandler(async (req, res) => {
  const result = await phoneService.sendOtp({
    user: req.user,
    phone: req.body.phone,
    countryCode: req.body.countryCode || '+91',
  });

  await recordAudit({
    req,
    action: 'PHONE_OTP_SENT',
    resourceType: 'PhoneVerification',
    resourceId: result.transaction.id,
    metadata: {
      phoneMasked: result.phoneMasked,
      provider: result.transaction.provider,
    },
  });

  // Never expose OTP in response
  res.json({
    data: {
      transactionId: result.transaction.id,
      status: result.transaction.status,
      phoneMasked: result.phoneMasked,
      countryCode: '+91',
      provider: result.transaction.provider,
      expiresAt: result.transaction.expiresAt.toISOString(),
      resendAvailableAt: result.transaction.resendAvailableAt.toISOString(),
      cooldownSeconds: result.cooldownSeconds,
      user: serializeUser(result.user),
    },
  });
}));

router.post('/verify-otp', authLimiter, requireCsrf, validate({ body: schemas.verifyPhoneOtp }), asyncHandler(async (req, res) => {
  const result = await phoneService.verifyOtp({
    user: req.user,
    phone: req.body.phone,
    otp: req.body.otp,
  });

  await recordAudit({
    req,
    action: 'PHONE_VERIFIED',
    resourceType: 'PhoneVerification',
    resourceId: result.transaction.id,
    metadata: {
      phoneMasked: phoneService.maskIndianPhone(result.transaction.phone),
      provider: result.transaction.provider,
    },
  });

  res.json({
    data: {
      verified: true,
      status: 'VERIFIED',
      verifiedAt: result.transaction.verifiedAt ? result.transaction.verifiedAt.toISOString() : null,
      user: serializeUser(result.user),
    },
  });
}));

router.put('/change-number', requireCsrf, validate({ body: schemas.changePhoneNumber }), asyncHandler(async (req, res) => {
  const updatedUser = await phoneService.changeNumber({
    user: req.user,
    phone: req.body.phone,
    countryCode: req.body.countryCode || '+91',
  });

  await recordAudit({
    req,
    action: 'PHONE_NUMBER_CHANGED',
    resourceType: 'User',
    resourceId: updatedUser.id,
    metadata: {
      phoneMasked: phoneService.maskIndianPhone(updatedUser.phone),
      status: updatedUser.phoneVerificationStatus,
    },
  });

  res.json({
    data: {
      status: updatedUser.phoneVerificationStatus,
      user: serializeUser(updatedUser),
    },
  });
}));

module.exports = router;
