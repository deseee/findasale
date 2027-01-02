/**
 * The bonus for an active month (jobs/anniversaryXpJob.ts, 250 XP every 30 days): an account that did nothing in those
 * 30 days earns nothing, or any number of idle accounts would climb the ranks by themselves.
 */
import { memoryPrisma } from './helpers/memoryPrisma';

jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() }, schedule: jest.fn() }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_o: unknown, fn: unknown) => fn }));
const mockMemory = memoryPrisma({ unique: { pointsTransaction: [['idempotencyKey']] } });
let mockCandidates: Array<{ id: string; days_tenure: number }> = [];
jest.mock('../lib/prisma', () => ({
  prisma: new Proxy(mockMemory.db, { get: (db, key) => (key === '$queryRaw' ? async () => mockCandidates : db[key]) }),
}));
jest.mock('../services/notificationService', () => ({ createNotification: async () => ({}) }));

import { processAnniversaryXp } from '../jobs/anniversaryXpJob';

const { table } = mockMemory;
const daysAgo = (days: number) => new Date(Date.now() - days * 86400000);
const bonus = (userId: string) => table('pointsTransaction').filter((p) => p.userId === userId && p.type === 'ANNIVERSARY_30DAY').map((p) => p.points);

let quiet: jest.SpyInstance[];
beforeEach(() => {
  mockMemory.reset();
  mockCandidates = [];
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => {
  expect(quiet[0]).not.toHaveBeenCalled();
  quiet.forEach((spy) => spy.mockRestore());
});
const member = (id: string, tenure = 60) => {
  table('user').push({ id, explorerRank: 'INITIATE', guildXp: 0, lifetimeXpEarned: 0, huntPassActive: false, huntPassExpiry: null, fraudSuspect: false });
  mockCandidates.push({ id, days_tenure: tenure });
};
const ledger = (userId: string, type: string, points: number, age: number) =>
  table('pointsTransaction').push({ id: `${userId}_${type}_${age}`, userId, type, points, createdAt: daysAgo(age), idempotencyKey: null, description: null });

it('pays whoever was active in the last 30 days, once, and nobody else', async () => {
  member('idle');
  member('long_ago');
  ledger('long_ago', 'VISIT', 5, 45);
  member('only_the_bonus'); // last month's bonus, or XP that ran out, is no activity
  ledger('only_the_bonus', 'ANNIVERSARY_30DAY', 250, 29);
  ledger('only_the_bonus', 'XP_EXPIRED', -5, 3);
  member('visitor');
  ledger('visitor', 'VISIT', 5, 10);
  member('capped'); // a check-in past the monthly limit is worth 0 XP and is activity all the same
  ledger('capped', 'SALE_CHECKIN', 0, 1);
  member('spender');
  ledger('spender', 'COUPON_GENERATE', -50, 2);
  member('buyer');
  table('purchase').push({ id: 'p', userId: 'buyer', createdAt: daysAgo(5) });

  await processAnniversaryXp();
  await processAnniversaryXp();

  for (const id of ['idle', 'long_ago']) expect(bonus(id)).toEqual([]);
  expect(bonus('only_the_bonus')).toEqual([250]); // the one from last month
  for (const id of ['visitor', 'capped', 'spender', 'buyer']) expect(bonus(id)).toEqual([250]);
});
