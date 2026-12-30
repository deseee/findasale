/**
 * 2026-10-13 public gates on the anonymous search surfaces:
 *  - GET /api/search, GET /api/search/categories/:category, POST /api/search/visual: item lists AND counts
 *    exclude items still inside an early-access window (evaluated against sample rows with the real where),
 *    and no sale select carries a street address, exact coordinates or entrance pin.
 *  - GET /api/search/random: SQL carries the embargo gates, and the radius filter runs on coarse coordinates.
 *  - itemSearchService (GET /api/items/search): every raw query carries the embargo gates, facets/categories too.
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
  item: { findMany: jest.fn(), count: jest.fn(), groupBy: jest.fn(), aggregate: jest.fn() },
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
jest.mock('../middleware/rateLimiter', () => ({
  __esModule: true,
  searchLimiter: (_q: unknown, _r: unknown, n: () => void) => n(),
}));

import searchRouter from '../routes/search';
import { searchItems, getItemCategories } from '../services/itemSearchService';
import { searchItemsHandler } from '../controllers/searchController';
import { optionalAuthenticate } from '../middleware/auth';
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
/** Applies only the AND gates of a where (relation filters / insensitive search are not evaluated here). */
const visibleIds = (where: any) => sampleRows.filter((r) => matchesWhere(r, { AND: where.AND })).map((r) => r.id).sort();

const LOCATION_KEYS = ['address', 'lat', 'lng', 'entranceLat', 'entranceLng', 'entranceNote'];
const expectNoLocation = (select: any) => {
  for (const k of LOCATION_KEYS) expect(select[k]).toBeUndefined();
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.item.findMany.mockResolvedValue([]);
  mockPrisma.item.count.mockResolvedValue(0);
  mockPrisma.item.groupBy.mockResolvedValue([]);
  mockPrisma.item.aggregate.mockResolvedValue({ _min: { price: null }, _max: { price: null } });
  mockPrisma.sale.findMany.mockResolvedValue([]);
  mockPrisma.organizer.findMany.mockResolvedValue([]);
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.$queryRawUnsafe.mockResolvedValue([{ count: 0 }]);
});

describe('GET /api/search (anonymous)', () => {
  it('item list excludes embargoed items and the sale selects carry no street-level location', async () => {
    const res = makeRes();
    await handler('get', '/')({ query: { q: 'chair' } }, res);
    expect(res.statusCode).toBe(200);
    const itemArgs = mockPrisma.item.findMany.mock.calls[0][0];
    expect(visibleIds(itemArgs.where)).toEqual(['oldRare', 'visible']);
    expectNoLocation(itemArgs.select.sale.select);
    expectNoLocation(mockPrisma.sale.findMany.mock.calls[0][0].select);
  });

  it('category browse excludes embargoed items from both the list and the total', async () => {
    const res = makeRes();
    await handler('get', '/categories/:category')({ params: { category: 'Furniture' }, query: {} }, res);
    expect(res.statusCode).toBe(200);
    const listWhere = mockPrisma.item.findMany.mock.calls[0][0].where;
    const countWhere = mockPrisma.item.count.mock.calls[0][0].where;
    expect(visibleIds(listWhere)).toEqual(['oldRare', 'visible']);
    expect(visibleIds(countWhere)).toEqual(['oldRare', 'visible']);
    expectNoLocation(mockPrisma.item.findMany.mock.calls[0][0].select.sale.select);
  });

  it('visual search excludes embargoed items', async () => {
    const res = makeRes();
    await handler('post', '/visual')({ file: { buffer: Buffer.from('x') } }, res);
    expect(res.statusCode).toBe(200);
    const args = mockPrisma.item.findMany.mock.calls[0][0];
    expect(visibleIds(args.where)).toEqual(['oldRare', 'visible']);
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
  const embargoBits = [
    '"earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW()',
    "i.rarity = 'LEGENDARY'",
    "i.rarity = 'RARE'",
    '"legendaryVisibleAt" > NOW()',
  ];

  it.each([
    ['full-text search', { q: 'lamp' }],
    ['filter-only listing', {}],
  ])('%s: the list query and the count query both carry the embargo gates', async (_label, query) => {
    mockPrisma.$queryRawUnsafe.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('COUNT(*)') ? [{ count: 0 }] : [])
    );
    await searchItems(query as any);
    const sqls = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => c[0] as string);
    expect(sqls.length).toBeGreaterThanOrEqual(2);
    for (const sql of sqls) for (const bit of embargoBits) expect(sql).toContain(bit);
  });

  it('facets and the category list count only non-embargoed items', async () => {
    await searchItems({});
    await getItemCategories();
    const wheres = [
      ...mockPrisma.item.groupBy.mock.calls.map((c: any[]) => c[0].where),
      ...mockPrisma.item.aggregate.mock.calls.map((c: any[]) => c[0].where),
    ];
    expect(wheres.length).toBe(4);
    for (const w of wheres) expect(visibleIds(w)).toEqual(['oldRare', 'visible']);
  });
});

