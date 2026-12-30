/**
 * checkNewMatches (2026-10-13 security): `status: 'AVAILABLE'` was overwritten by a later
 * `...PUBLIC_ITEM_FILTER` spread (which carries its own `status` key), so SOLD items could be announced
 * as new matches. Every condition is now AND-ed.
 */
const mockSearchFindMany = jest.fn();
const mockSearchUpdate = jest.fn();
const mockItemFindMany = jest.fn();
jest.mock('../index', () => ({
  prisma: {
    savedSearch: {
      findMany: (...a: any[]) => mockSearchFindMany(...a),
      update: (...a: any[]) => mockSearchUpdate(...a),
    },
    item: { findMany: (...a: any[]) => mockItemFindMany(...a) },
  },
}));
// The text search: no item has the words, so it looks for the start of one and finds these items
let mockFound = ['i1'];
const mockTextSearch = jest.fn();
jest.mock('../lib/prisma', () => ({
  prisma: {
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      mockTextSearch(sql, ...params);
      return sql.includes('EXISTS') ? [{ found: false }] : mockFound.map((id) => ({ id }));
    },
  },
}));
jest.mock('../middleware/auth', () => ({}));

import { checkNewMatches } from '../controllers/savedSearchController';
import { PUBLIC_ITEM_FILTER } from '../helpers/itemQueries';
import { publicItemsSql } from '../services/itemSearchService';
import { matchesWhere } from './helpers/prismaWhereMatcher';

function mockRes() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFound = ['i1'];
  mockSearchFindMany.mockResolvedValue([
    { id: 'ss1', name: 'Lamps', filters: { q: 'lamp' }, lastNotifiedAt: null, createdAt: new Date('2026-10-01') },
  ]);
  mockSearchUpdate.mockResolvedValue({});
  mockItemFindMany.mockResolvedValue([]);
});

describe('checkNewMatches item filter', () => {
  it('keeps status AVAILABLE alongside the public filter (not overwritten)', async () => {
    await checkNewMatches({ user: { id: 'u1' } } as any, mockRes());
    const where = mockItemFindMany.mock.calls[0][0].where;
    // no top-level status key that a spread could have replaced
    expect(where.status).toBeUndefined();
    expect(where.AND).toEqual(expect.arrayContaining([PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }]));
    expect(JSON.stringify(where.AND)).toContain('earlyAccessUntil');
    expect(where.sale).toEqual(expect.objectContaining({ status: 'PUBLISHED' }));
    expect(where.AND).toContainEqual({ id: { in: ['i1'] } }); // the text query still applies
  });

  it('AVAILABLE and the public filter are both present, so a SOLD item cannot satisfy the where', async () => {
    await checkNewMatches({ user: { id: 'u1' } } as any, mockRes());
    const and: any[] = mockItemFindMany.mock.calls[0][0].where.AND;
    const statusClauses = and.filter((c) => c && c.status !== undefined).map((c) => c.status);
    expect(statusClauses).toEqual(expect.arrayContaining(['AVAILABLE', { notIn: ['GRACE_LOCKED'] }]));
  });
});

