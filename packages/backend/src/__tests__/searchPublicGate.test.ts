/**
 * 2026-10-13 public gates on the anonymous search surfaces:
 *  - POST /api/search/visual: the item list excludes items still inside an early-access window, kept in the inventory or
 *    deleted (evaluated against sample rows with the real where).
 *  - GET /api/search, GET /api/search/categories/:category, GET /api/items/search, GET /api/items/categories and
 *    GET /api/search/random: every raw query carries the embargo gates, for the lists, the counts and the filter counts,
 *    and only items those queries found are loaded. The radius filter of random runs on coarse coordinates.
 *  - A signed-in shopper gets their own rule in every one of those queries, and an answer no cache keeps.
 *  - No sale select carries a street address, exact coordinates or entrance pin.
 * Express Router is a recording stub; handlers are invoked directly. Prisma is a jest stand-in.
 */
const mockRoutes: Array<{ method: string; path: string; handlers: any[] }> = [];
jest.mock('express', () => {
  const Router = () => {
    const r: any = {};
    for (const m of ['get', 'post', 'put', 'delete', 'patch', 'use']) {
      r[m] = (path: unknown, ...handlers: any[]) => {
        mockRoutes.push({ method: m, path: String(path), handlers });
        return r;
      };
    }
    return r;
  };
  return { __esModule: true, default: { Router }, Router };
});

const mockPrisma: any = {
  item: { findMany: jest.fn() },
  sale: { findMany: jest.fn() },
  organizer: { findMany: jest.fn() },
  $queryRaw: jest.fn(),
  $queryRawUnsafe: jest.fn(),
};
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../services/cloudAIService', () => ({
  __esModule: true,
  getVisionLabels: jest.fn().mockResolvedValue({ detectedText: [], objectLabels: ['lamp'] }),
}));
jest.mock('../controllers/uploadController', () => ({ __esModule: true, upload: { single: () => (_q: unknown, _r: unknown, n: () => void) => n() } }));
jest.mock('../controllers/searchNotificationController', () => ({ __esModule: true, notifyOnSearch: jest.fn() }));
jest.mock('../services/unmetDemandService', () => ({ __esModule: true, captureUnmetDemand: jest.fn().mockResolvedValue(undefined) }));
const mockSearchLimiter = (_q: unknown, _r: unknown, n: () => void) => n();
jest.mock('../middleware/rateLimiter', () => ({
  __esModule: true,
  get searchLimiter() {
    return mockSearchLimiter;
  },
}));

import searchRouter from '../routes/search';
import { getItemCategories, notEmbargoedSql, publicItemsSql, searchItems } from '../services/itemSearchService';
import { searchItemsHandler } from '../controllers/searchController';
import { optionalAuthenticate } from '../middleware/auth';
import { parseRarityFilter, rarityWhere } from '../utils/rarityFilter';
import { matchesWhere } from './helpers/prismaWhereMatcher';

void searchRouter;

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: unknown) => {
    res.body = body;
    return res;
  });
  res.set = jest.fn(() => res);
  return res;
};

const handler = (method: string, path: string) => {
  const route = mockRoutes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`${method.toUpperCase()} ${path} not registered`);
  return route.handlers[route.handlers.length - 1] as (req: any, res: any) => Promise<unknown>;
};

