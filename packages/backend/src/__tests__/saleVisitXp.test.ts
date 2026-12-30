/**
 * Sale visit XP (services/saleVisitXpService.ts): turning up (check-ins, photo station scans) and looking (page views,
 * photo shares, clicks on share links) each pay at 2 sales a day, and together 100 XP a month, never at a sale the member
 * runs, and requests at the same moment cannot overspend it. Also the monthly caps on RSVPs, haul posts and the
 * awards other people trigger, and the haul like bonus.
 * The real services and controllers run against a small in-memory ledger. saleVisitXpDb.test.ts repeats the parallel
 * case on a real Postgres.
 */
const mockDb: any = {};
jest.mock('../lib/prisma', () => ({ prisma: mockDb }));
jest.mock('../index', () => ({ prisma: mockDb }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => undefined) }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue({}) }));
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));
jest.mock('../services/revalidationService', () => ({
  triggerSaleAndCityRevalidation: jest.fn(() => Promise.resolve()),
  triggerSaleTakedownRevalidation: jest.fn(() => Promise.resolve()),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  citySlugFromCityState: jest.fn(() => null),
}));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/qrScanGuardService', () => ({
  checkQrScan: jest.fn(async () => ({ ok: true, located: false })),
  qrScanRejectionBody: jest.fn(),
}));
jest.mock('../services/crewService', () => ({ checkCrewVisitBonus: jest.fn() }));
jest.mock('../services/badgeService', () => ({ checkAndAwardLocalLegend: jest.fn(async () => null) }));
jest.mock('../services/loyaltyService', () => ({
  awardStampDetailed: jest.fn(async () => ({ newStamps: [], newMilestones: [] })),
  awardStamp: jest.fn(async () => undefined),
}));
const mockJoinOpenLine = jest.fn();
jest.mock('../lib/lineQueue', () => ({
  ...jest.requireActual('../lib/lineQueue'),
  joinOpenLine: (...args: unknown[]) => mockJoinOpenLine(...args),
}));
jest.mock('../services/referralTrancheService', () => ({ referralTrancheService: { recordSaleVisit: jest.fn(async () => undefined) } }));

import { awardSaleVisitXp, isOwnSaleForXp, type SaleVisitXpParams } from '../services/saleVisitXpService';
import { awardCappedXp, MONTHLY_XP_CAPS } from '../services/xpService';
import { checkCrewVisitBonus } from '../services/crewService';
import { checkAndAwardLocalLegend } from '../services/badgeService';
import { awardStampDetailed } from '../services/loyaltyService';
import { checkInToSale, recordVisit } from '../controllers/saleController';
import { photoStationScan, awardShareXp } from '../controllers/photoOpController';
import { recordShareClick } from '../controllers/shareLinksController';
import { addReaction, createHaulPost } from '../controllers/haulPostController';
import { toggleSaleRSVP } from '../controllers/rsvpController';
import { markClueFound } from '../controllers/treasureHuntQRController';

const db = mockDb;
const crewBonus = checkCrewVisitBonus as unknown as jest.Mock;

// ---------------------------------------------------------------------------------------------------------------------
// In-memory database: just enough of Prisma, with per-key advisory locks and rollback
// ---------------------------------------------------------------------------------------------------------------------
type Row = Record<string, any>;
let users: Map<string, Row>;
let ledger: Row[];
let sales: Map<string, Row>;
let owners: Map<string, string>; // user id -> organizer id
let team: Array<{ userId: string; organizerId: string }>;
let locks: Map<string, Promise<void>>;
let lockKeys: string[];
let broken: Set<string>; // operations that throw
let quiet: jest.SpyInstance[];

const tick = async () => { for (let i = 0; i < 3; i++) await Promise.resolve(); };
const at = (v: any) => (v instanceof Date ? v.getTime() : v);

function fits(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    const have = row[key];
    if (want === undefined) return true;
    if (want === null || typeof want !== 'object' || want instanceof Date) return at(have ?? null) === at(want);
    return Object.entries(want as Row).every(([op, v]) => {
      switch (op) {
        case 'in': return (v as any[]).includes(have);
        case 'gt': return at(have) > at(v);
        case 'gte': return at(have) >= at(v);
        case 'lt': return at(have) < at(v);
        case 'contains': return String(have ?? '').includes(v as string);
        default: throw new Error(`fake database: unsupported filter ${op}`);
      }
    });
  });
}

