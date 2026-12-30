/**
 * Appraisal selections (5 a day) and organizer claims (monthly cap): the count, the award and the "claimed" mark all
 * happen inside the member's XP lock (xpService.withUserXpLock), and a failed award never takes the work around it down.
 * The lock itself and the other caps are tested in saleVisitXp.test.ts.
 */
const mockTx: any = {
  name: 'the locked transaction',
  pointsTransaction: { count: jest.fn() },
  shopperOrganizerIntroduction: { findUnique: jest.fn(), update: jest.fn() },
};
const mockPrisma: any = {
  appraisalResponse: { findMany: jest.fn() },
  appraisalConsensus: { create: jest.fn(async ({ data }: any) => ({ id: 'c1', ...data })) },
  appraisalRequest: { update: jest.fn(async () => ({ submittedByUserId: 'asker', itemTitle: 'Lamp' })) },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
const mockAwardXp = jest.fn();
const mockCap = jest.fn();
const mockLocked: string[] = [];
jest.mock('../services/xpService', () => ({
  awardXp: (...a: unknown[]) => mockAwardXp(...a),
  checkMonthlyXpCap: (...a: unknown[]) => mockCap(...a),
  applyHuntPassMultiplier: jest.fn(async (_userId: string, xp: number) => xp),
  withUserXpLock: async (userId: string, fn: any) => { mockLocked.push(userId); return fn(mockTx); },
  XP_AWARDS: { APPRAISAL_SELECTED: 20, SHOPPER_INTRODUCED_ORGANIZER_CLAIMED: 200 },
}));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => undefined) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));

import { calculateConsensus } from '../services/appraisalService';
import { awardOrganizerClaimedXp } from '../services/referralService';

let quiet: jest.SpyInstance[];
beforeEach(() => {
  jest.clearAllMocks();
  mockLocked.length = 0;
  mockAwardXp.mockResolvedValue({ newXp: 1, newRank: 'INITIATE', xpAwarded: 1, rankIncreased: false });
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => quiet.forEach((spy) => spy.mockRestore()));

describe('appraisal selections', () => {
  const people = ['p1', 'p2', 'p3', 'p4', 'p5'];
  beforeEach(() => {
    mockPrisma.appraisalResponse.findMany.mockResolvedValue(people.map((responderId) => ({ responderId, estimatedLow: 100, estimatedHigh: 300 })));
  });

  it('counts and pays each responder under their own lock, and skips one who had 5 today', async () => {
    mockTx.pointsTransaction.count.mockImplementation(async ({ where }: any) => (where.userId === 'p3' ? 5 : 4));
    expect(await calculateConsensus('r1')).toMatchObject({ finalLow: 100, finalHigh: 300 });
    expect(mockLocked).toEqual(people);
    expect(mockAwardXp.mock.calls.map((c) => c[0])).toEqual(['p1', 'p2', 'p4', 'p5']);
    for (const call of mockAwardXp.mock.calls) expect(call[4]).toBe(mockTx);
  });

  it('an award that fails stops neither the consensus nor the other responders', async () => {
    mockTx.pointsTransaction.count.mockResolvedValue(0);
    mockAwardXp.mockRejectedValueOnce(new Error('ledger is down'));
    expect(await calculateConsensus('r1')).toMatchObject({ id: 'c1' });
    expect(mockAwardXp).toHaveBeenCalledTimes(5);
  });
});

describe('an organizer a shopper introduced claims their page', () => {
  it('pays what is left of the cap and marks the introduction, all in one transaction', async () => {
    mockTx.shopperOrganizerIntroduction.findUnique.mockResolvedValue({ claimedAt: null });
    mockCap.mockResolvedValue(150);
    expect(await awardOrganizerClaimedXp('s1', 'o1')).toEqual({ success: true, xpAwarded: 150, capRemaining: 0 });
    expect(mockCap).toHaveBeenCalledWith('s1', 'ORGANIZER_CLAIMED_MONTHLY', mockTx);
    expect(mockAwardXp.mock.calls[0][4]).toBe(mockTx);
    expect(mockTx.shopperOrganizerIntroduction.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['already claimed', { claimedAt: new Date() }, 1000, null],
    ['no introduction', null, 1000, null],
    ['the cap is used up', { claimedAt: null }, 0, { success: false, xpAwarded: 0, capRemaining: 0 }],
  ])('pays nothing and marks nothing: %s', async (_label, introduction, left, answer) => {
    mockTx.shopperOrganizerIntroduction.findUnique.mockResolvedValue(introduction);
    mockCap.mockResolvedValue(left);
    expect(await awardOrganizerClaimedXp('s1', 'o1')).toEqual(answer);
    expect(mockAwardXp).not.toHaveBeenCalled();
    expect(mockTx.shopperOrganizerIntroduction.update).not.toHaveBeenCalled();
  });
});
