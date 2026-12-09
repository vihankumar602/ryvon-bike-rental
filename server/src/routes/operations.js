const router = require('express').Router();
const prisma = require('../db');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf, requireRole } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { badRequest, notFound, conflict } = require('../utils/errors');
const { serializeBooking } = require('../serializers');
const { recordAudit } = require('../utils/audit');
const { parseDateOnly, diffDays } = require('../utils/dates');
const { dispatchNotification } = require('../adapters/notificationProvider');

router.use(requireAuth, requireRole('STAFF', 'ADMIN'));

router.get('/bookings', asyncHandler(async (req, res) => {
  const items = await prisma.booking.findMany({
    include: {
      bike: true,
      asset: true,
      user: { select: { id: true, name: true, email: true, phone: true, emailVerified: true, phoneVerified: true } },
      checklists: true,
      agreementAcceptance: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  res.json({
    data: items.map((b) => ({
      ...serializeBooking(b),
      rider: b.user,
      checklists: b.checklists,
    })),
  });
}));

router.post('/bookings/:id/action', requireCsrf, validate({ params: schemas.bookingIdParam, body: schemas.operatorBookingAction }), asyncHandler(async (req, res) => {
  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: { user: true, bike: true, asset: true },
  });
  if (!booking) throw notFound('Booking not found');

  const { action, reasonCode, newStartDate, newEndDate } = req.body;
  let updated;

  if (action === 'APPROVE') {
    if (['CANCELLED', 'REJECTED', 'HOLD_EXPIRED', 'RETURNED'].includes(booking.operationalStatus)) {
      throw conflict('INVALID_STATE', `Cannot approve booking in ${booking.operationalStatus} state`);
    }
    const dlVerif = await prisma.riderVerification.findUnique({
      where: { userId_kind: { userId: booking.userId, kind: 'DRIVING_LICENCE' } },
      select: { status: true, expiresAt: true },
    });
    if (!dlVerif || dlVerif.status !== 'VERIFIED' || (dlVerif.expiresAt && dlVerif.expiresAt < booking.endDate)) {
      throw conflict(
        'ELIGIBILITY_NOT_VERIFIED',
        'Booking cannot be approved until the rider driving licence is VERIFIED and valid through the rental return date.'
      );
    }
    updated = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        operationalStatus: 'APPROVED',
        approvedById: req.user.id,
        approvedAt: new Date(),
        holdExpiresAt: null,
      },
      include: { bike: true, asset: true, agreementAcceptance: true },
    });
  } else if (action === 'REJECT') {
    updated = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        operationalStatus: 'REJECTED',
        rejectedReason: reasonCode,
        cancelledAt: new Date(),
      },
      include: { bike: true, asset: true, agreementAcceptance: true },
    });
  } else if (action === 'CANCEL') {
    updated = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: 'CANCELLED',
        operationalStatus: 'CANCELLED',
        cancellationReason: reasonCode,
        cancelledAt: new Date(),
      },
      include: { bike: true, asset: true, agreementAcceptance: true },
    });
  } else if (action === 'RESCHEDULE') {
    const s = parseDateOnly(newStartDate);
    const e = parseDateOnly(newEndDate);
    if (!s || !e || e < s) throw badRequest('Valid newStartDate and newEndDate are required to reschedule');
    const days = Math.max(1, diffDays(s, e));
    updated = await prisma.booking.update({
      where: { id: booking.id },
      data: { startDate: s, endDate: e, days },
      include: { bike: true, asset: true, agreementAcceptance: true },
    });
  }

  await recordAudit({
    req,
    action: `OPERATOR_BOOKING_${action}`,
    resourceType: 'Booking',
    resourceId: booking.id,
    metadata: { reasonCode },
  });

  if (booking.user && booking.user.email) {
    await dispatchNotification({
      userId: booking.userId,
      channel: 'EMAIL',
      template: 'BOOKING_STATUS',
      recipient: booking.user.email,
      payload: { bookingId: booking.id, status: updated.operationalStatus, details: reasonCode },
      idempotencyKey: `op-act-${booking.id}-${action}-${Date.now()}`,
    });
  }

  res.json({ data: { booking: serializeBooking(updated) } });
}));

router.post('/bookings/:id/checklists', requireCsrf, validate({ params: schemas.bookingIdParam, body: schemas.createChecklist }), asyncHandler(async (req, res) => {
  const booking = await prisma.booking.findUnique({ where: { id: req.params.id } });
  if (!booking) throw notFound('Booking not found');

  if (req.body.phase === 'PRE_HANDOVER') {
    if (!req.body.inPersonIdMatched) {
      throw badRequest('In-person original driving licence match is required before vehicle handover.');
    }
    const dlVerif = await prisma.riderVerification.findUnique({
      where: { userId_kind: { userId: booking.userId, kind: 'DRIVING_LICENCE' } },
      select: { status: true, expiresAt: true },
    });
    if (!dlVerif || dlVerif.status !== 'VERIFIED' || (dlVerif.expiresAt && dlVerif.expiresAt < booking.endDate)) {
      throw conflict(
        'ELIGIBILITY_NOT_VERIFIED',
        'Cannot complete vehicle handover: rider driving licence is not VERIFIED or expires before rental return.'
      );
    }
  }

  const checklist = await prisma.handoverChecklist.upsert({
    where: { bookingId_phase: { bookingId: booking.id, phase: req.body.phase } },
    create: {
      bookingId: booking.id,
      phase: req.body.phase,
      odometerKm: req.body.odometerKm,
      fuelPercent: req.body.fuelPercent,
      accessoriesJson: req.body.accessories,
      damageNotes: req.body.damageNotes || null,
      photoRefsJson: req.body.photoRefs,
      inPersonIdMatched: req.body.inPersonIdMatched,
      riderAcknowledgedAt: req.body.riderAcknowledged ? new Date() : null,
      staffUserId: req.user.id,
    },
    update: {
      odometerKm: req.body.odometerKm,
      fuelPercent: req.body.fuelPercent,
      accessoriesJson: req.body.accessories,
      damageNotes: req.body.damageNotes || null,
      photoRefsJson: req.body.photoRefs,
      inPersonIdMatched: req.body.inPersonIdMatched,
      riderAcknowledgedAt: req.body.riderAcknowledged ? new Date() : null,
      staffUserId: req.user.id,
    },
  });

  const nextOpStatus = req.body.phase === 'PRE_HANDOVER' ? 'HANDED_OVER' : 'RETURNED';
  await prisma.$transaction([
    prisma.booking.update({ where: { id: booking.id }, data: { operationalStatus: nextOpStatus } }),
    ...(booking.assetId
      ? [prisma.physicalBikeAsset.update({ where: { id: booking.assetId }, data: { odometerKm: req.body.odometerKm } })]
      : []),
  ]);

  await recordAudit({
    req,
    action: `CHECKLIST_${req.body.phase}`,
    resourceType: 'Booking',
    resourceId: booking.id,
    metadata: { odometerKm: req.body.odometerKm, inPersonIdMatched: req.body.inPersonIdMatched },
  });

  res.status(201).json({ data: checklist });
}));

router.get('/audit-logs', asyncHandler(async (req, res) => {
  const logs = await prisma.auditLog.findMany({
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  res.json({ data: logs });
}));

module.exports = router;
