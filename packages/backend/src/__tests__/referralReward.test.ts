/**
 * The 500 XP for a friend's first purchase (services/referralRewardService.ts): paid once, and only for a real purchase that
 * the fraud review and the account age allow, once it is 14 days old, whoever asks for it: the claim endpoint, the daily job
 * or an admin's approval. The same for an organizer who referred an organizer. Also what a refund and a dispute take back. The real services run on helpers/memoryPrisma.
 */
import { memoryPrisma, type Row } from './helpers/memoryPrisma';

const mockMemory = memoryPrisma({
  unique: { pointsTransaction: [['idempotencyKey']] },
  relations: {
    referralReward: { referredUser: (row) => mockWithPurchases(row.referredUserId) },
    organizerReferral: { referrer: (row) => mockWithPurchases(row.referrerId), referee: (row) => mockWithPurchases(row.refereeId) },
    referralFraudSignal: { referralReward: (row) => mockMemory.table('referralReward').find((r) => r.id === row.referralRewardId) ?? null },
  },
});
function mockWithPurchases(id: string): Row | null {
  const user = mockMemory.table('user').find((u) => u.id === id);
  return user ? { ...user, purchases: mockMemory.table('purchase').filter((p) => p.userId === id) } : null;
}
jest.mock('../lib/prisma', () => ({ prisma: mockMemory.db }));
const mockTell = jest.fn(async (..._args: any[]) => ({}));
jest.mock('../lib/notificationService', () => ({ createNotification: (...args: any[]) => mockTell(...args) }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_opts: unknown, fn: unknown) => fn }));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => ({})) }));
jest.mock('../services/loyaltyService', () => ({ awardReferralStampForReferee: jest.fn(async () => undefined) }));

import { claimReward, reviewFraudSignal } from '../controllers/referralController';
import { processDeferredReferralRewards } from '../jobs/referralRewardAgeGateJob';
import { awardReferralStampForReferee } from '../services/loyaltyService';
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
/** A purchase of three weeks ago, unless told otherwise: old enough to pay. */
const buy = (id: string, over: Row = {}) =>
  table('purchase').push({
    id, userId: 'friend', amount: 20, status: 'PAID', isTestTransaction: false, squarePaymentId: `sq_${id}`, stripePaymentIntentId: null,
    createdAt: new Date('2026-10-20T10:00:00Z'), sale: { organizerId: 'org_x' }, ...over,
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
  mockTell.mockClear();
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
    ['before payments named a purchase, for the only friend there was', { purchaseId: null, saleId: 's1', description: 'First purchase referral bonus' }],
    ['by an admin, which named nothing', { purchaseId: null, description: 'First purchase referral bonus (approved by admin)' }],
    ['by the old daily job, which named no purchase', { purchaseId: null, description: 'First purchase referral bonus (deferred from 2026-10-01T00:00:00.000Z)' }],
  ])('a bonus paid before, %s, is not paid again', async (_name, row) => {
    buy('p1');
    table('pointsTransaction').push({ userId: 'referrer', type: 'REFERRAL_FIRST_PURCHASE', points: 500, createdAt: new Date('2026-10-20'), ...row });
    expect((await claim()).code).toBe(400);
    expect(xp()).toBe(0);
  });
});

describe('an old payment that names no purchase', () => {
  const oldPayment = (over: Row = {}) =>
    table('pointsTransaction').push({ userId: 'referrer', type: 'REFERRAL_FIRST_PURCHASE', points: 500, purchaseId: null, saleId: 's1', description: 'First purchase referral bonus', createdAt: new Date('2026-10-21'), ...over });
  beforeEach(() => {
    addUser('other', new Date('2026-10-01'));
    addReward('r2', 'other');
  });

  it('belongs to the friend who had bought at that sale, and the other friend\'s bonus is still paid', async () => {
    buy('p1', { saleId: 's1' });
    buy('p2', { userId: 'other', saleId: 's2' });
    oldPayment();
    expect((await payReferralPurchaseReward('r1')).state).toBe('ALREADY_PAID');
    expect(await payReferralPurchaseReward('r2')).toEqual({ state: 'PAID', xpAwarded: 500 });
    expect(xp()).toBe(500);
  });

  it.each([
    ['both had bought there', { saleId: 's1' }, {}],
    ['neither had', { saleId: 's2' }, { saleId: 's9' }],
    ['it names no sale', { saleId: 's1' }, { saleId: null }],
  ])('counts for both when nobody can tell: %s', async (_name, purchase, payment) => {
    buy('p1', purchase);
    buy('p2', { userId: 'other', ...purchase });
    oldPayment(payment);
    for (const id of ['r1', 'r2']) expect((await payReferralPurchaseReward(id)).state).toBe('ALREADY_PAID');
    expect(xp()).toBe(0);
  });

  it('two of three had bought there: it counts for those two, and the third friend\'s bonus is paid', async () => {
    addUser('third', new Date('2026-10-01'));
    addReward('r3', 'third');
    buy('p1', { saleId: 's1' });
    buy('p2', { userId: 'other', saleId: 's1' });
    buy('p3', { userId: 'third', saleId: 's2' });
    oldPayment();
    for (const id of ['r1', 'r2']) expect((await payReferralPurchaseReward(id)).state).toBe('ALREADY_PAID');
    expect((await payReferralPurchaseReward('r3')).state).toBe('PAID');
  });

  it('says nothing about a friend who came later', async () => {
    buy('p1', { saleId: 's2' });
    oldPayment({ createdAt: new Date('2026-09-01') });
    expect((await payReferralPurchaseReward('r1')).state).toBe('PAID');
  });
});

