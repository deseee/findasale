/**
 * Buying pools (controllers/buyingPoolController.ts): one active pool per item, pledges never past the target, one
 * cancellation, and what the two mails say. The stand-in database runs requests side by side: `FOR UPDATE` waits for the
 * transaction that holds the row, as Postgres does.
 */
const mockTick = () => new Promise<void>((resolve) => setImmediate(resolve));
const mockState: { item: any; pools: any[]; participants: any[] } = { item: null, pools: [], participants: [] };
const mockLocks = new Map<string, Promise<void>>();
const mockActive = (p: any, where: any) =>
  where.OR.some((c: any) => p.status === c.status && (!c.expiresAt || p.expiresAt > c.expiresAt.gt));
const mockDb: any = {
  item: { findUnique: async () => mockState.item },
  buyingPool: {
    findFirst: async ({ where }: any) => {
      await mockTick();
      return mockState.pools.find((p) => p.itemId === where.itemId && mockActive(p, where)) ?? null;
    },
    findMany: async ({ where }: any) => mockState.pools.filter((p) => mockActive(p, where)).map((p) => ({ ...p, creator: null, participants: [] })),
    findUnique: async ({ where }: any) => {
      await mockTick();
      const pool = mockState.pools.find((p) => p.id === where.id);
      return pool ? { ...pool, creator: { id: pool.creatorId }, item: mockState.item, participants: mockState.participants.filter((x) => x.poolId === pool.id) } : null;
    },
    create: async ({ data }: any) => {
      await mockTick();
      const row = { id: `pool${mockState.pools.length + 1}`, ...data };
      mockState.pools.push(row);
      return row;
    },
    update: async ({ where, data }: any) => Object.assign(mockState.pools.find((p) => p.id === where.id), data),
    updateMany: async ({ where, data }: any) => {
      const hits = mockState.pools.filter((p) => p.id === where.id && where.status.in.includes(p.status));
      hits.forEach((p) => Object.assign(p, data));
      return { count: hits.length };
    },
  },
  poolParticipant: {
    create: async ({ data }: any) => {
      await mockTick();
      const row = { id: `pp${mockState.participants.length + 1}`, ...data };
      mockState.participants.push(row);
      return row;
    },
    findMany: async ({ where }: any) =>
      mockState.participants
        .filter((p) => p.poolId === where.poolId)
        .map((p) => ({ pledgeAmount: p.pledgeAmount, user: { email: `${p.userId}@example.com`, name: '<b>Sam</b>' } })),
  },
  $transaction: async (cb: any) => {
    const held: Array<() => void> = [];
    const tx = {
      ...mockDb,
      $queryRaw: async (sql: TemplateStringsArray, id: string) => {
        if (!sql.join('?').includes('FOR UPDATE')) throw new Error('expected a row lock');
        const before = mockLocks.get(id) ?? Promise.resolve();
        let release: () => void = () => undefined;
        mockLocks.set(id, new Promise<void>((resolve) => { release = resolve; }));
        held.push(release);
        await before;
        return [{ id }];
      },
    };
    try {
      return await cb(tx);
    } finally {
      held.forEach((r) => r());
    }
  },
};
const mockSend = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockDb }));
jest.mock('../index', () => ({ prisma: mockDb }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn(async () => false) } }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: unknown[]) => mockSend(...a) } } }));

import { cancelPool, createPool, getPoolsForItem, joinPool } from '../controllers/buyingPoolController';
import { buyingPoolLimiter } from '../middleware/rateLimiter';

const HOUR = 60 * 60 * 1000;
const call = async (handler: any, userId: string, extra: Record<string, unknown> = {}) => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ user: { id: userId }, body: {}, params: {}, ...extra }, res);
  return res;
};
const create = (userId = 'maker') => call(createPool, userId, { body: { itemId: 'i1' } });
const join = (userId: string, pledgeAmount: unknown, poolId = 'pool1') => call(joinPool, userId, { body: { poolId, pledgeAmount } });
const cancel = (userId: string) => call(cancelPool, userId, { params: { poolId: 'pool1' } });
const openPool = (extra: Record<string, unknown> = {}) =>
  mockState.pools.push({ id: 'pool1', itemId: 'i1', creatorId: 'maker', targetAmount: 20000, status: 'OPEN', expiresAt: new Date(Date.now() + HOUR), ...extra });