function client(undo?: Array<() => void>) {
  const op = (name: string, run: (args: any) => any) =>
    jest.fn(async (args: any) => {
      await tick();
      if (broken.has(name)) throw new Error(`${name} is down`);
      return run(args);
    });
  const change = (row: Row, data: Row) => {
    const before = { ...row };
    undo?.push(() => { Object.keys(row).forEach((k) => delete row[k]); Object.assign(row, before); });
    for (const [key, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in v) row[key] = (row[key] ?? 0) + v.increment;
      else if (v && typeof v === 'object' && 'decrement' in v) row[key] = (row[key] ?? 0) - v.decrement;
      else row[key] = v;
    }
    return { ...row };
  };
  return {
    user: {
      findUnique: op('user.findUnique', ({ where }) => (users.has(where.id) ? { ...users.get(where.id) } : null)),
      update: op('user.update', ({ where, data }) => change(users.get(where.id)!, data)),
      updateMany: op('user.updateMany', ({ where, data }) => {
        const hits = [...users.values()].filter((u) => fits(u, where));
        hits.forEach((u) => change(u, data));
        return { count: hits.length };
      }),
    },
    pointsTransaction: {
      findFirst: op('ledger.findFirst', ({ where }) => ledger.find((r) => fits(r, where)) ?? null),
      findMany: op('ledger.findMany', ({ where }) => ledger.filter((r) => fits(r, where))),
      count: op('ledger.count', ({ where }) => ledger.filter((r) => fits(r, where)).length),
      aggregate: op('ledger.aggregate', ({ where }) => {
        const rows = ledger.filter((r) => fits(r, where));
        return { _sum: { points: rows.length ? rows.reduce((sum, r) => sum + r.points, 0) : null } };
      }),
      create: op('ledger.create', ({ data }) => {
        if (data.idempotencyKey && ledger.some((r) => r.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['idempotencyKey'] } });
        }
        const row = { id: `pt_${ledger.length + 1}`, createdAt: new Date(), ...data };
        ledger.push(row);
        undo?.push(() => { ledger.splice(ledger.indexOf(row), 1); });
        return row;
      }),
    },
  };
}

/** Interactive transactions hold their advisory locks until they end; the array form just waits for its writes. */
async function transaction(work: any) {
  if (Array.isArray(work)) return Promise.all(work);
  if (broken.has('$transaction')) throw new Error('$transaction is down');
  const undo: Array<() => void> = [];
  const release: Array<() => void> = [];
  const tx = {
    ...client(undo),
    $executeRaw: async (_sql: TemplateStringsArray, key: string) => {
      const before = locks.get(key) ?? Promise.resolve();
      locks.set(key, before.then(() => new Promise<void>((done) => release.push(done))));
      await before;
      // the entry above registers its release once `before` settled
      await Promise.resolve();
      lockKeys.push(key);
      return 1;
    },
  };
  try {
    return await work(tx);
  } catch (err) {
    undo.reverse().forEach((step) => step());
    throw err;
  } finally {
    await tick();
    release.forEach((done) => done());
  }
}

const NOW = new Date('2026-11-17T15:00:00Z');
const SHOPPER = 'shopper';
const RUNNER = 'runner'; // owns org_own, which runs sale "own"
const HELPER = 'helper'; // on org_own's workspace team

const addUser = (id: string, over: Row = {}) =>
  users.set(id, {
    id, explorerRank: 'INITIATE', guildXp: 0, lifetimeXpEarned: 0, huntPassActive: false, huntPassExpiry: null,
    fraudSuspect: false, suspendedAt: null, deletedAt: null, ...over,
  });
const PASS = { huntPassActive: true, huntPassExpiry: new Date('2026-12-30T00:00:00Z') };
const earned = (type: string, points: number, saleId: string, createdAt: string | Date = NOW, userId = SHOPPER) =>
  ledger.push({ id: `seed_${ledger.length}`, userId, type, points, saleId, createdAt: new Date(createdAt), description: 'seed' });
const VISIT_TYPES = ['VISIT', 'SALE_CHECKIN', 'PHOTO_STATION_SCAN', 'SHARE'] as const;
const mine = (userId = SHOPPER) => ledger.filter((r) => r.userId === userId && (VISIT_TYPES as readonly string[]).includes(r.type));
const total = (userId = SHOPPER) => mine(userId).reduce((sum, r) => sum + r.points, 0);
const visit = (saleId: string, over: Partial<SaleVisitXpParams> = {}) =>
  awardSaleVisitXp({ userId: SHOPPER, sale: { id: saleId }, type: 'VISIT', baseXp: 5, description: 'test', ...over });

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
  users = new Map();
  ledger = [];
  locks = new Map();
  lockKeys = [];
  broken = new Set();
  addUser(SHOPPER);
  addUser(RUNNER);
  addUser(HELPER);
  owners = new Map([[RUNNER, 'org_own']]);
  team = [{ userId: HELPER, organizerId: 'org_own' }];
  sales = new Map(
    ['a', 'b', 'c', 'd'].map((id): [string, Row] => [id, { id, title: `Sale ${id}`, organizerId: `org_${id}`, status: 'PUBLISHED', deletedAt: null, lat: null, lng: null, startDate: NOW, endDate: NOW, organizer: { id: `org_${id}`, timezone: null, subscriptionTier: 'PRO' } }])
  );
  sales.set('own', { ...sales.get('a')!, id: 'own', title: 'Own sale', organizerId: 'org_own', organizer: { id: 'org_own', timezone: null, subscriptionTier: 'PRO' } });
  Object.keys(db).forEach((k) => delete db[k]);
  Object.assign(db, client(), {
    $transaction: jest.fn(transaction),
    sale: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (broken.has('sale.findUnique')) throw new Error('sale.findUnique is down');
        return sales.get(where.id) ?? null;
      }),
    },
    organizer: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (broken.has('organizer.findUnique')) throw new Error('organizer.findUnique is down');
        return owners.has(where.userId) ? { id: owners.get(where.userId) } : null;
      }),
    },
    workspaceMember: {
      findFirst: jest.fn(async ({ where }: any) =>
        team.some((m) => m.organizerId === where.workspace.ownerId && where.OR.some((c: any) => c.userId === m.userId)) ? { id: 'wm' } : null),
    },
  });
  crewBonus.mockReset().mockResolvedValue(1);
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => {
  jest.useRealTimers();
  quiet.forEach((spy) => spy.mockRestore());
});

