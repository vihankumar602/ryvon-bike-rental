const router = require('express').Router();
const prisma = require('../db');
const asyncHandler = require('../utils/asyncHandler');
const canonicalExtras = require('../../prisma/data/extras.json');

router.get('/', asyncHandler(async (req, res) => {
  let extras = await prisma.rentalExtra.findMany({ where: { active: true }, orderBy: { id: 'asc' } });
  const existingIds = new Set(extras.map((e) => e.id));
  const missing = canonicalExtras.filter((e) => !existingIds.has(e.id));
  if (missing.length > 0 && typeof prisma.rentalExtra.upsert === 'function') {
    await Promise.all(
      missing.map((e) =>
        prisma.rentalExtra.upsert({
          where: { id: e.id },
          create: { ...e, active: true },
          update: { name: e.name, pricePerDay: e.pricePerDay, active: true },
        })
      )
    );
    extras = await prisma.rentalExtra.findMany({ where: { active: true }, orderBy: { id: 'asc' } });
  }
  res.json({ data: extras.map((e) => ({ id: e.id, name: e.name, price: e.pricePerDay })) });
}));

module.exports = router;
