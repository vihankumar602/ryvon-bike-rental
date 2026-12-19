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

function isDatabaseSchemaError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  return code === 'P2021' || code === 'P2022';
}

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, _next) => {
  const requestId = req.requestId || null;
  if (err instanceof AppError) {
    const payload = { error: { code: err.code, message: err.message, details: err.details } };
    if (err.details && (err.details.expectedDocumentType || err.details.detectedDocumentType || err.details.status)) {
      payload.success = false;
      if (err.details.expectedDocumentType) payload.expectedDocumentType = err.details.expectedDocumentType;
      if (err.details.detectedDocumentType) payload.detectedDocumentType = err.details.detectedDocumentType;
      if (err.details.classificationConfidence !== undefined) payload.classificationConfidence = err.details.classificationConfidence;
      if (err.details.classificationEvidence) payload.classificationEvidence = err.details.classificationEvidence;
      if (err.details.classificationReason) payload.classificationReason = err.details.classificationReason;
      if (err.details.status) payload.status = err.details.status;
      payload.message = err.message;
    }
    return res.status(err.status).json(payload);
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
  if (isDatabaseSchemaError(err)) {
    logger.error('database_schema_out_of_sync', {
      requestId,
      code: err.code,
      message: err.message,
    });
    return res.status(503).json({
      error: {
        code: 'DATABASE_SCHEMA_OUT_OF_SYNC',
        message: 'Database migrations are required before this action can complete.',
      },
    });
  }
  logger.error('unhandled_error', {
    requestId,
    code: err && err.code ? err.code : undefined,
    message: err && err.message ? err.message : 'Unknown error',
    name: err && err.name ? err.name : undefined,
    stack: process.env.NODE_ENV === 'production' ? undefined : err && err.stack,
  });
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
};

module.exports = { notFoundHandler, errorHandler };
