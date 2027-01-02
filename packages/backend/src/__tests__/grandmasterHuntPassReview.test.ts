/**
 * Follow-up rules for the Hunt Pass that Grandmaster rank includes:
 *  - one rank rule (lib/explorerRank): the higher of the stored rank and the rank the XP ever earned reaches;
 *  - no included pass, and no place in the Collector's League, for flagged, suspended or deleted accounts;
 *  - a paying Grandmaster is told once, ever, and nothing about their subscription changes;
 *  - a sign-up charge Square never answered is only ever looked up for them, never sent again.
 * Prisma is a small in-memory database and Square a fake client: any attempt to create a payment is counted.
 */
const mockDb: any = {};
const mockCreatePayment = jest.fn();
const mockListPayments = jest.fn();
const mockSaveCustomer = jest.fn();
const mockSaveCard = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockDb }));
jest.mock('../index', () => ({ prisma: mockDb }));
jest.mock('square', () => ({ SquareError: class SquareError extends Error {} }));
jest.mock('../utils/square', () => ({
  getSquarePlatformClient: () => ({
    payments: { create: (...a: any[]) => mockCreatePayment(...a), list: (...a: any[]) => mockListPayments(...a) },
    customers: { create: (...a: any[]) => mockSaveCustomer(...a) },
    cards: { create: (...a: any[]) => mockSaveCard(...a) },
    refunds: { refundPayment: jest.fn() },
  }),
  getPlatformSquareLocationId: () => 'LOC',
}));
jest.mock('../services/squarePaymentService', () => ({
  toSquareMoney: (cents: number) => ({ amount: BigInt(cents), currency: 'USD' }),
  buildSquareIdempotencyKey: (parts: string[]) => parts.join('_'),
}));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue({}) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue({}) }));
jest.mock('../middleware/auth', () => ({ authenticate: (_q: any, _s: any, n: any) => n() }));
jest.mock('../middleware/rateLimiter', () => ({ paymentLimiter: (_q: any, _s: any, n: any) => n() }));
jest.mock('../services/streakService', () => ({ recordVisit: jest.fn(), getStreak: jest.fn() }));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../lib/syncTier', () => ({ notifyAutoMarkdownsPaused: jest.fn() }));
jest.mock('../services/subscriptionCreditService', () => ({ reserveRenewalCredit: jest.fn(), voidRenewalCredit: jest.fn() }));
jest.mock('../lib/dropUserSockets', () => ({ dropUserSockets: jest.fn() }));

import fs from 'fs';
import path from 'path';
import { effectiveRank, higherRank, RANK_SELECT, rankAtLeastWhere, rankForXp, withHeldRank } from '../lib/explorerRank';
import { hasHuntPass, hasPaidHuntPass, hasRankHuntPass, huntPassHolderWhere, HUNT_PASS_INCLUDED_NOTICE, PAID_PASS_STILL_RENEWS } from '../lib/huntPass';
import { awardXp, getLeaderboard, refundSpentXp, spendXp } from '../services/xpService';
import { refundBoost } from '../services/boostService';
import { settleIncludedMembersSignups, settleUnansweredSignup, SIGNUP_PAID_TEXT, SIGNUP_UNKNOWN_TEXT } from '../services/huntPassSignupSettlement';
import { findStoredCardPayment } from '../services/squareBillingService';
import { notifyPayingGrandmasters, runHuntPassBilling } from '../jobs/squareBillingChargeJob';
import { deleteNotification, getNotifications } from '../controllers/notificationInboxController';
import { getCollectorLeague } from '../controllers/loyaltyController';
import { getShopperLeaderboard } from '../controllers/leaderboardController';

const streaks: any = require('../routes/streaks').default;

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);

// ---------------------------------------------------------------------------------------------------------------------
// In-memory tables
// ---------------------------------------------------------------------------------------------------------------------
type Row = Record<string, any>;
let users: Row[];
let charges: Row[];
let notices: Row[];
let ledger: Row[];
let boosts: Row[];
let quiet: jest.SpyInstance[];

