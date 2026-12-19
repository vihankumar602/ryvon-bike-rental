const crypto = require('crypto');
const prisma = require('../db');
const config = require('../config');
const canonicalBikes = require('../../prisma/data/bikes.json');
const canonicalExtras = require('../../prisma/data/extras.json');
const { calculatePrice } = require('../utils/pricing');
const { parseDateOnly, todayDate, diffDays } = require('../utils/dates');
const {
  badRequest,
  notFound,
  conflict,
  isOverlapViolation,
  isUniqueViolation,
  isDeadlock,
} = require('../utils/errors');

const ACTIVE_HOLD_STATUSES = ['PENDING_ELIGIBILITY', 'PENDING_PAYMENT'];
const CANONICAL_BIKES_BY_ID = new Map(canonicalBikes.map((b) => [b.id, b]));
const CANONICAL_EXTRAS_BY_ID = new Map(canonicalExtras.map((e) => [e.id, e]));

const DEFAULT_TERMS_RECORD = {
  version: 'v2026.1',
  title: 'RYVON Motorcycle Rental Agreement & Safety Charter',
  summary:
    'Covers valid driving licence & eligibility verification, security deposit escrow terms, cancellation windows, fuel/odometer handover checklist, and traffic/damage responsibility.',
  termsText: [
    '1. Rider Eligibility: A verified government driving licence valid for the rented motorcycle class (and applicable IDP/supporting permit for foreign visitors) plus in-person original document verification at pickup are mandatory before vehicle release.',
    '2. Booking Holds & Approval: Unpaid or unverified booking holds expire automatically after the hold window. Rentals are confirmed only after payment capture (when enabled) and operator clearance.',
    '3. Security Deposit & Refunds: The refundable security deposit covers damage beyond normal wear, missing accessories, or traffic challans. Refunds are processed via the original payment provider after the return checklist is signed off; provider settlement timelines depend on your bank/provider.',
    '4. Cancellation Policy: Free cancellation prior to pickup window subject to configured operator policy; no-shows or active rentals cannot be self-cancelled online.',
    '5. Handover & Return Checklist: Both staff and rider record odometer, fuel level, accessories, and dated condition observations at pickup and return.',
    '6. Safe Riding & Compliance: Helmets are mandatory. Off-road racing, sub-letting, and riding outside permitted corridors void coverage.',
  ].join('\n\n'),
};

/** Validate the date range against business rules and return parsed dates + billable days. */
function resolveRange(startStr, endStr) {
  const start = parseDateOnly(startStr);
  const end = parseDateOnly(endStr);
  if (!start || !end) throw badRequest('Dates must be valid YYYY-MM-DD values');
  if (start < todayDate(config.timezone)) throw badRequest('Pickup date cannot be in the past');
  if (end < start) throw badRequest('Return date cannot be before pickup date');
  const days = Math.max(1, diffDays(start, end)); // same-day rental bills 1 day, like the frontend
  if (days > config.maxBookingDays) throw badRequest(`Maximum rental length is ${config.maxBookingDays} days`);
  return { start, end, days };
}

/** Expire unpaid/unverified holds whose TTL has elapsed so inventory is never locked indefinitely. */
async function releaseExpiredHolds(db = prisma) {
  if (!db.booking || typeof db.booking.updateMany !== 'function') return 0;
  try {
    const res = await db.booking.updateMany({
      where: {
        status: 'CONFIRMED',
        operationalStatus: { in: ACTIVE_HOLD_STATUSES },
        holdExpiresAt: { lte: new Date() },
      },
      data: {
        status: 'CANCELLED',
        operationalStatus: 'HOLD_EXPIRED',
        cancelledAt: new Date(),
        cancellationReason: 'Unconfirmed booking hold expired automatically',
      },
    });
    return res?.count || 0;
  } catch {
    return 0;
  }
}

