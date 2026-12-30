/**
 * Scanning item QR codes on a REAL Postgres: many scans by one member at the same moment are all answered, paid once per item
 * and inside the daily limit, and leave the database free for everybody else. Each scan holds one connection while it waits for
 * the member's XP lock, so a query on a second connection under that lock waits for the scans that wait for it. A mock cannot
 * show that.
 *
 * REQUIRES A REAL DATABASE, and fails loudly without one (see holdInvoiceClaim.test.ts). Never point it at production:
 * it creates and deletes rows.
 */
jest.mock('../lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client');
  // As few connections as a small server has, so that running out of them shows
  const url = new URL(process.env.DATABASE_URL as string);
  url.searchParams.set('connection_limit', '5');
  return { prisma: new PrismaClient({ datasources: { db: { url: url.toString() } } }) };
});
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: () => undefined }) }) }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue({}) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));
jest.mock('../services/qrScanGuardService', () => ({ checkQrScan: async () => ({ ok: true }), qrScanRejectionBody: () => ({}) }));

import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { recordQrScan } from '../controllers/itemController';
import { DAILY_XP_CAPS } from '../services/xpService';
import * as xpService from '../services/xpService';

if (!process.env.DATABASE_URL) {
  throw new Error('qrScanLockDb.test.ts requires DATABASE_URL pointing at a throwaway Postgres with migrations applied.');
}

const RUN = `qrl-${randomUUID().slice(0, 8)}`;
const [OWNER, MEMBER, SALE] = ['owner', 'member', 'sale'].map((name) => `${RUN}-${name}`);
const ITEMS = [...Array(26).keys()].map((i) => `${RUN}-item-${i}`);

async function scan(itemId: string) {
  const res: any = { statusCode: 200, headers: {} };
  res.set = (name: string, value: string) => { res.headers[name] = value; return res; };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  await recordQrScan({ params: { itemId }, query: { latitude: '42', longitude: '-85' }, user: { id: MEMBER }, ip: '1.1.1.1' } as any, res);
  return res;
}

beforeAll(async () => {
  for (const method of ['log', 'warn'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  for (const [id, role] of [[OWNER, 'ORGANIZER'], [MEMBER, 'USER']]) {
    await prisma.user.create({ data: { id, email: `${id}@qrlock.test`, name: 'Scan Test', role, roles: ['USER'] } as any });
  }
  await prisma.organizer.create({ data: { id: `${RUN}-org`, userId: OWNER, businessName: 'Scan Test Sales', address: '1 Main St' } });
  await prisma.sale.create({
    data: {
      id: SALE, title: 'Scan sale', startDate: new Date(), endDate: new Date(Date.now() + 86_400_000), address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079',
      organizerId: `${RUN}-org`, status: 'PUBLISHED', lat: 42, lng: -85,
    },
  });
  for (const id of ITEMS) {
    await prisma.item.create({ data: { id, title: 'Lamp', price: 5, saleId: SALE, organizerId: `${RUN}-org`, embedding: [], photoUrls: [] } as any });
  }
});
afterAll(async () => {
  const mine = { startsWith: RUN };
  try {
    await prisma.pointsTransaction.deleteMany({ where: { userId: mine } });
    await prisma.userBadge.deleteMany({ where: { userId: mine } });
    await prisma.item.deleteMany({ where: { id: mine } });
    await prisma.sale.deleteMany({ where: { id: mine } });
    await prisma.organizer.deleteMany({ where: { id: mine } });
    await prisma.user.deleteMany({ where: { id: mine } });
  } finally {
    await prisma.$disconnect();
  }
});

it('26 scans at once are all answered, and another visitor does not wait for them', async () => {
  const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const scans = Promise.all(ITEMS.map(scan));
  const start = Date.now();
  await prisma.sale.findUnique({ where: { id: SALE } });
  const waited = Date.now() - start;
  const answers = await scans;
  expect(answers.map((res) => res.statusCode)).toEqual(ITEMS.map(() => 200));
  expect(errors).not.toHaveBeenCalled();
  expect(waited).toBeLessThan(4000); // it was the 10 seconds a transaction waits for a connection
  const paid = await prisma.pointsTransaction.aggregate({ where: { userId: MEMBER, type: 'TREASURE_HUNT_SCAN' }, _sum: { points: true } });
  expect(paid._sum.points).toBe(DAILY_XP_CAPS.TREASURE_HUNT_SCAN);
  // The first scans came together, and the badge is still given once, and said once
  expect(await prisma.userBadge.count({ where: { userId: MEMBER } })).toBe(1);
  expect(answers.filter((res) => res.body.badgeAwarded)).toHaveLength(1);
  errors.mockRestore();
});

it('a scan whose turn does not come in time is told to try again, not that something broke', async () => {
  const busy = Object.assign(new Error('Unable to start a transaction in the given time.'), { code: 'P2028' });
  const lock = jest.spyOn(prisma as any, '$transaction').mockRejectedValue(busy);
  const res = await scan(ITEMS[0]);
  lock.mockRestore();
  expect([res.statusCode, res.headers['Retry-After'], res.body.code]).toEqual([503, '5', 'BUSY']);
  expect(res.body.message).toMatch(/try again/);
});

it('no member XP lock is held while a query runs on another connection: the scan XP is worked out on the one it gets', async () => {
  const shared = jest.spyOn(prisma.user, 'findUnique');
  await xpService.withUserXpLock(MEMBER, (tx) => xpService.computeTreasureHuntScanXp(MEMBER, 'INITIATE', tx));
  expect(shared).not.toHaveBeenCalled();
  shared.mockRestore();
});
