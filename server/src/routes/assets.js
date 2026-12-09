const router = require('express').Router();
const prisma = require('../db');
const schemas = require('../schemas');
const validate = require('../middleware/validate');
const { requireAuth, requireCsrf, requireRole } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { notFound, conflict } = require('../utils/errors');
const { recordAudit } = require('../utils/audit');

// Public summary of physical asset inventory by model & hub (never exposes VINs or private notes)
router.get('/', asyncHandler(async (req, res) => {
  const assets = await prisma.physicalBikeAsset.findMany({
    where: {
      ...(req.query.bikeModelId ? { bikeModelId: String(req.query.bikeModelId) } : {}),
      ...(req.query.hubName ? { hubName: { contains: String(req.query.hubName), mode: 'insensitive' } } : {}),
    },
    select: {
      id: true,
      bikeModelId: true,
      registrationNumber: true,
      hubName: true,
      status: true,
      conditionGrade: true,
      insuranceExpiresAt: true,
      pucExpiresAt: true,
    },
    orderBy: [{ bikeModelId: 'asc' }, { hubName: 'asc' }],
  });
  res.json({ data: assets });
}));

router.post('/', requireAuth, requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ body: schemas.createAsset }), asyncHandler(async (req, res) => {
  const model = await prisma.bike.findUnique({ where: { id: req.body.bikeModelId } });
  if (!model) throw notFound('Bike model not found');

  const existing = await prisma.physicalBikeAsset.findUnique({
    where: { registrationNumber: req.body.registrationNumber.toUpperCase() },
  });
  if (existing) throw conflict('DUPLICATE_REGISTRATION', 'Registration number already exists');

  const asset = await prisma.physicalBikeAsset.create({
    data: {
      bikeModelId: req.body.bikeModelId,
      registrationNumber: req.body.registrationNumber.toUpperCase(),
      vinOrFrameNo: req.body.vinOrFrameNo || null,
      hubName: req.body.hubName,
      conditionGrade: req.body.conditionGrade,
      odometerKm: req.body.odometerKm,
      insuranceExpiresAt: req.body.insuranceExpiresAt ? new Date(`${req.body.insuranceExpiresAt}T00:00:00Z`) : null,
      pucExpiresAt: req.body.pucExpiresAt ? new Date(`${req.body.pucExpiresAt}T00:00:00Z`) : null,
      fitnessExpiresAt: req.body.fitnessExpiresAt ? new Date(`${req.body.fitnessExpiresAt}T00:00:00Z`) : null,
      nextServiceDueKm: req.body.nextServiceDueKm || null,
    },
  });

  await recordAudit({ req, action: 'ASSET_CREATED', resourceType: 'PhysicalBikeAsset', resourceId: asset.id });
  res.status(201).json({ data: asset });
}));

router.patch('/:id', requireAuth, requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ params: schemas.uuidParam, body: schemas.updateAsset }), asyncHandler(async (req, res) => {
  const existing = await prisma.physicalBikeAsset.findUnique({ where: { id: req.params.id } });
  if (!existing) throw notFound('Asset not found');

  const updated = await prisma.physicalBikeAsset.update({
    where: { id: existing.id },
    data: {
      ...(req.body.hubName ? { hubName: req.body.hubName } : {}),
      ...(req.body.status ? { status: req.body.status } : {}),
      ...(req.body.conditionGrade ? { conditionGrade: req.body.conditionGrade } : {}),
      ...(typeof req.body.odometerKm === 'number' ? { odometerKm: req.body.odometerKm } : {}),
      ...(req.body.insuranceExpiresAt !== undefined
        ? { insuranceExpiresAt: req.body.insuranceExpiresAt ? new Date(`${req.body.insuranceExpiresAt}T00:00:00Z`) : null }
        : {}),
      ...(req.body.pucExpiresAt !== undefined
        ? { pucExpiresAt: req.body.pucExpiresAt ? new Date(`${req.body.pucExpiresAt}T00:00:00Z`) : null }
        : {}),
      ...(req.body.notes !== undefined ? { notes: req.body.notes } : {}),
    },
  });
  await recordAudit({ req, action: 'ASSET_UPDATED', resourceType: 'PhysicalBikeAsset', resourceId: updated.id, metadata: req.body });
  res.json({ data: updated });
}));

router.post('/:id/maintenance', requireAuth, requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ params: schemas.uuidParam, body: schemas.createMaintenance }), asyncHandler(async (req, res) => {
  const asset = await prisma.physicalBikeAsset.findUnique({ where: { id: req.params.id } });
  if (!asset) throw notFound('Asset not found');

  const [record] = await prisma.$transaction([
    prisma.maintenanceRecord.create({
      data: {
        assetId: asset.id,
        type: req.body.type,
        description: req.body.description,
        blocksRental: req.body.blocksRental,
        createdById: req.user.id,
      },
    }),
    ...(req.body.blocksRental
      ? [prisma.physicalBikeAsset.update({ where: { id: asset.id }, data: { status: 'MAINTENANCE' } })]
      : []),
  ]);

  await recordAudit({ req, action: 'MAINTENANCE_OPENED', resourceType: 'MaintenanceRecord', resourceId: record.id, metadata: { assetId: asset.id } });
  res.status(201).json({ data: record });
}));

router.patch('/maintenance/:id/clear', requireAuth, requireCsrf, requireRole('STAFF', 'ADMIN'), validate({ params: schemas.uuidParam }), asyncHandler(async (req, res) => {
  const record = await prisma.maintenanceRecord.findUnique({ where: { id: req.params.id } });
  if (!record) throw notFound('Maintenance record not found');

  const cleared = await prisma.maintenanceRecord.update({
    where: { id: record.id },
    data: { clearedAt: new Date(), clearedById: req.user.id },
  });

  const openBlockers = await prisma.maintenanceRecord.count({
    where: { assetId: record.assetId, blocksRental: true, clearedAt: null },
  });
  if (openBlockers === 0) {
    await prisma.physicalBikeAsset.update({
      where: { id: record.assetId },
      data: { status: 'ACTIVE', lastServiceAt: new Date() },
    });
  }

  await recordAudit({ req, action: 'MAINTENANCE_CLEARED', resourceType: 'MaintenanceRecord', resourceId: cleared.id });
  res.json({ data: cleared });
}));

module.exports = router;