const NOW = Date.now();
const hoursAgo = (h: number) => new Date(NOW - h * 3600000);
// Public, AVAILABLE fields: since 2026-10-13 status / PUBLIC_ITEM_FILTER are AND-ed (not spread) into the where.
const row = (id: string, over: Record<string, any> = {}) => ({
  id,
  isActive: true,
  status: 'AVAILABLE',
  draftStatus: 'PUBLISHED',
  listingType: 'FIXED',
  rarity: 'COMMON',
  createdAt: hoursAgo(48),
  earlyAccessUntil: null,
  isLegendary: false,
  legendaryVisibleAt: null,
  inInventory: false,
  deletedAt: null,
  ...over,
});
const sampleRows = [
  row('visible'),
  row('embargoed', { earlyAccessUntil: new Date(NOW + 3600000) }),
  row('freshRare', { rarity: 'RARE', createdAt: hoursAgo(1) }),
  row('freshLegendary', { rarity: 'LEGENDARY', createdAt: hoursAgo(3) }),
  row('legendaryNotYet', { isLegendary: true, legendaryVisibleAt: new Date(NOW + 3600000) }),
  row('oldRare', { rarity: 'RARE', createdAt: hoursAgo(10) }),
];
/** Not for sale to anyone, whatever pass or rank they have. */
const goneRows = [row('inInventory', { inInventory: true }), row('deleted', { deletedAt: hoursAgo(1) }), row('sold', { status: 'SOLD' })];
/** Applies only the AND gates of a where (relation filters / insensitive search are not evaluated here). */
const visibleIds = (where: any) => {
  const gates = where.AND.map(({ sale: _sale, ...gate }: any) => gate);
  return [...sampleRows, ...goneRows].filter((r) => matchesWhere(r, { AND: gates })).map((r) => r.id).sort();
};

const LOCATION_KEYS = ['address', 'lat', 'lng', 'entranceLat', 'entranceLng', 'entranceNote'];
const expectNoLocation = (select: any) => {
  for (const k of LOCATION_KEYS) expect(select[k]).toBeUndefined();
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.item.findMany.mockResolvedValue([]);
  mockPrisma.sale.findMany.mockResolvedValue([]);
  mockPrisma.organizer.findMany.mockResolvedValue([]);
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => (/GROUP BY/.test(sql) ? [] : [{ id: 'found', count: 1, saleId: 's' }]));
});

const embargoBits = [
  '"earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW()',
  "i.rarity = 'LEGENDARY'",
  "i.rarity = 'RARE'",
  '"legendaryVisibleAt" > NOW()',
];
/** Every raw query so far carries the gates. */
const expectGated = (atLeast: number) => {
  const sqls = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => c[0] as string);
  expect(sqls.length).toBeGreaterThanOrEqual(atLeast);
  for (const sql of sqls) for (const bit of embargoBits) expect(sql).toContain(bit);
};