describe('which items a saved search announces, and when', () => {
  const HOUR = 3600000;
  const NOW = Date.now();
  const ago = (hours: number) => new Date(NOW - hours * HOUR);
  const row = (id: string, over: Record<string, any> = {}) => ({
    id, isActive: true, status: 'AVAILABLE', draftStatus: 'PUBLISHED', listingType: 'FIXED', rarity: 'COMMON',
    createdAt: ago(0.1), earlyAccessUntil: null, isLegendary: false, legendaryVisibleAt: null, inInventory: false, deletedAt: null, ...over,
  });
  const PASS = { id: 'u1', explorerRank: 'INITIATE', huntPassActive: true, huntPassExpiry: new Date(NOW + 24 * HOUR) };
  const NEWCOMER = { id: 'u1', explorerRank: 'INITIATE' };
  const SAGE = { id: 'u1', explorerRank: 'SAGE' }; // Legendary items 4 hours early
  const rows = [
    row('new'),
    row('old', { createdAt: ago(30) }),
    row('rareHeld', { rarity: 'RARE' }),
    row('rareJustOpened', { rarity: 'RARE', createdAt: ago(6.2) }),
    row('rareOpenLongAgo', { rarity: 'RARE', createdAt: ago(20) }),
    row('legendaryHeld', { isLegendary: true, createdAt: ago(8.2), legendaryVisibleAt: ago(-3.8) }),
    row('legendaryJustOpened', { rarity: 'LEGENDARY', createdAt: ago(12.2), legendaryVisibleAt: ago(0.2) }),
  ];

  /** The last check was 25 minutes ago. */
  const announced = async (user: unknown, filters: Record<string, unknown> = {}) => {
    mockSearchFindMany.mockResolvedValue([{ id: 'ss1', name: 'x', filters: { q: 'lamp', ...filters }, lastNotifiedAt: ago(25 / 60), createdAt: ago(100) }]);
    mockFound = rows.map((r) => r.id); // every one of them has the text
    await checkNewMatches({ user } as any, mockRes());
    const { where } = mockItemFindMany.mock.calls[mockItemFindMany.mock.calls.length - 1][0];
    // The gate on the sale's own row is left out: the matcher reads scalar fields only
    const gates = where.AND.map(({ sale: _sale, ...gate }: any) => gate);
    return { where, ids: rows.filter((r) => matchesWhere(r, { AND: gates })).map((r) => r.id) };
  };

  it('a member who waits hears of an item when it opens for them, not before and not twice', async () => {
    expect((await announced(NEWCOMER)).ids).toEqual(['new', 'rareJustOpened', 'legendaryJustOpened']);
  });

  it('a rank opens Legendary items earlier, a Hunt Pass opens everything at once', async () => {
    expect((await announced(SAGE)).ids).toEqual(['new', 'rareJustOpened', 'legendaryHeld']);
    expect((await announced(PASS)).ids).toEqual(['new', 'rareHeld']);
  });

  it('a pass that ran out since the last check brings nothing the member had already seen', async () => {
    const ranOut = { ...PASS, huntPassExpiry: ago(0.1) };
    expect((await announced(ranOut)).ids).toEqual(['new']);
  });

  it('looks for the text among the items this member may see, now and at the last check', async () => {
    for (const member of [NEWCOMER, SAGE, PASS]) {
      mockTextSearch.mockClear();
      await announced(member);
      const sqls: string[] = mockTextSearch.mock.calls.map(([sql]) => sql);
      expect(sqls).toHaveLength(2); // the test for the words, and the new items
      for (const sql of sqls) expect(sql).toContain(publicItemsSql(member));
      expect(sqls[1].includes(' OR NOT (true')).toBe(member !== PASS); // with a pass nothing was held
    }
  });

  it('holds to the saved rarity', async () => {
    expect((await announced(NEWCOMER, { rarity: 'RARE' })).ids).toEqual(['rareJustOpened']);
    expect((await announced(NEWCOMER, { rarity: 'LEGENDARY' })).ids).toEqual(['legendaryJustOpened']);
    expect((await announced(NEWCOMER, { rarity: 'RARE_OR_LEGENDARY' })).ids).toEqual(['rareJustOpened', 'legendaryJustOpened']);
    expect((await announced(NEWCOMER, { rarity: { not: 'x' } })).ids).toEqual(['new', 'rareJustOpened', 'legendaryJustOpened']);
  });

  it('reads the saved prices as cents, like the search page', async () => {
    expect((await announced(NEWCOMER, { priceMin: 500, priceMax: '7550', pricesIn: 'cents' })).where.price).toEqual({ gte: 5, lte: 75.5 });
  });
});
