const rateLimit = require('express-rate-limit');
const config = require('../config');
const { containsRawAadhaarNumber } = require('../services/verification/crypto.utils');

const verificationRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Math.max(30, config.authRateLimitMax * 2),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many verification attempts. Please wait a few minutes before retrying.',
    },
  },
});

/**
 * Rejects raw 12-digit Aadhaar numbers at the HTTP boundary so they are never logged or persisted.
 */
function rejectRawAadhaarInput(req, res, next) {
  const body = req.body || {};
  const candidates = [body.vidOrToken, body.qrPayload, body.aadhaarNumber];
  if (
    body.documentType === 'AADHAAR_OFFLINE_XML' &&
    body.documentReference &&
    containsRawAadhaarNumber(body.documentReference)
  ) {
    candidates.push(body.documentReference);
  }
  for (const val of candidates) {
    if (val && containsRawAadhaarNumber(val)) {
      return res.status(400).json({
        error: {
          code: 'RAW_AADHAAR_PROHIBITED',
          message:
            'Raw 12-digit Aadhaar numbers are not accepted. Use UIDAI Offline e-KYC XML, UIDAI Secure QR, VID, or official DigiLocker.',
        },
      });
    }
  }
  return next();
}

module.exports = {
  verificationRateLimiter,
  rejectRawAadhaarInput,
};
