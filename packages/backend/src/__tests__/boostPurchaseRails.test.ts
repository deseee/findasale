/**
 * purchaseBoost (services/boostService.ts):
 *   - card: repeating a request whose payment is already recorded returns that boost and refunds nothing; a boost that
 *     really could not be saved is still refunded
 *   - XP: only spendable XP pays for a boost, through the same conditional spend as every other XP purchase
 * Prisma, Square and the XP service are mocks.
 */
jest.mock('../lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    boostPurchase: { create: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
    user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    sale: { findUnique: jest.fn(), findFirst: jest.fn() },
    item: { findUnique: jest.fn(), findFirst: jest.fn() },
    organizer: { findUnique: jest.fn(), findFirst: jest.fn() },
  },
}));
const mockCreate = jest.fn();
const mockRefund = jest.fn();
jest.mock('../utils/square', () => ({
  getSquarePlatformClient: () => ({ payments: { create: (...a: unknown[]) => mockCreate(...a) }, refunds: { refundPayment: (...a: unknown[]) => mockRefund(...a) } }),
  getPlatformSquareLocationId: () => 'loc_platform',
}));
jest.mock('../services/squarePaymentService', () => ({
  buildSquareIdempotencyKey: (parts: string[]) => parts.join('-').slice(0, 45),
  toSquareMoney: (cents: number) => ({ amount: BigInt(cents), currency: 'USD' }),
}));
jest.mock('square', () => ({ SquareError: class SquareError extends Error {} }));
jest.mock('../services/xpService', () => ({
  ...jest.requireActual('../services/xpService'),
  awardXp: jest.fn(),
  getSpendableXp: jest.fn(),
  spendXp: jest.fn(),
}));

import { prisma } from '../lib/prisma';
import { getSpendableXp, spendXp } from '../services/xpService';
import { purchaseBoost } from '../services/boostService';

const db: any = prisma;
const spendable = getSpendableXp as unknown as jest.Mock;
const spend = spendXp as unknown as jest.Mock;
const RECORDED = { id: 'boost_1', boostType: 'HAUL_VISIBILITY', status: 'ACTIVE', expiresAt: new Date(), activatedAt: new Date() };
const params = (over: Record<string, unknown> = {}): any => ({ boostType: 'HAUL_VISIBILITY', paymentMethod: 'SQUARE', sourceId: 'cnon_1', ...over });
const duplicate = { code: 'P2002', meta: { modelName: 'BoostPurchase', target: ['squarePaymentId'] } };

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockResolvedValue({ payment: { id: 'sqp_1', status: 'COMPLETED' } });
  mockRefund.mockResolvedValue({ refund: { id: 'rf_1' } });
  db.boostPurchase.create.mockResolvedValue(RECORDED);
  db.boostPurchase.findFirst.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue({ id: 'u1', guildXp: 40 });
  db.$transaction.mockImplementation(async (cb: any) => cb(db));
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});

describe('purchaseBoost by card', () => {
  it('records the boost a payment bought', async () => {
    await expect(purchaseBoost('u1', params())).resolves.toEqual({ boostPurchase: RECORDED });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it('returns the recorded boost when the same request comes again, and never refunds it', async () => {
    db.boostPurchase.create.mockRejectedValue(duplicate);
    db.boostPurchase.findUnique.mockResolvedValue({ ...RECORDED, userId: 'u1' });
    await expect(purchaseBoost('u1', params())).resolves.toEqual({ boostPurchase: RECORDED });
    expect(db.boostPurchase.findUnique.mock.calls[0][0].where).toEqual({ squarePaymentId: 'sqp_1' });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it("does not hand over, or refund, another member's boost", async () => {
    db.boostPurchase.create.mockRejectedValue(duplicate);
    db.boostPurchase.findUnique.mockResolvedValue({ ...RECORDED, userId: 'someone_else' });
    await expect(purchaseBoost('u1', params())).rejects.toThrow('SQUARE_PAYMENT_FAILED');
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it('refunds a payment whose boost really could not be saved', async () => {
    db.boostPurchase.create.mockRejectedValue(new Error('connection lost'));
    await expect(purchaseBoost('u1', params())).rejects.toThrow('SQUARE_PAYMENT_FAILED');
    expect(mockRefund).toHaveBeenCalledTimes(1);
    expect(mockRefund.mock.calls[0][0].paymentId).toBe('sqp_1');
  });
});

describe('purchaseBoost with XP', () => {
  const xp = () => purchaseBoost('u1', params({ paymentMethod: 'XP', sourceId: undefined }));

  it('spends XP and creates the boost in one transaction', async () => {
    spendable.mockResolvedValue(10_000);
    spend.mockResolvedValue(true);
    const out: any = await xp();
    expect(out.boostPurchase).toEqual(RECORDED);
    expect(spend).toHaveBeenCalledWith('u1', expect.any(Number), 'BOOST_HAUL_VISIBILITY', expect.anything(), db);
  });

  it('refuses when the XP is still on hold', async () => {
    spendable.mockResolvedValue(0);
    await expect(xp()).rejects.toThrow('INSUFFICIENT_XP');
    expect(spend).not.toHaveBeenCalled();
    expect(db.boostPurchase.create).not.toHaveBeenCalled();
  });

  it('creates nothing when the balance no longer covers it at the moment of spending', async () => {
    spendable.mockResolvedValue(10_000);
    spend.mockResolvedValue(false);
    await expect(xp()).rejects.toThrow('INSUFFICIENT_XP');
    expect(db.boostPurchase.create).not.toHaveBeenCalled();
  });
});
