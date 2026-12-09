const crypto = require('crypto');
const config = require('../config');
const logger = require('../utils/logger');

function getPaymentProviderStatus() {
  if (config.paymentProvider === 'sandbox' && !config.isProd && (config.sandboxMode || config.env === 'test')) {
    return { enabled: true, provider: 'sandbox', mode: 'sandbox' };
  }
  if (config.paymentProvider === 'razorpay' && config.razorpayKeyId && config.razorpayKeySecret) {
    return { enabled: true, provider: 'razorpay', mode: config.isProd ? 'live' : 'test' };
  }
  if (config.paymentProvider === 'stripe' && config.stripeSecretKey) {
    return { enabled: true, provider: 'stripe', mode: config.isProd ? 'live' : 'test' };
  }
  return {
    enabled: false,
    provider: config.paymentProvider,
    mode: 'disabled',
    reason: 'Payment provider credentials are not configured. Online payments are disabled.',
  };
}

async function createOrder({ bookingId, amountInr, idempotencyKey }) {
  const status = getPaymentProviderStatus();
  if (!status.enabled) {
    return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', message: status.reason };
  }

  if (status.provider === 'sandbox') {
    return {
      ok: true,
      provider: 'sandbox',
      providerOrderId: `order_sbx_${bookingId}_${crypto.randomBytes(4).toString('hex')}`,
      amount: amountInr,
      currency: 'INR',
      clientConfig: { mode: 'sandbox' },
    };
  }

  if (status.provider === 'razorpay') {
    const authHeader = Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64');
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/json',
        'X-Razorpay-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        amount: amountInr * 100, // paise
        currency: 'INR',
        receipt: bookingId,
        notes: { bookingId },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logger.error('payment.razorpay_order_failed', { bookingId, status: res.status });
      return { ok: false, code: 'PAYMENT_ORDER_FAILED', message: data?.error?.description || 'Failed to create Razorpay order' };
    }
    return {
      ok: true,
      provider: 'razorpay',
      providerOrderId: data.id,
      amount: amountInr,
      currency: 'INR',
      clientConfig: { keyId: config.razorpayKeyId, orderId: data.id, amountPaise: amountInr * 100, currency: 'INR' },
    };
  }

  return { ok: false, code: 'PAYMENT_PROVIDER_UNSUPPORTED', message: 'Configured payment provider adapter is incomplete.' };
}

function verifyRazorpayPaymentSignature({ orderId, paymentId, signature }) {
  if (!config.razorpayKeySecret || !orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', config.razorpayKeySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyWebhookSignature({ provider, rawBody, signatureHeader }) {
  if (!rawBody || !signatureHeader) return false;
  if (provider === 'razorpay') {
    if (!config.razorpayWebhookSecret) return false;
    const expected = crypto
      .createHmac('sha256', config.razorpayWebhookSecret)
      .update(rawBody)
      .digest('hex');
    const a = Buffer.from(String(signatureHeader));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (provider === 'sandbox' && !config.isProd && (config.sandboxMode || config.env === 'test')) {
    const expected = crypto
      .createHmac('sha256', config.jwtSecret)
      .update(rawBody)
      .digest('hex');
    const a = Buffer.from(String(signatureHeader));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return false;
}

async function createRefund({ provider, providerPaymentId, amountInr, idempotencyKey }) {
  const status = getPaymentProviderStatus();
  if (!status.enabled || status.provider !== provider) {
    return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', message: 'Payment provider is not configured for automated refunds.' };
  }
  if (provider === 'sandbox') {
    return {
      ok: true,
      providerRefundId: `rfnd_sbx_${crypto.randomBytes(6).toString('hex')}`,
      status: 'REFUNDED',
    };
  }
  if (provider === 'razorpay') {
    const authHeader = Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64');
    const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(providerPaymentId)}/refund`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/json',
        'X-Razorpay-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ amount: amountInr * 100 }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, code: 'REFUND_FAILED', message: data?.error?.description || 'Refund request rejected by provider.' };
    }
    return { ok: true, providerRefundId: data.id, status: 'REFUND_PENDING' };
  }
  return { ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', message: 'Refund adapter not configured.' };
}

module.exports = {
  getPaymentProviderStatus,
  createOrder,
  verifyRazorpayPaymentSignature,
  verifyWebhookSignature,
  createRefund,
};
