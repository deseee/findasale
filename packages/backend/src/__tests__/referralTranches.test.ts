/**
 * The referral tranches (services/referralTrancheService.ts): what proves a friend is real, the monthly limit on the parts
 * that no purchase proves, and that each part is paid once. The real services run on helpers/memoryPrisma.
 */
import { memoryPrisma, type Row } from './helpers/memoryPrisma';

const mockMemory = memoryPrisma({
  unique: { pointsTransaction: [['idempotencyKey']], referralTranche: [['referrerId', 'referredUserId']] },
  relations: {
    referralTranche: {
      referrer: (row) => mockMemory.table('user').find((u) => u.id === row.referrerId) ?? null,
      referredUser: (row) => ({ id: row.referredUserId, purchases: mockMemory.table('purchase').filter((p) => p.userId === row.referredUserId) }),
    },
  },
  defaults: {
    referralTranche: () => ({
      loginsOnDistinctDays: 0, distinctSalesVisited: [], ownReferralSucceeded: false, trailCompletedAt: null, secondPurchaseId: null,
      trancheAReleasedAt: null, trancheBReleasedAt: null, trancheCReleasedAt: null, trancheDReleasedAt: null,
    }),
  },
});
jest.mock('../lib/prisma', () => ({ prisma: mockMemory.db }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => ({})) }));

import { referralTrancheService as tranches, LOGIN_DAY } from '../services/referralTrancheService';
import { awardSaleVisitXp } from '../services/saleVisitXpService';
import { MONTHLY_XP_CAPS, takeBackRefundedPurchaseXp } from '../services/xpService';

const { table } = mockMemory;
const at = (iso: string) => jest.setSystemTime(new Date(iso));
const addUser = (id: string, over: Row = {}) =>
  table('user').push({
    id, explorerRank: 'INITIATE', guildXp: 0, lifetimeXpEarned: 0, huntPassActive: false, huntPassExpiry: null,
    fraudSuspect: false, suspendedAt: null, deletedAt: null, ...over,
  });
const refer = async (friend: string, referrer = 'referrer') => {
  if (!table('user').some((u) => u.id === friend)) addUser(friend);
  await tranches.createTrancheRecord(referrer, friend);
};
const trancheOf = (friend: string) => table('referralTranche').find((t) => t.referredUserId === friend)!;
const paid = (userId = 'referrer') => table('pointsTransaction').filter((p) => p.userId === userId && p.points > 0);
const xp = (userId = 'referrer') => paid(userId).reduce((sum, p) => sum + p.points, 0);
const visit = async (userId: string, saleId: string) => {
  await awardSaleVisitXp({ userId, sale: { id: saleId, organizerId: `org_${saleId}` }, type: 'VISIT', baseXp: 5, description: 'view', once: 'ever' });
  await tranches.recordSaleVisit(userId);
};
const buy = async (userId: string, id: string, over: Row = {}) => {
  table('purchase').push({
    id, userId, amount: 20, status: 'PAID', isTestTransaction: false, squarePaymentId: `sq_${id}`, stripePaymentIntentId: null,
    createdAt: new Date(), sale: { organizerId: 'org_x' }, ...over,
  });
  await tranches.recordPurchase(userId, id);
};
const refund = async (id: string) => {
  table('purchase').find((p) => p.id === id)!.status = 'REFUNDED';
  await takeBackRefundedPurchaseXp(id);
};
const byPurchase = () => paid().filter((p) => p.purchaseId).map((p) => [p.type.slice(-1), p.purchaseId, p.points]);

let quiet: jest.SpyInstance[];
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
  at('2026-11-02T10:00:00Z');
  mockMemory.reset();
  addUser('referrer');
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => {
  expect(quiet[0]).not.toHaveBeenCalled();
  jest.useRealTimers();
  quiet.forEach((spy) => spy.mockRestore());
});

