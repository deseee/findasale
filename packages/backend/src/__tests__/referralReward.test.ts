/**
 * The 500 XP for a friend's first purchase (services/referralRewardService.ts): paid once, and only for a real purchase that
 * the fraud review and the account age allow, whoever asks for it: the purchase, the claim endpoint, the daily job or an
 * admin's approval. Also what a refund and a dispute take back. The real services run on helpers/memoryPrisma.
 */
import { memoryPrisma, type Row } from './helpers/memoryPrisma';

const mockMemory = memoryPrisma({
  unique: { pointsTransaction: [['idempotencyKey']] },
  relations: {
    referralReward: { referredUser: (row) => mockMemory.table('user').find((u) => u.id === row.referredUserId) ?? null },
    referralFraudSignal: { referralReward: (row) => mockMemory.table('referralReward').find((r) => r.id === row.referralRewardId) ?? null },
  },
});
jest.mock('../lib/prisma', () => ({ prisma: mockMemory.db }));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => ({})) }));
jest.mock('../services/loyaltyService', () => ({ awardReferralStampForReferee: jest.fn(async () => undefined) }));

import { claimReward, reviewFraudSignal } from '../controllers/referralController';
import { processDeferredReferralRewards } from '../jobs/referralRewardAgeGateJob';
import { payReferralPurchaseReward } from '../services/referralRewardService';
import { clawBackChargebackXp, restoreChargebackXp, takeBackRefundedPurchaseXp } from '../services/xpService';

const { table } = mockMemory;
const addUser = (id: string, createdAt: Date, over: Row = {}) =>
  table('user').push({
    id, explorerRank: 'INITIATE', guildXp: 0, lifetimeXpEarned: 0, huntPassActive: false, huntPassExpiry: null,
    fraudSuspect: false, suspendedAt: null, deletedAt: null, deviceFingerprint: null, createdAt, ...over,
  });
const addReward = (id: string, referredUserId: string, over: Row = {}) =>
  table('referralReward').push({
    id, referrerId: 'referrer', referredUserId, fraudReviewStatus: 'CLEAR', awardedAt: new Date('2026-10-01T00:00:00Z'), redeemedAt: null,
    deferredUntil: null, deferredReason: null, createdAt: new Date('2026-10-01T00:00:00Z'), ...over,
  });
const buy = (id: string, over: Row = {}) =>
  table('purchase').push({
    id, userId: 'friend', amount: 20, status: 'PAID', isTestTransaction: false, squarePaymentId: `sq_${id}`, stripePaymentIntentId: null,
    createdAt: new Date(), sale: { organizerId: 'org_x' }, ...over,
  });
const reward = () => table('referralReward')[0];
const xp = (userId = 'referrer') => table('user').find((u) => u.id === userId)!.guildXp;
const call = async (handler: any, req: Row) => {
  const res: any = { statusCode: 200 };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  await handler(req, res);
  return { code: res.statusCode, body: res.body };
};
const claim = (userId = 'referrer') => call(claimReward, { user: { id: userId }, params: { rewardId: 'r1' } });
const review = (outcome: string) => call(reviewFraudSignal, { user: { id: 'admin' }, params: { signalId: 's1' }, body: { outcome } });

let quiet: jest.SpyInstance[];
beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-11-10T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
  mockMemory.reset();
  addUser('referrer', new Date('2026-01-01'));
  addUser('friend', new Date('2026-10-01'));
  addReward('r1', 'friend');
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => {
  jest.useRealTimers();
  quiet.forEach((spy) => spy.mockRestore());
});

describe('claiming a reward', () => {
  it('pays nothing before the friend bought something, and leaves the reward to claim later', async () => {
    const out = await claim();
    expect(out).toMatchObject({ code: 409, body: { state: 'NO_PURCHASE' } });
    expect(out.body.message).toMatch(/first purchase/);
    expect(xp()).toBe(0);
    expect(reward().redeemedAt).toBeNull();
    buy('p1');
    expect(await claim()).toMatchObject({ code: 200, body: { xpAwarded: 500 } });
    expect(xp()).toBe(500);
  });

  it.each([
    ['a test purchase', { isTestTransaction: true }],
    ['a refunded purchase', { status: 'REFUNDED' }],
    ['cash an organizer typed in', { squarePaymentId: 'cash_1' }],
    ['less than a dollar', { amount: 0.5 }],
  ])('%s does not count', async (_name, over) => {
    buy('p1', over);
    expect(await claim()).toMatchObject({ code: 409, body: { state: 'NO_PURCHASE' } });
    expect(xp()).toBe(0);
  });

  it('a purchase at a sale the referrer runs does not count', async () => {
    table('organizer').push({ id: 'org_mine', userId: 'referrer' });
    buy('p1', { sale: { organizerId: 'org_mine' } });
    expect(await claim()).toMatchObject({ code: 409, body: { state: 'NO_PURCHASE' } });
  });

  it('is only for the member whose reward it is', async () => {
    buy('p1');
    expect((await claim('friend')).code).toBe(403);
    expect(xp('friend')).toBe(0);
  });

  it('five claims, the purchase and the daily job at the same moment pay 500 XP once', async () => {
    buy('p1');
    Object.assign(reward(), { deferredUntil: new Date('2026-11-09'), deferredReason: 'ACCOUNT_AGE_GATE' });
    await Promise.all([claim(), claim(), claim(), claim(), claim(), payReferralPurchaseReward('r1'), processDeferredReferralRewards()]);
    expect(xp()).toBe(500);
    expect(await claim()).toMatchObject({ code: 400, body: { message: 'Reward already redeemed' } });
    expect(reward()).toMatchObject({ redeemedAt: expect.any(Date), deferredUntil: null });
  });

  it.each([
    ['by the purchase', { purchaseId: 'p1', description: 'First purchase referral bonus' }],
    ['by the old daily job, which named no purchase', { purchaseId: null, description: 'First purchase referral bonus (deferred from 2026-10-01T00:00:00.000Z)' }],
  ])('a bonus paid before, %s, is not paid again', async (_name, row) => {
    buy('p1');
    table('pointsTransaction').push({ userId: 'referrer', type: 'REFERRAL_FIRST_PURCHASE', points: 500, createdAt: new Date('2026-10-20'), ...row });
    expect((await claim()).code).toBe(400);
    expect(xp()).toBe(0);
  });
});

