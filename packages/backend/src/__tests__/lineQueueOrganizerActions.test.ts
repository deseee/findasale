/**
 * Skip, Remove, the per-day line and who may join (2026-12-29). In-memory Prisma, mocked Twilio and push.
 * No network, no database.
 */
let mockFake: any;
jest.mock('../lib/prisma', () => {
  mockFake = require('./__fixtures__/smsFakePrisma').makeFakePrisma();
  return { prisma: mockFake.prisma };
});
const mockCreate = jest.fn();
jest.mock('twilio', () => ({ __esModule: true, default: jest.fn(() => ({ messages: { create: (...a: unknown[]) => mockCreate(...a) } })) }));
jest.mock('../controllers/userController', () => ({ handleEarlyBirdBadge: jest.fn(), handleExplorerBadge: jest.fn() }));
const mockPush = jest.fn((..._a: unknown[]) => Promise.resolve());
jest.mock('../utils/webpush', () => ({ sendPushNotification: (...a: unknown[]) => mockPush(...a) }));

import {
  skipEntry, removeEntry, callNext, getLineStatus, getMyPosition, joinLine, leaveLine,
} from '../controllers/lineController';

const DAY1 = new Date('2026-09-30T15:00:00Z');
const DAY2 = new Date('2026-10-01T15:00:00Z');

let rows: any[] = [];
let seq = 0;
const match = (r: any, w: any = {}) =>
  Object.entries(w).every(([k, v]: [string, any]) => {
    if (k === 'saleId_userId') return r.saleId === v.saleId && r.userId === v.userId;
    if (v && typeof v === 'object' && 'lt' in v) return r[k] < v.lt;
    return r[k] === v;
  });
const withSale = (r: any) => r && { ...r, sale: mockFake.prisma.sale.rows.find((s: any) => s.id === r.saleId) };
const row = (userId: string, position: number, status = 'WAITING', at: Date = new Date()) =>
  rows.push({ id: `le-${userId}`, saleId: 's1', userId, position, status, createdAt: at, updatedAt: at });
const snapshot = () => [...rows].sort((a, b) => a.position - b.position).map((r) => [r.userId, r.position, r.status]);
const call = async (handler: any, userId: string, params: Record<string, string> = { saleId: 's1' }, user: any = {}) => {
  const res: any = {
    statusCode: 200,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
  };
  await handler({ user: { id: userId, ...user }, params, body: {}, headers: {} }, res);
  return res;
};
const sale = () => mockFake.prisma.sale.rows[0];

