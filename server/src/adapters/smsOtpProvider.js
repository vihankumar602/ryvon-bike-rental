const crypto = require('crypto');
const config = require('../config');
const logger = require('../utils/logger');

function isSmsSandboxAllowed() {
  return !config.isProd && (config.sandboxMode || config.env === 'test') && config.smsProvider === 'sandbox';
}

function getSmsOtpProviderStatus() {
  if (isSmsSandboxAllowed()) {
    return { configured: true, provider: 'sandbox', mode: 'sandbox' };
  }
  if (config.smsProvider === 'msg91' && config.msg91AuthKey && config.msg91TemplateId) {
    return { configured: true, provider: 'msg91', mode: config.isProd ? 'live' : 'test' };
  }
  if (
    config.smsProvider === 'twilio' &&
    config.twilioAccountSid &&
    config.twilioAuthToken &&
    config.twilioVerifyServiceSid
  ) {
    return { configured: true, provider: 'twilio', mode: config.isProd ? 'live' : 'test' };
  }
  return {
    configured: false,
    provider: config.smsProvider || 'unconfigured',
    mode: 'disabled',
    reason:
      'SMS OTP provider is not configured. Configure SMS_PROVIDER (msg91 or twilio) and provider credentials on the server.',
  };
}

function hashOtpForSandbox(userId, mobile10, otp) {
  return crypto
    .createHmac('sha256', config.jwtSecret)
    .update(`${userId}:${mobile10}:${String(otp)}`)
    .digest('hex');
}

