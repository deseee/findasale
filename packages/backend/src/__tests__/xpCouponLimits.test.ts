/**
 * Coupons made with XP (services/xpCouponService.ts) and referral reward claims (services/referralService.ts):
 * parallel requests can't pass the monthly limit or claim a reward twice.
 *
 * The stand-in database runs transactions side by side. `SELECT ... FOR UPDATE` on the member's row waits for the
 * transaction that holds it, as Postgres does, so the test fails if the count ever moves in front of the lock.
 */
const mockState = { coupons: [] as any[], xp: 0, redeemedAt: null as Date | null };
let mockLock: Promise<void> = Promise.resolve();
const mockTick = () => new Promise<void>((resolve) => setImmediate(resolve));

const mockDb: any = {
  $transaction: async (cb: any) => {
    let release: () => void = () => {};
    const tx = {
      ...mockDb,
      $queryRaw: async (sql: TemplateStringsArray) => {
        if (!sql.join('?').includes('FOR UPDATE')) throw new Error('expected a row lock');
        const before = mockLock;
        mockLock = new Promise<void>((resolve) => { release = resolve; });
        await before;
        return [{ id: 'u1' }];
      },
    };
    try {
      return await cb(tx);
    } finally {
      release();
    }
  },
  coupon: {
    count: async ({ where }: any) => {
      await mockTick();
      return mockState.coupons.filter((c) => c.userId === where.userId && (!where.xpTier || c.xpTier === where.xpTier)).length;
    },
    findUnique: async () => null,
    create: async ({ data }: any) => {
      await mockTick();
      const row = { id: `c${mockState.coupons.length + 1}`, ...data };
      mockState.coupons.push(row);
      return row;
    },
  },
  referralReward: {
    updateMany: async ({ where }: any) => {
      if (where.redeemedAt !== null || mockState.redeemedAt) return { count: 0 };
      mockState.redeemedAt = new Date();
      return { count: 1 };
    },
  },
};
jest.mock('../lib/prisma', () => ({ prisma: mockDb }));
jest.mock('../services/xpService', () => ({
  XP_SINKS: { COUPON_GENERATE: 50 },
  getSpendableXp: jest.fn(async () => mockState.xp),
  spendXp: jest.fn(async (_id: string, amount: number) => {
    if (mockState.xp < amount) return false;
    mockState.xp -= amount;
    return true;
  }),
}));

import { issueOrganizerXpCoupon, issueShopperXpCoupon, ORGANIZER_COUPON_MONTHLY_LIMIT, XpCouponError } from '../services/xpCouponService';
import { claimReward } from '../services/referralService';

const settle = async (calls: Array<Promise<unknown>>) => {
  const out = await Promise.allSettled(calls);
  return { made: out.filter((r) => r.status === 'fulfilled').length, refused: out.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason) };
};

beforeEach(() => {
  mockState.coupons = [];
  mockState.xp = 10_000;
  mockState.redeemedAt = null;
  mockLock = Promise.resolve();
});

describe('XP coupons', () => {
  it('makes one coupon and takes its price', async () => {
    const { coupon, generatedThisMonth } = await issueOrganizerXpCoupon('u1');
    expect(coupon).toEqual(expect.objectContaining({ userId: 'u1', discountValue: 1, xpSpent: 50 }));
    expect(generatedThisMonth).toBe(1);
    expect(mockState.xp).toBe(9_950);
  });

  it('stops at the monthly limit when requests arrive together, and charges only for what was made', async () => {
    const { made, refused } = await settle(Array.from({ length: 12 }, () => issueOrganizerXpCoupon('u1')));
    expect(made).toBe(ORGANIZER_COUPON_MONTHLY_LIMIT);
    expect(refused).toHaveLength(12 - ORGANIZER_COUPON_MONTHLY_LIMIT);
    for (const err of refused) {
      expect(err).toBeInstanceOf(XpCouponError);
      expect(err.status).toBe(429);
    }
    expect(mockState.coupons).toHaveLength(ORGANIZER_COUPON_MONTHLY_LIMIT);
    expect(mockState.xp).toBe(10_000 - 50 * ORGANIZER_COUPON_MONTHLY_LIMIT);
  });

  it('holds a shopper tier to its own monthly limit the same way', async () => {
    const config = { tier: 'TIER_1', xpCost: 100, discount: 1, minPurchase: 10, monthlyLimit: 2, huntPassStatus: 'inactive' as const };
    const { made } = await settle(Array.from({ length: 6 }, () => issueShopperXpCoupon('u1', config)));
    expect(made).toBe(2);
    await expect(issueShopperXpCoupon('u1', { ...config, tier: 'TIER_2' })).resolves.toBeTruthy();
  });

  it('refuses without enough spendable XP and makes nothing', async () => {
    mockState.xp = 49;
    await expect(issueOrganizerXpCoupon('u1')).rejects.toMatchObject({ kind: 'INSUFFICIENT_XP', status: 400 });
    expect(mockState.coupons).toHaveLength(0);
    expect(mockState.xp).toBe(49);
  });
});

describe('referral reward claim', () => {
  it('succeeds for exactly one of several requests', async () => {
    const results = await Promise.all([claimReward('rw_1'), claimReward('rw_1'), claimReward('rw_1')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await claimReward('rw_1')).toBe(false);
  });
});
