/**
 * The limits on sale visit XP (services/saleVisitXpService.ts) on a REAL Postgres: requests at the same moment stay
 * within 2 sales a day per group and 100 XP a month, because each one runs under pg_advisory_xact_lock. A mock cannot show that.
 * saleVisitXp.test.ts covers the rules themselves.
 *
 * REQUIRES A REAL DATABASE, and fails loudly without one (see holdInvoiceClaim.test.ts). Never point it at production:
 * it creates and deletes rows. It uses its own PrismaClient, so lib/prisma's Sentry, timers and signal handlers stay out.
 */
jest.mock('../lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client');
  return { prisma: new PrismaClient() };
});
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue({}) }));

import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { awardSaleVisitXp, SALE_VISIT_XP_TYPES, type SaleVisitXpResult } from '../services/saleVisitXpService';
import { awardCappedXp } from '../services/xpService';

if (!process.env.DATABASE_URL) {
  throw new Error('saleVisitXpDb.test.ts requires DATABASE_URL pointing at a throwaway Postgres with migrations applied.');
}

const RUN = randomUUID().slice(0, 8);
const rid = (suffix: string) => `svx-${RUN}-${suffix}`;
const OWNER = rid('owner');
const HELPER = rid('helper');
const ORG = rid('org');
const SALES = [...Array(6).keys()].map((i) => rid(`sale-${i}`));

let seq = 0;
async function newMember(over: Record<string, unknown> = {}): Promise<string> {
  const id = rid(`member-${++seq}`);
  await prisma.user.create({ data: { id, email: `${id}@salevisitxp.test`, name: 'Visit Test Shopper', role: 'USER', roles: ['USER'], ...over } });
  return id;
}

const visit = (userId: string, saleId: string, i = 0): Promise<SaleVisitXpResult> =>
  awardSaleVisitXp({ userId, sale: { id: saleId }, type: SALE_VISIT_XP_TYPES[i % SALE_VISIT_XP_TYPES.length], baseXp: 5, description: 'test' });

/** The ledger and the balance must agree, whatever happened at the same moment. */
async function xpOf(userId: string): Promise<number> {
  const [sum, user] = await Promise.all([
    prisma.pointsTransaction.aggregate({ where: { userId }, _sum: { points: true } }),
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { guildXp: true, lifetimeXpEarned: true } }),
  ]);
  expect(user.guildXp).toBe(sum._sum.points ?? 0);
  expect(user.lifetimeXpEarned).toBe(user.guildXp);
  return user.guildXp;
}

beforeAll(async () => {
  for (const [id, role] of [[OWNER, 'ORGANIZER'], [HELPER, 'USER']] as const) {
    await prisma.user.create({ data: { id, email: `${id}@salevisitxp.test`, name: 'Visit Test Staff', role, roles: ['USER'] } });
  }
  await prisma.organizer.create({ data: { id: ORG, userId: OWNER, businessName: 'Visit Test Sales', address: '219 E Michigan Ave' } });
  await prisma.organizerWorkspace.create({
    data: { id: rid('ws'), name: 'Visit Test Team', slug: rid('ws'), ownerId: ORG, members: { create: { userId: HELPER, acceptedAt: new Date() } } },
  });
  const start = new Date();
  for (const id of SALES) {
    await prisma.sale.create({
      data: {
        id, title: 'Visit XP sale', startDate: start, endDate: new Date(start.getTime() + 24 * 60 * 60 * 1000), address: '219 E Michigan Ave',
        city: 'Paw Paw', state: 'MI', zip: '49079', organizerId: ORG, status: 'PUBLISHED',
      },
    });
  }
});

afterAll(async () => {
  const mine = { startsWith: `svx-${RUN}-` };
  try {
    await prisma.pointsTransaction.deleteMany({ where: { userId: mine } });
    await prisma.sale.deleteMany({ where: { id: mine } });
    await prisma.organizerWorkspace.deleteMany({ where: { id: mine } });
    await prisma.organizer.deleteMany({ where: { id: mine } });
    await prisma.user.deleteMany({ where: { id: mine } });
  } finally {
    await prisma.$disconnect();
  }
});

describe('sale visit XP on a real database', () => {
  it('24 requests at once at six sales, every source at each, pay at two sales for turning up and two for looking', async () => {
    const userId = await newMember();
    const results = await Promise.all([...Array(24).keys()].map((i) => visit(userId, SALES[i % 6], Math.floor(i / 6))));
    expect(results.some((r) => r.reason === 'UNAVAILABLE')).toBe(false);
    const paid = await prisma.pointsTransaction.findMany({ where: { userId, points: { gt: 0 } }, select: { saleId: true, type: true } });
    for (const group of [['SALE_CHECKIN', 'PHOTO_STATION_SCAN'], ['VISIT', 'SHARE']]) {
      expect(new Set(paid.filter((row) => group.includes(row.type)).map((row) => row.saleId)).size).toBe(2);
    }
    expect(await xpOf(userId)).toBe(paid.length * 5);
  });

  it('the last 7 XP of the month are paid once, also with a Hunt Pass', async () => {
    const userId = await newMember({ huntPassActive: true, huntPassExpiry: new Date(Date.now() + 86_400_000), guildXp: 93, lifetimeXpEarned: 93 });
    await prisma.pointsTransaction.create({ data: { userId, type: 'VISIT', points: 93, saleId: SALES[0] } });
    await Promise.all([...Array(8).keys()].map((i) => visit(userId, SALES[0], i)));
    expect(await xpOf(userId)).toBe(100);
  });

  it('the same page view sent five times at once pays once', async () => {
    const userId = await newMember();
    const view = () =>
      awardSaleVisitXp({
        userId, sale: { id: SALES[0] }, type: 'VISIT', baseXp: 5, description: 'test', once: 'ever', idempotencyKey: `VISIT:${userId}:${SALES[0]}`,
      });
    const results = await Promise.all([view(), view(), view(), view(), view()]);
    expect(results.filter((r) => r.xpAwarded > 0)).toHaveLength(1);
    expect(await xpOf(userId)).toBe(5);
  });

  it('the organizer and their team earn nothing at their own sale', async () => {
    for (const userId of [OWNER, HELPER]) {
      expect(await visit(userId, SALES[0])).toMatchObject({ xpAwarded: 0, reason: 'OWN_SALE' });
      expect(await xpOf(userId)).toBe(0);
    }
  });

  it('a monthly cap holds when ten awards land at once', async () => {
    const userId = await newMember();
    await Promise.all([...Array(10).keys()].map(() => awardCappedXp(userId, 'REFERRAL_SIGNUP', 20)));
    expect(await xpOf(userId)).toBe(100);
  });
});
