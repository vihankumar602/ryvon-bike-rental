const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

const notFoundHandler = (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  }
  res.status(404).type('text/plain').send('Not found');
};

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
  logger.error('unhandled_error', {
    requestId,
    message: err && err.message ? err.message : 'Unknown error',
    name: err && err.name ? err.name : undefined,
    stack: process.env.NODE_ENV === 'production' ? undefined : err && err.stack,
  });
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
};

module.exports = { notFoundHandler, errorHandler };