describe('signed-in shoppers: their own early access, and nobody else gets their answer', () => {
  const PASS = { id: 'p', explorerRank: 'INITIATE', huntPassActive: true, huntPassExpiry: new Date(NOW + 86400000) };
  const SAGE = { id: 's', explorerRank: 'SAGE' }; // 4 hours ahead on Legendary items, none on Rare ones
  const NEWCOMER = { id: 'n', explorerRank: 'INITIATE' };
  const ALL = sampleRows.map((r) => r.id).sort();
  const PUBLIC = ['oldRare', 'visible'];
  const PRIVATE = ['Cache-Control', 'private, no-store'];

  it.each([
    ['a Hunt Pass', PASS, ALL],
    ['Sage rank', SAGE, ['legendaryNotYet', 'oldRare', 'visible']],
    ['no early access', NEWCOMER, PUBLIC],
  ])('GET /api/search with %s', async (_label, user, ids) => {
    const res = makeRes();
    await handler('get', '/')({ query: { q: 'chair' }, user }, res);
    expect(visibleIds(mockPrisma.item.findMany.mock.calls[0][0].where)).toEqual(ids);
    expect(res.set).toHaveBeenCalledWith(...PRIVATE);
    expect(mockPrisma.item.findMany.mock.calls[0][0].select.rarity).toBe(true); // the badge on the card
  });

  it.each([
    ['a Hunt Pass', PASS, ALL],
    ['Sage rank', SAGE, ['legendaryNotYet', 'oldRare', 'visible']],
    ['no early access', NEWCOMER, PUBLIC],
    ['nobody signed in', undefined, PUBLIC],
  ])('category browse and photo search with %s', async (_label, user, ids) => {
    for (const [method, path, req] of [
      ['get', '/categories/:category', { params: { category: 'Furniture' }, query: {} }],
      ['post', '/visual', { file: { buffer: Buffer.from('x') } }],
    ] as const) {
      mockPrisma.item.findMany.mockClear();
      const res = makeRes();
      await handler(method, path)({ ...req, user }, res);
      expect(res.statusCode).toBe(200);
      expect(visibleIds(mockPrisma.item.findMany.mock.calls[0][0].where)).toEqual(ids);
      expect(res.set.mock.calls).toEqual(user ? [PRIVATE] : []);
    }
    expect(visibleIds(mockPrisma.item.count.mock.calls[0][0].where)).toEqual(ids); // the total too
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

  it('GET /api/items/search passes the shopper to the list, the count and the facets', async () => {
    const seen = async (user?: unknown) => {
      jest.clearAllMocks();
      mockPrisma.$queryRawUnsafe.mockImplementation((sql: string) => Promise.resolve(sql.includes('COUNT(*)') ? [{ count: 0 }] : []));
      const res = makeRes();
      await searchItemsHandler({ query: { q: 'lamp' }, user } as any, res);
      expect(res.statusCode).toBe(200);
      return {
        cache: res.set.mock.calls,
        sqls: mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => c[0] as string) as string[],
        facets: mockPrisma.item.groupBy.mock.calls.map((c: any[]) => visibleIds(c[0].where)),
      };
    };
    const pass = await seen(PASS);
    expect(pass.cache).toEqual([PRIVATE]);
    expect(pass.sqls).toHaveLength(2);
    for (const sql of pass.sqls) expect(sql).not.toMatch(/earlyAccessUntil|INTERVAL/);
    expect(pass.facets).toEqual([ALL, ALL]);

    const sage = await seen(SAGE);
    expect(sage.cache).toEqual([PRIVATE]);
    for (const sql of sage.sqls) {
      expect(sql).toContain(`"legendaryVisibleAt" > NOW() + INTERVAL '4 hours'`);
      expect(sql).toContain(`INTERVAL '8 hours'`);
      expect(sql).toContain(`i.rarity = 'RARE' AND i."createdAt" > NOW() - INTERVAL '6 hours'`);
    }

    const visitor = await seen();
    expect(visitor.cache).toEqual([]); // the public answer keeps whatever caching the page asks for
    for (const sql of visitor.sqls) expect(sql).toContain('"legendaryVisibleAt" > NOW())');
    expect(visitor.facets).toEqual([PUBLIC, PUBLIC]);
  });

  it('every search reads who is asking', () => {
    for (const path of ['/', '/categories/:category', '/random', '/visual']) {
      expect(mockRoutes.find((r) => r.path === path)!.handlers).toContain(optionalAuthenticate);
    }
  });
});

describe('the rarity filter', () => {
  const rows = [row('common'), row('rare', { rarity: 'RARE' }), row('legendary', { rarity: 'LEGENDARY' }), row('marked', { isLegendary: true }), row('rareMarked', { rarity: 'RARE', isLegendary: true })];
  const cases: Array<[string, string[], string | null]> = [
    ['RARE', ['rare'], `AND i.rarity = 'RARE' AND i."isLegendary" = false`],
    ['LEGENDARY', ['legendary', 'marked', 'rareMarked'], `AND (i."isLegendary" = true OR i.rarity = 'LEGENDARY')`],
    ['rare_or_legendary', ['legendary', 'marked', 'rare', 'rareMarked'], `AND (i."isLegendary" = true OR i.rarity IN ('RARE', 'LEGENDARY'))`],
    ['something else', ['common', 'legendary', 'marked', 'rare', 'rareMarked'], null],
  ];

  it.each(cases)('%s', async (rarity, ids, sqlPart) => {
    await handler('get', '/')({ query: { q: 'chair', rarity } }, makeRes());
    const { where } = mockPrisma.item.findMany.mock.calls[0][0];
    expect(rows.filter((r) => matchesWhere(r, { AND: where.AND })).map((r) => r.id).sort()).toEqual(ids);

    mockPrisma.$queryRawUnsafe.mockClear();
    await searchItemsHandler({ query: { rarity } } as any, makeRes());
    const sqls: string[] = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => c[0]);
    expect(sqls.length).toBeGreaterThan(0);
    for (const sql of sqls) {
      if (sqlPart) expect(sql).toContain(sqlPart);
      else expect(sql).not.toContain('something');
    }
  });

  it('both searches answer Legendary for an item its organizer made Legendary', async () => {
    const marked = { id: 'm', title: 'Lamp', price: 45, rarity: 'UNCOMMON', isLegendary: true };
    mockPrisma.item.findMany.mockResolvedValue([marked]);
    const all = makeRes();
    await handler('get', '/')({ query: { q: 'lamp' } }, all);
    expect(all.body.items[0].rarity).toBe('LEGENDARY');
    expect(all.body.items[0]).not.toHaveProperty('isLegendary');

    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => (sql.includes('COUNT(*)') ? [{ count: 1 }] : [marked]));
    expect((await searchItems({ q: 'lamp' })).data[0].rarity).toBe('LEGENDARY');
  });
});
