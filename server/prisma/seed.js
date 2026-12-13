// Idempotent seed: upserts bikes, extras, physical assets, and default rental agreement.
// Safe to re-run; never overwrites or deletes users or bookings.
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
  process.exit(1);
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const PRIMARY_HUBS = [
  'Bengaluru',
  'Goa',
  'Manali',
  'Delhi',
  'Chandigarh',
  'Jaipur',
  'Dehradun',
];

const TERMS_V2026_1 = {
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

async function main() {
  const bikes = require('./data/bikes.json');
  const extras = require('./data/extras.json');

  await prisma.$transaction(
    async (tx) => {
      await Promise.all([
        ...bikes.map((b) => tx.bike.upsert({ where: { id: b.id }, create: b, update: b })),
        ...extras.map((e) => tx.rentalExtra.upsert({ where: { id: e.id }, create: e, update: e })),
      ]);
    },
    { maxWait: 15000, timeout: 60000 }
  );

  // Seed 1 physical inspected unit per bike model across primary hubs (aligned 1:1 with bookings_no_overlap)
  await prisma.$transaction(
    async (tx) => {
      await Promise.all(
        bikes.map((b, idx) => {
          const hubA = PRIMARY_HUBS[idx % PRIMARY_HUBS.length];
          const code = String(idx + 1).padStart(2, '0');
          const regA = `KA-01-RY-${code}01`;

          return tx.physicalBikeAsset.upsert({
            where: { registrationNumber: regA },
            create: {
              bikeModelId: b.id,
              registrationNumber: regA,
              hubName: hubA,
              status: b.available ? 'ACTIVE' : 'INACTIVE',
              conditionGrade: 'A',
              odometerKm: 1200 + idx * 140,
              insuranceExpiresAt: new Date('2027-06-30T00:00:00Z'),
              pucExpiresAt: new Date('2027-03-31T00:00:00Z'),
              nextServiceDueKm: 6000 + idx * 140,
            },
            update: {},
          });
        })
      );
    },
    { maxWait: 15000, timeout: 60000 }
  );

  const termsHash = crypto.createHash('sha256').update(TERMS_V2026_1.termsText).digest('hex');
  await prisma.rentalAgreementVersion.upsert({
    where: { version: TERMS_V2026_1.version },
    create: { ...TERMS_V2026_1, termsHash, active: true },
    update: { ...TERMS_V2026_1, termsHash, active: true },
  });

  console.log(`Seeded ${bikes.length} bikes, ${extras.length} extras, ${bikes.length} physical assets, and agreement ${TERMS_V2026_1.version}.`);
}

main()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
