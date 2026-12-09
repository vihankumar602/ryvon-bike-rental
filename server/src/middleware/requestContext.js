const crypto = require('crypto');
const logger = require('../utils/logger');

function requestContext(req, res, next) {
  const incomingId = req.headers['x-request-id'];
  const requestId =
    typeof incomingId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(incomingId)
      ? incomingId
      : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const start = Date.now();
  res.on('finish', () => {
    logger.info('http.request', {
      requestId,
      method: req.method,
      path: req.originalUrl ? req.originalUrl.split('?')[0] : req.path,
      status: res.statusCode,
      durationMs: Date.now() - start,
      actorId: req.user ? req.user.id : undefined,
    });
  });
  next();
}

module.exports = requestContext;
