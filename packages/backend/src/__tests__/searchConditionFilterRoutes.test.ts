/**
 * GET /api/search and the saved-search new-match check. The items, their total and the sales they are in come from
 * itemSearchService (itemSearchConditionFilter.test.ts has its SQL): here is what it is asked and what is made of the
 * answer. The new-match check filters with Prisma, and is held to what the search asks for the same filters.
 * Also GET /api/search sales: one query for every way a sale can match, so filters, order and paging hold for all.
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
  itemLegendaryHold: { findUnique: jest.fn() },
  organizer: { findMany: jest.fn().mockResolvedValue([]) },
  savedSearch: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../services/itemSearchService', () => ({ __esModule: true, searchItemIds: jest.fn(), newItemIdsFor: jest.fn(), newlyPublicFrom: () => null }));
jest.mock('../services/cloudAIService', () => ({ __esModule: true, getVisionLabels: jest.fn() }));
jest.mock('../controllers/uploadController', () => ({ __esModule: true, upload: { single: () => (_q: unknown, _r: unknown, n: () => void) => n() } }));
jest.mock('../controllers/searchNotificationController', () => ({ __esModule: true, notifyOnSearch: jest.fn() }));
jest.mock('../services/unmetDemandService', () => ({ __esModule: true, captureUnmetDemand: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../middleware/rateLimiter', () => ({
  __esModule: true,
  searchLimiter: (_q: unknown, _r: unknown, n: () => void) => n(),
}));

import searchRouter from '../routes/search';
import { checkNewMatches, getUserSavedSearches, updateSavedSearch } from '../controllers/savedSearchController';
import { newItemIdsFor, searchItemIds } from '../services/itemSearchService';
import { conditionFilterValues } from '../utils/conditionFilter';
import { categoryWhere } from '../utils/categoryFilter';
import { rarityWhere } from '../utils/rarityFilter';
import { captureUnmetDemand } from '../services/unmetDemandService';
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
  return res;
};

const searchHandler = () => {
  const route = mockRoutes.find((r) => r.method === 'get' && r.path === '/');
  if (!route) throw new Error('GET / not registered');
  return route.handlers[route.handlers.length - 1] as (req: any, res: any) => Promise<unknown>;
};

const search = searchItemIds as jest.Mock;
const NOTHING = { ids: [], total: 0, saleIds: [] };
/** What the last GET /api/search asked the item search. */
const itemQuery = () => search.mock.calls.at(-1)![0];

beforeEach(() => {
  jest.clearAllMocks();
  search.mockResolvedValue(NOTHING);
  (newItemIdsFor as jest.Mock).mockResolvedValue(['new1']);
  mockPrisma.item.findMany.mockResolvedValue([]);
  mockPrisma.sale.findMany.mockResolvedValue([]);
  mockPrisma.itemLegendaryHold.findUnique.mockResolvedValue(null); // no backfill marker; callers use .then/.catch on it
});