async function sendOtp({ userId, mobile10, countryCode = '+91' }) {
  const status = getSmsOtpProviderStatus();
  if (!status.configured) {
    return { ok: false, code: 'SMS_PROVIDER_UNAVAILABLE', message: status.reason };
  }

  if (status.provider === 'sandbox') {
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashOtpForSandbox(userId, mobile10, otp);
    return {
      ok: true,
      provider: 'sandbox',
      providerReference: `sbx_sms_${crypto.randomBytes(6).toString('hex')}`,
      otpHash,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    if (status.provider === 'msg91') {
      const mobileParam = `91${mobile10}`;
      const qs = new URLSearchParams({
        template_id: config.msg91TemplateId,
        mobile: mobileParam,
        otp_length: '6',
        otp_expiry: '5',
      });
      if (config.msg91SenderId) qs.set('sender', config.msg91SenderId);

      const res = await fetch(`https://control.msg91.com/api/v5/otp?${qs.toString()}`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          authkey: config.msg91AuthKey,
          'content-type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.type !== 'success') {
        logger.warn('sms_otp.msg91_send_failed', { status: res.status, type: data.type });
        return {
          ok: false,
          code: 'SMS_PROVIDER_UNAVAILABLE',
          message: 'Unable to send OTP via SMS provider right now. Please try again shortly.',
        };
      }
      return {
        ok: true,
        provider: 'msg91',
        providerReference: data.request_id || `msg91_${Date.now()}`,
      };
    }

    if (status.provider === 'twilio') {
      const auth = Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString('base64');
      const body = new URLSearchParams({
        To: `${countryCode}${mobile10}`,
        Channel: 'sms',
      });
      const res = await fetch(
        `https://verify.twilio.com/v2/Services/${encodeURIComponent(config.twilioVerifyServiceSid)}/Verifications`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: body.toString(),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.sid) {
        logger.warn('sms_otp.twilio_send_failed', { status: res.status, code: data.code });
        return {
          ok: false,
          code: 'SMS_PROVIDER_UNAVAILABLE',
          message: 'Unable to send OTP via SMS provider right now. Please try again shortly.',
        };
      }
      return {
        ok: true,
        provider: 'twilio',
        providerReference: data.sid,
      };
    }

    return { ok: false, code: 'SMS_PROVIDER_UNAVAILABLE', message: 'SMS OTP provider is not configured.' };
  } catch (err) {
    logger.warn('sms_otp.send_exception', { provider: status.provider, message: err.message });
    return {
      ok: false,
      code: 'SMS_PROVIDER_UNAVAILABLE',
      message: err.name === 'AbortError' ? 'SMS provider timed out.' : 'SMS provider unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function verifyOtp({ userId, mobile10, countryCode = '+91', otp, provider, providerReference, otpHash }) {
  const status = getSmsOtpProviderStatus();
  if (!status.configured || status.provider !== provider) {
    return { ok: false, reasonCode: 'SMS_PROVIDER_UNAVAILABLE', message: 'SMS verification provider is unavailable.' };
  }

  if (provider === 'sandbox') {
    if (!otpHash) {
      return { ok: false, reasonCode: 'INVALID_OTP', message: 'Invalid verification code.' };
    }
    const candidate = hashOtpForSandbox(userId, mobile10, otp);
    const a = Buffer.from(candidate, 'hex');
    const b = Buffer.from(otpHash, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, verified: true };
    }
    return { ok: false, reasonCode: 'INVALID_OTP', message: 'Incorrect 6-digit OTP. Please try again.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    if (provider === 'msg91') {
      const qs = new URLSearchParams({
        otp: String(otp),
        mobile: `91${mobile10}`,
      });
      const res = await fetch(`https://control.msg91.com/api/v5/otp/verify?${qs.toString()}`, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          authkey: config.msg91AuthKey,
          Accept: 'application/json',
        },
      });
      const data = await res.json().catch(() => ({}));
      if (res.status >= 500 || res.status === 429) {
        return { ok: false, reasonCode: 'SMS_PROVIDER_UNAVAILABLE', message: 'SMS provider is temporarily unavailable.' };
      }
      if (res.ok && data.type === 'success') {
        return { ok: true, verified: true };
      }
      const msgLower = String(data.message || '').toLowerCase();
      if (msgLower.includes('expired')) {
        return { ok: false, reasonCode: 'OTP_EXPIRED', message: 'OTP has expired. Please request a new OTP.' };
      }
      if (msgLower.includes('max') || msgLower.includes('limit')) {
        return { ok: false, reasonCode: 'MAX_OTP_ATTEMPTS', message: 'Maximum OTP attempts exceeded.' };
      }
      return { ok: false, reasonCode: 'INVALID_OTP', message: 'Incorrect 6-digit OTP. Please check and retry.' };
    }

    if (provider === 'twilio') {
      const auth = Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString('base64');
      const params = new URLSearchParams({
        Code: String(otp),
        To: `${countryCode}${mobile10}`,
      });
      if (providerReference && String(providerReference).startsWith('VE')) {
        params.set('VerificationSid', providerReference);
      }
      const res = await fetch(
        `https://verify.twilio.com/v2/Services/${encodeURIComponent(config.twilioVerifyServiceSid)}/VerificationCheck`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: params.toString(),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (res.status >= 500 || res.status === 429) {
        return { ok: false, reasonCode: 'SMS_PROVIDER_UNAVAILABLE', message: 'SMS provider is temporarily unavailable.' };
      }
      if (res.ok && data.status === 'approved' && data.valid === true) {
        return { ok: true, verified: true };
      }
      if (res.status === 404 || data.status === 'expired') {
        return { ok: false, reasonCode: 'OTP_EXPIRED', message: 'OTP has expired. Please request a new OTP.' };
      }
      if (data.status === 'max_attempts_reached') {
        return { ok: false, reasonCode: 'MAX_OTP_ATTEMPTS', message: 'Maximum OTP attempts exceeded. Request a new OTP.' };
      }
      return { ok: false, reasonCode: 'INVALID_OTP', message: 'Incorrect 6-digit OTP. Please check and retry.' };
    }

    return { ok: false, reasonCode: 'SMS_PROVIDER_UNAVAILABLE', message: 'SMS verification provider is unavailable.' };
  } catch (err) {
    logger.warn('sms_otp.verify_exception', { provider, message: err.message });
    return {
      ok: false,
      reasonCode: 'SMS_PROVIDER_UNAVAILABLE',
      message: err.name === 'AbortError' ? 'SMS provider timed out.' : 'SMS provider unreachable.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  getSmsOtpProviderStatus,
  hashOtpForSandbox,
  sendOtp,
  verifyOtp,
};