describe('the 14 days a purchase has to stand', () => {
  const today = { createdAt: new Date('2026-11-10T10:00:00Z') };

  it('the purchase only schedules it; the daily job pays once it is 14 days old, once', async () => {
    buy('p1', today);
    expect(await payReferralPurchaseReward('r1')).toEqual({ state: 'SETTLING', xpAwarded: 0 });
    expect(reward()).toMatchObject({ deferredUntil: new Date('2026-11-24T10:00:00Z'), redeemedAt: null });
    const out = await claim();
    expect(out).toMatchObject({ code: 409, body: { state: 'SETTLING' } });
    expect(out.body.message).toMatch(/14 days old and was not refunded/);
    jest.setSystemTime(new Date('2026-11-24T02:20:00Z'));
    await processDeferredReferralRewards();
    expect(xp()).toBe(0);
    jest.setSystemTime(new Date('2026-11-25T02:20:00Z'));
    await Promise.all([processDeferredReferralRewards(), processDeferredReferralRewards(), claim()]);
    await processDeferredReferralRewards();
    expect(xp()).toBe(500);
    expect(reward()).toMatchObject({ redeemedAt: expect.any(Date), deferredUntil: null });
  });

  it('is paid too when the server stopped before anything was scheduled', async () => {
    buy('p1');
    await processDeferredReferralRewards();
    expect(xp()).toBe(500);
  });

  it('a reward that waited for the account age before this rule still pays, and one paid long ago is only marked', async () => {
    buy('p1');
    Object.assign(reward(), { deferredUntil: new Date('2026-11-09'), deferredReason: 'ACCOUNT_AGE_GATE' });
    addUser('old', new Date('2026-01-01'));
    addReward('r2', 'old');
    buy('p9', { userId: 'old' });
    table('pointsTransaction').push({ userId: 'referrer', type: 'REFERRAL_FIRST_PURCHASE', points: 500, purchaseId: 'p9', createdAt: new Date('2026-10-20') });
    await processDeferredReferralRewards();
    expect(xp()).toBe(500);
    expect(table('referralReward').map((r) => !!r.redeemedAt)).toEqual([true, true]);
  });

  it.each([
    ['refunded', { status: 'REFUNDED' }],
    ['disputed', { status: 'DISPUTED' }],
    ['refunded but for a few cents', { refundedAmount: 19.5 }],
  ])('a purchase %s in between never pays', async (_what, after) => {
    buy('p1', today);
    await payReferralPurchaseReward('r1');
    Object.assign(table('purchase')[0], after);
    jest.setSystemTime(new Date('2026-12-01T02:20:00Z'));
    await processDeferredReferralRewards();
    expect(xp()).toBe(0);
    expect(reward().redeemedAt).toBeNull();
  });
});

describe('an organizer who referred an organizer', () => {
  const paidFor = () => table('pointsTransaction').filter((p) => p.type === 'ORGANIZER_REFERRAL_PURCHASE' && p.points > 0).map((p) => p.purchaseId);
  beforeEach(() => {
    table('organizerReferral').push({ id: 'or1', referrerId: 'referrer', refereeId: 'friend', status: 'PENDING' });
    reward().fraudReviewStatus = 'REJECTED'; // leaves the other bonus out of the sums
  });

  it('is paid once the purchase is 14 days old, and once only', async () => {
    buy('p1', { createdAt: new Date('2026-11-10T10:00:00Z') });
    await processDeferredReferralRewards();
    expect(xp()).toBe(0);
    jest.setSystemTime(new Date('2026-11-25T02:20:00Z'));
    await Promise.all([processDeferredReferralRewards(), processDeferredReferralRewards()]);
    expect(paidFor()).toEqual(['p1']);
    expect(table('organizerReferral')[0].status).toBe('CREDITED');
    expect(xp()).toBe(500);
  });

  it('a refund after that takes it back, and a later purchase earns it again, once', async () => {
    buy('p1');
    await processDeferredReferralRewards();
    table('purchase')[0].status = 'REFUNDED';
    await takeBackRefundedPurchaseXp('p1');
    expect([xp(), table('organizerReferral')[0].status]).toEqual([0, 'PENDING']);
    await processDeferredReferralRewards();
    expect(xp()).toBe(0);
    buy('p2');
    await processDeferredReferralRewards();
    await processDeferredReferralRewards();
    expect(paidFor()).toEqual(['p1', 'p2']);
    expect(xp()).toBe(500);
  });
});

