/**
 * The callers of capped XP awards.
 *  - Appraisals (100 XP a day, 200 a month) and organizer claims (monthly cap): who is paid, and that a failed award never
 *    takes the work around it down. The caps themselves are tested in saleVisitXp.test.ts and xpFarming.test.ts.
 *  - Every award in the source goes through a monthly cap, or is listed below with the reason why it needs none.
 */
import fs from 'fs';
import path from 'path';

const mockTx: any = {
  name: 'the locked transaction',
  pointsTransaction: { count: jest.fn() },
  shopperOrganizerIntroduction: { findUnique: jest.fn(), update: jest.fn() },
};
const mockPrisma: any = {
  appraisalResponse: { findMany: jest.fn(), create: jest.fn(async ({ data }: any) => ({ id: 'resp', ...data })) },
  appraisalConsensus: { create: jest.fn(async ({ data }: any) => ({ id: 'c1', ...data })) },
  appraisalRequest: {
    findUnique: jest.fn(async () => ({ submittedByUserId: 'asker' })),
    update: jest.fn(async () => ({ submittedByUserId: 'asker', itemTitle: 'Lamp' })),
  },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
/** Whose sales each member runs. */
const mockRuns: Record<string, string[]> = {};
jest.mock('../utils/saleStaffAccess', () => ({ organizerIdsRunBy: async (userId: string) => new Set(mockRuns[userId] ?? []) }));
const mockAwardXp = jest.fn();
const mockCappedXp = jest.fn();
const mockCap = jest.fn();
jest.mock('../services/xpService', () => ({
  awardXp: (...a: unknown[]) => mockAwardXp(...a),
  awardCappedXp: (...a: unknown[]) => mockCappedXp(...a),
  checkMonthlyXpCap: (...a: unknown[]) => mockCap(...a),
  applyHuntPassMultiplier: jest.fn(async (_userId: string, xp: number) => xp),
  withUserXpLock: async (_userId: string, fn: any) => fn(mockTx),
  XP_AWARDS: { APPRAISAL_SELECTED: 20, SHOPPER_INTRODUCED_ORGANIZER_CLAIMED: 200 },
}));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => undefined) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));

import { calculateConsensus, OwnAppraisalError, submitResponse } from '../services/appraisalService';
import { awardOrganizerClaimedXp } from '../services/referralService';

