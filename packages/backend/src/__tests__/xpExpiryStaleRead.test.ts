/**
 * The nightly XP expiry writes from a list it read before it started. A refund that comes in between takes XP back, and the
 * rank only that XP reached: the old numbers must not put that rank back (services/xpService.ts lowerRankAfterClawBack).
 */
import { memoryPrisma, type Row } from './helpers/memoryPrisma';

const mockMemory = memoryPrisma();
let mockBetween: () => void = () => undefined;
let mockRun: () => Promise<void>;
jest.mock('../lib/prisma', () => ({
  prisma: new Proxy({}, {
    get: (_t, table: string) => new Proxy({}, {
      get: (_u, op: string) => async (args: Row) => {
        const answer = await mockMemory.db[table][op](args);
        if (op === 'findMany' && args.select.explorerRank) mockBetween();
        return answer;
      },
    }),
  }),
}));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: (_when: string, run: () => Promise<void>) => { mockRun = run; } } }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_opts: unknown, fn: unknown) => fn }));

import '../jobs/xpExpiryCron';

const { table } = mockMemory;
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockMemory.reset();
  mockBetween = () => undefined;
  table('user').push({ id: 'u', explorerRank: 'SCOUT', guildXp: 2010, lifetimeXpEarned: 2010, fraudSuspect: false, xpExpiresAt: new Date('2026-01-01'), xpExpiryWarned300: true, xpExpiryWarned350: true });
});

it('empties the balance and keeps the rank the XP had reached', async () => {
  await mockRun();
  expect(table('user')[0]).toMatchObject({ guildXp: 0, explorerRank: 'RANGER', xpExpiresAt: null });
  expect(table('pointsTransaction')).toMatchObject([{ type: 'XP_EXPIRED', points: -2010 }]);
});

it('leaves a member alone whose XP moved after it was read, until the next night', async () => {
  mockBetween = () => Object.assign(table('user')[0], { guildXp: 1995, lifetimeXpEarned: 1995 });
  await mockRun();
  expect(table('user')[0]).toMatchObject({ guildXp: 1995, explorerRank: 'SCOUT' });
  expect(table('pointsTransaction')).toEqual([]);
  mockBetween = () => undefined;
  await mockRun();
  expect(table('user')[0]).toMatchObject({ guildXp: 0, explorerRank: 'SCOUT' });
});