describe('the review and the account age', () => {
  // What the velocity check looks for
  const tenFriendsInAWeek = () => { for (let i = 0; i < 10; i++) addReward(`other${i}`, `other${i}`, { createdAt: new Date('2026-11-09') }); };

  it('many friends in a week hold nothing back by themselves, and nobody is told anything', async () => {
    tenFriendsInAWeek();
    buy('p1');
    expect(await payReferralPurchaseReward('r1')).toEqual({ state: 'PAID', xpAwarded: 500 });
    expect(table('referralFraudSignal')).toEqual([]);
    expect(mockTell).not.toHaveBeenCalled();
  });

  it('one shared device is a second sign; ten requests at once hold the reward and tell about it once', async () => {
    tenFriendsInAWeek();
    addUser('other0', new Date('2026-11-09'), { deviceFingerprint: 'one phone' });
    table('user').find((u) => u.id === 'friend')!.deviceFingerprint = 'one phone';
    table('referral').push({ referrerId: 'referrer', referredUserId: 'other0' });
    buy('p1');
    await Promise.all([...Array(10)].map(() => payReferralPurchaseReward('r1')));
    expect(xp()).toBe(0);
    expect(table('referralFraudSignal')).toHaveLength(1);
    expect(mockTell).toHaveBeenCalledTimes(1); // no admin in this test: the member alone
  });

  it('a reward held for many sign-ups alone, before that rule, is let go by the daily job and paid', async () => {
    buy('p1');
    Object.assign(reward(), { fraudReviewStatus: 'PENDING_REVIEW', deviceFraudScore: 0, ipFraudScore: 50 });
    addReward('r2', 'someone', { fraudReviewStatus: 'PENDING_REVIEW', deviceFraudScore: 80, ipFraudScore: 50 });
    table('referralFraudSignal').push({ id: 's1', referralRewardId: 'r1', reviewOutcome: 'PENDING' }, { id: 's2', referralRewardId: 'r2', reviewOutcome: 'PENDING' });
    await processDeferredReferralRewards();
    expect(xp()).toBe(500);
    expect(table('referralFraudSignal').map((s) => s.reviewOutcome)).toEqual(['APPROVED', 'PENDING']);
    expect(awardReferralStampForReferee).toHaveBeenCalledWith('friend');
  });

  it('one of those that was claimed while it was held, which paid nothing, is paid now, once', async () => {
    buy('p1');
    const held = { fraudReviewStatus: 'PENDING_REVIEW', deviceFraudScore: 0, ipFraudScore: 50, redeemedAt: new Date('2026-10-25') };
    Object.assign(reward(), held);
    addUser('paid', new Date('2026-10-01'));
    addReward('r2', 'paid', held);
    buy('p2', { userId: 'paid' });
    table('pointsTransaction').push({ userId: 'referrer', type: 'REFERRAL_FIRST_PURCHASE', points: 500, purchaseId: 'p2', createdAt: new Date('2026-10-25') });
    addReward('r3', 'nobody', held); // has bought nothing yet, so it is not redeemed either
    addUser('nobody', new Date('2026-10-01'));
    await processDeferredReferralRewards();
    await processDeferredReferralRewards();
    expect(xp()).toBe(500);
    expect(table('referralReward').map((r) => !!r.redeemedAt)).toEqual([true, true, false]);
  });

  it('a purchase that puts the referral up for review pays nothing until an admin approves, then once', async () => {
    tenFriendsInAWeek();
    for (const user of table('user')) user.stripeCardFingerprint = 'one card'; // the second sign
    addUser('boss', new Date('2026-01-01'), { roles: ['USER', 'ADMIN'] });
    buy('p1');
    expect(await payReferralPurchaseReward('r1')).toEqual({ state: 'IN_REVIEW', xpAwarded: 0 });
    expect(reward().fraudReviewStatus).toBe('PENDING_REVIEW');
    expect(await claim()).toMatchObject({ code: 409, body: { state: 'IN_REVIEW' } });
    expect(xp()).toBe(0);
    // Told once: the admin where to look, the member that it is being checked
    expect(mockTell.mock.calls.map(([n]) => [n.userId, n.link])).toEqual([['boss', '/admin/referral-fraud-signals'], ['referrer', '/shopper/referrals']]);
    expect(table('referralFraudSignal')).toMatchObject([{ flags: ['IP_VELOCITY', 'SHARED_PAYMENT_CARD'], reviewOutcome: 'PENDING' }]);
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
  it('refunded while the bonus is being paid, leaves the referrer with nothing', async () => {
    reward().fraudReviewStatus = 'APPROVED';
    buy('p1');
    const ledger = table('pointsTransaction');
    // the refund lands after the purchase was read, as the XP is written
    ledger.push = (...rows: Row[]) => {
      delete (ledger as any).push;
      table('purchase')[0].status = 'REFUNDED';
      return ledger.push(...rows);
    };
    await payReferralPurchaseReward('r1');
    expect(xp()).toBe(0);
    expect(reward().redeemedAt).toBeNull();
  });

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
