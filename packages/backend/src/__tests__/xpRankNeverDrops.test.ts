/**
 * A rank that was earned is kept: spending XP or letting a balance expire lowers the balance, never explorerRank. Only XP
 * whose purchase was charged back or refunded takes the rank along that nothing else reached (more in xpFarming.test.ts). awardXp used to rank from the balance alone, so a member who had spent down and then
 * earned back across a LOWER threshold was written down to that rank and told they had "reached" it.
 * Runs against the real test database, so the stored column is what is checked.
 */
import { prisma } from '../lib/prisma';
import { refundBoost } from '../services/boostService';
import { getSeasonXpLeaders } from '../services/seasonStandingsService';
import {
  awardXp,
  clawBackChargebackXp,
  getRankProgress,
  getUserXpProfile,
  restoreChargebackXp,
  spendXp,
} from '../services/xpService';
import { runSeasonalResetIfDue, _resetSeasonalMemoForTests } from '../jobs/seasonalResetJob';
import { calculateRankFromXp, getRankProgressInfo, RANK_THRESHOLDS } from '../utils/rankUtils';

const RUN = `rankkeep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let n = 0;

async function member(data: Record<string, unknown>): Promise<string> {
  const id = `${RUN}-${++n}`;
  await prisma.user.create({ data: { id, email: `${id}@ranks.test`, name: 'Rank Keeper', ...data } as any });
  return id;
}
const stored = (id: string) =>
  prisma.user.findUniqueOrThrow({ where: { id }, select: { explorerRank: true, guildXp: true, lifetimeXpEarned: true } });
const rankUps = async (id: string) =>
  (await prisma.notification.findMany({ where: { userId: id, type: 'RANK_UP' }, orderBy: { createdAt: 'asc' } })).map((r) => r.title);

beforeAll(() => { jest.spyOn(console, 'log').mockImplementation(() => undefined); });
afterAll(async () => {
  const where = { userId: { startsWith: RUN } };
  await prisma.notification.deleteMany({ where });
  await prisma.pointsTransaction.deleteMany({ where });
  await prisma.boostPurchase.deleteMany({ where });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe('awardXp never lowers a rank', () => {
  it('a Ranger who spent down and earns back over the Scout line stays a Ranger and is told nothing', async () => {
    const id = await member({ guildXp: 2100, lifetimeXpEarned: 2100, explorerRank: 'RANGER' });
    expect(await spendXp(id, 1700, 'TEST_SINK')).toBe(true);
    expect(await stored(id)).toMatchObject({ guildXp: 400, explorerRank: 'RANGER' });

    const result = await awardXp(id, 'TEST_AWARD', 150);
    expect(await stored(id)).toMatchObject({ guildXp: 550, explorerRank: 'RANGER' });
    expect(await rankUps(id)).toEqual([]);
    expect(result).toMatchObject({ newXp: 550, newRank: 'RANGER', rankIncreased: false });
  });

  it('holds for a member whose lifetime total was never filled in', async () => {
    const id = await member({ guildXp: 450, lifetimeXpEarned: 0, explorerRank: 'SAGE' });
    const result = await awardXp(id, 'TEST_AWARD', 100);
    expect(result).toMatchObject({ newRank: 'SAGE', rankIncreased: false });
    expect((await stored(id)).explorerRank).toBe('SAGE');
    expect(await rankUps(id)).toEqual([]);
  });

  it('holds when a balance has expired to zero', async () => {
    const id = await member({ guildXp: 0, lifetimeXpEarned: 2500, explorerRank: 'RANGER' });
    await awardXp(id, 'TEST_AWARD', 600);
    expect((await stored(id)).explorerRank).toBe('RANGER');
    expect(await rankUps(id)).toEqual([]);
  });

  it('a real rise is stored, returned and announced once', async () => {
    const id = await member({ guildXp: 490, lifetimeXpEarned: 490, explorerRank: 'INITIATE' });
    expect(await awardXp(id, 'TEST_AWARD', 20)).toMatchObject({ newRank: 'SCOUT', rankIncreased: true });
    expect(await awardXp(id, 'TEST_AWARD', 20)).toMatchObject({ newRank: 'SCOUT', rankIncreased: false });
    expect((await stored(id)).explorerRank).toBe('SCOUT');
    expect(await rankUps(id)).toEqual(["You've reached SCOUT!"]);
  });

  it('XP already spent still counts toward the next rank', async () => {
    const id = await member({ guildXp: 1950, lifetimeXpEarned: 1950, explorerRank: 'SCOUT' });
    await spendXp(id, 1500, 'TEST_SINK');
    expect(await awardXp(id, 'TEST_AWARD', 60)).toMatchObject({ newXp: 510, newRank: 'RANGER', rankIncreased: true });
    expect((await stored(id)).explorerRank).toBe('RANGER');
    expect(await rankUps(id)).toEqual(["You've reached RANGER!"]);
  });

  it('two awards landing together announce one rise', async () => {
    const id = await member({ guildXp: 495, lifetimeXpEarned: 495, explorerRank: 'INITIATE' });
    const results = await Promise.all([awardXp(id, 'TEST_AWARD', 10), awardXp(id, 'TEST_AWARD', 10)]);
    expect(results.filter((r) => r?.rankIncreased)).toHaveLength(1);
    expect(await rankUps(id)).toEqual(["You've reached SCOUT!"]);
  });
});

describe('the other writers of explorerRank', () => {
  it('spending, a dispute claw-back and its reversal leave a rank alone that other XP reached', async () => {
    const id = await member({ guildXp: 2050, lifetimeXpEarned: 2050, explorerRank: 'RANGER' });
    await awardXp(id, 'PURCHASE', 10, { purchaseId: `${RUN}-p` });
    await spendXp(id, 1900, 'TEST_SINK');
    expect(await clawBackChargebackXp(`${RUN}-p`, id)).toBe(10);
    expect(await stored(id)).toMatchObject({ guildXp: 150, explorerRank: 'RANGER' });
    expect(await restoreChargebackXp(`${RUN}-p`, id, 'disp')).toBe(10);
    expect((await stored(id)).explorerRank).toBe('RANGER');
  });

  it('a chargeback takes the XP off the lifetime total too, with the rank only it reached, and a won dispute gives back the same', async () => {
    const id = await member({ guildXp: 495, lifetimeXpEarned: 1995, explorerRank: 'SCOUT' });
    await awardXp(id, 'PURCHASE', 10, { purchaseId: `${RUN}-life` });
    expect(await stored(id)).toEqual({ guildXp: 505, lifetimeXpEarned: 2005, explorerRank: 'RANGER' });
    for (const dispute of ['d1', 'd2']) {
      expect(await clawBackChargebackXp(`${RUN}-life`, id)).toBe(10);
      expect(await stored(id)).toEqual({ guildXp: 495, lifetimeXpEarned: 1995, explorerRank: 'SCOUT' });
      expect(await clawBackChargebackXp(`${RUN}-life`, id)).toBe(0); // nothing left to take
      expect(await restoreChargebackXp(`${RUN}-life`, id, dispute)).toBe(10);
      expect(await stored(id)).toEqual({ guildXp: 505, lifetimeXpEarned: 2005, explorerRank: 'RANGER' });
      expect(await restoreChargebackXp(`${RUN}-life`, id, dispute)).toBe(0);
    }
  });

  it('XP that was charged back counts toward no later rank', async () => {
    const id = await member({ guildXp: 1900, lifetimeXpEarned: 1900, explorerRank: 'SCOUT' });
    await awardXp(id, 'PURCHASE', 90, { purchaseId: `${RUN}-later` });
    await clawBackChargebackXp(`${RUN}-later`, id);
    expect(await awardXp(id, 'TEST_AWARD', 20)).toMatchObject({ newRank: 'SCOUT', rankIncreased: false });
  });

  it('the lifetime total never goes below 0, and only what was taken off comes back', async () => {
    const id = await member({ guildXp: 300, lifetimeXpEarned: 4 }); // most of it from before the lifetime total was kept
    await prisma.pointsTransaction.create({ data: { userId: id, type: 'PURCHASE', points: 10, purchaseId: `${RUN}-low` } });
    expect(await clawBackChargebackXp(`${RUN}-low`, id)).toBe(10);
    expect(await stored(id)).toMatchObject({ guildXp: 290, lifetimeXpEarned: 0 });
    expect(await restoreChargebackXp(`${RUN}-low`, id, 'low')).toBe(10);
    expect(await stored(id)).toMatchObject({ guildXp: 300, lifetimeXpEarned: 4 });
  });

  it('a claw-back from before it touched the lifetime total gives nothing back to it', async () => {
    const id = await member({ guildXp: 90, lifetimeXpEarned: 100 });
    await prisma.pointsTransaction.create({
      data: { userId: id, type: 'CHARGEBACK_XP_CLAWBACK', points: -10, purchaseId: `${RUN}-old`, description: `Chargeback dispute: XP reversed from purchase ${RUN}-old` },
    });
    expect(await restoreChargebackXp(`${RUN}-old`, id, 'old')).toBe(10);
    expect(await stored(id)).toMatchObject({ guildXp: 100, lifetimeXpEarned: 100 });
  });

  it('a refunded boost gives the balance back and earns nothing, once, also with a Hunt Pass', async () => {
    const id = await member({ guildXp: 1980, lifetimeXpEarned: 1980, explorerRank: 'SCOUT', huntPassActive: true, huntPassExpiry: new Date(Date.now() + 86_400_000) });
    await spendXp(id, 80, 'BOOST_HAUL_VISIBILITY');
    const boost = await prisma.boostPurchase.create({
      data: { userId: id, boostType: 'HAUL_VISIBILITY', paymentMethod: 'XP', xpCost: 80, durationDays: 7, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    const results = await Promise.allSettled([refundBoost(boost.id, 'test'), refundBoost(boost.id, 'test')]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await stored(id)).toEqual({ guildXp: 1980, lifetimeXpEarned: 1980, explorerRank: 'SCOUT' });
    expect(await rankUps(id)).toEqual([]);
    expect(await prisma.pointsTransaction.findMany({ where: { userId: id, type: 'BOOST_REFUND' }, select: { points: true } })).toEqual([{ points: 80 }]);
    expect(await prisma.boostPurchase.findUnique({ where: { id: boost.id } })).toMatchObject({ status: 'REFUNDED', refundReason: 'test' });
    const leaders = await getSeasonXpLeaders({ start: new Date(Date.now() - 86_400_000), minRank: 'SCOUT', limit: 500 });
    expect(leaders.map((leader) => leader.userId)).not.toContain(id); // not XP earned this season either
  });

  it('the January 1, 2027 job changes no rank and no XP', async () => {
    const ids = await Promise.all([
      member({ guildXp: 12000, lifetimeXpEarned: 12000, explorerRank: 'GRANDMASTER' }),
      member({ guildXp: 30, lifetimeXpEarned: 5200, explorerRank: 'SAGE' }),
      member({ guildXp: 700, lifetimeXpEarned: 700, explorerRank: 'SCOUT' }),
    ]);
    const rows = () => prisma.user.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
    const before = await rows();
    _resetSeasonalMemoForTests();
    expect(await runSeasonalResetIfDue(new Date('2027-01-01T00:05:00Z'))).toBe('recorded');
    expect(await rows()).toEqual(before); // every column of every row
    for (const id of ids) expect(await rankUps(id)).toEqual([]);
  });
});

describe('what members are shown', () => {
  it('the XP profile keeps the held rank after a spend and counts earned XP toward the next one', async () => {
    const id = await member({ guildXp: 2100, lifetimeXpEarned: 2100, explorerRank: 'RANGER' });
    await spendXp(id, 1700, 'TEST_SINK');
    expect(await getUserXpProfile(id)).toMatchObject({
      guildXp: 400,
      spendableXp: 400,
      explorerRank: 'RANGER',
      rankProgress: { currentXp: 2100, nextRank: 'SAGE', nextRankXp: 5000 },
    });
  });

  it('opening the XP profile stores a rank that lags, so holds and early access read the rank it shows, and says nothing', async () => {
    const id = await member({ guildXp: 300, lifetimeXpEarned: 5100, explorerRank: 'SCOUT' });
    const shown = await getUserXpProfile(id);
    expect(shown).toMatchObject({ explorerRank: 'SAGE', rankProgress: { currentXp: 5100, nextRank: 'GRANDMASTER', nextRankXp: 12000 } });
    expect(await stored(id)).toEqual({ guildXp: 300, lifetimeXpEarned: 5100, explorerRank: 'SAGE' });
    expect(await rankUps(id)).toEqual([]);
    expect(await getUserXpProfile(id)).toEqual(shown);
  });

  it('an account flagged for fraud is not raised by opening the page or by spending, and is shown the rank it has', async () => {
    const id = await member({ guildXp: 2500, lifetimeXpEarned: 2500, explorerRank: 'INITIATE', fraudSuspect: true });
    expect(await getUserXpProfile(id)).toMatchObject({ explorerRank: 'INITIATE', rankProgress: { nextRank: 'SCOUT', nextRankXp: 500 } });
    await spendXp(id, 10, 'TEST_SINK');
    expect((await stored(id)).explorerRank).toBe('INITIATE');
  });

  it('a Grandmaster has no next rank', async () => {
    const id = await member({ guildXp: 10, lifetimeXpEarned: 12500, explorerRank: 'GRANDMASTER' });
    expect(await getUserXpProfile(id)).toMatchObject({ explorerRank: 'GRANDMASTER', rankProgress: { currentXp: 12500, nextRank: null, nextRankXp: null } });
  });

  it('progress never points below the held rank', () => {
    expect(getRankProgress(100, 'SAGE')).toMatchObject({ currentRank: 'SAGE', nextRank: 'GRANDMASTER', progressPct: 0 });
    expect(getRankProgress(100, 'GRANDMASTER')).toMatchObject({ nextRank: null, progressPct: 100 });
    expect(getRankProgress(1250)).toMatchObject({ currentRank: 'SCOUT', nextRank: 'RANGER', progressPct: 50 });
    expect(getRankProgressInfo(100, 'RANGER')).toMatchObject({ currentRank: 'RANGER', nextRank: 'SAGE', xpToNextRank: 4900, percentToNextRank: 0 });
  });

  it('rankUtils ranks at the published thresholds', () => {
    for (const [rank, xp] of Object.entries(RANK_THRESHOLDS)) {
      expect(calculateRankFromXp(xp)).toBe(rank);
      if (xp > 0) expect(calculateRankFromXp(xp - 1)).not.toBe(rank);
    }
  });
});
