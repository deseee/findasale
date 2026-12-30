/**
 * Items search (GET /api/items/search service): the shopper condition filter matches canonical AND legacy stored
 * values, the SQL stays parameterized, and the condition facet is folded onto the canonical four.
 * Prisma is a jest stand-in (no database).
 */
const mockPrisma: any = {
  $queryRawUnsafe: jest.fn(),
  item: { groupBy: jest.fn(), aggregate: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));

import { searchItems, searchItemSaleIds } from '../services/itemSearchService';
import { searchItemsHandler } from '../controllers/searchController';

const sqlOf = (call: any[]) => String(call[0]);
const paramsOf = (call: any[]) => call.slice(1);

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => (/COUNT\(\*\)/.test(sql) ? [{ count: 1 }] : []));
  mockPrisma.item.groupBy.mockImplementation(async (args: any) =>
    args.by[0] === 'condition'
      ? [
          { condition: 'USED', _count: { id: 10 } },
          { condition: 'GOOD', _count: { id: 3 } },
          { condition: 'LIKE_NEW', _count: { id: 2 } },
          { condition: 'NEW', _count: { id: 4 } },
          { condition: 'POOR', _count: { id: 1 } },
        ]
      : [],
  );
  mockPrisma.item.aggregate.mockResolvedValue({ _min: { price: null }, _max: { price: null } });
});

describe('searchItems condition filter', () => {
  it('filteredSearch (no q): USED matches USED and the legacy used words with bound parameters', async () => {
    await searchItems({ condition: 'USED' });
    const call = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => !/COUNT\(\*\)/.test(sqlOf(c)))!;
    const sql = sqlOf(call);
    expect(sql).toMatch(/AND UPPER\(i\.condition\) IN \(\$1(, \$\d+)+\)/);
    expect(sql).not.toMatch(/i\.condition ILIKE/);
    const params = paramsOf(call);
    for (const stored of ['USED', 'LIKE_NEW', 'GOOD', 'FAIR', 'EXCELLENT']) expect(params).toContain(stored);
    expect(params).not.toContain('NEW');
    // The user value is never interpolated into the SQL text.
    expect(sql).not.toContain('LIKE_NEW');
  });

  it('a legacy bookmarked value resolves to the canonical condition (excellent -> USED, poor -> PARTS_OR_REPAIR)', async () => {
    await searchItems({ condition: 'excellent' });
    let call = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => !/COUNT\(\*\)/.test(sqlOf(c)))!;
    expect(paramsOf(call)).toEqual(expect.arrayContaining(['USED', 'LIKE_NEW']));

    mockPrisma.$queryRawUnsafe.mockClear();
    await searchItems({ condition: 'Poor' });
    call = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => !/COUNT\(\*\)/.test(sqlOf(c)))!;
    expect(paramsOf(call)).toEqual(expect.arrayContaining(['PARTS_OR_REPAIR', 'POOR']));
    expect(paramsOf(call)).not.toContain('USED');
  });

  it('placeholder numbering stays consistent when other filters come before and after the condition', async () => {
    await searchItems({ condition: 'NEW', category: 'Furniture', priceMin: 5, limit: 10, offset: 0 });
    const call = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => !/COUNT\(\*\)/.test(sqlOf(c)))!;
    const sql = sqlOf(call);
    const params = paramsOf(call);
    expect(sql).toContain('AND i.category ILIKE $1');
    expect(sql).toContain('AND UPPER(i.condition) IN ($2)');
    expect(sql).toContain('AND i.price >= $3');
    expect(sql).toContain('LIMIT $4 OFFSET $5');
    expect(params).toEqual(['Furniture', 'NEW', 5, 10, 0]);
  });

  it('text search (ftsSearch) applies the same condition clause', async () => {
    await searchItems({ q: 'chair', condition: 'REFURBISHED' });
    const call = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => !/COUNT\(\*\)/.test(sqlOf(c)))!;
    expect(sqlOf(call)).toMatch(/UPPER\(i\.condition\) IN \(/);
    expect(paramsOf(call)).toEqual(expect.arrayContaining(['REFURBISHED', 'SELLER_REFURBISHED']));
    const count = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => /COUNT\(\*\)/.test(sqlOf(c)))!;
    expect(sqlOf(count)).toMatch(/UPPER\(i\.condition\) IN \(/);
  });

  it('no condition adds no condition clause', async () => {
    await searchItems({});
    for (const call of mockPrisma.$queryRawUnsafe.mock.calls) expect(sqlOf(call)).not.toMatch(/i\.condition (ILIKE|IN)|UPPER\(i\.condition\)/);
  });

  it('selects and returns the grade string for used goods', async () => {
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) =>
      /COUNT\(\*\)/.test(sql)
        ? [{ count: 1 }]
        : [{ id: 'i1', title: 'Chair', price: '12', photoUrls: [], category: null, condition: 'USED', conditionGrade: 'B', saleId: 's1', organizerId: 'o1', businessName: 'B', relevanceScore: null }],
    );
    const res = await searchItems({});
    const call = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => !/COUNT\(\*\)/.test(sqlOf(c)))!;
    expect(sqlOf(call)).toContain('i."conditionGrade"');
    expect(res.data[0]).toMatchObject({ condition: 'USED', conditionGrade: 'B' });
  });

  it('facets fold legacy condition counts onto the canonical conditions', async () => {
    const res = await searchItems({});
    expect(res.facets.conditions).toEqual([
      { name: 'NEW', count: 4 },
      { name: 'USED', count: 15 },
      { name: 'PARTS_OR_REPAIR', count: 1 },
    ]);
  });
});