const TURNING_UP = ['SALE_CHECKIN', 'PHOTO_STATION_SCAN'] as const;
const LOOKING = ['VISIT', 'SHARE'] as const;

describe('the limits on every kind of visit', () => {
  it.each([
    ['turning up', TURNING_UP, LOOKING, /turning up at 2 sales today/],
    ['looking and sharing', LOOKING, TURNING_UP, /looking at or sharing 2 sales today/],
  ])('%s pays at two sales a day, the third pays nothing, and the other group is not touched', async (_n, group, other, text) => {
    expect(await visit('a', { type: group[0] })).toMatchObject({ xpAwarded: 5, reason: null, newXp: 5 });
    expect(await visit('b', { type: group[1] })).toMatchObject({ xpAwarded: 5, reason: null });
    for (const type of group) {
      const out = await visit('c', { type });
      expect(out).toMatchObject({ xpAwarded: 0, reason: 'DAILY_LIMIT' });
      expect(out.message).toMatch(text);
    }
    expect(total()).toBe(10);
    expect(users.get(SHOPPER)).toMatchObject({ guildXp: 10, lifetimeXpEarned: 10 });
    for (const type of other) expect((await visit('c', { type })).xpAwarded).toBe(5);
  });

  it('two sale pages read in the morning and a click on a share link leave a check-in at a third sale paid', async () => {
    await visit('a');
    await visit('b');
    earned('SHARE', 2, 'd');
    expect((await visit('c', { type: 'SALE_CHECKIN' })).xpAwarded).toBe(5);
  });

  it('the two sales already visited today keep paying for other things done there', async () => {
    await visit('a');
    await visit('b');
    expect((await visit('a', { type: 'SHARE' })).xpAwarded).toBe(5);
    await visit('a', { type: 'SALE_CHECKIN' });
    await visit('b', { type: 'SALE_CHECKIN' });
    expect((await visit('b', { type: 'PHOTO_STATION_SCAN' })).xpAwarded).toBe(5);
  });

  it('yesterday does not count towards today, last month does not count towards this month', async () => {
    earned('VISIT', 5, 'c', '2026-11-16T23:59:59Z');
    earned('SHARE', 5, 'd', '2026-11-16T10:00:00Z');
    earned('VISIT', 95, 'd', '2026-10-31T23:59:59Z');
    expect((await visit('a')).xpAwarded).toBe(5);
    expect((await visit('b')).xpAwarded).toBe(5);
  });

  it('stops at 100 XP a month over all sources together, and pays only what is left', async () => {
    earned('VISIT', 40, 'c', '2026-11-02T10:00:00Z');
    earned('SHARE', 30, 'c', '2026-11-03T10:00:00Z');
    earned('SALE_CHECKIN', 27, 'd', '2026-11-04T10:00:00Z');
    earned('PURCHASE', 500, 'd', '2026-11-04T10:00:00Z'); // other XP is not part of it
    expect(await visit('a')).toMatchObject({ xpAwarded: 3, reason: null });
    const over = await visit('a', { type: 'SHARE' });
    expect(over).toMatchObject({ xpAwarded: 0, reason: 'MONTHLY_LIMIT' });
    expect(over.message).toMatch(/100 XP/);
    expect(total()).toBe(100);
  });

  it('Hunt Pass and the crew bonus come first, then the clamp', async () => {
    addUser(SHOPPER, PASS);
    expect((await visit('a')).xpAwarded).toBe(8); // 5 x 1.5, rounded
    expect((await visit('a', { type: 'SALE_CHECKIN', multiplier: 1.25 })).xpAwarded).toBe(10);
    earned('VISIT', 78, 'a', '2026-11-02T10:00:00Z');
    expect((await visit('b', { multiplier: 1.25 })).xpAwarded).toBe(4);
    expect(total()).toBe(100);
  });

  it('once: ever, or once a day', async () => {
    earned('VISIT', 5, 'a', '2026-11-10T10:00:00Z');
    expect(await visit('a', { once: 'ever' })).toMatchObject({ xpAwarded: 0, reason: 'ALREADY_EARNED' });
    expect((await visit('a', { once: 'day' })).xpAwarded).toBe(5);
    expect(await visit('a', { once: 'day' })).toMatchObject({ xpAwarded: 0, reason: 'ALREADY_EARNED' });
    expect((await visit('a', { once: 'ever', type: 'SHARE' })).xpAwarded).toBe(5); // another type has its own once
  });

  it('a check-in that earns nothing still leaves a zero row; nothing else does', async () => {
    for (const type of ['VISIT', 'SALE_CHECKIN']) {
      earned(type, 5, 'b');
      earned(type, 5, 'c');
    }
    await visit('a', { type: 'SHARE' });
    expect(mine()).toHaveLength(4);
    await visit('a', { type: 'SALE_CHECKIN' });
    expect(mine()[4]).toMatchObject({ type: 'SALE_CHECKIN', points: 0, saleId: 'a' });
    // and that zero row does not use up one of the two sales
    jest.setSystemTime(new Date('2026-11-18T15:00:00Z'));
    earned('SALE_CHECKIN', 0, 'd', new Date());
    expect((await visit('b', { type: 'SALE_CHECKIN' })).xpAwarded).toBe(5);
    expect((await visit('c', { type: 'SALE_CHECKIN' })).xpAwarded).toBe(5);
  });
});