describe('tranche A: logging in on three different days', () => {
  it('counts a day once, however many logins there are and at whatever moment', async () => {
    await refer('friend');
    for (let i = 0; i < 5; i++) await tranches.recordLogin('friend');
    await Promise.all([1, 2, 3, 4].map(() => tranches.recordLogin('friend')));
    expect(trancheOf('friend').loginsOnDistinctDays).toBe(1);
    expect(xp()).toBe(0);
    at('2026-11-02T23:59:00Z');
    await tranches.recordLogin('friend');
    at('2026-11-03T00:01:00Z');
    await tranches.recordLogin('friend');
    expect(trancheOf('friend').loginsOnDistinctDays).toBe(2);
    expect(xp()).toBe(0);
    at('2026-11-09T10:00:00Z');
    await Promise.all([1, 2, 3].map(() => tranches.recordLogin('friend')));
    expect(xp()).toBe(100);
    await tranches.recordLogin('friend');
    expect(xp()).toBe(100);
  });

  it('a sale visited earlier that day does not hide the login, and the day marks are worth nothing', async () => {
    await refer('friend');
    await visit('friend', 'a');
    await tranches.recordLogin('friend');
    expect(trancheOf('friend').loginsOnDistinctDays).toBe(1);
    expect(table('pointsTransaction').filter((p) => p.type === LOGIN_DAY)).toMatchObject([{ userId: 'friend', points: 0 }]);
  });
});

describe('tranche B: visits that earned XP at three sales', () => {
  it('three page views in a row are not three visits; it takes a second day', async () => {
    await refer('friend');
    for (const sale of ['a', 'b', 'c', 'd']) await visit('friend', sale);
    expect(trancheOf('friend').distinctSalesVisited).toEqual(['a', 'b']);
    expect(xp()).toBe(0);
    at('2026-11-03T10:00:00Z');
    await visit('friend', 'a'); // the same sale again proves nothing new
    expect(xp()).toBe(0);
    await visit('friend', 'c');
    expect(trancheOf('friend').distinctSalesVisited).toEqual(['a', 'b', 'c']);
    expect(xp()).toBe(150);
  });

  it('a sale the friend runs, a request without a visit and old unproven entries count for nothing', async () => {
    await refer('friend');
    trancheOf('friend').distinctSalesVisited = ['old1', 'old2'];
    table('organizer').push({ id: 'org_own', userId: 'friend' });
    for (const day of ['02', '03']) {
      at(`2026-11-${day}T10:00:00Z`);
      await visit('friend', 'own');
      await tranches.recordSaleVisit('friend');
      await visit('friend', `s${day}`);
    }
    expect(trancheOf('friend').distinctSalesVisited).toEqual(['s02', 's03']);
    expect(xp()).toBe(0);
  });
});