describe('GET /api/search (anonymous)', () => {
  it('item list excludes embargoed items and the sale selects carry no street-level location', async () => {
    const res = makeRes();
    await handler('get', '/')({ query: { q: 'chair' } }, res);
    expect(res.statusCode).toBe(200);
    expectGated(4); // the test for the words, the list, the total and the sales
    const itemArgs = mockPrisma.item.findMany.mock.calls[0][0];
    expect(itemArgs.where).toEqual({ id: { in: ['found'] } });
    expectNoLocation(itemArgs.select.sale.select);
    expectNoLocation(mockPrisma.sale.findMany.mock.calls[0][0].select);
  });

  it('category browse excludes embargoed items from both the list and the total', async () => {
    const res = makeRes();
    await handler('get', '/categories/:category')({ params: { category: 'Furniture' }, query: {} }, res);
    expect(res.statusCode).toBe(200);
    expectGated(2);
    expect(mockPrisma.item.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['found'] } });
    expectNoLocation(mockPrisma.item.findMany.mock.calls[0][0].select.sale.select);
    expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 1, pages: 1 });
  });

  it('category browse opens every category a card stands for', async () => {
    const res = makeRes();
    await handler('get', '/categories/:category')({ params: { category: 'Kitchen:Tins' }, query: { also: 'Tins, Other|Art', page: '2' } }, res);
    expect(res.statusCode).toBe(200);
    for (const [, ...params] of mockPrisma.$queryRawUnsafe.mock.calls) for (const name of ['Kitchen:Tins', 'Tins, Other', 'Art']) expect(params).toContain(name);
  });

  it('category browse asks for each name once, a bounded number of them, and is rate limited', async () => {
    const also = [...Array.from({ length: 300 }, (_, i) => `Path ${i}`), 'path 1'].join('|');
    await handler('get', '/categories/:category')({ params: { category: 'PATH 0' }, query: { also } }, makeRes());
    const [, ...params] = mockPrisma.$queryRawUnsafe.mock.calls.find(([sql]: [string]) => sql.includes('COUNT('));
    const names = params.filter((value: string) => !/[:&,]%$/.test(value));
    expect(names).toHaveLength(100);
    expect(names.slice(0, 3)).toEqual(['PATH 0', 'Path 1', 'Path 2']);
    expect(mockRoutes.find((route) => route.path === '/categories/:category')!.handlers[0]).toBe(mockSearchLimiter);
  });

  it('visual search excludes embargoed items', async () => {
    const res = makeRes();
    await handler('post', '/visual')({ file: { buffer: Buffer.from('x') } }, res);
    expect(res.statusCode).toBe(200);
    const args = mockPrisma.item.findMany.mock.calls[0][0];
    expect(visibleIds(args.where)).toEqual(['oldRare', 'visible']);
    expect(args.where.AND).toContainEqual(expect.objectContaining({ sale: { deletedAt: null } }));
    expectNoLocation(args.select.sale.select);
  });

  it('random search SQL gates embargoed items and filters radius on coarse coordinates', async () => {
    const res = makeRes();
    await handler('get', '/random')({ query: { lat: '42.9634', lng: '-85.6681', radiusMiles: '5' } }, res);
    expect(res.statusCode).toBe(200);
    const sql: string = mockPrisma.$queryRaw.mock.calls[0][0].sql;
    expect(sql).toContain('"earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW()');
    expect(sql).toContain("i.rarity = 'LEGENDARY'");
    expect(sql).toContain("i.rarity = 'RARE'");
    expect(sql).toContain('"legendaryVisibleAt" > NOW()');
    expect(sql).toContain('ROUND(s.lat::numeric, 2)');
    expect(sql).toContain('ROUND(s.lng::numeric, 2)');
    expect(sql).not.toMatch(/radians\(s\.lat\)/);
    // Response shape never includes a street address
    expect(sql).not.toMatch(/s\.address/);
  });
});

describe('itemSearchService (GET /api/items/search)', () => {
  it.each([
    ['full-text search', { q: 'lamp' }],
    ['filter-only listing', {}],
  ])('%s: the list, the count and every filter count carry the embargo gates', async (_label, query) => {
    await searchItems(query as any);
    expectGated(5);
  });

  it('the category list counts only non-embargoed items', async () => {
    await getItemCategories();
    expectGated(1);
  });
});

