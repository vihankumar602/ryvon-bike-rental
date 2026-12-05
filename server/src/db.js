const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const config = require('./config');

const globalForPrisma = globalThis;

if (!globalForPrisma.__ryvonPrisma) {
  const adapter = new PrismaPg({ connectionString: config.databaseUrl });
  globalForPrisma.__ryvonPrisma = new PrismaClient({ adapter });
}

module.exports = globalForPrisma.__ryvonPrisma;