beforeEach(() => {
  mockFake.reset();
  rows = [];
  seq = 0;
  mockFake.prisma.$executeRaw = async () => 0;
  mockFake.prisma.pushSubscription = { findMany: async ({ where }: any) => [{ endpoint: where.userId, p256dh: 'k', auth: 'a' }] };
  mockFake.prisma.lineEntry = {
    findUnique: async ({ where, include }: any) => {
      const r = rows.find((x) => match(x, where)) ?? null;
      return include?.sale ? withSale(r) : r;
    },
    findMany: async ({ where }: any) => rows.filter((r) => match(r, where)).sort((a, b) => a.position - b.position).map((r) => ({ ...r })),
    create: async ({ data }: any) => {
      const r = { id: `n${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...data };
      rows.push(r);
      return { ...r };
    },
    update: async ({ where, data }: any) => {
      const r = rows.find((x) => x.id === where.id);
      Object.assign(r, data, { updatedAt: new Date() });
      return { ...r };
    },
  };
  mockCreate.mockReset();
  mockCreate.mockResolvedValue({ sid: 'SM1' });
  mockPush.mockClear();
  process.env.TWILIO_ACCOUNT_SID = 'ACtest';
  process.env.TWILIO_AUTH_TOKEN = 'token';
  process.env.TWILIO_PHONE_NUMBER = '+18885550100';
  delete process.env.SMS_DAILY_CAP_PER_ORGANIZER;
  mockFake.prisma.organizer.insert({ id: 'org1', userId: 'ou', businessName: 'Oak', timezone: 'America/Chicago', subscriptionTier: 'PRO' });
  mockFake.prisma.organizer.insert({ id: 'org2', userId: 'other', subscriptionTier: 'PRO' });
  mockFake.prisma.sale.insert({
    id: 's1', title: 'Oak Sale', organizerId: 'org1', status: 'PUBLISHED',
    startDate: new Date('2026-09-30T14:00:00Z'), endDate: new Date('2026-10-02T22:00:00Z'),
  });
  jest.useFakeTimers({ now: DAY1 });
  for (const m of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('skip and remove', () => {
  it('skip moves one person to the end, texts with consent and pushes', async () => {
    row('a', 1, 'NOTIFIED');
    row('b', 2);
    mockFake.prisma.saleSubscriber.insert({ saleId: 's1', userId: 'a', phone: '+12695550101', smsConsentAt: DAY1 });
    const res = await call(skipEntry, 'ou', { lineEntryId: 'le-a' });
    expect(res.statusCode).toBe(200);
    expect(snapshot()).toEqual([['b', 2, 'WAITING'], ['a', 3, 'WAITING']]);
    expect(mockCreate.mock.calls[0][0].body).toContain('moved back');
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('remove takes them out of the line', async () => {
    row('a', 1);
    expect((await call(removeEntry, 'ou', { lineEntryId: 'le-a' })).statusCode).toBe(200);
    expect(snapshot()).toEqual([['a', 1, 'CANCELLED']]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each([['skip', skipEntry], ['remove', removeEntry]])('%s: another organizer is refused', async (_n, handler) => {
    row('a', 1);
    expect((await call(handler, 'other', { lineEntryId: 'le-a' })).statusCode).toBe(403);
    expect(snapshot()).toEqual([['a', 1, 'WAITING']]);
  });

  it.each([['ENTERED'], ['CANCELLED']])('a %s entry cannot be skipped or removed', async (status) => {
    row('a', 1, status);
    expect((await call(skipEntry, 'ou', { lineEntryId: 'le-a' })).statusCode).toBe(409);
    expect((await call(removeEntry, 'ou', { lineEntryId: 'le-a' })).statusCode).toBe(409);
  });

  it('calling the next person sends a browser notification', async () => {
    row('a', 1);
    await call(callNext, 'ou');
    expect(mockPush).toHaveBeenCalledTimes(1);
  });
});

describe('each day has its own line', () => {
  it('ignores yesterday without deleting it, and numbering starts again', async () => {
    row('old', 1, 'WAITING', DAY1);
    row('older', 7, 'ENTERED', DAY1);
    jest.setSystemTime(DAY2);
    expect((await call(callNext, 'ou')).statusCode).toBe(404);
    expect((await call(getLineStatus, 'ou')).body).toEqual([]);
    expect((await call(getMyPosition, 'old')).statusCode).toBe(404);
    expect((await call(joinLine, 'new')).body.position).toBe(1);
    expect((await call(joinLine, 'old')).body.position).toBe(2);
    expect(rows).toHaveLength(3);
  });
});

describe('who may join', () => {
  it.each([
    ['a draft', () => (sale().status = 'DRAFT'), 400],
    ['a cancelled sale', () => (sale().status = 'CANCELLED'), 400],
    ['an ended sale', () => jest.setSystemTime(new Date('2026-10-03T00:00:00Z')), 400],
    ['a deleted sale', () => (sale().deletedAt = DAY1), 404],
    ['a sale whose plan has no line', () => (mockFake.prisma.organizer.rows[0].subscriptionTier = 'SIMPLE'), 400],
  ])('refuses %s', async (_n, setup, status) => {
    (setup as () => void)();
    const res = await call(joinLine, 'a');
    expect(res.statusCode).toBe(status);
    expect(rows).toHaveLength(0);
    expect((await call(getMyPosition, 'a')).body.canJoin).not.toBe(true);
  });

  it('a SIMPLE organizer with the paid upgrade for this sale has a line', async () => {
    mockFake.prisma.organizer.rows[0].subscriptionTier = 'SIMPLE';
    Object.assign(sale(), { purchaseModel: 'ALA_CARTE', alaCarteFeePaid: true });
    expect((await call(getMyPosition, 'a')).body.canJoin).toBe(true);
    expect((await call(joinLine, 'a')).statusCode).toBe(201);
  });

  it('leaving and rejoining the same day sends only one text', async () => {
    mockFake.prisma.saleSubscriber.insert({ saleId: 's1', userId: 'a', phone: '+12695550101', smsConsentAt: DAY1 });
    await call(joinLine, 'a');
    await call(leaveLine, 'a');
    expect((await call(joinLine, 'a')).statusCode).toBe(201);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});
