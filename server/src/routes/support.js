const router = require('express').Router();
const prisma = require('../db');
const config = require('../config');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, optionalAuth, requireCsrf, requireRole } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { notFound, serviceUnavailable } = require('../utils/errors');
const { recordAudit } = require('../utils/audit');

router.post('/tickets', optionalAuth, requireCsrf, validate({ body: schemas.createTicket }), asyncHandler(async (req, res) => {
  if (!config.supportInboxEnabled) {
    throw serviceUnavailable('SUPPORT_INBOX_DISABLED', 'Support inbox is currently unavailable.');
  }

  const ticket = await prisma.supportTicket.create({
    data: {
      userId: req.user ? req.user.id : null,
      bookingId: req.body.bookingId || null,
      contactName: req.body.contactName,
      contactEmail: req.body.contactEmail,
      contactPhone: req.body.contactPhone || null,
      category: req.body.category,
      subject: req.body.subject,
      status: 'OPEN',
      messages: {
        create: {
          senderUserId: req.user ? req.user.id : null,
          senderRole: req.user ? req.user.role : 'GUEST',
          body: req.body.message,
          internalNote: false,
        },
      },
    },
    include: { messages: true },
  });

  await recordAudit({
    req,
    action: 'SUPPORT_TICKET_CREATED',
    resourceType: 'SupportTicket',
    resourceId: ticket.id,
    metadata: { category: ticket.category },
  });

  res.status(201).json({ data: ticket });
}));

router.get('/tickets', requireAuth, asyncHandler(async (req, res) => {
  const isStaff = req.user.role === 'STAFF' || req.user.role === 'ADMIN';
  const where = isStaff ? {} : { userId: req.user.id };
  const tickets = await prisma.supportTicket.findMany({
    where,
    orderBy: { updatedAt: 'desc' },
    take: 50,
    include: {
      messages: {
        where: isStaff ? {} : { internalNote: false },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  res.json({ data: tickets });
}));

router.post('/tickets/:id/messages', requireAuth, requireCsrf, validate({ params: schemas.uuidParam, body: schemas.replyTicket }), asyncHandler(async (req, res) => {
  const isStaff = req.user.role === 'STAFF' || req.user.role === 'ADMIN';
  const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket || (!isStaff && ticket.userId !== req.user.id)) {
    throw notFound('Support ticket not found');
  }

  const msg = await prisma.supportMessage.create({
    data: {
      ticketId: ticket.id,
      senderUserId: req.user.id,
      senderRole: req.user.role,
      body: req.body.body,
      internalNote: isStaff ? Boolean(req.body.internalNote) : false,
    },
  });

  if (req.body.status && isStaff) {
    await prisma.supportTicket.update({
      where: { id: ticket.id },
      data: { status: req.body.status, assignedToId: ticket.assignedToId || req.user.id },
    });
  }

  res.status(201).json({ data: msg });
}));

router.patch('/tickets/:id/assign', requireAuth, requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ params: schemas.uuidParam }), asyncHandler(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) throw notFound('Support ticket not found');
  const updated = await prisma.supportTicket.update({
    where: { id: ticket.id },
    data: { assignedToId: req.user.id, status: ticket.status === 'OPEN' ? 'IN_PROGRESS' : ticket.status },
  });
  res.json({ data: updated });
}));

module.exports = router;