describe('requests at the same moment', () => {
  it.each([['turning up', TURNING_UP], ['looking', LOOKING]])('ten sales at once pay for two (%s)', async (_n, group) => {
    for (let i = 0; i < 10; i++) sales.set(`p${i}`, { ...sales.get('a')!, id: `p${i}` });
    const results = await Promise.all([...Array(10).keys()].map((i) => visit(`p${i}`, { type: group[i % 2] })));
    expect(results.filter((r) => r.xpAwarded > 0)).toHaveLength(2);
    expect(total()).toBe(10);
    expect(new Set(lockKeys)).toEqual(new Set([`user-xp:${SHOPPER}`]));
  });

  it('the last 7 XP of the month are paid once', async () => {
    addUser(SHOPPER, PASS);
    earned('VISIT', 93, 'a', '2026-11-02T10:00:00Z');
    await Promise.all(VISIT_TYPES.map((type) => visit('a', { type })));
    expect(total()).toBe(100);
  });

  it('the same visit sent five times pays once', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => visit('a', { once: 'ever', idempotencyKey: 'VISIT:shopper:a' })));
    expect(results.filter((r) => r.xpAwarded > 0)).toHaveLength(1);
    expect(results.filter((r) => r.reason === 'ALREADY_EARNED')).toHaveLength(4);
  });
});

describe('a sale you run yourself', () => {
  it.each([['the organizer', RUNNER], ['a workspace team member', HELPER]])('%s earns nothing there, and normally elsewhere', async (_n, userId) => {
    for (const type of VISIT_TYPES) {
      const out = await visit('own', { userId, type });
      expect(out).toMatchObject({ xpAwarded: 0, reason: 'OWN_SALE' });
      expect(out.message).toMatch(/You run this sale/);
    }
    expect(total(userId)).toBe(0);
    expect(await isOwnSaleForXp(userId, { id: 'own' })).toBe(true);
    expect(await isOwnSaleForXp(userId, { id: 'a' })).toBe(false);
    expect((await visit('a', { userId })).xpAwarded).toBe(5);
  });
});

