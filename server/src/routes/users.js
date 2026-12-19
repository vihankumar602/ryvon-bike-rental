const router = require('express').Router();
const prisma = require('../db');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { serializeUser } = require('../serializers');
const { recordAudit } = require('../utils/audit');

// Only explicitly whitelisted non-privileged profile fields can be changed by the caller.
router.patch('/me', requireAuth, requireCsrf, validate({ body: schemas.updateProfile }), asyncHandler(async (req, res) => {
  const b = req.body;
  const data = {};
  if (b.name !== undefined) data.name = b.name;
  if (b.licenseNumber !== undefined) data.licenseNumber = b.licenseNumber;
  if (b.location !== undefined) data.location = b.location;
  if (b.gender !== undefined) data.gender = b.gender;
  if (b.emergencyName !== undefined) data.emergencyName = b.emergencyName;
  if (b.emergencyRelation !== undefined) data.emergencyRelation = b.emergencyRelation;
  if (b.emergencyPhone !== undefined) data.emergencyPhone = b.emergencyPhone;
  if (b.notifySms !== undefined) data.notifySms = b.notifySms;
  if (b.notifyEmail !== undefined) data.notifyEmail = b.notifyEmail;
  if (b.avatar !== undefined) data.avatar = b.avatar;

  // Changing phone number invalidates prior phone verification status
  if (b.phone !== undefined) {
    data.phone = b.phone;
    if (b.phone !== req.user.phone) {
      data.phoneVerified = false;
      data.phoneVerifiedAt = null;
      data.phoneVerificationStatus = b.phone ? 'PENDING' : 'NOT_ADDED';
      data.phoneProviderRef = null;
    }
  }

  const user = await prisma.user.update({ where: { id: req.user.id }, data });
  await recordAudit({
    req,
    action: 'USER_PROFILE_UPDATED',
    resourceType: 'User',
    resourceId: user.id,
    metadata: { updatedFields: Object.keys(data) },
  });
  res.json({ data: { user: serializeUser(user) } });
}));

module.exports = router;