describe('sale type and subtype', () => {
  const calls = () => mockPrisma.$queryRawUnsafe.mock.calls as any[][];
  const get = async (query: Record<string, string>) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await searchItemsHandler({ query } as any, res);
    expect(res.status).not.toHaveBeenCalled(); // 200
  };
  /** Every bound value is used, and nothing asks for one that isn't there: Postgres refuses both. */
  const expectAllBound = (call: any[]) => {
    const used = new Set((sqlOf(call).match(/\$\d+/g) ?? []).map((name) => Number(name.slice(1))));
    expect([...used].sort((a, b) => a - b)).toEqual(paramsOf(call).map((_, i) => i + 1));
  };
  const hostile = "YARD' OR '1'='1";

  it.each([
    ['full text search', { q: 'chair' }, false],
    ['plain text matching', { q: 'chair' }, true],
    ['no search text', {}, false],
  ])('%s: the list and the count both narrow by them, as bound values', async (_label, query, ftsFails) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    if (ftsFails) mockPrisma.$queryRawUnsafe.mockRejectedValueOnce(new Error('no such column'));
    await get({ ...query, saleType: hostile, saleSubtype: 'moving', priceMin: '5' });
    expect(calls()).toHaveLength(ftsFails ? 3 : 2);
    if (ftsFails) for (const call of calls().slice(1)) expect(sqlOf(call)).not.toContain('plainto_tsquery');
    for (const call of calls()) {
      const [, type, subtype] = sqlOf(call).match(/AND s\."saleType" = \$(\d+)\s+AND s\."saleSubtype" = \$(\d+)/)!;
      expect(paramsOf(call)[Number(type) - 1]).toBe(hostile);
      expect(paramsOf(call)[Number(subtype) - 1]).toBe('moving');
      expect(sqlOf(call)).not.toContain(hostile);
      expect(sqlOf(call)).not.toContain('moving');
      expectAllBound(call);
    }
    warn.mockRestore();
  });

  it('the filter counts are for the same sales', async () => {
    await get({ q: 'chair', saleType: 'YARD', saleSubtype: 'moving' });
    const facetCalls = [...mockPrisma.item.groupBy.mock.calls, ...mockPrisma.item.aggregate.mock.calls];
    expect(facetCalls).toHaveLength(3);
    for (const [args] of facetCalls) expect(args.where.sale).toEqual({ status: 'PUBLISHED', deletedAt: null, saleType: 'YARD', saleSubtype: 'moving' });
  });

  it('a request without them asks what it always did', async () => {
    await get({ q: 'chair', saleType: ' ' });
    for (const call of calls()) {
      expect(sqlOf(call)).not.toMatch(/saleType|saleSubtype/);
      expectAllBound(call);
    }
    expect(paramsOf(calls()[0])).toEqual(['chair', 'chair', 20, 0]);
    for (const [args] of mockPrisma.item.groupBy.mock.calls) expect(args.where.sale).toEqual({ status: 'PUBLISHED', deletedAt: null });
  });
});

describe('searchItemSaleIds', () => {
  const query = { q: 'oak chair', category: 'Furniture', condition: 'USED', priceMin: 12.5, priceMax: 99 };
  /** The FROM ... WHERE of a query, without what comes after its filters. */
  const body = (sql: string) => sql.replace(/\s+/g, ' ').replace(/^.*? FROM /, '').replace(/ ORDER BY .*$/, '').trim();
  const calls = () => mockPrisma.$queryRawUnsafe.mock.calls as any[][];

  it('finds the sales of exactly the items searchItems counts, once each, in a fixed order and bounded', async () => {
    await searchItems(query);
    const count = calls().find((c) => /COUNT\(\*\)/.test(sqlOf(c)))!;
    mockPrisma.$queryRawUnsafe.mockClear();
    mockPrisma.item.groupBy.mockClear();
    mockPrisma.$queryRawUnsafe.mockResolvedValue([{ saleId: 'b' }, { saleId: 'a' }]);

    expect(await searchItemSaleIds(query)).toEqual(['b', 'a']);
    expect(calls()).toHaveLength(1);
    expect(mockPrisma.item.groupBy).not.toHaveBeenCalled();
    const [ids] = calls();
    expect(body(sqlOf(ids))).toBe(body(sqlOf(count)));
    expect(sqlOf(ids)).toContain('SELECT DISTINCT i."saleId"');
    expect(paramsOf(ids)).toEqual([...paramsOf(count), 5000]);
    expect(sqlOf(ids)).toMatch(new RegExp(`ORDER BY i\\."saleId" DESC LIMIT \\$${paramsOf(ids).length}$`));
    for (const value of ['oak chair', 'Furniture', '12.5']) expect(sqlOf(ids)).not.toContain(value);
  });

  it('falls back to plain text matching, with the same gates and filters, when full text search fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockPrisma.$queryRawUnsafe.mockRejectedValueOnce(new Error('no such column')).mockResolvedValueOnce([{ saleId: 'a' }]);
    expect(await searchItemSaleIds(query)).toEqual(['a']);
    const [fts, plain] = calls();
    const fromTags = (sql: string) => sql.slice(sql.indexOf('OR o."businessName"'));
    const gates = (sql: string) => sql.slice(0, sql.indexOf('AND ('));
    expect(sqlOf(plain)).toContain("i.title ILIKE '%' || $1 || '%'");
    expect(sqlOf(plain)).not.toContain('plainto_tsquery');
    expect(gates(sqlOf(plain))).toBe(gates(sqlOf(fts)));
    expect(fromTags(sqlOf(plain))).toBe(fromTags(sqlOf(fts)));
    expect(paramsOf(plain)).toEqual(paramsOf(fts));
    warn.mockRestore();
  });

  it('asks nothing for a blank search', async () => {
    expect(await searchItemSaleIds({ q: '  ' })).toEqual([]);
    expect(calls()).toHaveLength(0);
  });
});