describe('GET /api/search items', () => {
  const run = async (query: Record<string, string> = {}) => {
    const res = makeRes();
    await searchHandler()({ query: { q: 'chair', type: 'items', ...query } }, res);
    expect(res.statusCode).toBe(200);
    return res.body;
  };

  it('sorts by the orders the item search has, and anything else is newest first', async () => {
    const orderFor = async (sortBy?: string) => {
      await run(sortBy ? { sortBy } : {});
      return itemQuery().sort;
    };
    for (const sort of ['ending_soon', 'price_asc', 'price_desc']) expect(await orderFor(sort)).toBe(sort);
    for (const value of [undefined, 'recent', 'relevance', 'sale.endDate', '__proto__']) expect(await orderFor(value)).toBe('newest');
  });

  it('hands on every filter, with cents as dollars, and leaves out one that is not asked for', async () => {
    await run({ priceMin: '1250', priceMax: '9900', condition: 'USED', rarity: 'legendary', category: 'Furniture', saleType: 'YARD', saleSubtype: 'moving', saleStatus: 'active', page: '3', limit: '5' });
    expect(search.mock.calls).toEqual([[
      {
        q: 'chair', category: 'Furniture', condition: 'USED', rarity: 'LEGENDARY', priceMin: 12.5, priceMax: 99, saleType: 'YARD', saleSubtype: 'moving', saleStatus: 'active',
        sort: 'newest', limit: 5, offset: 10, now: expect.any(Date),
      },
      { items: true, sales: false },
    ]]);
    await run();
    expect(itemQuery()).toEqual({ q: 'chair', sort: 'newest', limit: 10, offset: 0, now: expect.any(Date) });
  });

  it('hands on who is asking, and keeps their answer out of every cache', async () => {
    const user = { id: 'u1', explorerRank: 'SAGE' };
    const res = Object.assign(makeRes(), { set: jest.fn() });
    await searchHandler()({ query: { q: 'chair' }, user }, res);
    expect(res.statusCode).toBe(200);
    expect(itemQuery().viewer).toBe(user);
    expect(res.set.mock.calls).toEqual([['Cache-Control', 'private, no-store']]);
  });

  it('keeps the order of the search, whatever order the rows come in, with the total of all of them', async () => {
    search.mockResolvedValue({ ids: ['c', 'a', 'gone', 'b'], total: 37, saleIds: [] });
    mockPrisma.item.findMany.mockResolvedValue(['a', 'b', 'c'].map((id) => ({ id, price: '12.5', sale: null })));
    const body = await run();
    expect(mockPrisma.item.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['c', 'a', 'gone', 'b'] } });
    expect(body.items).toEqual(['c', 'a', 'b'].map((id) => ({ id, price: 12.5, sale: null })));
    expect(body.totalItems).toBe(37);
  });

  it('with nothing found no rows are loaded, and the total is 0', async () => {
    expect(await run()).toMatchObject({ items: [], totalItems: 0 });
    expect(mockPrisma.item.findMany).not.toHaveBeenCalled();
  });

  it('type=all holds the first page of items, their total and the sales; type=sales asks for no item list and has no total', async () => {
    expect(await run({ type: 'all', page: '2' })).toHaveProperty('totalItems', 0);
    expect(search.mock.calls.at(-1)).toEqual([expect.objectContaining({ offset: 0 }), { items: true, sales: true }]);
    const body = await run({ type: 'sales', page: '2' });
    expect(search.mock.calls.at(-1)![1]).toEqual({ items: false, sales: true });
    expect(body.items).toEqual([]);
    expect(body).not.toHaveProperty('totalItems');
  });
});