/** Select an available physical unit for the bike model, preferring the requested hub. */
async function findAvailabilityDetails(db, bike, start, end, pickupHub = null) {
  if (!bike.available) {
    return { available: false, reason: 'BIKE_UNAVAILABLE', asset: null, availableCount: 0, totalAssets: 0 };
  }

  let assets = [];
  if (db.physicalBikeAsset && typeof db.physicalBikeAsset.findMany === 'function') {
    assets = await db.physicalBikeAsset.findMany({
      where: { bikeModelId: bike.id },
      include: { maintenanceLogs: { where: { clearedAt: null, blocksRental: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  const overlapping = await db.booking.findMany({
    where: {
      bikeId: bike.id,
      status: 'CONFIRMED',
      operationalStatus: { notIn: ['CANCELLED', 'REJECTED', 'HOLD_EXPIRED'] },
      startDate: { lte: end },
      endDate: { gte: start },
      OR: [
        { holdExpiresAt: null },
        { holdExpiresAt: { gt: new Date() } },
        { operationalStatus: { notIn: ACTIVE_HOLD_STATUSES } },
      ],
    },
    select: { id: true, assetId: true },
  });

  // Minimal fixture fallback: if no PhysicalBikeAsset units exist for this model yet, enforce model-level exclusion.
  if (assets.length === 0) {
    if (overlapping.length > 0) {
      return { available: false, reason: 'ALREADY_BOOKED', asset: null, availableCount: 0, totalAssets: 0 };
    }
    return { available: true, reason: null, asset: null, availableCount: 1, totalAssets: 0 };
  }

  const eligibleAssets = assets.filter((asset) => {
    if (asset.status !== 'ACTIVE') return false;
    if (asset.maintenanceLogs && asset.maintenanceLogs.length > 0) return false;
    if (asset.insuranceExpiresAt && asset.insuranceExpiresAt < end) return false;
    return true;
  });

  if (eligibleAssets.length === 0) {
    const anyMaintenance = assets.some((a) => a.status === 'MAINTENANCE' || (a.maintenanceLogs && a.maintenanceLogs.length > 0));
    return {
      available: false,
      reason: anyMaintenance ? 'IN_MAINTENANCE' : 'NO_ACTIVE_ASSETS',
      asset: null,
      availableCount: 0,
      totalAssets: assets.length,
    };
  }

  const occupiedAssetIds = new Set(overlapping.filter((b) => b.assetId).map((b) => b.assetId));
  const legacyUnassignedCount = overlapping.filter((b) => !b.assetId).length;
  const freeAssets = eligibleAssets.filter((a) => !occupiedAssetIds.has(a.id));

  if (freeAssets.length <= legacyUnassignedCount) {
    return {
      available: false,
      reason: 'ALREADY_BOOKED',
      asset: null,
      availableCount: 0,
      totalAssets: assets.length,
    };
  }

  const usableFreeAssets = legacyUnassignedCount > 0 ? freeAssets.slice(legacyUnassignedCount) : freeAssets;
  if (pickupHub) {
    const targetHub = pickupHub.trim().toLowerCase();
    usableFreeAssets.sort((a, b) => {
      const aMatch = (a.hubName || '').toLowerCase() === targetHub ? 0 : 1;
      const bMatch = (b.hubName || '').toLowerCase() === targetHub ? 0 : 1;
      return aMatch - bMatch;
    });
  }

  return {
    available: true,
    reason: null,
    asset: usableFreeAssets[0] || null,
    availableCount: usableFreeAssets.length,
    totalAssets: assets.length,
  };
}

/** True if no unit is free for [start, end] (both inclusive). */
async function hasConflict(bikeId, start, end, pickupHub = null) {
  const bike = await prisma.bike.findUnique({ where: { id: bikeId } });
  if (!bike) return true;
  const result = await findAvailabilityDetails(prisma, bike, start, end, pickupHub);
  return !result.available;
}

async function loadBike(bikeId) {
  let bike = await prisma.bike.findUnique({ where: { id: bikeId } });
  if (!bike) {
    const canonical = CANONICAL_BIKES_BY_ID.get(bikeId);
    if (canonical && typeof prisma.bike.upsert === 'function') {
      bike = await prisma.bike.upsert({
        where: { id: canonical.id },
        create: canonical,
        update: {},
      });
    }
  }
  if (!bike) throw notFound('Bike not found');
  return bike;
}

async function loadExtras(extraIds) {
  const ids = [...new Set(['helmet', ...extraIds])]; // the free certified helmet is always included
  let found = await prisma.rentalExtra.findMany({ where: { id: { in: ids }, active: true } });
  let foundIds = new Set(found.map((e) => e.id));

  // Auto-sync any canonical extras missing from DB (e.g. newly added extras before re-seeding)
  const missingCanonical = ids
    .filter((id) => !foundIds.has(id) && CANONICAL_EXTRAS_BY_ID.has(id))
    .map((id) => CANONICAL_EXTRAS_BY_ID.get(id));
  if (missingCanonical.length > 0 && typeof prisma.rentalExtra.upsert === 'function') {
    await Promise.all(
      missingCanonical.map((e) =>
        prisma.rentalExtra.upsert({
          where: { id: e.id },
          create: { ...e, active: true },
          update: { name: e.name, pricePerDay: e.pricePerDay, active: true },
        })
      )
    );
    found = await prisma.rentalExtra.findMany({ where: { id: { in: ids }, active: true } });
    foundIds = new Set(found.map((e) => e.id));
  }

  const unknown = extraIds.filter((id) => !foundIds.has(id));
  if (unknown.length) throw badRequest(`Unknown extras: ${unknown.join(', ')}`);
  return found;
}

function priceOrThrow(args) {
  try {
    return calculatePrice(args);
  } catch (err) {
    if (err.code === 'INVALID_COUPON') throw badRequest('Invalid coupon code');
    throw err;
  }
}

async function ensureDefaultTerms() {
  if (!prisma.rentalAgreementVersion || typeof prisma.rentalAgreementVersion.upsert !== 'function') {
    return null;
  }
  const termsHash = crypto.createHash('sha256').update(DEFAULT_TERMS_RECORD.termsText).digest('hex');
  return prisma.rentalAgreementVersion.upsert({
    where: { version: DEFAULT_TERMS_RECORD.version },
    create: { ...DEFAULT_TERMS_RECORD, termsHash, active: true },
    update: { ...DEFAULT_TERMS_RECORD, termsHash, active: true },
  });
}

async function getCurrentTerms() {
  if (!prisma.rentalAgreementVersion || typeof prisma.rentalAgreementVersion.findFirst !== 'function') {
    return null;
  }
  const current = await prisma.rentalAgreementVersion.findFirst({
    where: { active: true },
    orderBy: { effectiveFrom: 'desc' },
  });
  return current || ensureDefaultTerms();
}

/** Price + availability preview. Nothing is written. */
async function quote(input) {
  await releaseExpiredHolds();
  const { start, end, days } = resolveRange(input.startDate, input.endDate);
  const bike = await loadBike(input.bikeId);
  const extras = await loadExtras(input.extras);
  const price = priceOrThrow({ bike, extras, days, couponCode: input.couponCode });
  const avail = await findAvailabilityDetails(prisma, bike, start, end, input.pickupHub);
  return {
    bikeId: bike.id,
    startDate: input.startDate,
    endDate: input.endDate,
    available: avail.available,
    reason: avail.reason,
    availableUnits: avail.availableCount,
    totalUnits: avail.totalAssets,
    price,
  };
}

async function checkAvailability(bikeId, startStr, endStr, pickupHub = null) {
  await releaseExpiredHolds();
  const { start, end } = resolveRange(startStr, endStr);
  const bike = await loadBike(bikeId);
  const avail = await findAvailabilityDetails(prisma, bike, start, end, pickupHub);
  return {
    bikeId,
    available: avail.available,
    reason: avail.reason,
    availableUnits: avail.availableCount,
    totalUnits: avail.totalAssets,
  };
}

const newReference = () => `RDS-${new Date().getUTCFullYear()}-${crypto.randomInt(100000, 1000000)}`;

async function createBooking(user, input, reqMeta = {}) {
  if (input.acceptAgreement === false) {
    throw badRequest('You must accept the Rental Agreement terms to place a booking request');
  }

  const { start, end, days } = resolveRange(input.startDate, input.endDate);
  const bike = await loadBike(input.bikeId);
  if (!bike.available) throw conflict('BIKE_UNAVAILABLE', 'This bike is not available for rental');
  const extras = await loadExtras(input.extras);
  const price = priceOrThrow({ bike, extras, days, couponCode: input.couponCode });

  // Validate requested rental agreement version if supplied
  let activeAgreement = null;
  if (input.acceptAgreement || input.agreementVersion) {
    if (prisma.rentalAgreementVersion && typeof prisma.rentalAgreementVersion.findFirst === 'function') {
      activeAgreement = input.agreementVersion
        ? await prisma.rentalAgreementVersion.findUnique({ where: { version: input.agreementVersion } })
        : await prisma.rentalAgreementVersion.findFirst({ where: { active: true }, orderBy: { effectiveFrom: 'desc' } });
      if (!activeAgreement && (!input.agreementVersion || input.agreementVersion === DEFAULT_TERMS_RECORD.version)) {
        activeAgreement = await ensureDefaultTerms();
      }
      if (!activeAgreement || !activeAgreement.active) {
        throw badRequest('The selected rental agreement version is no longer active. Please refresh and review current terms.');
      }
    }
  }

  // Check current driving licence verification state (never grants false verification)
  let licenceVerified = false;
  if (prisma.riderVerification && typeof prisma.riderVerification.findUnique === 'function') {
    const dl = await prisma.riderVerification.findUnique({
      where: { userId_kind: { userId: user.id, kind: 'DRIVING_LICENCE' } },
      select: { status: true, expiresAt: true },
    });
    licenceVerified = Boolean(dl && dl.status === 'VERIFIED' && (!dl.expiresAt || dl.expiresAt >= end));
  }

  const holdExpiresAt = new Date(Date.now() + (config.holdTtlMinutes || 30) * 60 * 1000);
  const operationalStatus = licenceVerified ? 'PENDING_PAYMENT' : 'PENDING_ELIGIBILITY';

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'booking:' + bike.id}))`;
        await releaseExpiredHolds(tx);

        const avail = await findAvailabilityDetails(tx, bike, start, end, input.pickupHub);
        if (!avail.available) {
          throw conflict(
            avail.reason === 'IN_MAINTENANCE' ? 'IN_MAINTENANCE' : 'BIKE_NOT_AVAILABLE',
            avail.reason === 'IN_MAINTENANCE'
              ? 'All units of this model are currently under safety maintenance'
              : 'This bike is already booked or held for part of the selected dates'
          );
        }

        const bookingId = newReference();
        const created = await tx.booking.create({
          data: {
            id: bookingId,
            userId: user.id,
            bikeId: bike.id,
            assetId: avail.asset ? avail.asset.id : null,
            startDate: start,
            endDate: end,
            days: price.days,
            pickupTime: input.pickupTime,
            pickupHub: input.pickupHub,
            destination: input.destination ?? null,
            source: input.source ?? null,
            dailyRate: price.dailyRate,
            rentalAmount: price.rentalAmount,
            extrasAmount: price.extrasAmount,
            discountAmount: price.discountAmount,
            serviceFee: price.serviceFee,
            gstAmount: price.gstAmount,
            totalAmount: price.totalAmount,
            depositAmount: price.depositAmount,
            couponCode: input.couponCode ?? null,
            extras: extras.map((e) => ({ id: e.id, name: e.name, price: e.pricePerDay })),
            paymentMode: input.paymentMode,
            paymentStatus: 'PENDING',
            operationalStatus,
            holdExpiresAt,
            ...(activeAgreement
              ? {
                  agreementAcceptance: {
                    create: {
                      userId: user.id,
                      version: activeAgreement.version,
                      termsHash: activeAgreement.termsHash,
                      ipAddress: reqMeta.ipAddress || null,
                      userAgent: reqMeta.userAgent ? String(reqMeta.userAgent).slice(0, 255) : null,
                    },
                  },
                }
              : {}),
          },
          include: {
            bike: true,
            asset: true,
            agreementAcceptance: true,
          },
        });
        return created;
      });
    } catch (err) {
      if (isOverlapViolation(err)) {
        throw conflict('BIKE_NOT_AVAILABLE', 'This bike is already booked for part of the selected dates');
      }
      if (isUniqueViolation(err) || isDeadlock(err)) continue;
      throw err;
    }
  }
  throw new Error('Could not allocate a unique booking reference');
}

function statusWhere(status) {
  const today = todayDate(config.timezone);
  switch (status) {
    case 'Upcoming':
      return { status: 'CONFIRMED', operationalStatus: { notIn: ['CANCELLED', 'REJECTED', 'HOLD_EXPIRED'] }, startDate: { gt: today } };
    case 'Active':
      return { status: 'CONFIRMED', operationalStatus: { notIn: ['CANCELLED', 'REJECTED', 'HOLD_EXPIRED'] }, startDate: { lte: today }, endDate: { gte: today } };
    case 'Completed':
      return { status: 'CONFIRMED', operationalStatus: { notIn: ['CANCELLED', 'REJECTED', 'HOLD_EXPIRED'] }, endDate: { lt: today } };
    case 'Cancelled':
      return { status: 'CANCELLED' };
    default:
      return {};
  }
}

async function listBookings(userId, { status, limit, offset }) {
  await releaseExpiredHolds();
  const where = { userId, ...statusWhere(status) };
  const [items, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: { bike: true, asset: true, agreementAcceptance: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    prisma.booking.count({ where }),
  ]);
  return { items, total };
}

async function getBooking(userId, id) {
  await releaseExpiredHolds();
  const booking = await prisma.booking.findFirst({
    where: { id, userId },
    include: { bike: true, asset: true, agreementAcceptance: true, checklists: true, paymentTransactions: true },
  });
  if (!booking) throw notFound('Booking not found');
  return booking;
}

async function cancelBooking(userId, id) {
  const result = await prisma.booking.updateMany({
    where: {
      id,
      userId,
      status: 'CONFIRMED',
      operationalStatus: { notIn: ['HANDED_OVER', 'RETURNED', 'CANCELLED', 'REJECTED', 'HOLD_EXPIRED'] },
      startDate: { gt: todayDate(config.timezone) },
    },
    data: {
      status: 'CANCELLED',
      operationalStatus: 'CANCELLED',
      cancelledAt: new Date(),
      cancellationReason: 'Cancelled by rider prior to pickup',
    },
  });
  if (result.count === 0) {
    const existing = await prisma.booking.findFirst({
      where: { id, userId },
      select: { status: true, operationalStatus: true },
    });
    if (!existing) throw notFound('Booking not found');
    if (existing.status === 'CANCELLED' || existing.operationalStatus === 'CANCELLED') {
      throw conflict('ALREADY_CANCELLED', 'Booking is already cancelled');
    }
    throw conflict('CANNOT_CANCEL', 'Only bookings that have not started or been handed over can be cancelled');
  }
  return getBooking(userId, id);
}

module.exports = {
  quote,
  checkAvailability,
  createBooking,
  listBookings,
  getBooking,
  cancelBooking,
  getCurrentTerms,
  releaseExpiredHolds,
};
