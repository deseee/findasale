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
  skipEntry, removeEntry, callNext, getLineStatus, getMyPosition, joinLine, leaveLine, startLine, markAsEntered,
} from '../controllers/lineController';

const DAY1 = new Date('2026-09-30T15:00:00Z');
const DAY2 = new Date('2026-10-01T15:00:00Z');

const rows = () => mockFake.prisma.lineEntry.rows as any[];
const openLine = (at: Date = new Date()) =>
  mockFake.prisma.smsSendLog.insert({ organizerId: 'org1', saleId: 's1', message: '[line] open', sentCount: 0, status: 'COMPLETE', createdAt: at });
const row = (userId: string, position: number, status = 'WAITING', at: Date = new Date()) =>
  mockFake.prisma.lineEntry.insert({ id: `le-${userId}`, saleId: 's1', userId, position, status, createdAt: at, updatedAt: at });
const snapshot = () => [...rows()].sort((a, b) => a.position - b.position).map((r) => [r.userId, r.position, r.status]);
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
  mockFake.prisma.pushSubscription = { findMany: async ({ where }: any) => [{ endpoint: where.userId, p256dh: 'k', auth: 'a' }] };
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
  openLine();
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
  it('ignores yesterday without deleting or reviving it, and numbering starts again', async () => {
    row('old', 1);
    row('older', 7, 'ENTERED');
    jest.setSystemTime(DAY2);
    openLine();
    expect((await call(callNext, 'ou')).statusCode).toBe(404);
    expect((await call(getLineStatus, 'ou')).body).toEqual([]);
    expect((await call(getMyPosition, 'old')).statusCode).toBe(404);
    expect((await call(leaveLine, 'old')).statusCode).toBe(404);
    expect((await call(markAsEntered, 'ou', { lineEntryId: 'le-old' })).statusCode).toBe(409);
    expect(rows().find((r) => r.userId === 'old')).toMatchObject({ status: 'WAITING', updatedAt: DAY1 });
    expect((await call(joinLine, 'new')).body.position).toBe(1);
    expect((await call(joinLine, 'old')).body.position).toBe(2);
    expect(rows()).toHaveLength(3);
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
    expect((await call(startLine, 'ou')).statusCode).toBe(status);
    expect(mockCreate).not.toHaveBeenCalled();
    const res = await call(joinLine, 'a');
    expect(res.statusCode).toBe(status);
    expect(rows()).toHaveLength(0);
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

describe('only an opened line can be joined', () => {
  beforeEach(() => {
    mockFake.prisma.smsSendLog.rows.length = 0;
  });

  it('nobody can join or see a Join button before the organizer starts it, even with nobody to add', async () => {
    expect((await call(getMyPosition, 'a')).body.canJoin).toBe(false);
    expect((await call(joinLine, 'a')).statusCode).toBe(400);
    expect(rows()).toHaveLength(0);
    expect((await call(startLine, 'ou')).body).toMatchObject({ lineCount: 0, addedCount: 0 });
    expect((await call(getMyPosition, 'a')).body.canJoin).toBe(true);
    expect((await call(joinLine, 'a')).statusCode).toBe(201);
  });

  it('closes when the day closes, and tomorrow needs its own start', async () => {
    await call(startLine, 'ou');
    jest.setSystemTime(new Date('2026-09-30T22:30:00Z')); // 5:30 PM CDT
    expect((await call(joinLine, 'a')).statusCode).toBe(400);
    jest.setSystemTime(DAY2);
    expect((await call(joinLine, 'a')).statusCode).toBe(400);
  });

  it('cannot be opened more than 24 hours early; an opening that early expires at that day\'s close', async () => {
    jest.setSystemTime(new Date('2026-09-28T12:00:00Z'));
    expect((await call(startLine, 'ou')).statusCode).toBe(400);
    jest.setSystemTime(new Date('2026-09-29T20:00:00Z'));
    await call(startLine, 'ou');
    await call(joinLine, 'a');
    jest.setSystemTime(DAY2);
    expect((await call(getLineStatus, 'ou')).body).toEqual([]);
  });

  it('keeps the line of a sale that runs past midnight', async () => {
    Object.assign(sale(), { startDate: new Date('2026-09-30T23:00:00Z'), endDate: new Date('2026-10-01T07:00:00Z') });
    jest.setSystemTime(new Date('2026-10-01T02:00:00Z')); // 9 PM CDT
    await call(startLine, 'ou');
    await call(joinLine, 'a');
    jest.setSystemTime(new Date('2026-10-01T05:30:00Z')); // 12:30 AM CDT
    expect((await call(getMyPosition, 'a')).body).toMatchObject({ position: 1 });
    expect((await call(joinLine, 'b')).body.position).toBe(2);
  });

  it('a day-only sale stays joinable on its last evening after midnight UTC', async () => {
    Object.assign(sale(), { startDate: new Date('2026-09-30T00:00:00Z'), endDate: new Date('2026-09-30T23:59:59Z') });
    jest.setSystemTime(new Date('2026-10-01T02:00:00Z')); // 9 PM CDT on Sep 30
    await call(startLine, 'ou');
    expect((await call(joinLine, 'a')).statusCode).toBe(201);
  });
});

describe('skip cannot be used to run up texts or numbers', () => {
  const consent = () =>
    mockFake.prisma.saleSubscriber.insert({ saleId: 's1', userId: 'a', phone: '+12695550101', smsConsentAt: DAY1 });

  it('does nothing for someone alone in line', async () => {
    consent();
    row('a', 1);
    expect((await call(skipEntry, 'ou', { lineEntryId: 'le-a' })).statusCode).toBe(409);
    expect(snapshot()).toEqual([['a', 1, 'WAITING']]);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('texts and notifies the same person once per line', async () => {
    consent();
    row('a', 1);
    row('b', 2);
    await call(skipEntry, 'ou', { lineEntryId: 'le-a' });
    await call(skipEntry, 'ou', { lineEntryId: 'le-b' });
    const again = await call(skipEntry, 'ou', { lineEntryId: 'le-a' });
    expect(again.body.smsOutcome).toBe('skipped_already_sent');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledTimes(2); // a once, b once
  });
});

describe('call next', () => {
  it('two taps at once call two different people, never the same one twice', async () => {
    row('a', 1);
    row('b', 2);
    const [first, second] = await Promise.all([call(callNext, 'ou'), call(callNext, 'ou')]);
    const called = [first, second].filter((r) => r.statusCode === 200).map((r) => r.body.entry.userId);
    expect(new Set(called).size).toBe(called.length);
  });
});

describe('texts around starting the line', () => {
  const consent = (userId: string, n: number) =>
    mockFake.prisma.saleSubscriber.insert({ saleId: 's1', userId, phone: `+1269555010${n}`, smsConsentAt: DAY1 });

  it('a send cut short by the daily cap reaches the rest when run again, without repeats', async () => {
    consent('a', 1);
    consent('b', 2);
    process.env.SMS_DAILY_CAP_PER_ORGANIZER = '1';
    const first = await call(startLine, 'ou');
    expect(first.body.smsNote).toMatch(/Run Start Line again/);
    process.env.SMS_DAILY_CAP_PER_ORGANIZER = '50';
    await call(startLine, 'ou');
    expect(mockCreate.mock.calls.map((c: any[]) => c[0].to)).toEqual(['+12695550101', '+12695550102']);
  });

  it('leaving and rejoining before day one sends only one text', async () => {
    mockFake.prisma.smsSendLog.rows.length = 0;
    consent('a', 1);
    jest.setSystemTime(new Date('2026-09-29T20:00:00Z'));
    await call(startLine, 'ou');
    await call(leaveLine, 'a');
    jest.setSystemTime(DAY1);
    expect((await call(joinLine, 'a')).statusCode).toBe(201);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});
