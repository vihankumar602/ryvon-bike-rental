const crypto = require('crypto');

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'newpassword',
  'currentpassword',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'jwtsecret',
  'authorization',
  'cookie',
  'set-cookie',
  'aadhaar',
  'aadhaarnumber',
  'cvv',
  'cardnumber',
  'pan',
  'mfasecret',
  'mfasecretencrypted',
  'database_url',
  'databaseurl',
]);

function redactValue(val, depth = 0) {
  if (val === null || val === undefined || depth > 5) return val;
  if (typeof val === 'string') {
    if (/^Bearer\s+/i.test(val)) return 'Bearer [REDACTED]';
    if (/^postgres(ql)?:\/\//i.test(val)) return 'postgresql://[REDACTED]';
    return val.length > 500 ? `${val.slice(0, 500)}...[truncated]` : val;
  }
  if (Array.isArray(val)) return val.slice(0, 50).map((item) => redactValue(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

function log(level, event, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...redactValue(meta),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(line);
  }
}

function maskEmail(email) {
  const s = String(email || '');
  const [local, domain] = s.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '***';
  return `***${digits.slice(-4)}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

module.exports = {
  info: (event, meta) => log('info', event, meta),
  warn: (event, meta) => log('warn', event, meta),
  error: (event, meta) => log('error', event, meta),
  redactValue,
  maskEmail,
  maskPhone,
  sha256,
};