let quiet: jest.SpyInstance[];
beforeEach(() => {
  jest.clearAllMocks();
  for (const id of Object.keys(mockRuns)) delete mockRuns[id];
  mockCappedXp.mockResolvedValue({ newXp: 1, newRank: 'INITIATE', xpAwarded: 1, rankIncreased: false });
  mockAwardXp.mockResolvedValue({ newXp: 1, newRank: 'INITIATE', xpAwarded: 1, rankIncreased: false });
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => quiet.forEach((spy) => spy.mockRestore()));

describe('appraisal selections', () => {
  const people = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const answers = (ids: string[], low = 100, high = 300) => ids.map((responderId) => ({ responderId, estimatedLow: low, estimatedHigh: high }));
  const answer = { estimatedLow: 100, estimatedHigh: 300, reasoning: 'x'.repeat(60) };

  it('pays each of the five through the capped award, and one that fails stops nobody', async () => {
    mockPrisma.appraisalResponse.findMany.mockResolvedValue(answers(people));
    mockCappedXp.mockResolvedValueOnce(null);
    expect(await calculateConsensus('r1')).toMatchObject({ finalLow: 100, finalHigh: 300 });
    expect(mockCappedXp.mock.calls.map((c) => c.slice(0, 3))).toEqual(people.map((id) => [id, 'APPRAISAL_SELECTED', 20]));
    expect(mockAwardXp).not.toHaveBeenCalled();
  });

  it('answers of the asker and their team count for nothing: not toward the five, the estimate or the XP', async () => {
    mockRuns.asker = ['org_a'];
    mockRuns.mate = ['org_x', 'org_a'];
    mockPrisma.appraisalResponse.findMany.mockResolvedValue([...answers(['asker', 'mate'], 90000, 90000), ...answers(people.slice(0, 4))]);
    expect(await calculateConsensus('r1')).toBeNull();
    expect(mockPrisma.appraisalConsensus.create).not.toHaveBeenCalled();

    mockPrisma.appraisalResponse.findMany.mockResolvedValue([...answers(['asker', 'mate'], 90000, 90000), ...answers(people)]);
    expect(await calculateConsensus('r1')).toMatchObject({ finalLow: 100, finalHigh: 300, responseCount: 5 });
    expect(mockCappedXp.mock.calls.map((c) => c[0])).toEqual(people);
  });

  it('the asker and their team cannot answer; a member of another team can', async () => {
    mockRuns.asker = ['org_a'];
    mockRuns.mate = ['org_a'];
    mockRuns.other = ['org_b'];
    await expect(submitResponse('r1', 'asker', answer)).rejects.toBeInstanceOf(OwnAppraisalError);
    await expect(submitResponse('r1', 'mate', answer)).rejects.toBeInstanceOf(OwnAppraisalError);
    expect(mockPrisma.appraisalResponse.create).not.toHaveBeenCalled();
    await expect(submitResponse('r1', 'other', answer)).resolves.toMatchObject({ responderId: 'other' });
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

/**
 * Every direct awardXp call, by file and ledger type, and what stops it from being farmed. A new award belongs in
 * MONTHLY_XP_CAPS, paid with awardCappedXp. Only something that a member cannot repeat without real activity may be added here.
 */
const WITHOUT_AWARD_CAPPED: Record<string, string> = {
  // Capped by the caller, which holds the lock itself
  'controllers/trailController.ts type': 'clamped to the daily and the monthly TRAIL cap under the lock',
  'services/saleVisitXpService.ts type': 'VISIT_XP_LIMITS: 2 sales a day, 100 XP a month, under the lock',
  'services/referralTrancheService.ts type': 'A, B and D share REFERRAL_ACTIVITY; with a purchase, the payment that stood for 14 days proves it',
  'services/referralService.ts SHOPPER_INTRODUCED_ORGANIZER_CLAIMED': 'ORGANIZER_CLAIMED_MONTHLY, under the lock',
  // A real payment by card
  'services/referralRewardService.ts TYPE': 'one per friend, after a payment that stood for 14 days and a clear review',
  'services/referralRewardService.ts ORGANIZER_REFERRAL_PURCHASE': 'one per referred organizer, after a payment that stood for 14 days',
  'services/squarePurchaseEngagementService.ts PURCHASE_COMPLETED': 'once per real card payment of $1 or more, taken back on a refund or dispute',
  'services/squarePurchaseEngagementService.ts FIRST_PURCHASE_EVER': 'once, on a real card payment, and again only after a full refund took it back',
  'services/squarePurchaseEngagementService.ts ORG_SHOPPER_SIGNUP': "once per shopper, on that shopper's first real payment",
  'services/referralService.ts ORGANIZER_REFERRAL_PRO_UPGRADE': 'one per introduced organizer, who pays for the plan',
  // Once, or bounded by the calendar
  'controllers/saleController.ts FIRST_SALE_CREATED': 'once ever (idempotencyKey)',
  'controllers/saleController.ts SALE_PUBLISHED': 'once ever (idempotencyKey)',
  'services/collectorPassportService.ts COLLECTOR_PASSPORT_COMPLETE': 'once ever (idempotencyKey)',
  'services/challengeService.ts SEASONAL_CHALLENGE_COMPLETE': 'once per challenge (idempotencyKey)',
  'services/treasureHuntService.ts TREASURE_HUNT_DAILY': 'once a day (idempotencyKey), 7 XP at most',
  'controllers/haulPostController.ts HAUL_POST': '4 posts a month, counted under the lock',
  'controllers/haulPostController.ts HAUL_POST_LIKES': 'once per post that earned XP, so 4 a month',
  'jobs/anniversaryXpJob.ts ANNIVERSARY_30DAY': 'once per 30 days (idempotencyKey), and only with activity in them',
  'services/xpService.ts STREAK_7DAY_BONUS': 'once a calendar month',
  // awardCappedXpLocked itself
  'services/xpService.ts ledgerType': 'the capped award',
};

describe('every XP award has a limit', () => {
  const src = path.join(__dirname, '..');
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(full);
      return /\.ts$/.test(entry.name) && !/\.(test|d)\.ts$/.test(entry.name) ? [full] : [];
    });
  const code = files(src).map((file) => ({
    name: path.relative(src, file).split(path.sep).join('/'),
    text: fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1'),
  }));
  /** 'file type' of each call of fn: the type is its second argument, without quotes. */
  const calls = (fn: string): string[] =>
    code.flatMap(({ name, text }) =>
      [...text.matchAll(new RegExp(`(?<!function )\\b${fn}\\(\\s*([^,()]+),\\s*([^,]+?)\\s*,`, 'g'))].map((m) => `${name} ${m[2].replace(/['"]/g, '')}`)
    );

  it('awardXp is called directly only where the list says why that is safe', () => {
    const found = calls('awardXp');
    expect(found.length).toBe(code.reduce((sum, { text }) => sum + (text.match(/(?<!function )\bawardXp\(/g) ?? []).length, 0));
    expect([...new Set(found)].sort()).toEqual(Object.keys(WITHOUT_AWARD_CAPPED).sort());
    expect(found.length).toBe(Object.keys(WITHOUT_AWARD_CAPPED).length); // one call each: a second one needs its own look
  });

  it('every capped award names a cap that exists', () => {
    const { MONTHLY_XP_CAPS } = jest.requireActual('../services/xpService');
    const names = calls('awardCappedXp').map((call) => call.split(' ')[1]).filter((name) => name !== 'type');
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((name) => !(name in MONTHLY_XP_CAPS))).toEqual([]);
  });

  it('XP is added to an account by xpService alone', () => {
    const elsewhere = code.filter(({ name, text }) => name !== 'services/xpService.ts' && /(guildXp|lifetimeXpEarned):\s*\{\s*(increment|set)\b/.test(text));
    expect(elsewhere.map(({ name }) => name)).toEqual([]);
  });
});
