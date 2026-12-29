/**
 * Start Line, Join Line and check-in must never drop or move someone who is in today's line or checked in today
 * (2026-12-29: Start Line used to delete every entry, and a repeat scan never put the shopper back).
 * In-memory Prisma, mocked Twilio and reward services. No network, no database.
 */
let mockFake: any;
jest.mock('../lib/prisma', () => {
  mockFake = require('./__fixtures__/smsFakePrisma').makeFakePrisma();
  return { prisma: mockFake.prisma };
});
const mockCreate = jest.fn();
jest.mock('twilio', () => ({ __esModule: true, default: jest.fn(() => ({ messages: { create: (...a: unknown[]) => mockCreate(...a) } })) }));
jest.mock('../controllers/userController', () => ({ handleEarlyBirdBadge: jest.fn(), handleExplorerBadge: jest.fn() }));

import { startLine, joinLine } from '../controllers/lineController';

const DAY1 = new Date('2026-09-30T15:00:00Z'); // 10:00 AM CDT, first sale day
const DAY2 = new Date('2026-10-01T15:00:00Z');
const CONSENT = new Date('2026-09-01T00:00:00Z');

let lineRows: any[] = [];
let checkins: any[] = [];
let seq = 0;

const match = (r: any, w: any = {}) =>
  Object.entries(w).every(([k, v]: [string, any]) => {
    if (k === 'saleId_userId') return r.saleId === v.saleId && r.userId === v.userId;
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
    return r[k] === v;
  });
const attach = () => {
  mockFake.prisma.$executeRaw = async () => 0;
  mockFake.prisma.saleCheckin = { findMany: async () => checkins };
  mockFake.prisma.lineEntry = {
    findUnique: async ({ where }: any) => lineRows.find((r) => match(r, where)) ?? null,
    findFirst: async ({ where }: any) => lineRows.filter((r) => match(r, where)).sort((a, b) => b.position - a.position)[0] ?? null,
    findMany: async ({ where }: any) => lineRows.filter((r) => match(r, where)).sort((a, b) => a.position - b.position).map((r) => ({ ...r })),
    create: async ({ data }: any) => {
      const row = { id: `le${++seq}`, updatedAt: new Date(), ...data };
      lineRows.push(row);
      return { ...row };
    },
    update: async ({ where, data }: any) => {
      const r = lineRows.find((x) => x.id === where.id);
      Object.assign(r, data, { updatedAt: new Date() });
      return { ...r };
    },
    deleteMany: async ({ where }: any) => {
      lineRows = lineRows.filter((r) => !match(r, where));
      return {};
    },
  };
};

const row = (userId: string, position: number, status = 'WAITING', updatedAt: Date = new Date()) =>
  lineRows.push({ id: `seed-${userId}`, saleId: 's1', userId, position, status, updatedAt });
const subscriber = (userId: string, last: number) =>
  mockFake.prisma.saleSubscriber.insert({ saleId: 's1', userId, phone: `+1269555010${last}`, smsConsentAt: CONSENT });
const snapshot = () => [...lineRows].sort((a, b) => a.position - b.position).map((r) => [r.userId, r.position, r.status]);
const call = async (handler: any, userId: string) => {
  const res: any = {
    statusCode: 200,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
  };
  await handler({ user: { id: userId }, params: { saleId: 's1' }, body: {}, headers: {} }, res);
  return res;
};

beforeEach(() => {
  mockFake.reset();
  attach();
  lineRows = [];
  checkins = [];
  seq = 0;
  mockCreate.mockReset();
  mockCreate.mockResolvedValue({ sid: 'SM1' });
  process.env.TWILIO_ACCOUNT_SID = 'ACtest';
  process.env.TWILIO_AUTH_TOKEN = 'token';
  process.env.TWILIO_PHONE_NUMBER = '+18885550100';
  delete process.env.SMS_DAILY_CAP_PER_ORGANIZER;
  mockFake.prisma.organizer.insert({ id: 'org1', userId: 'ou', businessName: 'Oak', timezone: 'America/Chicago', subscriptionTier: 'PRO' });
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

describe('startLine keeps places', () => {
  it('keeps every current position and status and appends the missing after them', async () => {
    row('early', 1, 'ENTERED');
    row('called', 2, 'NOTIFIED');
    row('waiting', 3);
    row('left', 4, 'CANCELLED');
    checkins = [{ userId: 'missing-checkin', checkinAt: DAY1 }, { userId: 'waiting', checkinAt: DAY1 }];
    subscriber('waiting', 1);
    subscriber('left', 2);
    subscriber('newsub', 3);
    const res = await call(startLine, 'ou');
    expect(res.statusCode).toBe(200);
    expect(snapshot()).toEqual([
      ['early', 1, 'ENTERED'],
      ['called', 2, 'NOTIFIED'],
      ['waiting', 3, 'WAITING'],
      ['left', 4, 'CANCELLED'],
      ['missing-checkin', 5, 'WAITING'],
      ['newsub', 6, 'WAITING'],
    ]);
    expect(res.body).toMatchObject({ lineCount: 5, addedCount: 2 });
    expect(mockCreate.mock.calls.map((c) => c[0].to).sort()).toEqual(['+12695550101', '+12695550103']);
  });

  it('a second start the same day moves nobody and texts only people who are new', async () => {
    subscriber('a', 1);
    await call(startLine, 'ou');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await call(startLine, 'ou');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    subscriber('b', 2);
    await call(startLine, 'ou');
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate.mock.calls[1][0].to).toBe('+12695550102');
    expect(snapshot()).toEqual([['a', 1, 'WAITING'], ['b', 2, 'WAITING']]);
  });

  it('a start blocked by quiet hours still texts when it is run again later', async () => {
    jest.setSystemTime(new Date('2026-09-30T07:00:00Z'));
    subscriber('a', 1);
    await call(startLine, 'ou');
    expect(mockCreate).not.toHaveBeenCalled();
    jest.setSystemTime(DAY1);
    await call(startLine, 'ou');
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('on a later day starts a new line and reuses, never deletes, earlier rows', async () => {
    row('gone', 1, 'WAITING', DAY1);
    row('done', 2, 'ENTERED', DAY1);
    row('back', 3, 'WAITING', DAY1);
    jest.setSystemTime(DAY2);
    checkins = [{ userId: 'back', checkinAt: DAY2 }];
    const res = await call(startLine, 'ou');
    expect(res.body).toMatchObject({ lineCount: 1, addedCount: 1 });
    expect(lineRows).toHaveLength(3);
    expect(lineRows.find((r) => r.userId === 'back')).toMatchObject({ position: 1, status: 'WAITING' });
    expect(lineRows.find((r) => r.userId === 'done')).toMatchObject({ status: 'ENTERED' });
  });

  it('nothing is stale on the first day, so someone who joined the evening before stays', async () => {
    row('presale', 1, 'WAITING', new Date('2026-09-29T23:00:00Z'));
    await call(startLine, 'ou');
    expect(snapshot()).toEqual([['presale', 1, 'WAITING']]);
  });
});

describe('joinLine', () => {
  it('lets someone who went in on an earlier day join again, but not the same day', async () => {
    row('a', 1, 'ENTERED', DAY1);
    expect((await call(joinLine, 'a')).statusCode).toBe(409);
    jest.setSystemTime(DAY2);
    const res = await call(joinLine, 'a');
    expect(res.statusCode).toBe(201);
    expect(snapshot()).toEqual([['a', 1, 'WAITING']]);
  });
});
