const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

const notFoundHandler = (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  }
  res.status(404).type('text/plain').send('Not found');
};

function isDatabaseConnectionError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (['P1001', 'P1002', 'P1008', 'P1017', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'].includes(code)) {
    return true;
  }
  const msg = String(err.message || '');
  return /Can't reach database server|Connection terminated|closed the connection|connect ETIMEDOUT|connect ECONNREFUSED/i.test(msg);
}

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, _next) => {
  const requestId = req.requestId || null;
  if (err instanceof AppError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Request body is not valid JSON' } });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
  }
  if (isDatabaseConnectionError(err)) {
    logger.error('database_unavailable', {
      requestId,
      code: err.code || undefined,
      message: err.message,
    });
    return res.status(503).json({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'Database service is temporarily unavailable. Please try again shortly.',
      },
    });
  }
  logger.error('unhandled_error', {
    requestId,
    message: err && err.message ? err.message : 'Unknown error',
    name: err && err.name ? err.name : undefined,
    stack: process.env.NODE_ENV === 'production' ? undefined : err && err.stack,
  });
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
};

module.exports = { notFoundHandler, errorHandler };
