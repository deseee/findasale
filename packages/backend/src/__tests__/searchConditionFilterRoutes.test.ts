/**
 * Shopper condition filter on the two Prisma-based paths: GET /api/search (items) and the saved-search
 * new-match check. A condition filter must match the canonical value AND legacy stored words (LIKE_NEW, GOOD,
 * FAIR, POOR, ...), case-insensitively, so old rows and old bookmarked links still resolve.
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
  organizer: { findMany: jest.fn() },
  savedSearch: { findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../services/itemSearchService', () => ({ __esModule: true, searchItems: jest.fn().mockResolvedValue({ data: [] }) }));
jest.mock('../services/cloudAIService', () => ({ __esModule: true, getVisionLabels: jest.fn() }));
jest.mock('../controllers/uploadController', () => ({ __esModule: true, upload: { single: () => (_q: unknown, _r: unknown, n: () => void) => n() } }));
jest.mock('../controllers/searchNotificationController', () => ({ __esModule: true, notifyOnSearch: jest.fn() }));
jest.mock('../services/unmetDemandService', () => ({ __esModule: true, captureUnmetDemand: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../middleware/rateLimiter', () => ({
  __esModule: true,
  searchLimiter: (_q: unknown, _r: unknown, n: () => void) => n(),
}));

import searchRouter from '../routes/search';
import { checkNewMatches } from '../controllers/savedSearchController';
import { searchItems } from '../services/itemSearchService';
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

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.item.findMany.mockResolvedValue([]);
  mockPrisma.sale.findMany.mockResolvedValue([]);
  mockPrisma.organizer.findMany.mockResolvedValue([]);
});

describe('GET /api/search item sort', () => {
  const orderFor = async (sortBy?: string) => {
    mockPrisma.item.findMany.mockClear();
    const res = makeRes();
    await searchHandler()({ query: { q: 'chair', type: 'items', ...(sortBy ? { sortBy } : {}) } }, res);
    expect(res.statusCode).toBe(200);
    return mockPrisma.item.findMany.mock.calls[0][0].orderBy;
  };

  it('ending soon sorts by the sale the item is in, in the nested form Prisma takes', async () => {
    expect(await orderFor('ending_soon')).toEqual([{ sale: { isOngoing: 'asc' } }, { sale: { endDate: 'asc' } }, { createdAt: 'desc' }]);
  });

  it('ending soon leaves out items of a sale that is over; other sorts keep the filter they had', async () => {
    await orderFor('ending_soon');
    expect(mockPrisma.item.findMany.mock.calls[0][0].where.sale).toEqual({
      status: 'PUBLISHED',
      AND: [{ OR: [{ isOngoing: true }, { endDate: { gte: expect.any(Date) } }] }],
    });
    await orderFor('recent');
    expect(mockPrisma.item.findMany.mock.calls[0][0].where.sale).toEqual({ status: 'PUBLISHED' });
  });

  it('the other sorts are known item fields, and anything else is newest first', async () => {
    expect(await orderFor('price_asc')).toEqual({ price: 'asc' });
    expect(await orderFor('price_desc')).toEqual({ price: 'desc' });
    for (const value of [undefined, 'recent', 'sale.endDate', '__proto__']) expect(await orderFor(value)).toEqual({ createdAt: 'desc' });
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
  const saleArgs = () => {
    expect(mockPrisma.sale.findMany).toHaveBeenCalledTimes(1);
    return mockPrisma.sale.findMany.mock.calls[0][0];
  };
  const notEnded = { OR: [{ isOngoing: true }, { endDate: { gte: expect.any(Date) } }] };
  const textMatches = ['title', 'description', 'city'].map((field) => ({ [field]: { contains: 'chair', mode: 'insensitive' } }));

  it('text, seller and item matches share one OR in one query, beside the gate that leaves out sales that are over', async () => {
    mockPrisma.organizer.findMany.mockResolvedValue([{ id: 'org1' }, { id: 'org2' }]);
    (searchItems as jest.Mock).mockResolvedValueOnce({ data: [{ saleId: 'a' }, { saleId: 'b' }, { saleId: 'a' }, { saleId: null }] });
    await run();
    expect(saleArgs().where).toEqual({
      status: 'PUBLISHED',
      deletedAt: null,
      isInventoryContainer: false,
      AND: [notEnded, {}, { OR: [...textMatches, { organizerId: { in: ['org1', 'org2'] } }, { id: { in: ['a', 'b'] } }] }],
    });
  });

  it('with no seller or item match, only the text is searched', async () => {
    await run();
    expect(saleArgs().where.AND[2]).toEqual({ OR: textMatches });
  });

  it('sale type and subtype apply to every match, not only the ones by text', async () => {
    mockPrisma.organizer.findMany.mockResolvedValue([{ id: 'org1' }]);
    (searchItems as jest.Mock).mockResolvedValueOnce({ data: [{ saleId: 'a' }] });
    await run({ saleType: 'YARD', saleSubtype: 'moving' });
    const { where } = saleArgs();
    expect(where).toMatchObject({ saleType: 'YARD', saleSubtype: 'moving' });
    expect(where.OR).toBeUndefined();
    expect(where.AND[2].OR).toEqual(expect.arrayContaining([{ organizerId: { in: ['org1'] } }, { id: { in: ['a'] } }]));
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
    const itemSaleIds = () => {
      const { AND } = mockPrisma.item.findMany.mock.calls[0][0].where.sale;
      return rows.filter((r) => matchesWhere(r, { AND })).map((r) => r.id);
    };

    it('active: running sales and permanent shops, whatever dates a shop holds, for sales and items', async () => {
      expect(await saleIds('active')).toEqual(['running', 'shop', 'shopDatedAhead']);
      expect(itemSaleIds()).toEqual(['running', 'shop', 'shopDatedAhead']);
    });

    it('upcoming: sales that have not started, and never a permanent shop, for sales and items', async () => {
      expect(await saleIds('upcoming')).toEqual(['coming']);
      expect(itemSaleIds()).toEqual(['coming']);
    });

    it('all: every sale that is not over', async () => {
      expect(await saleIds('all')).toEqual(['running', 'coming', 'shop', 'shopDatedAhead']);
      expect(mockPrisma.item.findMany.mock.calls[0][0].where.sale).toEqual({ status: 'PUBLISHED' });
    });

    it('works together with ending soon on items', async () => {
      await run({ type: 'items', saleStatus: 'upcoming', sortBy: 'ending_soon' });
      expect(mockPrisma.item.findMany.mock.calls[0][0].where.sale).toEqual({
        status: 'PUBLISHED',
        AND: [notEnded, { isOngoing: false, startDate: { gt: expect.any(Date) } }],
      });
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
    mockPrisma.sale.findMany.mockResolvedValue(manySales(4));
    const more = await run({ limit: '3' });
    expect(saleArgs()).toMatchObject({ take: 4, skip: 0 });
    expect(more.sales.map((s: any) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(more.hasMoreSales).toBe(true);

    mockPrisma.sale.findMany.mockResolvedValue(manySales(3));
    const last = await run({ limit: '3' });
    expect(last.sales).toHaveLength(3);
    expect(last.hasMoreSales).toBe(false);
  });

  it('page 2 starts after page 1', async () => {
    await run({ page: '2', limit: '3' });
    expect(saleArgs()).toMatchObject({ take: 4, skip: 3 });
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
    return mockPrisma.item.findMany.mock.calls[0][0].where;
  };

  it('USED matches USED and the legacy used words, case-insensitively', async () => {
    const where = await run('USED');
    expect(where.condition.mode).toBe('insensitive');
    expect(where.condition.in).toEqual(expect.arrayContaining(['USED', 'LIKE_NEW', 'GOOD', 'FAIR', 'EXCELLENT']));
    expect(where.condition.in).not.toContain('NEW');
    expect(where.condition.equals).toBeUndefined();
  });

  it('old bookmarked values still work: Excellent and Very Good read as Used, Poor reads as Parts / Repair', async () => {
    expect((await run('Excellent')).condition.in).toContain('USED');
    mockPrisma.item.findMany.mockClear();
    expect((await run('Very Good')).condition.in).toContain('USED');
    mockPrisma.item.findMany.mockClear();
    const poor = (await run('Poor')).condition.in;
    expect(poor).toEqual(expect.arrayContaining(['PARTS_OR_REPAIR', 'POOR']));
    expect(poor).not.toContain('USED');
  });

  it('NEW does not pick up LIKE_NEW rows', async () => {
    expect((await run('NEW')).condition.in).toEqual(['NEW']);
  });

  it('no condition adds no condition filter', async () => {
    expect((await run()).condition).toBeUndefined();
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