describe('fails closed', () => {
  it.each(['$transaction', 'organizer.findUnique', 'sale.findUnique', 'ledger.findFirst', 'ledger.findMany', 'ledger.aggregate', 'user.findUnique', 'user.update'])(
    'awards nothing and keeps nothing when %s fails',
    async (name) => {
      broken.add(name);
      expect(await visit('a', { once: 'day' })).toMatchObject({ xpAwarded: 0, reason: 'UNAVAILABLE' });
      expect(ledger).toHaveLength(0); // the ledger row of a half-done award is rolled back
      expect(users.get(SHOPPER)!.guildXp).toBe(0);
    }
  );

  it('a sale that cannot be checked counts as your own for scans', async () => {
    broken.add('organizer.findUnique');
    expect(await isOwnSaleForXp(SHOPPER, { id: 'a' })).toBe(true);
    broken.clear();
    expect(await isOwnSaleForXp(SHOPPER, { id: 'missing' })).toBe(true);
  });

  it('a fraud-flagged account earns nothing', async () => {
    addUser(SHOPPER, { fraudSuspect: true });
    expect(await visit('a')).toMatchObject({ xpAwarded: 0, reason: 'UNAVAILABLE' });
    expect(ledger).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The endpoints
// ---------------------------------------------------------------------------------------------------------------------
const makeRes = () => {
  const res: any = { code: 200, status(c: number) { this.code = c; return this; }, json(b: any) { this.body = b; return this; } };
  return res;
};
const send = async (handler: any, userId: string, params: Row, body: Row = {}) => {
  const res = makeRes();
  await handler({ user: { id: userId, explorerRank: 'INITIATE' }, params, body, query: {}, ip: '1.2.3.4' }, res);
  return res;
};

describe('check-in', () => {
  beforeEach(() => {
    // The line itself is tested in lineQueue*.test.ts: here it is open and gives number 4 to anyone who may join.
    mockJoinOpenLine.mockReset().mockImplementation(async (_sale: any, _zone: any, _userId: string, mayJoin: boolean) =>
      mayJoin ? { entry: { position: 4, status: 'WAITING' }, added: true, leftToday: false } : null
    );
    (checkAndAwardLocalLegend as unknown as jest.Mock).mockClear();
    (awardStampDetailed as unknown as jest.Mock).mockClear();
    db.saleCheckin = { upsert: jest.fn(async () => ({})) };
  });

  it('pays the visit XP with the Hunt Pass and crew bonus', async () => {
    addUser(SHOPPER, PASS);
    crewBonus.mockResolvedValue(1.25);
    const res = await send(checkInToSale, SHOPPER, { saleId: 'a' });
    expect(res.body).toMatchObject({ success: true, xpEarned: 10, alreadyCheckedIn: false, guildXp: 10 });
    expect(res.body.noXpMessage).toBeUndefined();
  });

  it('over the daily limit it still checks in, joins the line and says why there is no XP', async () => {
    earned('SALE_CHECKIN', 5, 'c');
    earned('PHOTO_STATION_SCAN', 5, 'd');
    const [userId, saleId] = [SHOPPER, 'a'];
    const res = await send(checkInToSale, userId, { saleId });
    expect(res.code).toBe(200);
    expect(res.body).toMatchObject({ success: true, xpEarned: 0, alreadyCheckedIn: false, noXpReason: 'DAILY_LIMIT', queuePosition: 4 });
    expect(res.body.noXpMessage).toMatch(/daily limit/);
    expect(mockJoinOpenLine).toHaveBeenCalledTimes(1);
    expect(mockJoinOpenLine).toHaveBeenCalledWith(expect.objectContaining({ id: saleId, organizerId: 'org_a' }), null, userId, true);
    expect(db.saleCheckin.upsert).toHaveBeenCalledTimes(1);

    const again = await send(checkInToSale, userId, { saleId });
    expect(again.body).toMatchObject({ success: true, xpEarned: 0, alreadyCheckedIn: true, queuePosition: 4 });
    expect(again.body.noXpMessage).toBeUndefined(); // tomorrow does pay
    expect(db.saleCheckin.upsert).toHaveBeenCalledTimes(1);
  });

  it.each([['the organizer', RUNNER], ['their team', HELPER]])('%s check in at their own sale without a place in line', async (_n, userId) => {
    const res = await send(checkInToSale, userId, { saleId: 'own' });
    expect(res.body).toMatchObject({ success: true, xpEarned: 0, alreadyCheckedIn: false, noXpReason: 'OWN_SALE', queuePosition: null });
    expect(res.body.noXpMessage).toMatch(/You run this sale/);
    expect(mockJoinOpenLine).toHaveBeenCalledWith(expect.objectContaining({ id: 'own', organizerId: 'org_own' }), null, userId, false);
    expect(db.saleCheckin.upsert).toHaveBeenCalledTimes(1);
    expect(checkAndAwardLocalLegend).not.toHaveBeenCalled(); // working there is no visit
    expect(res.body.localLegendBadge).toBeUndefined();
    const again = await send(checkInToSale, userId, { saleId: 'own' });
    expect(again.body).toMatchObject({ alreadyCheckedIn: true, queuePosition: null });
    expect(again.body.noXpMessage).toMatch(/You run this sale/);
  });

  it('a repeat scan at the monthly limit names the month, not tomorrow', async () => {
    earned('VISIT', 95, 'c', '2026-11-02T10:00:00Z');
    expect((await send(checkInToSale, SHOPPER, { saleId: 'a' })).body.xpEarned).toBe(5);
    const again = await send(checkInToSale, SHOPPER, { saleId: 'a' });
    expect(again.body).toMatchObject({ alreadyCheckedIn: true });
    expect(again.body.noXpMessage).toMatch(/this month's limit of 100 XP/);
  });

  it('a flagged account gets a plain answer, no badge and no stamp, on every scan', async () => {
    addUser(SHOPPER, { fraudSuspect: true });
    for (let scan = 0; scan < 2; scan++) {
      const res = await send(checkInToSale, SHOPPER, { saleId: 'a' });
      expect(res.code).toBe(200);
      expect(res.body).toMatchObject({ success: true, xpEarned: 0, alreadyCheckedIn: false, queuePosition: 4 });
      expect(res.body.noXpReason).toBeUndefined();
      expect(res.body.noXpMessage).toBeUndefined();
    }
    expect(checkAndAwardLocalLegend).not.toHaveBeenCalled();
    expect(awardStampDetailed).not.toHaveBeenCalled();
    addUser(SHOPPER);
    await send(checkInToSale, SHOPPER, { saleId: 'a' });
    expect(checkAndAwardLocalLegend).toHaveBeenCalledTimes(1);
    expect(awardStampDetailed).toHaveBeenCalledTimes(1);
  });

  it('checking in at sale after sale stops paying after the second', async () => {
    const paid: number[] = [];
    for (const saleId of ['a', 'b', 'c', 'd']) paid.push((await send(checkInToSale, SHOPPER, { saleId })).body.xpEarned);
    expect(paid).toEqual([5, 5, 0, 0]);
  });
});

it('POST /sales/:id/visit has the same limits as the page view and says so', async () => {
  earned('SHARE', 5, 'c');
  const first = await send(recordVisit, SHOPPER, { id: 'a' });
  expect(first.body).toMatchObject({ guildXp: 5 });
  expect((await send(recordVisit, SHOPPER, { id: 'a' })).body.message).toMatch(/already visited today/);
  const third = await send(recordVisit, SHOPPER, { id: 'b' });
  expect(third.code).toBe(200);
  expect(third.body).toMatchObject({ xpAwarded: 0, noXpReason: 'DAILY_LIMIT' });
  addUser('flagged', { fraudSuspect: true });
  expect((await send(recordVisit, 'flagged', { id: 'a' })).body).toEqual({ message: 'Visit recorded.', xpAwarded: 0, guildXp: 0 });
});

it('a visit to a sale that is not live is no visit', async () => {
  for (const status of ['DRAFT', 'ENDED', 'CANCELLED']) {
    sales.set('closed', { ...sales.get('a')!, id: 'closed', status });
    expect((await send(recordVisit, SHOPPER, { id: 'closed' })).code).toBe(404);
  }
  expect(ledger).toEqual([]);
});

it('photo station scan counts with check-ins, photo share with page views', async () => {
  earned('SALE_CHECKIN', 5, 'c');
  expect((await send(photoStationScan, SHOPPER, { saleId: 'a' })).body).toMatchObject({ xpAwarded: 5, alreadyScanned: false });
  expect((await send(photoStationScan, SHOPPER, { saleId: 'a' })).body).toMatchObject({ xpAwarded: 0, alreadyScanned: true });
  expect((await send(awardShareXp, SHOPPER, { saleId: 'a' })).body).toMatchObject({ xpAwarded: 5 });
  expect((await send(awardShareXp, SHOPPER, { saleId: 'a' })).body).toMatchObject({ xpAwarded: 0, alreadyShared: true });

  const blocked = await send(photoStationScan, SHOPPER, { saleId: 'b' });
  expect(blocked.code).toBe(200);
  expect(blocked.body).toMatchObject({ xpAwarded: 0, alreadyScanned: false, noXpReason: 'DAILY_LIMIT' });
  expect(blocked.body.message).toMatch(/daily limit/);
  expect((await send(awardShareXp, SHOPPER, { saleId: 'b' })).body).toMatchObject({ xpAwarded: 5 });
  expect((await send(photoStationScan, RUNNER, { saleId: 'own' })).body.message).toMatch(/You run this sale/);
  addUser('flagged', { fraudSuspect: true });
  for (const handler of [photoStationScan, awardShareXp]) {
    const { body } = await send(handler, 'flagged', { saleId: 'a' });
    expect(body).toMatchObject({ xpAwarded: 0 });
    expect(body.noXpReason).toBeUndefined();
    expect(body.message).toMatch(/is recorded/);
  }
});

describe('share link clicks', () => {
  let link: Row;
  let clicks: Row[];
  beforeEach(() => {
    link = { id: 'l1', saleId: 'a', userId: SHOPPER, totalClicks: 0, uniqueClicks: 0, totalXpAwarded: 0, sale: { deletedAt: null } };
    clicks = [];
    db.saleShareLink = {
      findUnique: jest.fn(async () => ({ ...link })),
      update: jest.fn(async ({ data }: any) => {
        for (const [k, v] of Object.entries(data) as any) link[k] += v.increment;
        return link;
      }),
    };
    db.saleShareLinkClick = {
      findUnique: jest.fn(async ({ where }: any) => clicks.find((c) => c.clickerId === where.shareLinkId_clickerId.clickerId) ?? null),
      create: jest.fn(async ({ data }: any) => { const row = { id: `c${clicks.length}`, ...data }; clicks.push(row); return row; }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(clicks.find((c) => c.id === where.id)!, data)),
    };
  });

  it('pay the link owner once per clicker, out of the budget', async () => {
    await send(recordShareClick, 'friend1', { code: 'x' });
    await send(recordShareClick, 'friend1', { code: 'x' });
    await send(recordShareClick, 'friend2', { code: 'x' });
    expect(total()).toBe(4);
    expect(link).toMatchObject({ totalClicks: 3, uniqueClicks: 2, totalXpAwarded: 4 });
    expect(clicks.map((c) => c.xpAwarded)).toEqual([2, 2]);
  });

  it('are still counted when they pay nothing', async () => {
    earned('VISIT', 5, 'c');
    earned('VISIT', 5, 'd');
    await send(recordShareClick, 'friend1', { code: 'x' });
    Object.assign(link, { userId: RUNNER, saleId: 'own' });
    await send(recordShareClick, 'friend2', { code: 'x' });
    expect(total()).toBe(10); // the seed
    expect(total(RUNNER)).toBe(0);
    expect(link).toMatchObject({ uniqueClicks: 2, totalXpAwarded: 0 });
  });
});

describe('treasure hunt', () => {
  let found: Row[];
  let currentSale = 'a';
  beforeEach(() => {
    found = [];
    db.treasureHuntQRClue = {
      findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, saleId: currentSale, clueText: 'x', item: null })),
      findFirst: jest.fn(async ({ where }: any) => ({ id: where.id, saleId: currentSale, clueText: 'x', item: null })),
      count: jest.fn(async () => 1),
    };
    db.treasureHuntQRScan = {
      findUnique: jest.fn(async () => null),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => { found.push(data); return data; }),
      count: jest.fn(async () => found.length),
    };
    sales.forEach((s) => { s.treasureHuntEnabled = true; s.treasureHuntCompletionBadge = false; });
  });
  const huntXp = (userId: string) =>
    ledger.filter((r) => r.userId === userId && r.type.startsWith('TREASURE_HUNT')).reduce((sum, r) => sum + r.points, 0);

  it('a clue at your own sale is recorded without scan or completion XP', async () => {
    currentSale = 'own';
    const res = await send(markClueFound, RUNNER, { saleId: 'own', clueId: 'q1' });
    expect(res.code).toBeLessThan(300);
    expect(found).toHaveLength(1);
    expect(huntXp(RUNNER)).toBe(0);
  });

  it('the last clue sent three times at once pays the completion bonus once', async () => {
    currentSale = 'a';
    await Promise.all([1, 2, 3].map(() => send(markClueFound, SHOPPER, { saleId: 'a', clueId: 'q1' })));
    expect(ledger.filter((r) => r.type === 'TREASURE_HUNT_COMPLETION')).toHaveLength(1);
  });

  it('a clue at another sale pays both', async () => {
    currentSale = 'a';
    const res = await send(markClueFound, SHOPPER, { saleId: 'a', clueId: 'q1' });
    expect(res.code).toBeLessThan(300);
    expect(huntXp(SHOPPER)).toBeGreaterThanOrEqual(18); // 3 for the clue, 15 for finding them all
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// XP other people trigger
// ---------------------------------------------------------------------------------------------------------------------
describe('monthly caps', () => {
  it.each([
    ['REFERRAL_SIGNUP', 20, 5],
    ['BOUNTY_FULFILLMENT_SHOPPER', 25, 4],
    ['ORG_TRAIL_COMPLETION', 15, 7],
    ['ORG_FIVE_STAR_REVIEW', 10, 10],
  ] as const)('%s stops at 100 XP a month, also when many land at once', async (type, base, awards) => {
    await Promise.all([...Array(12).keys()].map(() => awardCappedXp(SHOPPER, type, base)));
    const rows = ledger.filter((r) => r.type === type);
    expect(rows).toHaveLength(awards);
    expect(rows.reduce((sum, r) => sum + r.points, 0)).toBe(100);
    jest.setSystemTime(new Date('2026-12-02T12:00:00Z'));
    expect((await awardCappedXp(SHOPPER, type, base))?.xpAwarded).toBe(base);
  });

  it('auction wins count toward their cap under the name they are written with', async () => {
    addUser(SHOPPER, PASS);
    await Promise.all([...Array(8).keys()].map((i) => awardCappedXp(SHOPPER, 'AUCTION', 20, { itemId: `i${i}`, saleId: 'a' })));
    expect(ledger.map((r) => [r.type, r.points])).toEqual([['AUCTION_WIN', 30], ['AUCTION_WIN', 30], ['AUCTION_WIN', 30], ['AUCTION_WIN', 10]]);
    expect(await awardCappedXp(SHOPPER, 'AUCTION', 20)).toBeNull();
  });

  it('condition grades: once per item, 50 XP a month, also when they land at once', async () => {
    const grade = (i: number) => awardCappedXp(SHOPPER, 'CONDITION_RATING', 5, { itemId: `i${i}` }, 'item');
    await Promise.all([1, 1, 1, 1].map(grade));
    expect(ledger).toHaveLength(1);
    await Promise.all([...Array(14).keys()].map(grade));
    expect(ledger).toHaveLength(10);
    expect(new Set(ledger.map((r) => r.itemId)).size).toBe(10);
  });

  it('the cap holds with a Hunt Pass, and nothing is awarded when it cannot be read', async () => {
    addUser(SHOPPER, PASS);
    for (let i = 0; i < 5; i++) await awardCappedXp(SHOPPER, 'REFERRAL_SIGNUP', 20);
    expect(ledger.map((r) => r.points)).toEqual([30, 30, 30, 10]);
    broken.add('ledger.aggregate');
    expect(await awardCappedXp(SHOPPER, 'ORG_FIVE_STAR_REVIEW', 10)).toBeNull();
    expect(ledger).toHaveLength(4);
  });
});

describe('RSVPs and haul posts sent at the same moment stay inside their monthly caps', () => {
  const rowsOf = (type: string, userId = SHOPPER) => ledger.filter((r) => r.type === type && r.userId === userId);
  const points = (type: string, userId = SHOPPER) => rowsOf(type, userId).reduce((sum, r) => sum + r.points, 0);

  beforeEach(() => {
    const going = new Set<string>();
    db.saleRSVP = {
      findUnique: jest.fn(async ({ where }: any) => (going.has(where.saleId_userId.saleId) ? { id: 'r' } : null)),
      create: jest.fn(async ({ data }: any) => { going.add(data.saleId); return data; }),
      delete: jest.fn(async () => { going.delete('r0'); return {}; }), // only r0 is ever taken back here
    };
    db.uGCPhoto = { create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })) };
    for (let i = 0; i < 14; i++) sales.set(`r${i}`, { ...sales.get('a')!, id: `r${i}`, organizer: { userId: RUNNER } });
  });

  it.each([
    ['without a Hunt Pass', {}, 10],
    ['with one', PASS, 7],
  ])('RSVP: 20 XP a month %s', async (_n, pass, paid) => {
    addUser(SHOPPER, pass as Row);
    const answers = await Promise.all([...Array(14).keys()].map((i) => send(toggleSaleRSVP, SHOPPER, { id: `r${i}` })));
    expect(answers.every((res) => res.body.isGoing === true)).toBe(true); // the RSVP itself always goes through
    expect(rowsOf('RSVP')).toHaveLength(paid as number);
    expect(points('RSVP')).toBe(20);
    expect(users.get(SHOPPER)!.guildXp).toBe(20);
  });

  it('an RSVP taken back and given again pays once per sale, ever', async () => {
    for (let i = 0; i < 5; i++) await send(toggleSaleRSVP, SHOPPER, { id: 'r0' }); // on, off, on, off, on
    expect(rowsOf('RSVP')).toHaveLength(1);
    await send(toggleSaleRSVP, SHOPPER, { id: 'r1' });
    expect(rowsOf('RSVP').map((r) => r.saleId)).toEqual(['r0', 'r1']);
    jest.setSystemTime(new Date('2026-12-02T12:00:00Z'));
    await send(toggleSaleRSVP, SHOPPER, { id: 'r0' });
    expect((await send(toggleSaleRSVP, SHOPPER, { id: 'r0' })).body.isGoing).toBe(true);
    expect(rowsOf('RSVP')).toHaveLength(2);
  });

  it('haul posts: the author is paid for 4 a month, the organizer up to their cap', async () => {
    earned('ORG_HAUL_FROM_SALE', MONTHLY_XP_CAPS.ORG_HAUL_FROM_SALE - 7, 'r0', NOW, RUNNER);
    const answers = await Promise.all([...Array(14).keys()].map((i) => send(createHaulPost, SHOPPER, {}, { photoUrl: 'x', saleId: `r${i}` })));
    expect(answers.every((res) => res.code === 201)).toBe(true);
    expect(rowsOf('HAUL_POST')).toHaveLength(4);
    expect(points('ORG_HAUL_FROM_SALE', RUNNER)).toBe(MONTHLY_XP_CAPS.ORG_HAUL_FROM_SALE);
  });

  it('a post or an RSVP still goes through when the XP cannot be added', async () => {
    broken.add('$transaction');
    expect((await send(createHaulPost, SHOPPER, {}, { photoUrl: 'x', saleId: 'r1' })).code).toBe(201);
    expect((await send(toggleSaleRSVP, SHOPPER, { id: 'r1' })).body.isGoing).toBe(true);
    expect(ledger).toHaveLength(0);
  });
});

describe('haul post likes', () => {
  let reactions: Array<{ userId: string; photoId: number }>;
  let likes: Array<{ userId: string; photoId: number }>;
  const others = (rows: typeof likes, where: any) =>
    rows.filter((r) => r.photoId === where.photoId && r.userId !== where.userId.not).map((r) => ({ userId: r.userId }));
  beforeEach(() => {
    reactions = [];
    likes = [];
    db.uGCPhotoReaction = {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => { reactions.push(data); return data; }),
      findMany: jest.fn(async ({ where }: any) => others(reactions, where)),
    };
    db.uGCPhotoLike = { findMany: jest.fn(async ({ where }: any) => others(likes, where)) };
    db.uGCPhoto = { update: jest.fn(async () => ({})), findUnique: jest.fn(async () => ({ userId: SHOPPER, likesCount: 9 })) };
  });
  const like = async (userId: string, photoId: number) => {
    expect((await send(addReaction, userId, { photoId: String(photoId) })).code).toBe(201);
    for (let i = 0; i < 200; i++) await Promise.resolve(); // the bonus runs after the answer
  };
  const bonuses = () => ledger.filter((r) => r.type === 'HAUL_POST_LIKES');

  it('your own like does not count, and one person liking in both places counts once', async () => {
    await like(SHOPPER, 1);
    await like('friend1', 1);
    likes.push({ userId: 'friend1', photoId: 1 });
    await like('friend1', 1);
    expect(bonuses()).toHaveLength(0);
    await like('friend2', 1);
    await like('friend3', 1);
    expect(bonuses()).toHaveLength(1); // once per post
    expect(bonuses()[0]).toMatchObject({ userId: SHOPPER, points: 5 });
  });

  it('post 1 does not block post 12, and at most 4 posts a month pay', async () => {
    for (const photoId of [12, 1, 2, 3, 4]) {
      await like('friend1', photoId);
      await like('friend2', photoId);
    }
    expect(bonuses()).toHaveLength(4);
  });
});
