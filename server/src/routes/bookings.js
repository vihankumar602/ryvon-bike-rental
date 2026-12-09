const router = require('express').Router();
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { serializeBooking } = require('../serializers');
const bookingService = require('../services/bookingService');

const DEFAULT_TERMS_FALLBACK = {
  version: 'v2026.1',
  title: 'RYVON Motorcycle Rental Agreement & Safety Charter',
  summary:
    'Covers valid driving licence & eligibility verification, security deposit terms, cancellation windows, handover/return inspection checklist, and road responsibility.',
  termsText:
    '1. Rider Eligibility: Verified driving licence valid for the rented motorcycle class and in-person original document verification at pickup are mandatory before vehicle release.\n\n2. Booking Holds & Approval: Unpaid or unverified booking holds expire automatically after the hold window. Rentals are confirmed only after payment capture (when enabled) and operator approval.\n\n3. Security Deposit & Refunds: The refundable security deposit covers damage beyond normal wear, missing accessories, or traffic fines. Refunds are issued via the original payment provider after return sign-off.\n\n4. Cancellation: Pre-pickup cancellations follow configured operator policy; active rentals cannot be cancelled online.\n\n5. Handover & Return Checklist: Staff and rider record odometer, fuel level, accessories, and condition at pickup and return.',
};

// Public: active rental agreement terms version
router.get('/terms/current', asyncHandler(async (_req, res) => {
  const terms = await bookingService.getCurrentTerms();
  res.json({ data: { terms: terms || DEFAULT_TERMS_FALLBACK } });
}));

// Public: server-side price + availability preview. Writes nothing.
router.post('/quote', validate({ body: schemas.quoteBooking }), asyncHandler(async (req, res) => {
  res.json({ data: await bookingService.quote(req.body) });
}));

// Everything below requires a valid session and only touches the caller's own bookings.
router.use(requireAuth);

router.post('/', requireCsrf, validate({ body: schemas.createBooking }), asyncHandler(async (req, res) => {
  const booking = await bookingService.createBooking(req.user, req.body, {
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
  });
  res.status(201).json({ data: { booking: serializeBooking(booking) } });
}));

router.get('/', validate({ query: schemas.listBookingsQuery }), asyncHandler(async (req, res) => {
  const { items, total } = await bookingService.listBookings(req.user.id, req.query);
  res.json({
    data: items.map((b) => serializeBooking(b)),
    meta: { total, limit: req.query.limit, offset: req.query.offset },
  });
}));

router.get('/:id', validate({ params: schemas.bookingIdParam }), asyncHandler(async (req, res) => {
  const booking = await bookingService.getBooking(req.user.id, req.params.id);
  res.json({ data: { booking: serializeBooking(booking) } });
}));

router.patch('/:id/cancel', requireCsrf, validate({ params: schemas.bookingIdParam }), asyncHandler(async (req, res) => {
  const booking = await bookingService.cancelBooking(req.user.id, req.params.id);
  res.json({ data: { booking: serializeBooking(booking) } });
}));

module.exports = router;
