const crypto = require('crypto');
const router = require('express').Router();
const prisma = require('../db');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf, requireRole } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { badRequest, notFound, serviceUnavailable, unauthorized } = require('../utils/errors');
const { recordAudit } = require('../utils/audit');
const paymentProvider = require('../adapters/paymentProvider');
const { dispatchNotification } = require('../adapters/notificationProvider');

router.get('/config', (req, res) => {
  res.json({ data: paymentProvider.getPaymentProviderStatus() });
});

router.post('/orders', requireAuth, requireCsrf, validate({ body: schemas.createPaymentOrder }), asyncHandler(async (req, res) => {
  const booking = await prisma.booking.findFirst({
    where: { id: req.body.bookingId, userId: req.user.id },
  });
  if (!booking) throw notFound('Booking not found');
  if (booking.paymentStatus === 'PAID') {
    return res.json({ data: { alreadyPaid: true, bookingId: booking.id } });
  }
  if (booking.holdExpiresAt && booking.holdExpiresAt <= new Date()) {
    await prisma.booking.update({ where: { id: booking.id }, data: { operationalStatus: 'HOLD_EXPIRED' } });
    throw badRequest('Booking hold has expired. Create a fresh booking request.');
  }

  const amountInr = booking.totalAmount + (req.body.includeDeposit ? booking.depositAmount : 0);
  const idempotencyKey = `pay-order-${booking.id}-${amountInr}`;
  const existingTxn = await prisma.paymentTransaction.findUnique({ where: { idempotencyKey } });
  if (existingTxn && existingTxn.status !== 'FAILED') {
    return res.json({ data: existingTxn });
  }

  const order = await paymentProvider.createOrder({
    bookingId: booking.id,
    amountInr,
    idempotencyKey,
  });
  if (!order.ok) {
    throw serviceUnavailable(order.code, order.message);
  }

  const txn = await prisma.paymentTransaction.create({
    data: {
      bookingId: booking.id,
      userId: req.user.id,
      provider: order.provider,
      providerOrderId: order.providerOrderId,
      idempotencyKey,
      type: 'CHARGE',
      amount: amountInr,
      currency: 'INR',
      status: 'CREATED',
      rawMeta: { includeDeposit: req.body.includeDeposit },
    },
  });

  await recordAudit({
    req,
    action: 'PAYMENT_ORDER_CREATED',
    resourceType: 'PaymentTransaction',
    resourceId: txn.id,
    metadata: { bookingId: booking.id, provider: order.provider, amountInr },
  });

  res.status(201).json({
    data: {
      transactionId: txn.id,
      provider: order.provider,
      providerOrderId: order.providerOrderId,
      amount: amountInr,
      currency: 'INR',
      clientConfig: order.clientConfig,
    },
  });
}));

router.post('/verify', requireAuth, requireCsrf, validate({ body: schemas.verifyPayment }), asyncHandler(async (req, res) => {
  const { bookingId, providerOrderId, providerPaymentId, signature } = req.body;
  const txn = await prisma.paymentTransaction.findFirst({
    where: { bookingId, userId: req.user.id, providerOrderId },
  });
  if (!txn) throw notFound('Payment transaction not found');

  let valid = false;
  if (txn.provider === 'razorpay') {
    valid = paymentProvider.verifyRazorpayPaymentSignature({
      orderId: providerOrderId,
      paymentId: providerPaymentId,
      signature,
    });
  } else if (txn.provider === 'sandbox') {
    const status = paymentProvider.getPaymentProviderStatus();
    valid = status.enabled && status.provider === 'sandbox' && signature === `sbx_sig_${providerOrderId}`;
  }

  if (!valid) {
    await prisma.paymentTransaction.update({
      where: { id: txn.id },
      data: { status: 'FAILED', failureReason: 'INVALID_PAYMENT_SIGNATURE' },
    });
    throw badRequest('Payment signature verification failed');
  }

  const [updatedTxn] = await prisma.$transaction([
    prisma.paymentTransaction.update({
      where: { id: txn.id },
      data: { status: 'CAPTURED', providerPaymentId },
    }),
    prisma.booking.update({
      where: { id: bookingId },
      data: {
        paymentStatus: 'PAID',
        operationalStatus: 'PENDING_OPERATOR_APPROVAL',
        holdExpiresAt: null,
      },
    }),
  ]);

  await recordAudit({
    req,
    action: 'PAYMENT_CAPTURED',
    resourceType: 'PaymentTransaction',
    resourceId: updatedTxn.id,
    metadata: { bookingId, provider: txn.provider },
  });

  res.json({ data: { verified: true, transaction: updatedTxn } });
}));