describe('signed-in shoppers: their own early access, and nobody else gets their answer', () => {
  const PASS = { id: 'p', explorerRank: 'INITIATE', huntPassActive: true, huntPassExpiry: new Date(NOW + 86400000) };
  const SAGE = { id: 's', explorerRank: 'SAGE' }; // 4 hours ahead on Legendary items, none on Rare ones
  const NEWCOMER = { id: 'n', explorerRank: 'INITIATE' };
  const ALL = sampleRows.map((r) => r.id).sort();
  const PUBLIC = ['oldRare', 'visible'];
  const PRIVATE = ['Cache-Control', 'private, no-store'];

  /** The raw queries of one request, all of them about the items this shopper may see and nobody else's. */
  const sqlsFor = (user: unknown) => {
    const sqls: string[] = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => c[0]);
    for (const sql of sqls) {
      expect(sql).toContain(publicItemsSql(user));
      if (user === PASS) expect(sql).not.toMatch(/earlyAccessUntil|legendaryVisibleAt|INTERVAL/);
    }
    return sqls;
  };

  it('waits as long as the pass and the rank say (searchEarlyAccessDb.test.ts runs these on a real Postgres)', () => {
    expect(notEmbargoedSql(PASS)).toBe('');
    expect(notEmbargoedSql(NEWCOMER)).toBe(notEmbargoedSql());
    const sage = notEmbargoedSql(SAGE);
    expect(sage).toContain(`"legendaryVisibleAt" > NOW() + INTERVAL '4 hours'`);
    expect(sage).toContain(`i."legendaryVisibleAt" IS NULL AND i."createdAt" > NOW() - INTERVAL '8 hours'`);
    expect(sage).toContain(`i.rarity = 'RARE' AND i."createdAt" > NOW() - INTERVAL '6 hours'`);
    const nobody = notEmbargoedSql();
    expect(nobody).toContain('"legendaryVisibleAt" > NOW())');
    expect(nobody).toContain(`i."legendaryVisibleAt" IS NULL AND i."createdAt" > NOW() - INTERVAL '12 hours'`);
    // The time can be another than now, for the alerts
    expect(notEmbargoedSql(SAGE, '$1::timestamp')).toBe(sage.replace(/NOW\(\)/g, '$1::timestamp'));
  });

  it.each([
    ['a Hunt Pass', PASS],
    ['Sage rank', SAGE],
    ['no early access', NEWCOMER],
    ['nobody signed in', undefined],
  ])('GET /api/search with %s: the test for the words, the list, the total and the sales', async (_label, user) => {
    const res = makeRes();
    await handler('get', '/')({ query: { q: 'chair' }, user }, res);
    expect(res.statusCode).toBe(200);
    expect(sqlsFor(user)).toHaveLength(4);
    expect(res.set.mock.calls).toEqual(user ? [PRIVATE] : []);
    expect(mockPrisma.item.findMany.mock.calls[0][0].select.rarity).toBe(true); // the badge on the card
  });

  it.each([
    ['a Hunt Pass', PASS, ALL],
    ['Sage rank', SAGE, ['legendaryNotYet', 'oldRare', 'visible']],
    ['no early access', NEWCOMER, PUBLIC],
    ['nobody signed in', undefined, PUBLIC],
  ])('category browse and photo search with %s', async (_label, user, ids) => {
    const browse = makeRes();
    await handler('get', '/categories/:category')({ params: { category: 'Furniture' }, query: {}, user }, browse);
    expect(browse.statusCode).toBe(200);
    expect(sqlsFor(user)).toHaveLength(2); // the list and the total
    expect(browse.set.mock.calls).toEqual(user ? [PRIVATE] : []);

    mockPrisma.item.findMany.mockClear();
    const photo = makeRes();
    await handler('post', '/visual')({ file: { buffer: Buffer.from('x') }, user }, photo);
    expect(photo.statusCode).toBe(200);
    expect(visibleIds(mockPrisma.item.findMany.mock.calls[0][0].where)).toEqual(ids);
    expect(photo.set.mock.calls).toEqual(user ? [PRIVATE] : []);
  });

  it('GET /api/search/random uses the rule of item search for whoever asks', async () => {
    const run = async (user?: unknown) => {
      mockPrisma.$queryRaw.mockClear();
      const res = makeRes();
      await handler('get', '/random')({ query: {}, user }, res);
      expect(res.statusCode).toBe(200);
      return { sql: mockPrisma.$queryRaw.mock.calls[0][0].sql as string, cache: res.set.mock.calls };
    };
    const pass = await run(PASS);
    expect(pass.sql).not.toMatch(/earlyAccessUntil|INTERVAL/);
    expect(pass.sql).toContain('i."deletedAt" IS NULL'); // the other gates stay
    expect(pass.cache).toEqual([PRIVATE]);
    expect((await run(SAGE)).sql).toContain(`"legendaryVisibleAt" > NOW() + INTERVAL '4 hours'`);
    const visitor = await run();
    expect(visitor.sql).toContain('"legendaryVisibleAt" > NOW())');
    expect(visitor.cache).toEqual([]);
  });

  it('GET /api/items/search passes the shopper to the test for the words, the list, the count and every filter count', async () => {
    for (const user of [PASS, SAGE, NEWCOMER, undefined]) {
      mockPrisma.$queryRawUnsafe.mockClear();
      const res = makeRes();
      await searchItemsHandler({ query: { q: 'lamp' }, user } as any, res);
      expect(res.statusCode).toBe(200);
      expect(sqlsFor(user)).toHaveLength(6);
      expect(res.set.mock.calls).toEqual(user ? [PRIVATE] : []); // the public answer keeps whatever caching the page asks for
    }
  });

  it('the category list is the same for everyone, so it holds what the public may see', async () => {
    await getItemCategories();
    expect(sqlsFor(undefined)).toHaveLength(1);
  });

  it('every search reads who is asking', () => {
    for (const path of ['/', '/categories/:category', '/random', '/visual']) {
      expect(mockRoutes.find((r) => r.path === path)!.handlers).toContain(optionalAuthenticate);
    }
  });
});