const at = (v: any) => (v instanceof Date ? v.getTime() : v);
function fits(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Row[]).some((w) => fits(row, w));
    if (key === 'NOT') return !fits(row, want as Row);
    const have = row[key] ?? null;
    if (want === null || typeof want !== 'object' || want instanceof Date) return at(have) === at(want);
    return Object.entries(want as Row).every(([op, v]) => {
      switch (op) {
        case 'in': return (v as any[]).includes(have);
        case 'not': return at(have) !== at(v);
        case 'gt': return at(have) > at(v);
        case 'gte': return at(have) >= at(v);
        case 'lte': return have !== null && at(have) <= at(v);
        case 'startsWith': return String(have ?? '').startsWith(v as string);
        case 'contains': return String(have ?? '').includes(v as string);
        default: throw new Error(`fake database: unsupported filter ${op}`);
      }
    });
  });
}
function change(row: Row, data: Row) {
  for (const [key, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && 'increment' in v) row[key] = (row[key] ?? 0) + v.increment;
    else if (v && typeof v === 'object' && 'decrement' in v) row[key] = (row[key] ?? 0) - v.decrement;
    else row[key] = v;
  }
  return { ...row };
}
const table = (rows: () => Row[]) => ({
  findUnique: jest.fn(async ({ where }: any) => { const hit = rows().find((r) => r.id === where.id); return hit ? { ...hit } : null; }),
  findFirst: jest.fn(async ({ where }: any) => rows().find((r) => fits(r, where)) ?? null),
  findMany: jest.fn(async ({ where }: any = {}) => rows().filter((r) => fits(r, where)).map((r) => ({ ...r }))),
  count: jest.fn(async ({ where }: any = {}) => rows().filter((r) => fits(r, where)).length),
  create: jest.fn(async ({ data }: any) => { rows().push({ ...data }); return data; }),
  createMany: jest.fn(async ({ data }: any) => {
    const fresh = data.filter((d: Row) => !rows().some((r) => r.id === d.id));
    rows().push(...fresh.map((d: Row) => ({ createdAt: new Date(), ...d })));
    return { count: fresh.length };
  }),
  update: jest.fn(async ({ where, data }: any) => change(rows().find((r) => r.id === where.id)!, data)),
  updateMany: jest.fn(async ({ where, data }: any) => {
    const hits = rows().filter((r) => fits(r, where));
    hits.forEach((r) => change(r, data));
    return { count: hits.length };
  }),
  delete: jest.fn(async ({ where }: any) => { rows().splice(rows().findIndex((r) => r.id === where.id), 1); }),
});

const member = (id: string, over: Row = {}): Row => ({
  id, name: 'Gina Grand', explorerRank: 'INITIATE', guildXp: 0, lifetimeXpEarned: 0, huntPassActive: false, huntPassExpiry: null,
  huntPassBillingProcessor: null, huntPassSquareCardId: null, huntPassCancelAtPeriodEnd: false, fraudSuspect: false,
  suspendedAt: null, deletedAt: null, notificationPrefs: {}, ...over,
});
const GM = { explorerRank: 'GRANDMASTER', guildXp: 100 };
const PAYING = { huntPassActive: true, huntPassExpiry: ahead(10 * DAY), huntPassBillingProcessor: 'square', huntPassSquareCardId: 'card' };