describe('what no purchase proves shares one monthly limit', () => {
  const threeDays = async (friend: string) => {
    for (const day of ['02', '03', '04']) {
      at(`2026-11-${day}T10:00:00Z`);
      await tranches.recordLogin(friend);
    }
  };

  it('pays three friends this month; the others are paid later, whole, and none is lost', async () => {
    const friends = ['f1', 'f2', 'f3', 'f4', 'f5'];
    for (const friend of friends) { await refer(friend); await threeDays(friend); }
    expect(xp()).toBe(MONTHLY_XP_CAPS.REFERRAL_ACTIVITY);
    expect(friends.filter((f) => trancheOf(f).trancheAReleasedAt)).toHaveLength(3);
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    at('2026-12-01T02:25:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(2);
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    expect(xp()).toBe(500);
    expect(friends.every((f) => trancheOf(f).trancheAReleasedAt)).toBe(true);
  });

  it('never pays part of a tranche, with a Hunt Pass too', async () => {
    Object.assign(table('user')[0], { huntPassActive: true, huntPassExpiry: new Date('2027-01-01') });
    for (const friend of ['f1', 'f2', 'f3']) { await refer(friend); await threeDays(friend); }
    expect(paid().map((p) => p.points)).toEqual([150, 150]);
  });

  it('a trail and a referral of their own count toward it, and wait the same way', async () => {
    for (const friend of ['f1', 'f2', 'f3', 'f4']) await refer(friend);
    for (const friend of ['f1', 'f2']) await tranches.recordTrailCompletion(friend);
    for (const friend of ['f3', 'f4']) await tranches.recordOwnReferralSuccess(friend);
    expect(xp()).toBe(300);
    expect(trancheOf('f4')).toMatchObject({ ownReferralSucceeded: true, trancheDReleasedAt: null });
    at('2026-12-01T02:25:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(1);
    expect(xp()).toBe(400);
  });

  it('a purchase pays on top of a used up limit, and uses none of it', async () => {
    for (const friend of ['f1', 'f2', 'f3', 'buyer']) await refer(friend);
    for (const friend of ['f1', 'f2']) await tranches.recordTrailCompletion(friend);
    await buy('buyer', 'p1');
    await buy('buyer', 'p2');
    expect(xp()).toBe(200);
    at('2026-11-17T02:25:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(2);
    expect(xp()).toBe(200 + 150 + 100);
    await tranches.recordTrailCompletion('f3');
    expect(xp()).toBe(550);
    expect(byPurchase()).toEqual([['C', 'p1', 150], ['D', 'p2', 100]]);
  });

  it('what waits is paid at the reputation of the day it is paid; what a purchase backs is always paid in full', async () => {
    const friends = ['f1', 'f2', 'f3', 'f4'];
    for (const friend of friends) { await refer(friend); await tranches.recordTrailCompletion(friend); }
    await refer('buyer');
    await buy('buyer', 'p1');
    table('referrerReputationScore').push({ referrerId: 'referrer', totalReferrals: 5, score: 0.5 });
    at('2026-12-01T02:25:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(2);
    expect(paid().slice(3).map((p) => [p.type.slice(-1), p.points])).toEqual([['D', 50], ['C', 150]]);
  });
});

describe('tranches C and D by purchases', () => {
  beforeEach(() => refer('buyer'));

  it('a cart of three items is one purchase', async () => {
    for (const id of ['c1', 'c2', 'c3']) await buy('buyer', id, { squarePaymentId: 'sq_cart' });
    at('2026-11-17T02:25:00Z');
    await tranches.releaseWaitingTranches();
    expect(byPurchase()).toEqual([['C', 'c1', 150]]);
  });

  it('they wait until the purchase is 14 days old, read from the purchases alone, and are paid once', async () => {
    await buy('buyer', 'p1');
    at('2026-11-09T10:00:00Z');
    table('purchase').push({ ...table('purchase')[0], id: 'p2', squarePaymentId: 'sq_p2', createdAt: new Date() }); // the server went down before recordPurchase
    at('2026-11-16T09:59:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    at('2026-11-16T10:00:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(1);
    at('2026-11-23T10:00:00Z');
    expect(await Promise.all([1, 2, 3].map(() => tranches.releaseWaitingTranches()))).toEqual(expect.arrayContaining([1]));
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    expect(byPurchase()).toEqual([['C', 'p1', 150], ['D', 'p2', 100]]);
  });

  it('a purchase refunded before that pays nothing, and the wait costs the referrer no reputation', async () => {
    for (const other of ['o1', 'o2']) await refer(other);
    await buy('buyer', 'p1');
    await buy('buyer', 'p2');
    await tranches.recomputeAllScores();
    expect(table('referrerReputationScore')[0]).toMatchObject({ totalReferrals: 3, fullyEarnedCount: 1 });
    await refund('p1');
    await refund('p2');
    await tranches.recomputeAllScores();
    expect(table('referrerReputationScore')[0]).toMatchObject({ fullyEarnedCount: 0 });
    at('2026-11-20T10:00:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    expect(xp()).toBe(0);
  });

  it('one taken back by a later refund is earned by the next purchase, never by one that already paid for the other', async () => {
    const balance = () => table('user')[0].guildXp;
    await buy('buyer', 'p1');
    await buy('buyer', 'p2');
    at('2026-11-17T10:00:00Z');
    await tranches.releaseWaitingTranches();
    await refund('p1');
    expect(balance()).toBe(100);
    expect(await tranches.releaseWaitingTranches()).toBe(0); // p2 stands for tranche D already
    await buy('buyer', 'p3');
    at('2026-12-02T10:00:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(1);
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    expect(balance()).toBe(250);
    expect(byPurchase()).toEqual([['C', 'p1', 150], ['D', 'p2', 100], ['C', 'p3', 150]]);
  });

  it('a cart that paid for one pays for no other, also when the item named in the ledger was refunded', async () => {
    for (const id of ['c1', 'c2']) await buy('buyer', id, { squarePaymentId: 'sq_cart' });
    at('2026-11-17T10:00:00Z');
    await tranches.releaseWaitingTranches();
    await refund('c1'); // c2 is still paid for, so tranche C stands
    expect(byPurchase()).toEqual([['C', 'c1', 150]]);
    await buy('buyer', 'p2');
    at('2026-12-02T10:00:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(1);
    expect(byPurchase()).toEqual([['C', 'c1', 150], ['D', 'p2', 100]]);
  });

  it('an error with one friend does not hold up the others', async () => {
    await refer('second');
    await buy('buyer', 'p1');
    await buy('second', 'p2');
    Object.defineProperty(table('purchase')[0], 'amount', { get: () => { throw new Error('connection lost'); }, enumerable: true, configurable: true });
    at('2026-11-17T10:00:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(1);
    expect(byPurchase()).toEqual([['C', 'p2', 150]]);
    expect(quiet[0]).toHaveBeenCalledTimes(1);
    quiet[0].mockClear();
    Object.defineProperty(table('purchase')[0], 'amount', { value: 20, enumerable: true, configurable: true });
    expect(await tranches.releaseWaitingTranches()).toBe(1);
  });

  it.each([
    ['a test purchase', { isTestTransaction: true }],
    ['a refunded one', { status: 'REFUNDED' }],
    ['one in a dispute', { status: 'DISPUTED' }],
    ['one of which less than a dollar was not refunded', { refundedAmount: 19.01 }],
    ['cash an organizer typed in', { squarePaymentId: 'cash_1' }],
    ['one with no payment behind it', { squarePaymentId: null }],
    ['less than a dollar', { amount: 0.99 }],
    ['one at a sale the referrer runs', { sale: { organizerId: 'org_referrer' } }],
    ['one at a sale the referrer works on', { sale: { organizerId: 'org_team' } }],
    ['one at a sale the buyer runs', { sale: { organizerId: 'org_buyer' } }],
  ])('%s proves nothing', async (_name, over) => {
    table('organizer').push({ id: 'org_referrer', userId: 'referrer' }, { id: 'org_buyer', userId: 'buyer' });
    table('workspaceMember').push({ userId: 'referrer', acceptedAt: new Date(), graceRemovedAt: null, workspace: { ownerId: 'org_team' } });
    await buy('buyer', 'p1', over);
    at('2026-11-17T10:00:00Z');
    expect(await tranches.releaseWaitingTranches()).toBe(0);
    await buy('buyer', 'p2');
    at('2026-12-02T10:00:00Z');
    await tranches.releaseWaitingTranches();
    expect(byPurchase()).toEqual([['C', 'p2', 150]]); // the first real one
  });
});

describe('paid once', () => {
  it('ten callers at the same moment release a tranche once', async () => {
    await refer('friend');
    const released = await Promise.all([...Array(10)].map(() => tranches.releaseTrancheXp('referrer', 'friend', 'D', 100)));
    expect(released.filter(Boolean)).toHaveLength(1);
    expect(xp()).toBe(100);
    expect(table('user')[0]).toMatchObject({ guildXp: 100, lifetimeXpEarned: 100 });
  });

  it('a payment whose mark cannot be written is undone, and the next try pays it', async () => {
    await refer('friend');
    const mark = trancheOf('friend');
    Object.defineProperty(mark, 'trancheAReleasedAt', { get: () => null, set: () => { throw new Error('connection lost'); }, configurable: true, enumerable: true });
    expect(await tranches.releaseTrancheXp('referrer', 'friend', 'A', 100)).toBe(false);
    expect(xp()).toBe(0);
    expect(table('user')[0].guildXp).toBe(0);
    quiet[0].mockClear();
    Object.defineProperty(mark, 'trancheAReleasedAt', { value: null, writable: true, configurable: true, enumerable: true });
    expect(await tranches.releaseTrancheXp('referrer', 'friend', 'A', 100)).toBe(true);
    expect(xp()).toBe(100);
  });

  it('a tranche paid before the mark was part of the payment is marked, not paid again', async () => {
    await refer('friend');
    table('pointsTransaction').push({ userId: 'referrer', type: 'REFERRAL_TRANCHE_A', points: 100, description: 'referral_tranche_A_referrer_friend', createdAt: new Date() });
    expect(await tranches.releaseTrancheXp('referrer', 'friend', 'A', 100)).toBe(true);
    expect(xp()).toBe(100);
  });

  it('an account flagged for fraud is paid nothing and keeps the tranche for when it is cleared', async () => {
    await refer('friend');
    table('user')[0].fraudSuspect = true;
    await tranches.recordTrailCompletion('friend');
    expect(xp()).toBe(0);
    expect(trancheOf('friend').trancheDReleasedAt).toBeNull();
    table('user')[0].fraudSuspect = false;
    expect(await tranches.releaseWaitingTranches()).toBe(1);
    expect(xp()).toBe(100);
  });
});
