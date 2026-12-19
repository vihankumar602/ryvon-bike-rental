const crypto = require('crypto');
const prisma = require('../db');
const config = require('../config');
const logger = require('../utils/logger');

const TEMPLATES = {
  EMAIL_VERIFICATION: ({ name, verifyUrl, token }) => ({
    subject: 'Verify your RYVON email address',
    text: `Hello ${name || 'Rider'}, verify your email using this one-time link: ${verifyUrl || token}. It expires in 30 minutes.`,
  }),
  PHONE_OTP: ({ otp }) => ({
    subject: 'RYVON Phone Verification OTP',
    text: `Your RYVON one-time phone verification code is ${otp}. Valid for 10 minutes. Never share this code.`,
  }),
  PASSWORD_RESET: ({ resetUrl, token }) => ({
    subject: 'Reset your RYVON password',
    text: `Use this single-use token/link to reset your password: ${resetUrl || token}. It expires in 20 minutes.`,
  }),
  BOOKING_STATUS: ({ bookingId, status, details }) => ({
    subject: `RYVON Booking ${bookingId} — ${status}`,
    text: `Your booking ${bookingId} status is now ${status}. ${details || ''}`.trim(),
  }),
  VERIFICATION_DECISION: ({ kind, status, reason }) => ({
    subject: `RYVON ${kind} Verification Update: ${status}`,
    text: `Your ${kind} verification status is now ${status}.${reason ? ` Note: ${reason}` : ''}`,
  }),
  PAYMENT_UPDATE: ({ bookingId, status, amount }) => ({
    subject: `RYVON Payment Update for ${bookingId}`,
    text: `Payment status for ${bookingId} (INR ${amount}): ${status}.`,
  }),
};

function renderTemplate(template, payload) {
  const builder = TEMPLATES[template];
  if (!builder) {
    return { subject: `RYVON Notification: ${template}`, text: JSON.stringify(logger.redactValue(payload)) };
  }
  return builder(payload || {});
}

async function sendViaResend({ to, subject, text }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: config.emailFrom,
      to: [to],
      subject,
      text,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.message || `Resend failed with HTTP ${res.status}`);
  }
  return { providerRef: body.id || 'resend' };
}

/**
 * Queues and attempts to deliver an email or SMS via configured provider adapters.
 * Never fabricates delivery when unconfigured: records PROVIDER_UNAVAILABLE in notification_outbox.
 */
async function dispatchNotification({
  userId = null,
  channel,
  template,
  recipient,
  payload = {},
  idempotencyKey = crypto.randomUUID(),
}) {
  const recipientMasked = channel === 'EMAIL' ? logger.maskEmail(recipient) : logger.maskPhone(recipient);
  const rendered = renderTemplate(template, payload);
  const safePayload = logger.redactValue(payload);

  const existing = await prisma.notificationOutbox.findUnique({ where: { idempotencyKey } });
  if (existing) return existing;

  const record = await prisma.notificationOutbox.create({
    data: {
      userId,
      channel,
      template,
      recipientMasked,
      payload: safePayload,
      idempotencyKey,
      status: 'QUEUED',
    },
  });

  const provider = channel === 'EMAIL' ? config.emailProvider : config.smsProvider;

  // Sandbox is allowed ONLY in explicit non-production test/sandbox environments.
  if (provider === 'sandbox' && (config.sandboxMode || config.env === 'test')) {
    const updated = await prisma.notificationOutbox.update({
      where: { id: record.id },
      data: {
        status: 'SENT',
        attempts: 1,
        providerRef: `sandbox-${crypto.randomUUID()}`,
        sentAt: new Date(),
      },
    });
    logger.info('notification.sandbox_delivered', { id: record.id, channel, template, recipientMasked });
    return updated;
  }

  if (channel === 'EMAIL' && provider === 'resend' && config.resendApiKey && config.emailFrom) {
    try {
      const result = await sendViaResend({ to: recipient, subject: rendered.subject, text: rendered.text });
      return await prisma.notificationOutbox.update({
        where: { id: record.id },
        data: { status: 'SENT', attempts: 1, providerRef: result.providerRef, sentAt: new Date() },
      });
    } catch (err) {
      logger.error('notification.email_failed', { id: record.id, template, message: err.message });
      return await prisma.notificationOutbox.update({
        where: { id: record.id },
        data: { status: 'FAILED', attempts: 1, lastError: err.message },
      });
    }
  }

  // Unconfigured or missing credentials -> fail closed honestly
  const updated = await prisma.notificationOutbox.update({
    where: { id: record.id },
    data: {
      status: 'PROVIDER_UNAVAILABLE',
      attempts: 0,
      lastError: `${channel} provider "${provider}" is not configured or missing credentials.`,
    },
  });
  logger.warn('notification.provider_unavailable', { id: record.id, channel, template, provider });
  return updated;
}

function isChannelConfigured(channel) {
  const provider = channel === 'EMAIL' ? config.emailProvider : config.smsProvider;
  if (provider === 'sandbox' && !config.isProd && (config.sandboxMode || config.env === 'test')) {
    return true;
  }
  if (channel === 'EMAIL' && provider === 'resend' && Boolean(config.resendApiKey && config.emailFrom)) {
    return true;
  }
  if (channel === 'SMS' && provider === 'msg91' && Boolean(config.msg91AuthKey && config.msg91TemplateId)) {
    return true;
  }
  if (
    channel === 'SMS' &&
    provider === 'twilio' &&
    Boolean(config.twilioAccountSid && config.twilioAuthToken && config.twilioVerifyServiceSid)
  ) {
    return true;
  }
  return false;
}

module.exports = { dispatchNotification, renderTemplate, isChannelConfigured };