beforeEach(() => {
  jest.clearAllMocks();
  users = [];
  charges = [];
  notices = [];
  ledger = [];
  boosts = [];
  Object.assign(mockDb, {
    user: table(() => users),
    organizerBillingCharge: table(() => charges),
    notification: table(() => notices),
    pointsTransaction: table(() => ledger),
    boostPurchase: table(() => boosts),
    $executeRaw: jest.fn(),
    $transaction: jest.fn(async (fn: any) => fn(mockDb)),
  });
  process.env.SQUARE_PLATFORM_LOCATION_ID = 'LOC';
  mockSaveCustomer.mockResolvedValue({ customer: { id: 'cust' } });
  mockSaveCard.mockResolvedValue({ card: { id: 'card' } });
  quiet = (['error', 'warn', 'log'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => quiet.forEach((spy) => spy.mockRestore()));

const makeRes = () => {
  const res: any = { code: 200, status(c: number) { this.code = c; return this; }, json(b: any) { this.body = b; return this; } };
  return res;
};

// ---------------------------------------------------------------------------------------------------------------------
describe('one rank rule', () => {
  it.each([
    [0, 'INITIATE'], [499, 'INITIATE'], [500, 'SCOUT'], [1999, 'SCOUT'], [2000, 'RANGER'], [5000, 'SAGE'], [11999, 'SAGE'], [12000, 'GRANDMASTER'],
  ])('%s XP reaches %s', (xp, rank) => {
    expect(rankForXp(xp as number)).toBe(rank);
  });

  it('is the higher of the stored rank and the rank of the XP ever earned', () => {
    expect(effectiveRank({ explorerRank: 'GRANDMASTER', guildXp: 3 })).toBe('GRANDMASTER'); // spent it since
    expect(effectiveRank({ explorerRank: 'SAGE', guildXp: 12000 })).toBe('GRANDMASTER'); // the stored rank lags
    expect(effectiveRank({ explorerRank: 'SCOUT', guildXp: 40, lifetimeXpEarned: 5000 })).toBe('SAGE'); // spent XP still counts
    expect(effectiveRank({ explorerRank: 'SCOUT', guildXp: 5000, lifetimeXpEarned: 0 })).toBe('SAGE'); // XP from before the lifetime total
    expect(effectiveRank({ explorerRank: 'SCOUT', guildXp: 12000, lifetimeXpEarned: 12000, fraudSuspect: true })).toBe('SCOUT'); // keeps what it has
    expect(effectiveRank({ explorerRank: 'SCOUT' })).toBe('SCOUT');
    expect(effectiveRank(null)).toBe('INITIATE');
    expect(higherRank('nonsense', 'SCOUT')).toBe('SCOUT');
    expect(higherRank(null, undefined)).toBe('INITIATE');
  });

  it('withHeldRank shows the rank and drops what it was worked out from', () => {
    expect(withHeldRank({ id: 'u', name: 'Gina', explorerRank: 'SAGE', guildXp: 500, lifetimeXpEarned: 12500, fraudSuspect: false })).toEqual({ id: 'u', name: 'Gina', explorerRank: 'GRANDMASTER' });
  });

  it('the where-fragment selects the same members as the rule', () => {
    const rows = [member('a', { explorerRank: 'SAGE' }), member('b', { guildXp: 5000 }), member('c', { explorerRank: 'RANGER', guildXp: 4999, lifetimeXpEarned: 4999 }), member('d', { guildXp: 10, lifetimeXpEarned: 5000 })];
    expect(rows.filter((r) => fits(r, rankAtLeastWhere('SAGE'))).map((r) => r.id)).toEqual(['a', 'b', 'd']);
    expect(rows.filter((r) => rankForXp(5000) === effectiveRank(r)).map((r) => r.id)).toEqual(['a', 'b', 'd']);
  });

  it('a lagging stored rank already holds the pass', () => {
    expect(hasRankHuntPass({ explorerRank: 'SAGE', guildXp: 12000 })).toBe(true);
    expect(hasRankHuntPass({ explorerRank: 'SAGE', guildXp: 11999 })).toBe(false);
  });

  it('earning and spending raise the stored rank to the same level, and spending never lowers it', async () => {
    users.push(member('earner', { explorerRank: 'SAGE', guildXp: 11995 }), member('spender', { explorerRank: 'SAGE', guildXp: 12000 }));
    await awardXp('earner', 'RSVP', 5);
    expect(await spendXp('spender', 5000, 'TEST')).toBe(true);
    expect(users.map((u) => [u.id, u.explorerRank, u.guildXp])).toEqual([['earner', 'GRANDMASTER', 12000], ['spender', 'GRANDMASTER', 7000]]);
    await spendXp('spender', 6999, 'TEST');
    expect(users[1]).toMatchObject({ explorerRank: 'GRANDMASTER', guildXp: 1 });
  });
});

describe('accounts that are not in good standing', () => {
  const cases: Array<[string, Row]> = [
    ['flagged for fraud', { fraudSuspect: true }],
    ['suspended', { suspendedAt: ago(DAY) }],
    ['deleted', { deletedAt: ago(DAY) }],
  ];

  it.each(cases)('%s: no included pass, a paid one still counts', (_n, flag) => {
    expect(hasRankHuntPass({ ...GM, ...flag })).toBe(false);
    expect(hasHuntPass({ ...GM, ...flag })).toBe(false);
    expect(hasPaidHuntPass({ ...GM, ...flag, ...PAYING })).toBe(true);
    expect(fits(member('x', { ...GM, ...flag }), huntPassHolderWhere())).toBe(false);
  });

  it("the Collector's League leaves them out, paid or not, and shows a lagging Grandmaster", async () => {
    users.push(member('ok', { explorerRank: 'SAGE', guildXp: 12100 }), member('payer', PAYING), member('plain'));
    cases.forEach(([name, flag]) => users.push(member(name, { ...GM, ...flag }), member(`${name} paying`, { ...PAYING, ...flag })));
    const res = makeRes();
    await getCollectorLeague({ user: { id: 'ok' }, query: {} } as any, res);
    const { where } = mockDb.user.findMany.mock.calls[0][0];
    expect(users.filter((u) => fits(u, where)).map((u) => u.id)).toEqual(['ok', 'payer']);
    expect(res.body).toHaveLength(2);
    expect(JSON.stringify(res.body)).not.toMatch(/fraudSuspect|suspendedAt|deletedAt/);
  });
});

describe('public boards', () => {
  it('shopper, XP and streak boards leave flagged, suspended and deleted accounts off', async () => {
    const standing = [member('ok', GM), member('flagged', { ...GM, fraudSuspect: true }), member('suspended', { ...GM, suspendedAt: ago(DAY) }), member('deleted', { ...GM, deletedAt: ago(DAY) })];
    const listed = (where: Row) => standing.filter((u) => fits(u, where)).map((u) => u.id);

    await getShopperLeaderboard({ query: {} } as any, makeRes());
    const { role, ...shoppers } = mockDb.user.findMany.mock.calls[0][0].where;
    expect(role).toBe('USER');
    expect(listed(shoppers)).toEqual(['ok']);

    await getLeaderboard();
    expect(listed(mockDb.user.findMany.mock.calls[1][0].where)).toEqual(['ok']);

    mockDb.visitStreak = { findMany: jest.fn().mockResolvedValue([]) };
    await streaks.stack.find((l: any) => l.route?.path === '/leaderboard').route.stack.slice(-1)[0].handle({ query: {} }, makeRes());
    expect(listed(mockDb.visitStreak.findMany.mock.calls[0][0].where.user)).toEqual(['ok']);
  });
});

describe('the XP leaderboard', () => {
  it('shows the rank they hold, also when only the XP ever earned says so, and none of the columns behind it', async () => {
    users.push(
      member('spent', { explorerRank: 'SAGE', guildXp: 300, lifetimeXpEarned: 12500 }),
      member('sage', { explorerRank: 'SAGE', guildXp: 200, lifetimeXpEarned: 5100 })
    );
    const { entries } = await getLeaderboard();
    expect(entries.map((e: Row) => e.explorerRank)).toEqual(['GRANDMASTER', 'SAGE']);
    expect(Object.keys(entries[0]).sort()).toEqual(['explorerRank', 'guildXp', 'rank', 'userName']);
    // The fake database returns whole rows, so what was asked for is checked too
    expect(mockDb.user.findMany.mock.calls.at(-1)![0].select).toMatchObject(RANK_SELECT);
  });

  it('nobody reads the stored rank alone: every select has all the columns behind a rank', () => {
    const src = path.join(__dirname, '..');
    const files = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(full);
        return entry.name.endsWith('.ts') ? [full] : [];
      });
    const alone = files(src).filter((file) => /\bexplorerRank: true\b/.test(fs.readFileSync(file, 'utf8'))).map((file) => path.basename(file));
    expect(alone).toEqual(['explorerRank.ts']); // RANK_SELECT itself
  });
});

describe('refunded boosts', () => {
  it('give back the spendable balance only: no lifetime XP, no rank, no 1.5x', async () => {
    users.push(member('u', { ...PAYING, explorerRank: 'SAGE', guildXp: 11990, lifetimeXpEarned: 13000 }));
    boosts.push({ id: 'b', userId: 'u', status: 'ACTIVE', paymentMethod: 'XP', xpCost: 50, boostType: 'RARITY_BOOST' });
    await refundBoost('b', 'test');
    expect(users[0]).toMatchObject({ guildXp: 12040, lifetimeXpEarned: 13000, explorerRank: 'SAGE' });
    expect(ledger).toEqual([expect.objectContaining({ type: 'BOOST_REFUND', points: 50 })]);
    expect(boosts[0].status).toBe('REFUNDED');
  });

  it('are paid once when two refunds run at the same moment', async () => {
    users.push(member('u', { guildXp: 0 }));
    boosts.push({ id: 'b', userId: 'u', status: 'ACTIVE', paymentMethod: 'XP', xpCost: 50, boostType: 'RARITY_BOOST' });
    const results = await Promise.allSettled([refundBoost('b', 'one'), refundBoost('b', 'two')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(users[0].guildXp).toBe(50);
  });

  it('refundSpentXp writes through the transaction it is given', async () => {
    const tx: any = { user: { update: jest.fn() }, pointsTransaction: { create: jest.fn() } };
    await refundSpentXp('u', 10, 'BOOST_REFUND', 'x', tx);
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'u' }, data: { guildXp: { increment: 10 } } });
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('telling a paying Grandmaster once', () => {
  const told = () => notices.filter((n) => n.type === HUNT_PASS_INCLUDED_NOTICE).map((n) => n.userId);

  it('tells exactly the ones who still renew, in the app, and changes nothing about their pass', async () => {
    users.push(
      member('pays', { ...GM, ...PAYING }),
      member('lagging', { ...PAYING, explorerRank: 'SAGE', guildXp: 12001 }),
      member('retrying', { ...GM, ...PAYING, huntPassExpiry: ago(2 * DAY), huntPassDunningFailCount: 1 }), // payment retry window
      member('ending', { ...GM, ...PAYING, huntPassCancelAtPeriodEnd: true }),
      member('trial', { ...GM, huntPassActive: true, huntPassExpiry: ahead(DAY) }),
      member('free', GM),
      member('sage', { ...PAYING, explorerRank: 'SAGE' }),
      member('flagged', { ...GM, ...PAYING, fraudSuspect: true })
    );
    const before = JSON.stringify(users);
    await notifyPayingGrandmasters();
    expect(told()).toEqual(['pays', 'lagging', 'retrying']);
    expect(notices[0]).toMatchObject({ link: '/shopper/hunt-pass', channel: 'OPERATIONAL' });
    expect(notices[0].body).toContain('renews at $4.99');
    expect(notices[0].body).toMatch(/until you cancel it/);
    expect(JSON.stringify(users)).toBe(before);
    expect(mockCreatePayment).not.toHaveBeenCalled();
  });

  it('never twice: not the next day, not in two runs at once, not after it was deleted', async () => {
    users.push(member('pays', { ...GM, ...PAYING }));
    await Promise.all([notifyPayingGrandmasters(), notifyPayingGrandmasters()]);
    await notifyPayingGrandmasters();
    expect(told()).toEqual(['pays']);

    const res = makeRes();
    await deleteNotification({ user: { id: 'pays' }, params: { id: notices[0].id } } as any, res);
    expect(res.body).toEqual({ message: 'Notification deleted' });
    await notifyPayingGrandmasters();
    expect(notices).toHaveLength(1);
    const inbox = makeRes();
    await getNotifications({ user: { id: 'pays' }, query: {} } as any, inbox);
    expect(inbox.code).toBe(200);
    expect(JSON.stringify(inbox.body)).not.toContain(notices[0].id); // gone from their inbox
  });

  it('skips whoever read it in the rank-up notice, not whoever was not paying then', async () => {
    users.push(member('read', { ...GM, ...PAYING }), member('subscribedLater', { ...GM, ...PAYING }));
    notices.push(
      { id: 'n1', userId: 'read', type: 'RANK_UP', body: `Hunt Pass is now included. ${PAID_PASS_STILL_RENEWS} on May 1.` },
      { id: 'n2', userId: 'subscribedLater', type: 'RANK_UP', body: 'Hunt Pass is now included.' }
    );
    await notifyPayingGrandmasters();
    expect(told()).toEqual(['subscribedLater']);
  });

  it('a deleted notice about a sign-up charge stays as a hidden row, so it is not sent again', async () => {
    notices.push({ id: 'n', userId: 'u', type: 'huntpass_signup_unknown', body: 'We do not know yet', channel: 'OPERATIONAL' });
    const res = makeRes();
    await deleteNotification({ user: { id: 'u' }, params: { id: 'n' } } as any, res);
    expect(res.body).toEqual({ message: 'Notification deleted' });
    expect(notices).toEqual([expect.objectContaining({ id: 'n', channel: 'DISMISSED' })]);
  });

  it('other notifications are really deleted', async () => {
    notices.push({ id: 'n', userId: 'u', type: 'RANK_UP', body: 'You reached SCOUT' });
    await deleteNotification({ user: { id: 'u' }, params: { id: 'n' } } as any, makeRes());
    expect(notices).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('a sign-up charge Square never answered', () => {
  const REQUEST = {
    customerId: 'cust', cardId: 'card', amountCents: 499, idempotencyParts: ['huntpass-signup', 'gm', 'src'],
    note: 'FindA.Sale Hunt Pass subscription -- first charge', referenceId: 'gm',
  };
  const owe = (over: Row = {}) =>
    charges.push({
      id: 'row', organizerId: 'gm', kind: 'HUNT_PASS_SIGNUP', tier: 'HUNT_PASS', status: 'PENDING', amountCents: 499,
      failureReason: `unanswered:${JSON.stringify(REQUEST)}`, createdAt: ago(HOUR), updatedAt: ago(HOUR), ...over,
    });
  const squareHas = (...payments: Row[]) =>
    mockListPayments.mockResolvedValue((async function* () { yield* payments; })());
  const payment = (over: Row = {}): Row => ({
    id: 'pay_1', referenceId: 'gm', customerId: 'cust', note: REQUEST.note, status: 'COMPLETED', amountMoney: { amount: BigInt(499) }, ...over,
  });
  const subscribe = async (userId = 'gm') => {
    const handler = streaks.stack.find((l: any) => l.route?.path === '/subscribe-huntpass').route.stack.slice(-1)[0].handle;
    const res = makeRes();
    await handler({ user: { id: userId }, body: { sourceId: 'src2' }, query: {} }, res);
    return res;
  };
  beforeEach(() => users.push(member('gm', GM)));
  afterEach(() => expect(mockCreatePayment).not.toHaveBeenCalled()); // the one thing that must never happen

  describe('the lookup', () => {
    it('finds the payment by reference, customer and note', async () => {
      squareHas(payment({ id: 'x', referenceId: 'other' }), payment({ id: 'y', customerId: 'c9' }), payment({ id: 'z', note: 'renewal' }), payment());
      expect(await findStoredCardPayment(REQUEST, ago(HOUR))).toEqual({ outcome: 'PAID', paymentId: 'pay_1' });
      expect(Date.parse(mockListPayments.mock.calls[0][0].beginTime)).toBeLessThan(Date.now() - HOUR);
    });

    it.each([
      ['no payment', [], null],
      ['a failed one', [{ status: 'FAILED' }], { outcome: 'NOT_CHARGED' }],
      ['a canceled one', [{ status: 'CANCELED' }], { outcome: 'NOT_CHARGED' }],
      ['a fully refunded one', [{ refundedMoney: { amount: BigInt(499) } }], { outcome: 'NOT_CHARGED' }],
      ['a failed one, then a completed one', [{ status: 'FAILED' }, {}], { outcome: 'PAID', paymentId: 'pay_1' }],
    ])('%s', async (_n, rows: any, outcome) => {
      squareHas(...rows.map((r: Row) => payment(r)));
      expect(await findStoredCardPayment(REQUEST, ago(HOUR))).toEqual(outcome);
    });

    it('does not guess while the payment is still open', async () => {
      squareHas(payment({ status: 'PENDING' }));
      await expect(findStoredCardPayment(REQUEST, ago(HOUR))).rejects.toThrow(/PENDING/);
    });
  });

  it('went through: recorded once, set not to renew, and the member is told how to get it back', async () => {
    owe();
    squareHas(payment());
    const res = await subscribe();
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('HUNT_PASS_INCLUDED');
    expect(res.body.message).toContain(SIGNUP_PAID_TEXT);
    expect(SIGNUP_PAID_TEXT).toContain('support@finda.sale');
    expect(charges[0]).toMatchObject({ status: 'COMPLETED', squarePaymentId: 'pay_1' });
    expect(users[0]).toMatchObject({
      huntPassActive: true, huntPassBillingProcessor: 'square', huntPassSquareCardId: 'card', huntPassCancelAtPeriodEnd: true,
    });
    expect(mockSaveCard).not.toHaveBeenCalled();
    expect((await subscribe()).body.message).not.toContain(SIGNUP_PAID_TEXT); // settled, nothing more to say
  });

  it('went through, but they were billed for a pass since: that pass is left as it is', async () => {
    Object.assign(users[0], PAYING, { huntPassSquareCardId: 'newer' });
    owe();
    squareHas(payment());
    expect(await settleUnansweredSignup('gm')).toBe('paid');
    expect(users[0]).toMatchObject({ huntPassSquareCardId: 'newer', huntPassCancelAtPeriodEnd: false });
  });

  it('did not go through: closed, and nothing is said about it', async () => {
    owe();
    squareHas(payment({ status: 'FAILED' }));
    const res = await subscribe();
    expect(res.body.message).toBe('Hunt Pass is already included free with your Grandmaster rank. There is nothing to buy.');
    expect(charges[0].status).toBe('FAILED');
    expect(users[0].huntPassActive).toBe(false);
  });

  it.each([
    ['Square cannot be reached', () => mockListPayments.mockRejectedValue(new Error('timeout')), {}],
    ['Square cannot be reached, days later', () => mockListPayments.mockRejectedValue(new Error('timeout')), { updatedAt: ago(5 * DAY) }],
    ['Square does not list it yet', () => squareHas(), {}],
    ['the payment is still open', () => squareHas(payment({ status: 'PENDING' })), { updatedAt: ago(5 * DAY) }],
  ])('unknown (%s): the row stays and the member is told plainly', async (_n, square, over: any) => {
    owe(over);
    square();
    const before = JSON.stringify(charges[0]);
    const res = await subscribe();
    expect(res.code).toBe(409);
    expect(res.body.message).toContain(SIGNUP_UNKNOWN_TEXT);
    expect(res.body.message).toContain('support@finda.sale');
    expect(JSON.stringify(charges[0])).toBe(before);
    expect(users[0].huntPassActive).toBe(false);
  });

  it('not listed a day after it was last sent: Square never got it, so it is closed', async () => {
    owe({ createdAt: ago(3 * DAY), updatedAt: ago(25 * HOUR) });
    squareHas();
    expect(await settleUnansweredSignup('gm')).toBe('not_charged');
    expect(charges[0].status).toBe('FAILED');
  });

  it('the settle never throws, and has nothing to do without such a row', async () => {
    expect(await settleUnansweredSignup('gm')).toBe('none');
    expect(mockListPayments).not.toHaveBeenCalled();
    mockDb.organizerBillingCharge.findMany.mockRejectedValueOnce(new Error('down'));
    expect(await settleUnansweredSignup('gm')).toBe('none');
  });

  it('reaching Grandmaster while the card is being saved: refused before the charge, and the claim is given back', async () => {
    users.push(member('climber', { explorerRank: 'SAGE', guildXp: 11999 }));
    mockSaveCard.mockImplementation(async () => { users[1].guildXp = 12000; return { card: { id: 'card' } }; });
    const res = await subscribe('climber');
    expect(res.code).toBe(409);
    expect(users[1].huntPassActive).toBe(false);
  });

  describe('the daily run', () => {
    it('settles included members only, and leaves everyone else to their own retry', async () => {
      users.push(member('scout', { explorerRank: 'SCOUT' }));
      owe();
      owe({ id: 'row2', organizerId: 'scout' });
      squareHas(payment());
      await settleIncludedMembersSignups();
      expect(charges.map((c) => c.status)).toEqual(['COMPLETED', 'PENDING']);
      expect(notices).toEqual([expect.objectContaining({ userId: 'gm', type: 'huntpass_signup_paid', body: expect.stringContaining('will not renew') })]);
    });

    it('says "we do not know" once, and only after a day', async () => {
      owe();
      mockListPayments.mockRejectedValue(new Error('timeout'));
      await settleIncludedMembersSignups();
      expect(notices).toHaveLength(0);
      Object.assign(charges[0], { createdAt: ago(2 * DAY), updatedAt: ago(2 * DAY) });
      await settleIncludedMembersSignups();
      await settleIncludedMembersSignups();
      expect(notices).toHaveLength(1);
      expect(notices[0].body).toContain('support@finda.sale');
      expect(charges[0].status).toBe('PENDING');
    });

    it('one step failing does not stop the others', async () => {
      Object.assign(users[0], PAYING);
      mockDb.organizerBillingCharge.findMany.mockRejectedValue(new Error('down'));
      await expect(runHuntPassBilling()).resolves.toBeUndefined();
      expect(notices.map((n) => n.type)).toEqual([HUNT_PASS_INCLUDED_NOTICE]);
    });

    it('a member who became Grandmaster just before their renewal is told first, and not charged that day', async () => {
      Object.assign(users[0], PAYING, { huntPassExpiry: ago(HOUR), huntPassSquareCustomerId: 'cus' });
      await runHuntPassBilling();
      expect(notices.map((n) => n.type)).toEqual([HUNT_PASS_INCLUDED_NOTICE]);
      expect(mockCreatePayment).not.toHaveBeenCalled();
      expect(charges).toEqual([]);

      // They cancel: the period ends, and no charge ever comes
      users[0].huntPassCancelAtPeriodEnd = true;
      notices[0].createdAt = ago(4 * DAY);
      await runHuntPassBilling();
      expect(users[0]).toMatchObject({ huntPassActive: false });
      expect(mockCreatePayment).not.toHaveBeenCalled();
      expect(notices).toHaveLength(1);
    });
  });
});