// Webhook endpoint: signature-verified raw body + idempotent on providerEventId
router.post('/webhook/:provider', asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  const rawBody = req.rawBody || JSON.stringify(req.body || {});
  const signatureHeader =
    req.headers['x-razorpay-signature'] ||
    req.headers['x-ryvon-sandbox-signature'] ||
    req.headers['stripe-signature'] ||
    '';

  if (!paymentProvider.verifyWebhookSignature({ provider, rawBody, signatureHeader })) {
    throw unauthorized('Invalid webhook signature');
  }

  const payload = typeof req.body === 'object' && req.body ? req.body : {};
  const eventId = String(payload.id || req.headers['x-razorpay-event-id'] || crypto.createHash('sha256').update(rawBody).digest('hex'));
  const eventType = String(payload.event || payload.type || 'unknown');

  const existing = await prisma.paymentEvent.findUnique({ where: { providerEventId: eventId } });
  if (existing) {
    return res.json({ data: { duplicate: true, processed: true } });
  }

  const orderId = payload.orderId || payload?.payload?.payment?.entity?.order_id || null;
  const paymentId = payload.paymentId || payload?.payload?.payment?.entity?.id || null;
  const txn = orderId ? await prisma.paymentTransaction.findFirst({ where: { providerOrderId: orderId } }) : null;

  await prisma.paymentEvent.create({
    data: {
      transactionId: txn ? txn.id : null,
      provider,
      providerEventId: eventId,
      eventType,
      payload,
    },
  });

  if (txn) {
    if (eventType === 'payment.captured' || eventType === 'charge.succeeded') {
      await prisma.$transaction([
        prisma.paymentTransaction.update({
          where: { id: txn.id },
          data: { status: 'CAPTURED', providerPaymentId: paymentId || txn.providerPaymentId },
        }),
        prisma.booking.update({
          where: { id: txn.bookingId },
          data: { paymentStatus: 'PAID', operationalStatus: 'PENDING_OPERATOR_APPROVAL', holdExpiresAt: null },
        }),
      ]);
    } else if (eventType === 'payment.failed' || eventType === 'charge.failed') {
      await prisma.$transaction([
        prisma.paymentTransaction.update({
          where: { id: txn.id },
          data: { status: 'FAILED', failureReason: payload.reason || 'PROVIDER_PAYMENT_FAILED' },
        }),
        prisma.booking.update({
          where: { id: txn.bookingId },
          data: { paymentStatus: 'FAILED' },
        }),
      ]);
    } else if (eventType === 'payment.dispute.created' || eventType === 'charge.dispute.created') {
      await prisma.paymentTransaction.update({
        where: { id: txn.id },
        data: { status: 'DISPUTED', failureReason: 'CHARGEBACK_DISPUTE' },
      });
    } else if (eventType === 'refund.processed' || eventType === 'charge.refunded') {
      await prisma.$transaction([
        prisma.paymentTransaction.update({ where: { id: txn.id }, data: { status: 'REFUNDED' } }),
        prisma.booking.update({ where: { id: txn.bookingId }, data: { paymentStatus: 'REFUNDED' } }),
      ]);
    }
  }

  res.json({ data: { received: true, eventType } });
}));

router.post('/refunds', requireAuth, requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ body: schemas.requestRefund }), asyncHandler(async (req, res) => {
  const chargeTxn = await prisma.paymentTransaction.findUnique({
    where: { id: req.body.transactionId },
    include: { user: true },
  });
  if (!chargeTxn || chargeTxn.type !== 'CHARGE' || chargeTxn.status !== 'CAPTURED') {
    throw badRequest('Refunds can only be issued against captured charge transactions');
  }

  const amountInr = Math.min(chargeTxn.amount, req.body.amountInr || chargeTxn.amount);
  const idempotencyKey = `refund-${chargeTxn.id}-${amountInr}`;
  const refundRes = await paymentProvider.createRefund({
    provider: chargeTxn.provider,
    providerPaymentId: chargeTxn.providerPaymentId,
    amountInr,
    idempotencyKey,
  });
  if (!refundRes.ok) throw serviceUnavailable(refundRes.code, refundRes.message);

  const refundTxn = await prisma.paymentTransaction.create({
    data: {
      bookingId: chargeTxn.bookingId,
      userId: chargeTxn.userId,
      provider: chargeTxn.provider,
      providerOrderId: chargeTxn.providerOrderId,
      providerPaymentId: refundRes.providerRefundId,
      idempotencyKey,
      type: 'REFUND',
      amount: amountInr,
      currency: chargeTxn.currency,
      status: refundRes.status,
      rawMeta: { reason: req.body.reason, parentTransactionId: chargeTxn.id },
    },
  });

  if (refundRes.status === 'REFUNDED') {
    await prisma.booking.update({ where: { id: chargeTxn.bookingId }, data: { paymentStatus: 'REFUNDED' } });
  }

  await recordAudit({
    req,
    action: 'PAYMENT_REFUND_REQUESTED',
    resourceType: 'PaymentTransaction',
    resourceId: refundTxn.id,
    metadata: { bookingId: chargeTxn.bookingId, amountInr, reason: req.body.reason },
  });

  if (chargeTxn.user && chargeTxn.user.email) {
    await dispatchNotification({
      userId: chargeTxn.userId,
      channel: 'EMAIL',
      template: 'PAYMENT_UPDATE',
      recipient: chargeTxn.user.email,
      payload: { bookingId: chargeTxn.bookingId, status: refundRes.status, amount: amountInr },
      idempotencyKey: `notif-refund-${refundTxn.id}`,
    });
  }

  res.status(201).json({ data: refundTxn });
}));

module.exports = router;