describe('the review and the account age', () => {
  it('a purchase that puts the referral up for review pays nothing until an admin approves, then once', async () => {
    // Ten friends in a week is what the velocity check looks for
    for (let i = 0; i < 10; i++) addReward(`other${i}`, `other${i}`, { createdAt: new Date('2026-11-09') });
    buy('p1');
    expect(await payReferralPurchaseReward('r1')).toEqual({ state: 'IN_REVIEW', xpAwarded: 0 });
    expect(reward().fraudReviewStatus).toBe('PENDING_REVIEW');
    expect(await claim()).toMatchObject({ code: 409, body: { state: 'IN_REVIEW' } });
    expect(xp()).toBe(0);
    table('referralFraudSignal')[0].id = 's1';
    expect((await review('APPROVED')).code).toBe(200);
    expect(xp()).toBe(500);
    await review('APPROVED');
    expect(xp()).toBe(500);
  });

  it('a rejected referral is never paid', async () => {
    buy('p1');
    reward().fraudReviewStatus = 'REJECTED';
    expect((await claim()).code).toBe(409);
    await processDeferredReferralRewards();
    expect(xp()).toBe(0);
  });

  it('a friend with a new account: the daily job pays once the account is a week old', async () => {
    table('user')[1].createdAt = new Date('2026-11-08T10:00:00Z');
    buy('p1');
    expect((await payReferralPurchaseReward('r1')).state).toBe('TOO_NEW');
    expect(reward()).toMatchObject({ deferredReason: 'ACCOUNT_AGE_GATE', deferredUntil: new Date('2026-11-15T10:00:00Z') });
    await processDeferredReferralRewards();
    expect(xp()).toBe(0);
    jest.setSystemTime(new Date('2026-11-15T10:00:01Z'));
    await processDeferredReferralRewards();
    await processDeferredReferralRewards();
    expect(xp()).toBe(500);
  });
});

describe('a payment that does not stand', () => {
  const pay = async () => { buy('p1'); await payReferralPurchaseReward('r1'); };

  it('a full refund takes the bonus back, and the friend\'s next real purchase earns it again, once', async () => {
    await pay();
    await takeBackRefundedPurchaseXp('p1');
    expect(xp()).toBe(500); // still paid: nothing was refunded
    table('purchase')[0].status = 'REFUNDED';
    await takeBackRefundedPurchaseXp('p1');
    await takeBackRefundedPurchaseXp('p1');
    expect(table('user')[0]).toMatchObject({ guildXp: 0, lifetimeXpEarned: 0 });
    expect((await claim()).code).toBe(409);
    buy('p2');
    await payReferralPurchaseReward('r1');
    await payReferralPurchaseReward('r1');
    expect(xp()).toBe(500);
  });

  it('a cart keeps its XP while one of its items is still paid for', async () => {
    buy('p2', { squarePaymentId: 'sq_p1' });
    await pay();
    table('purchase').find((p) => p.id === 'p1')!.status = 'REFUNDED';
    await takeBackRefundedPurchaseXp('p1');
    expect(xp()).toBe(500);
    table('purchase').find((p) => p.id === 'p2')!.status = 'REFUNDED';
    await takeBackRefundedPurchaseXp('p2');
    expect(xp()).toBe(0);
  });

  it('a dispute takes it back and a won dispute returns it; another purchase meanwhile does not pay it twice', async () => {
    await pay();
    table('purchase')[0].status = 'DISPUTED';
    expect(await clawBackChargebackXp('p1', 'referrer')).toBe(500);
    buy('p2');
    expect((await payReferralPurchaseReward('r1')).state).toBe('ALREADY_PAID');
    table('purchase')[0].status = 'PAID';
    expect(await restoreChargebackXp('p1', 'referrer', 'd1')).toBe(500);
    expect(xp()).toBe(500);
  });
});