beforeEach(() => {
  mockState.item = {
    id: 'i1', title: 'Lamp & <i>shade</i>', price: 200, status: 'AVAILABLE', draftStatus: 'PUBLISHED', isActive: true, listingType: 'FIXED', deletedAt: null,
    sale: { status: 'PUBLISHED', deletedAt: null, organizer: { userId: 'owner', user: { id: 'owner', email: 'owner@example.com', name: 'Olive' } } },
  };
  mockState.pools = [];
  mockState.participants = [];
  mockLocks.clear();
  mockSend.mockReset().mockResolvedValue({ sent: true });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('starting a pool', () => {
  it('makes one pool when requests arrive together', async () => {
    const codes = (await Promise.all([create('a'), create('b'), create('c')])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([201, 400, 400]);
    expect(mockState.pools).toHaveLength(1);
  });

  it('an expired open pool no longer counts: not shown, and a new one can start', async () => {
    openPool({ expiresAt: new Date(Date.now() - HOUR) });
    expect((await call(getPoolsForItem, 'a', { params: { itemId: 'i1' } })).body.pools).toEqual([]);
    expect((await create()).statusCode).toBe(201);
  });

  it('a filled pool still blocks a new one after its end date', async () => {
    openPool({ status: 'FILLED', expiresAt: new Date(Date.now() - HOUR) });
    expect((await create()).statusCode).toBe(400);
  });

  it.each([
    ['an unpublished item', () => { mockState.item.draftStatus = 'DRAFT'; }],
    ['a hidden item', () => { mockState.item.isActive = false; }],
    ['an unpublished sale', () => { mockState.item.sale.status = 'DRAFT'; }],
    ['an item in no sale', () => { mockState.item.sale = null; }],
  ])('%s is not found', async (_name, change) => {
    change();
    expect((await create()).statusCode).toBe(404);
    openPool();
    expect((await join('a', 10)).statusCode).toBe(400);
    expect(mockState.participants).toHaveLength(0);
  });
});

describe('joining', () => {
  it('pledges that arrive together never pass the target, and the organizer is told once', async () => {
    openPool();
    const codes = (await Promise.all([join('a', 120), join('b', 120), join('c', 80), join('d', 80)])).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(2);
    expect(mockState.participants.reduce((sum, p) => sum + p.pledgeAmount, 0)).toBe(20000);
    expect(mockState.pools[0].status).toBe('FILLED');
    expect(mockSend).toHaveBeenCalledTimes(1);
    const mail = mockSend.mock.calls[0][0];
    expect(mail).toMatchObject({ to: 'owner@example.com', category: 'bulk', jobName: 'buyingPoolFilled' });
    expect(mail.html).toContain('Lamp &amp; &lt;i&gt;shade&lt;/i&gt;');
    expect((await join('e', 10)).statusCode).toBe(400);
  });

  it('the creator alone can not fill the pool; with someone else in it they can', async () => {
    openPool();
    expect((await join('maker', 200)).statusCode).toBe(400);
    expect((await join('a', 50)).statusCode).toBe(201);
    expect((await join('maker', 150)).body.pool.status).toBe('FILLED');
  });

  it.each([0, -5, 0.001, 'abc', null])('a pledge of %p is refused', async (amount) => {
    openPool();
    expect((await join('a', amount)).statusCode).toBe(400);
  });

  it('the same shopper joins once', async () => {
    openPool();
    const codes = (await Promise.all([join('a', 10), join('a', 10)])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([201, 400]);
  });
});

describe('cancelling', () => {
  it('happens once: one round of mail, each with that shopper\'s own pledge', async () => {
    openPool();
    await join('a', 25);
    await join('b', 40.5);
    const codes = (await Promise.all([cancel('maker'), cancel('owner')])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([200, 409]);
    expect(mockSend.mock.calls.map(([m]) => m.to)).toEqual(['a@example.com', 'b@example.com']);
    const [first, second] = mockSend.mock.calls.map(([m]) => m);
    expect(first.html).toContain('Your pledge of $25.00');
    expect(second.html).toContain('Your pledge of $40.50');
    expect(first.html).toContain('&lt;b&gt;Sam&lt;/b&gt;');
    expect(first).toMatchObject({ category: 'bulk', jobName: 'buyingPoolCancelled' });
  });

  it('one mail that fails does not stop the others', async () => {
    openPool();
    await join('a', 25);
    await join('b', 40);
    mockSend.mockRejectedValueOnce(new Error('refused')).mockResolvedValue({ sent: false, reason: 'daily_bulk_budget' });
    expect((await cancel('maker')).statusCode).toBe(200);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it.each(['CANCELLED', 'COMPLETED'])('a %s pool answers 409 and sends nothing', async (status) => {
    openPool({ status });
    expect((await cancel('maker')).statusCode).toBe(409);
    expect(mockState.pools[0].status).toBe(status);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

it('ten changes an hour per user, whatever address they come from', async () => {
  const hit = async (id: string, ip: string) => {
    let passed = false;
    const res: any = { setHeader: () => undefined, getHeader: () => undefined, headersSent: false, on: () => undefined };
    res.status = () => res;
    res.send = () => res;
    res.json = () => res;
    await (buyingPoolLimiter as any)({ user: { id }, ip, headers: {}, app: { get: () => undefined } }, res, () => { passed = true; });
    return passed;
  };
  const results: boolean[] = [];
  for (let i = 0; i < 11; i++) results.push(await hit('limit-user', `192.0.2.${i}`));
  expect(results).toEqual([...Array(10).fill(true), false]);
  expect(await hit('other-user', '192.0.2.1')).toBe(true);
});
