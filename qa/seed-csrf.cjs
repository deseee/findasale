// People and rows for the csrf journey only. Runs after qa/seed.cjs.
const path = require('path');
const crypto = require('crypto');
const { createRequire } = require('module');
const fromBackend = createRequire(path.resolve('packages/backend/package.json'));
const { PrismaClient } = fromBackend('@prisma/client');
const bcrypt = fromBackend('bcryptjs');
if (!/@localhost:5432\/findasale_test$/.test(process.env.DATABASE_URL || '')) throw new Error('refusing: not the CI database');
const db = new PrismaClient();
const D = 24 * 3600000, t = (d) => new Date(Date.now() + d * D);
(async () => {
  const hash = await bcrypt.hash('Qa-Release-Check-1', 8);
  // The owner of the consignment workspace has an address the site is willing to mail; the mail goes to qa/standin.cjs.
  await db.user.create({ data: { id: 'qa-owner', email: 'qa-owner@qa-standin.app', name: 'Olive Owner', password: hash, emailVerified: true, emailVerifiedAt: new Date(), ageVerifiedAt: new Date(), referralCode: 'QAOWNER', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'], createdAt: t(-90) } });
  const org = 'qa-org-owner';
  await db.organizer.create({ data: { id: org, userId: 'qa-owner', businessName: 'Olive Owner Sales', address: '100 Sample St, Grand Rapids, MI 49503', createdAt: t(-90), subscriptionTier: 'TEAMS', timezone: 'America/Detroit', onboardingComplete: true, claimStatus: 'CLAIMED' } });
  const sale = (key, title, from, to) => db.sale.create({ data: { id: `cqa${key}`.padEnd(25, '0'), organizerId: org, title, description: title, startDate: t(from), endDate: t(to), address: '100 Sample St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9634, lng: -85.6681, status: to < 0 ? 'ENDED' : 'PUBLISHED', publishedAt: t(from - 5), photoUrls: [], saleType: 'ESTATE', saleSubtype: 'estate' } });
  const open = await sale('retopen', 'Willow Creek Estate Sale', -1, 1);
  const over = await sale('retover', 'Harbor Street Estate Sale', -12, -10);
  const old = await sale('retold', 'Miller Road Estate Sale', -62, -60);
  for (const n of [1, 2, 3, 4]) {
    const id = `qa-ret${n}`;
    await db.user.create({ data: { id, email: `${id}@example.com`, name: `Rita Return ${n}`, password: hash, emailVerified: true, emailVerifiedAt: new Date(), ageVerifiedAt: new Date(), referralCode: `QARET${n}`, createdAt: t(-90) } });
    for (const [key, title, s, ago] of [['a', 'Walnut Side Table', open, 0.2], ['b', 'Copper Tea Kettle', open, 0.1], ['c', 'Ship Model in Glass', over, 11], ['d', 'Porcelain Clock', old, 61]]) {
      const item = await db.item.create({ data: { id: `qa-item-${key}${n}`, title: `${title} ${n}`, description: title, saleId: s.id, organizerId: org, price: 40, category: 'Furniture', condition: 'GOOD', photoUrls: [], status: 'SOLD', draftStatus: 'PUBLISHED', embedding: [] } });
      await db.purchase.create({ data: { id: `qa-buy-${key}${n}`, amount: 40, status: 'PAID', userId: id, itemId: item.id, saleId: s.id, processor: 'SQUARE', squarePaymentId: `qa-pay-${key}${n}`, createdAt: t(-ago) } });
    }
  }
  const ws = await db.organizerWorkspace.create({ data: { name: 'Olive Owner Sales', slug: 'qa-olive-owner', ownerId: org } });
  await db.workspaceSettings.create({ data: { workspaceId: ws.id, intakeLinkToken: 'qa-intake-link-token' } });
  for (const n of [1, 2, 3, 4]) {
    await db.consignor.create({ data: { id: `qa-con${n}`, workspaceId: ws.id, name: `Connie Consignor ${n}`, email: `qa-con${n}@example.com`, commissionRate: 60, portalToken: `qa-portal-token-${n}`, squareAccountId: `QAMERCHANT${n}`, squareAccessTokenEncrypted: 'not-a-real-token', unsoldItemDisposition: [null, 'RETURN', 'DONATE', 'RELIST', null][n] } });
    await db.consignor.create({ data: { id: `qa-pay${n}`, workspaceId: ws.id, name: `Paul Payout ${n}`, email: `qa-pay${n}@example.com`, commissionRate: 60, portalToken: `qa-payout-token-${n}` } });
    const code = String(n).repeat(64);
    await db.consignorPayoutAccountChange.create({ data: { consignorId: `qa-pay${n}`, pendingKey: `qa-pay${n}`, source: 'PORTAL', squareAccountId: `QANEW${n}`, squareOnboarded: true, codeHash: crypto.createHash('sha256').update(code).digest('hex'), codeSentAt: new Date(), codeExpiresAt: t(1) } });
  }
  console.log('csrf data ready');
  await db.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