describe('the rarity filter', () => {
  // searchEarlyAccessDb.test.ts runs the SQL parts; rarityWhere is the same rule for the saved search alerts
  const rows = [row('common'), row('rare', { rarity: 'RARE' }), row('legendary', { rarity: 'LEGENDARY' }), row('marked', { isLegendary: true }), row('rareMarked', { rarity: 'RARE', isLegendary: true })];
  const cases: Array<[string, string[], string | null]> = [
    ['RARE', ['rare'], `AND i.rarity = 'RARE' AND i."isLegendary" = false`],
    ['LEGENDARY', ['legendary', 'marked', 'rareMarked'], `AND (i."isLegendary" = true OR i.rarity = 'LEGENDARY')`],
    ['rare_or_legendary', ['legendary', 'marked', 'rare', 'rareMarked'], `AND (i."isLegendary" = true OR i.rarity IN ('RARE', 'LEGENDARY'))`],
    ['something else', ['common', 'legendary', 'marked', 'rare', 'rareMarked'], null],
  ];

  it.each(cases)('%s', async (rarity, ids, sqlPart) => {
    const filter = parseRarityFilter(rarity);
    expect(rows.filter((r) => !filter || matchesWhere(r, rarityWhere(filter))).map((r) => r.id).sort()).toEqual(ids);

    const parts = cases.flatMap(([, , part]) => part ?? []);
    const narrowed = (queries: number) => {
      // The test for the words asks about the text alone, so no filter is in it
      const sqls: string[] = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => c[0]).filter((sql: string) => !sql.includes('SELECT EXISTS'));
      expect(sqls).toHaveLength(queries);
      for (const sql of sqls) {
        expect(parts.filter((part) => sql.includes(part))).toEqual(sqlPart ? [sqlPart] : []);
        expect(sql).not.toContain('something');
      }
      mockPrisma.$queryRawUnsafe.mockClear();
    };
    await handler('get', '/')({ query: { q: 'chair', rarity } }, makeRes());
    narrowed(3); // the list, the total and the sales
    await searchItemsHandler({ query: { rarity } } as any, makeRes());
    narrowed(5); // the list, the total and the three filter counts
  });

  it('every search answers Legendary for an item its organizer made Legendary', async () => {
    const marked = { id: 'found', title: 'Lamp', price: 45, rarity: 'UNCOMMON', isLegendary: true };
    mockPrisma.item.findMany.mockResolvedValue([marked]);
    const all = makeRes();
    await handler('get', '/')({ query: { q: 'lamp' } }, all);
    expect(all.body.items[0].rarity).toBe('LEGENDARY');
    expect(all.body.items[0]).not.toHaveProperty('isLegendary');

    const browse = makeRes();
    await handler('get', '/categories/:category')({ params: { category: 'Lamps' }, query: {} }, browse);
    expect(browse.body.items[0].rarity).toBe('LEGENDARY');

    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => (/GROUP BY/.test(sql) ? [] : sql.includes('COUNT(*)') ? [{ count: 1 }] : [marked]));
    expect((await searchItems({ q: 'lamp' })).data[0].rarity).toBe('LEGENDARY');
  });
});
