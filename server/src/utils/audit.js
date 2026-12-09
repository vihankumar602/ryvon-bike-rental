const prisma = require('../db');
const logger = require('./logger');

async function recordAudit({ req, actorId, actorRole, action, resourceType, resourceId, metadata }) {
  try {
    await prisma.auditLog.create({
      data: {
        requestId: req && req.requestId ? req.requestId : null,
        actorId: actorId || (req && req.user ? req.user.id : null),
        actorRole: actorRole || (req && req.user ? req.user.role : null),
        action,
        resourceType,
        resourceId: resourceId ? String(resourceId) : null,
        ipAddress: req ? req.ip : null,
        metadata: metadata ? logger.redactValue(metadata) : undefined,
      },
    });
  } catch (err) {
    logger.error('audit.write_failed', {
      requestId: req && req.requestId,
      action,
      resourceType,
      message: err.message,
    });
  }
}

module.exports = { recordAudit };
