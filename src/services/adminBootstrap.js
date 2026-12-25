// src/services/adminBootstrap.js
// Creates/maintains the platform admin from environment variables on every start.
//   ADMIN_EMAIL     - admin login email
//   ADMIN_PASSWORD  - admin password (never logged; stored only as a bcrypt hash)
// The admin gets role ADMIN plus a non-expiring, unlimited ENTERPRISE subscription,
// so every product feature (all document modules, unlimited generation) is unlocked.
const bcrypt = require('bcryptjs');
const { prisma } = require('../config/database');
const { logger } = require('../config/logger');

const ROUNDS = parseInt(process.env.BCRYPT_ROUNDS || '12', 10);

async function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || !password) {
    logger.info('Admin bootstrap skipped (ADMIN_EMAIL / ADMIN_PASSWORD not set)');
    return;
  }
  if (password.length < 12) {
    logger.error('Admin bootstrap skipped: ADMIN_PASSWORD must be at least 12 characters');
    return;
  }

  const now = new Date();
  const existing = await prisma.user.findUnique({ where: { email } });
  const passwordChanged = !existing?.passwordHash || !(await bcrypt.compare(password, existing.passwordHash));
  const passwordHash = passwordChanged ? await bcrypt.hash(password, ROUNDS) : existing.passwordHash;

  const user = await prisma.user.upsert({
    where: { email },
    update: { role: 'ADMIN', status: 'ACTIVE', emailVerified: true, passwordHash },
    create: {
      email, passwordHash,
      fullName: 'Platform Admin', organisation: 'Corverxis Technologies',
      role: 'ADMIN', status: 'ACTIVE',
      emailVerified: true, emailVerifiedAt: now,
      privacyPolicyAccepted: true, privacyPolicyVersion: '1.0.0', privacyAcceptedAt: now, termsAcceptedAt: now,
    },
  });

  const farFuture = new Date(now); farFuture.setFullYear(farFuture.getFullYear() + 50);
  const subData = {
    plan: 'ENTERPRISE', status: 'ACTIVE',
    currentPeriodStart: now, currentPeriodEnd: farFuture, cancelAtPeriodEnd: false,
    docsLimitPerMonth: 1000000,
  };
  await prisma.subscription.upsert({
    where: { userId: user.id },
    update: subData,
    create: { userId: user.id, ...subData },
  });

  logger.info(`Admin bootstrap ok: ${email} (ADMIN, ENTERPRISE)${passwordChanged ? ' [password updated]' : ''}`);
}

module.exports = { ensureAdmin };