describe('GET /api/search sales', () => {
  const day = (n: number) => new Date(Date.now() + n * 86400000);
  const sale = (id: string, start: Date, end: Date, isOngoing = false) => ({ id, title: id, startDate: start, endDate: end, isOngoing, city: 'Springfield', state: 'IL', sourceName: null });
  const manySales = (n: number) => Array.from({ length: n }, (_, i) => sale(`s${i + 1}`, day(-1), day(1)));
  const run = async (query: Record<string, string> = {}) => {
    const res = makeRes();
    await searchHandler()({ query: { q: 'chair', type: 'sales', ...query } }, res);
    expect(res.statusCode).toBe(200);
    return res.body;
  };
  // The exact-name query has one gate more than the page's own query.
  const isExact = (args: any) => args.where.AND.length > 3;
  const argsOf = (exact: boolean) => mockPrisma.sale.findMany.mock.calls.map((c: any[]) => c[0]).filter((a: any) => isExact(a) === exact);
  const saleArgs = () => {
    expect(argsOf(false)).toHaveLength(1);
    return argsOf(false)[0];
  };
  const salesAre = (page: any[], exact: any[] = []) => mockPrisma.sale.findMany.mockImplementation(async (args: any) => (isExact(args) ? exact : page));
  const notEnded = { OR: [{ isOngoing: true }, { endDate: { gte: expect.any(Date) } }] };
  const textMatches = [
    ...['title', 'description', 'city'].map((field) => ({ [field]: { contains: 'chair', mode: 'insensitive' } })),
    { organizerId: { in: ['seller1'] } },
  ];
  // The sellers are looked up by name first; an exact name asks with `equals`.
  beforeEach(() => mockPrisma.organizer.findMany.mockImplementation(async ({ where }: any) => [{ id: where.businessName.equals ? 'exactSeller' : 'seller1' }]));

  it('text, seller and item matches share one OR in one query, beside the gate that leaves out sales that are over', async () => {
    search.mockResolvedValueOnce({ ...NOTHING, saleIds: ['a', 'b'] });
    await run();
    expect(saleArgs().where).toEqual({
      status: 'PUBLISHED',
      deletedAt: null,
      isInventoryContainer: false,
      AND: [notEnded, {}, { OR: [...textMatches, { id: { in: ['a', 'b'] } }] }],
    });
  });

  it('with no item match, only the text and the seller are searched', async () => {
    await run();
    expect(saleArgs().where.AND[2]).toEqual({ OR: textMatches });
  });

  it('sale type and subtype apply to every match, not only the ones by text', async () => {
    search.mockResolvedValueOnce({ ...NOTHING, saleIds: ['a'] });
    await run({ saleType: 'YARD', saleSubtype: 'moving' });
    const { where } = saleArgs();
    expect(where).toMatchObject({ saleType: 'YARD', saleSubtype: 'moving' });
    expect(where.OR).toBeUndefined();
    expect(where.AND[2].OR).toEqual([...textMatches, { id: { in: ['a'] } }]);
  });

  it('price, condition and category narrow the sales found by an item, with cents sent on as dollars', async () => {
    await run({ priceMin: '1250', priceMax: '9900', condition: 'USED', category: 'Furniture' });
    expect(search.mock.calls).toEqual([[expect.objectContaining({ q: 'chair', category: 'Furniture', condition: 'USED', priceMin: 12.5, priceMax: 99 }), { items: false, sales: true }]]);
    expect(saleArgs().where.AND[2]).toEqual({ OR: textMatches });
  });

  it('a state after the city is left out of the city match only', async () => {
    await run({ q: 'san diego, CA' });
    const { OR } = saleArgs().where.AND[2];
    expect(OR).toContainEqual({ city: { contains: 'san diego', mode: 'insensitive' } });
    expect(OR).toContainEqual({ title: { contains: 'san diego, CA', mode: 'insensitive' } });
  });

  it('asks for isOngoing, so a permanent shop is not shown with its old dates', async () => {
    await run();
    expect(saleArgs().select.isOngoing).toBe(true);
  });

  it('asks for no street address or map position', async () => {
    await run();
    for (const field of ['address', 'zip', 'lat', 'lng']) expect(saleArgs().select[field]).toBeUndefined();
  });

  describe('a sale or seller with exactly the searched name', () => {
    it('comes first on page 1, is not shown twice, and takes no place from the page', async () => {
      salesAre(manySales(4), [sale('old', day(-1), day(1)), sale('s2', day(-1), day(1))]);
      const body = await run({ limit: '3' });
      expect(body.sales.map((s: any) => s.id)).toEqual(['old', 's2', 's1', 's3']);
      expect(body.hasMoreSales).toBe(true);
      expect(saleArgs()).toMatchObject({ take: 4, skip: 0 });
    });

    it('is held to every filter the page is held to', async () => {
      search.mockResolvedValueOnce({ ...NOTHING, saleIds: ['a'] });
      await run({ q: ' chair ', saleType: 'YARD', saleSubtype: 'moving', saleStatus: 'active' });
      const [exact] = argsOf(true);
      const page = saleArgs();
      const name = { equals: 'chair', mode: 'insensitive' };
      expect(exact).toEqual({
        ...page,
        where: { ...page.where, AND: [...page.where.AND, { OR: [{ title: name }, { organizerId: { in: ['exactSeller'] } }] }] },
        take: 5,
        skip: 0,
      });
    });

    it('takes pattern characters in the search as themselves', async () => {
      const nameFor = async (q: string) => {
        mockPrisma.sale.findMany.mockClear();
        await run({ q });
        return argsOf(true)[0].where.AND[3].OR[0].title.equals;
      };
      expect(await nameFor('estate sale\\')).toBe('estate sale\\\\');
      expect(await nameFor('100%_off')).toBe('100\\%\\_off');
    });

    it('is asked for with type=all too, and not for ending soon, a later page or an items search', async () => {
      const asked = async (query: Record<string, string>) => {
        mockPrisma.sale.findMany.mockClear();
        await run(query);
        return argsOf(true).length;
      };
      expect(await asked({})).toBe(1);
      expect(await asked({ type: 'all' })).toBe(1);
      expect(await asked({ sortBy: 'ending_soon' })).toBe(0);
      expect(await asked({ page: '2' })).toBe(0);
      expect(await asked({ type: 'items' })).toBe(0);
    });
  });

  describe('asOf, the time page 1 was made for', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
    const heldAgainst = () => saleArgs().where.AND[0].OR[1].endDate.gte.toISOString();
    const isNow = (iso: string) => Math.abs(Date.now() - Date.parse(iso)) < 5000;

    it('page 1 says what time it was made for', async () => {
      const body = await run();
      expect(isNow(body.asOf)).toBe(true);
      expect(body.asOf).toBe(heldAgainst());
    });

    it('a later page is held against that time, for the dates and the status, and passes it on', async () => {
      const asOf = ago(50);
      const time = new Date(asOf);
      const body = await run({ page: '2', saleStatus: 'active', asOf });
      expect(body.asOf).toBe(asOf);
      expect(saleArgs().where.AND.slice(0, 2)).toEqual([
        { OR: [{ isOngoing: true }, { endDate: { gte: time } }] },
        { OR: [{ isOngoing: true }, { startDate: { lte: time }, endDate: { gte: time } }] },
      ]);
      mockPrisma.sale.findMany.mockClear();
      await run({ page: '2', saleStatus: 'upcoming', asOf });
      expect(saleArgs().where.AND[1]).toEqual({ isOngoing: false, startDate: { gt: time } });
    });

    it('a time over an hour old, a time ahead or no time at all is ignored', async () => {
      for (const asOf of [ago(61), ago(-5), 'yesterday', '']) {
        mockPrisma.sale.findMany.mockClear();
        const body = await run({ page: '2', asOf });
        expect(isNow(heldAgainst())).toBe(true);
        expect(body.asOf).toBe(heldAgainst());
      }
    });

    it('the items are held against the same time', async () => {
      const asOf = ago(50);
      await run({ type: 'items', asOf });
      expect(itemQuery().now.toISOString()).toBe(asOf);
      const body = await run({ type: 'all', asOf: ago(61) });
      expect(itemQuery().now.toISOString()).toBe(body.asOf);
      expect(isNow(body.asOf)).toBe(true);
    });
  });

  it('an items search asks for no sales', async () => {
    const body = await run({ type: 'items' });
    expect(mockPrisma.sale.findMany).not.toHaveBeenCalled();
    expect(body).toMatchObject({ sales: [], hasMoreSales: false });
  });

  describe('sale status', () => {
    const rows = [
      sale('running', day(-1), day(1)),
      sale('coming', day(2), day(3)),
      sale('over', day(-3), day(-2)),
      sale('shop', day(-90), day(-60), true),
      sale('shopDatedAhead', day(2), day(3), true),
    ];
    // The text part is left out: the matcher has no `contains`, and every row stands for a sale that matched.
    const saleIds = (saleStatus: string) => run({ type: 'all', saleStatus }).then(() => {
      const [gate, status] = saleArgs().where.AND;
      return rows.filter((r) => matchesWhere(r, { AND: [gate, status] })).map((r) => r.id);
    });

    it('active: running sales and permanent shops, whatever dates a shop holds, for sales and items', async () => {
      expect(await saleIds('active')).toEqual(['running', 'shop', 'shopDatedAhead']);
      expect(itemQuery().saleStatus).toBe('active');
    });

    it('upcoming: sales that have not started, and never a permanent shop, for sales and items', async () => {
      expect(await saleIds('upcoming')).toEqual(['coming']);
      expect(itemQuery().saleStatus).toBe('upcoming');
    });

    it('all: every sale that is not over', async () => {
      expect(await saleIds('all')).toEqual(['running', 'coming', 'shop', 'shopDatedAhead']);
      expect(itemQuery().saleStatus).toBeUndefined();
      await run({ type: 'items', saleStatus: 'over' });
      expect(itemQuery().saleStatus).toBeUndefined();
    });

    it('works together with ending soon on items', async () => {
      await run({ type: 'items', saleStatus: 'upcoming', sortBy: 'ending_soon' });
      expect(itemQuery()).toMatchObject({ saleStatus: 'upcoming', sort: 'ending_soon' });
    });
  });

  it('ending soon puts the sale that ends first at the top and permanent shops last; every other sort is newest first', async () => {
    const orderFor = async (sortBy?: string) => {
      mockPrisma.sale.findMany.mockClear();
      await run(sortBy ? { sortBy } : {});
      return saleArgs().orderBy;
    };
    expect(await orderFor('ending_soon')).toEqual([{ isOngoing: 'asc' }, { endDate: 'asc' }, { id: 'asc' }]);
    for (const value of [undefined, 'recent', 'price_asc', 'price_desc']) expect(await orderFor(value)).toEqual([{ createdAt: 'desc' }, { id: 'asc' }]);
  });

  it('sends one page in the order of the query, and says when there are more', async () => {
    salesAre(manySales(4));
    const more = await run({ limit: '3' });
    expect(saleArgs()).toMatchObject({ take: 4, skip: 0 });
    expect(more.sales.map((s: any) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(more.hasMoreSales).toBe(true);

    salesAre(manySales(3));
    mockPrisma.sale.findMany.mockClear();
    const last = await run({ limit: '3' });
    expect(last.sales).toHaveLength(3);
    expect(last.hasMoreSales).toBe(false);
  });

  it('page 2 starts after page 1', async () => {
    await run({ page: '2', limit: '3' });
    expect(saleArgs()).toMatchObject({ take: 4, skip: 3 });
  });

  it('type=all always holds the first sales page', async () => {
    await run({ type: 'all', page: '2', limit: '3' });
    expect(saleArgs()).toMatchObject({ take: 4, skip: 0 });
  });

  it('a search with few results is noted once, not again for each later page', async () => {
    await run({ page: '2' });
    expect(captureUnmetDemand).not.toHaveBeenCalled();
    await run();
    expect(captureUnmetDemand).toHaveBeenCalledTimes(1);
    expect(captureUnmetDemand).toHaveBeenCalledWith('chair', 'chair', null, 0);
  });
});

describe('GET /api/search condition filter', () => {
  const run = async (condition?: string) => {
    const res = makeRes();
    await searchHandler()({ query: { q: 'chair', type: 'items', ...(condition !== undefined ? { condition } : {}) } }, res);
    expect(res.statusCode).toBe(200);
    return conditionFilterValues(itemQuery().condition); // what the item search looks for
  };

  it('USED matches USED and the legacy used words', async () => {
    const values = await run('USED');
    expect(values).toEqual(expect.arrayContaining(['USED', 'LIKE_NEW', 'GOOD', 'FAIR', 'EXCELLENT']));
    expect(values).not.toContain('NEW');
  });

  it('old bookmarked values still work: Excellent and Very Good read as Used, Poor reads as Parts / Repair', async () => {
    expect(await run('Excellent')).toContain('USED');
    expect(await run('Very Good')).toContain('USED');
    const poor = await run('Poor');
    expect(poor).toEqual(expect.arrayContaining(['PARTS_OR_REPAIR', 'POOR']));
    expect(poor).not.toContain('USED');
  });

  it('NEW does not pick up LIKE_NEW rows', async () => {
    expect(await run('NEW')).toEqual(['NEW']);
  });

  it('no condition adds no condition filter', async () => {
    expect(await run()).toBeNull();
  });
});

describe('saved-search new-match check condition filter', () => {
  it('applies the same canonical-plus-legacy match', async () => {
    mockPrisma.savedSearch.findMany.mockResolvedValue([
      { id: 'ss1', name: 'Chairs', userId: 'u1', createdAt: new Date('2026-01-01'), lastNotifiedAt: null, filters: { q: 'chair', condition: 'Excellent' } },
    ]);
    mockPrisma.item.findMany.mockResolvedValue([]);
    mockPrisma.savedSearch.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.savedSearch.update.mockResolvedValue({});
    const res = makeRes();
    await checkNewMatches({ user: { id: 'u1' } } as any, res);
    expect(mockPrisma.item.findMany).toHaveBeenCalledTimes(1);
    const where = mockPrisma.item.findMany.mock.calls[0][0].where;
    expect(where.condition.mode).toBe('insensitive');
    expect(where.condition.in).toEqual(expect.arrayContaining(['USED', 'LIKE_NEW']));
  });
});

describe('saved-search new-match check asks for what the search page would show', () => {
  /** The item filter of the alert for these saved filters. */
  const alertWhere = async (filters: Record<string, unknown>) => {
    mockPrisma.savedSearch.findMany.mockResolvedValue([
      { id: 'ss1', name: 'Chairs', userId: 'u1', createdAt: new Date('2026-01-01'), lastNotifiedAt: null, filters: { q: 'chair', pricesIn: 'cents', ...filters } },
    ]);
    mockPrisma.savedSearch.update.mockResolvedValue({});
    mockPrisma.item.findMany.mockClear();
    const res = makeRes();
    await checkNewMatches({ user: { id: 'u1' } } as any, res);
    expect(res.statusCode).toBe(200);
    return mockPrisma.item.findMany.mock.calls[0][0].where;
  };
  /** What GET /api/search asks the item search for the same filters. */
  const searched = async (filters: Record<string, unknown>) => {
    const res = makeRes();
    await searchHandler()({ query: { q: 'chair', type: 'items', ...filters } }, res);
    expect(res.statusCode).toBe(200);
    return itemQuery();
  };

  it('the text is looked for by the item search, among the items listed since the last check', async () => {
    const where = await alertWhere({ q: ' lamp ' });
    expect((newItemIdsFor as jest.Mock).mock.calls.at(-1)).toEqual(['lamp', new Date('2026-01-01'), { id: 'u1' }, null, { everything: false, headStartHours: 0 }]);
    expect(where.AND).toContainEqual({ id: { in: ['new1'] } });
    expect(where.OR).toBeUndefined(); // no second way of matching the text beside it
    (newItemIdsFor as jest.Mock).mockClear();
    const noText = await alertWhere({ q: ' ', category: 'home' });
    expect(newItemIdsFor).not.toHaveBeenCalled();
    expect(JSON.stringify(noText)).not.toContain('"id"');
  });

  it('a saved rarity means the same as in the search', async () => {
    expect((await alertWhere({ rarity: 'RARE' })).AND).toContainEqual(rarityWhere('RARE'));
    expect((await searched({ rarity: 'RARE' })).rarity).toBe('RARE');
    for (const rarity of ['shiny', '']) {
      expect((await alertWhere({ rarity })).AND).toHaveLength((await alertWhere({})).AND.length);
      expect((await searched({ rarity })).rarity).toBeUndefined();
    }
  });

  it('a category covers the longer stored names, as in the search', async () => {
    expect((await alertWhere({ category: 'home' })).AND).toContainEqual(categoryWhere('home'));
    expect((await searched({ category: 'home' })).category).toBe('home');
    for (const category of [undefined, null, '', ' ']) expect(JSON.stringify(await alertWhere({ category }))).not.toContain('category');
  });

  it('never announces an item that sits in the inventory or was deleted, or one of a deleted sale', async () => {
    expect((await alertWhere({})).AND).toContainEqual({ inInventory: false, deletedAt: null, sale: { deletedAt: null } });
  });

  it('saved prices are cents, and items are priced in dollars', async () => {
    expect((await alertWhere({ priceMin: 2000, priceMax: 9950 })).price).toEqual({ gte: 20, lte: 99.5 });
    expect((await alertWhere({ priceMin: 0 })).price).toEqual({ gte: 0 });
    expect((await alertWhere({ priceMax: '5000' })).price).toEqual({ lte: 50 });
    expect((await alertWhere({ priceMin: null, priceMax: '' })).price).toBeUndefined();
  });

  it('the same saved prices give the same price filter as the search', async () => {
    for (const filters of [{ priceMin: 2000 }, { priceMax: 9950 }, { priceMin: 2050, priceMax: 5000 }]) {
      const { gte, lte } = (await alertWhere(filters)).price;
      const { priceMin, priceMax } = await searched(filters);
      expect([gte, lte]).toEqual([priceMin, priceMax]);
    }
  });

  it('a search saved without its unit holds dollars where the price is not whole hundreds, the same in the alert, the list and the answer to a change', async () => {
    const old = { pricesIn: undefined };
    const marked = { pricesIn: 'cents' };
    const cases: Array<[Record<string, unknown>, unknown, unknown, number]> = [
      // saved unit, stored, cents in the list, dollars in the alert
      [old, 20, 2000, 20],
      [old, '20', 2000, 20],
      [old, 19.99, 1999, 19.99],
      [old, 2000, 2000, 20],
      [old, '5000', '5000', 50],
      [old, 0, 0, 0],
      [marked, 20, 20, 0.2],
      [marked, 2050, 2050, 20.5],
    ];
    for (const [unit, priceMin, cents, dollars] of cases) {
      expect((await alertWhere({ priceMin, priceMax: null, ...unit })).price).toEqual({ gte: dollars });

      const stored = { id: 'ss1', name: 'Chairs', userId: 'u1', filters: { q: 'chair', priceMin, priceMax: '', ...unit } };
      const read = { ...stored, filters: { q: 'chair', priceMin: cents, priceMax: '', ...unit } };
      mockPrisma.savedSearch.findMany.mockResolvedValue([stored]);
      const list = makeRes();
      await getUserSavedSearches({ user: { id: 'u1' } } as any, list);
      expect(list.body.savedSearches).toEqual([read]);

      mockPrisma.savedSearch.findUnique.mockResolvedValue(stored);
      mockPrisma.savedSearch.update.mockResolvedValue(stored);
      const patched = makeRes();
      await updateSavedSearch({ user: { id: 'u1' }, params: { id: 'ss1' }, body: { notifyOnNew: true } } as any, patched);
      expect(patched.body.savedSearch).toEqual(read);
      expect(mockPrisma.savedSearch.update.mock.calls.at(-1)![0].data).toEqual({ notifyOnNew: true }); // the row keeps its price
    }
  });

  it('sale type and subtype narrow the alert', async () => {
    expect((await alertWhere({ saleType: 'YARD', saleSubtype: 'moving' })).sale).toEqual({ status: 'PUBLISHED', deletedAt: null, saleType: 'YARD', saleSubtype: 'moving' });
    expect((await alertWhere({ saleType: 'YARD', saleStatus: 'upcoming' })).sale).toMatchObject({ saleType: 'YARD', isOngoing: false });
    expect((await alertWhere({ saleType: '' })).sale).toEqual({ status: 'PUBLISHED', deletedAt: null });
  });

  it('sale type and subtype narrow the items of the search the same way', async () => {
    const filters = { saleType: 'YARD', saleSubtype: 'moving' };
    expect(await searched(filters)).toMatchObject(filters);
    expect((await alertWhere(filters)).sale).toMatchObject(filters);
  });

  it('active and upcoming mean the same as in the search, permanent shops included', async () => {
    const day = (n: number) => new Date(Date.now() + n * 86400000);
    const rows = [
      { id: 'running', startDate: day(-1), endDate: day(1), isOngoing: false },
      { id: 'over', startDate: day(-3), endDate: day(-2), isOngoing: false },
      { id: 'coming', startDate: day(2), endDate: day(3), isOngoing: false },
      { id: 'shop', startDate: day(-90), endDate: day(-60), isOngoing: true },
      { id: 'shopDatedAhead', startDate: day(5), endDate: day(6), isOngoing: true },
    ].map((row) => ({ ...row, status: 'PUBLISHED' }));
    const ids = (where: any) => rows.filter((row) => matchesWhere(row, where.sale)).map((row) => row.id);
    const expected: Record<string, string[]> = {
      active: ['running', 'shop', 'shopDatedAhead'],
      upcoming: ['coming'],
      all: rows.map((row) => row.id),
    };
    for (const [saleStatus, sales] of Object.entries(expected)) {
      expect(ids(await alertWhere({ saleStatus }))).toEqual(sales);
      expect((await searched({ saleStatus })).saleStatus).toBe(saleStatus === 'all' ? undefined : saleStatus);
    }
  });
});
