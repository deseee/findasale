/**
 * checkNewMatches (2026-10-13 security): `status: 'AVAILABLE'` was overwritten by a later
 * `...PUBLIC_ITEM_FILTER` spread (which carries its own `status` key), so SOLD items could be announced
 * as new matches. Every condition is now AND-ed.
 */
const mockSearchFindMany = jest.fn();
const mockSearchUpdate = jest.fn();
const mockSearchCreate = jest.fn();
const mockItemFindMany = jest.fn();
const mockItemCount = jest.fn();
const mockBackfill = jest.fn();
const mockSaleFindMany = jest.fn();
// The text search: no item has the words, so it looks for the start of one and finds these items
let mockFound = ['i1'];
const mockTextSearch = jest.fn();
jest.mock('../lib/prisma', () => ({
  prisma: {
    savedSearch: {
      findMany: (...a: any[]) => mockSearchFindMany(...a),
      update: (...a: any[]) => mockSearchUpdate(...a),
      create: (...a: any[]) => mockSearchCreate(...a),
      count: async () => 0,
    },
    item: { findMany: (...a: any[]) => mockItemFindMany(...a), count: (...a: any[]) => mockItemCount(...a) },
    sale: { findMany: (...a: any[]) => mockSaleFindMany(...a) },
    itemLegendaryHold: { findUnique: (...a: any[]) => mockBackfill(...a) },
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      mockTextSearch(sql, ...params);
      return sql.includes('EXISTS') ? [{ found: false }] : mockFound.map((id) => ({ id }));
    },
  },
}));
jest.mock('../middleware/auth', () => ({}));

import { checkNewMatches, createSavedSearch, getUserSavedSearches } from '../controllers/savedSearchController';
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
  mockBackfill.mockResolvedValue(null);
});

describe('checkNewMatches item filter', () => {
  it('keeps status AVAILABLE alongside the public filter (not overwritten)', async () => {
    await checkNewMatches({ user: { id: 'u1' } } as any, mockRes());
    const where = mockItemFindMany.mock.calls[0][0].where;
    // no top-level status key that a spread could have replaced
    expect(where.status).toBeUndefined();
    expect(where.AND).toEqual(expect.arrayContaining([PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }]));
    expect(JSON.stringify(where.AND)).toContain('earlyAccessUntil');
    expect(where.sale).toEqual(expect.objectContaining({ status: 'PUBLISHED', deletedAt: null }));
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

  describe('a pass or a rank that changed since the last check', () => {
    const GRANDMASTER = { id: 'u1', explorerRank: 'GRANDMASTER' };
    /** Checks as `member` 25 minutes ago, then again now as `today`: what the second check announces. */
    const thenNow = async (member: unknown, today: unknown) => {
      await announced(member);
      const kept = mockSearchUpdate.mock.calls.at(-1)![0].data.filters;
      return (await announced(today, kept)).ids;
    };

    it('opens what is still held for the public and was held for them', async () => {
      expect(await thenNow(NEWCOMER, PASS)).toEqual(['new', 'rareHeld', 'rareJustOpened', 'legendaryHeld', 'legendaryJustOpened']);
      expect(await thenNow(NEWCOMER, GRANDMASTER)).toEqual(['new', 'rareHeld', 'rareJustOpened', 'legendaryHeld', 'legendaryJustOpened']);
      expect(await thenNow(NEWCOMER, SAGE)).toEqual(['new', 'rareJustOpened', 'legendaryHeld', 'legendaryJustOpened']);
      // Sage had seen the Legendary item that is open to all by now
      expect(await thenNow(SAGE, PASS)).toEqual(['new', 'rareHeld', 'rareJustOpened', 'legendaryHeld']);
    });

    it('brings nothing twice when it stayed the same or was lost', async () => {
      expect(await thenNow(PASS, PASS)).toEqual(['new', 'rareHeld']);
      expect(await thenNow(PASS, NEWCOMER)).toEqual(['new']);
      expect(await thenNow(GRANDMASTER, { ...GRANDMASTER, fraudSuspect: true })).toEqual(['new']);
    });

    it('is kept with the search by us alone, and never sent out', async () => {
      const claimed = { everything: true, headStartHours: 0 };
      mockSearchCreate.mockImplementation(async ({ data }: any) => ({ id: 'ss1', ...data }));
      const res = mockRes();
      await createSavedSearch({ user: NEWCOMER, body: { name: 'x', filters: { q: 'lamp', earlyAccessAtCheck: claimed } } } as any, res);
      const { filters } = mockSearchCreate.mock.calls[0][0].data;
      expect(filters).toEqual({ q: 'lamp', earlyAccessAtCheck: { everything: false, headStartHours: 0 } });
      expect(res.json.mock.calls[0][0].savedSearch.filters).toEqual({ q: 'lamp' });

      mockSearchFindMany.mockResolvedValue([{ id: 'ss1', name: 'x', filters }]);
      const list = mockRes();
      await getUserSavedSearches({ user: NEWCOMER } as any, list);
      expect(list.json.mock.calls[0][0].savedSearches[0].filters).toEqual({ q: 'lamp' });
    });
  });

  describe('an item drafted before the last check and published after it', () => {
    const drafts = [
      row('published', { createdAt: ago(200), legendaryVisibleAt: ago(0.2) }),
      row('publishedLongAgo', { createdAt: ago(200), legendaryVisibleAt: ago(150) }),
      row('legendaryPublished', { createdAt: ago(200), isLegendary: true, legendaryVisibleAt: ago(-11.8) }),
      row('legendaryPublishedLongAgo', { createdAt: ago(200), isLegendary: true, legendaryVisibleAt: ago(-6) }),
      row('noLongerLegendary', { createdAt: ago(200), legendaryVisibleAt: ago(-6) }), // its old hold ends later: not new every time
    ];
    beforeAll(() => void rows.push(...drafts));
    afterAll(() => void rows.splice(-drafts.length));

    it('is announced, a Legendary one to a pass holder at once', async () => {
      mockBackfill.mockResolvedValue({ heldAt: ago(300) });
      expect((await announced(NEWCOMER)).ids).toEqual(['new', 'rareJustOpened', 'legendaryJustOpened', 'published']);
      expect((await announced(PASS)).ids).toEqual(['new', 'rareHeld', 'published', 'legendaryPublished']);
      const sql: string = mockTextSearch.mock.calls.at(-1)![0];
      expect(sql).toContain('AND i."legendaryVisibleAt" <= NOW())'); // the text search brings them too
    });

    it('an older Legendary item that the backfill stamped was not held until then', async () => {
      const ran = ago(0.1); // after the last check, 25 minutes ago
      rows.push(row('stamped', { createdAt: ago(500), isLegendary: true, legendaryVisibleAt: ran }), row('stampedRare', { createdAt: ago(6.2), rarity: 'RARE', legendaryVisibleAt: ran }));
      mockBackfill.mockResolvedValue({ heldAt: ran });
      const { ids } = await announced(NEWCOMER);
      expect(ids).not.toContain('stamped');
      expect(ids).toContain('stampedRare'); // that one was held at the last check, whatever its stamp says
      expect(mockTextSearch.mock.calls.at(-1)![0]).toContain('i."legendaryVisibleAt" IS NULL OR i."legendaryVisibleAt" >');
      rows.splice(-2);
    });

    it('is not when its stamp may come from the backfill, which gave every older item the time it ran', async () => {
      for (const heldAt of [null, ago(0.1)]) {
        mockBackfill.mockResolvedValue(heldAt && { heldAt });
        expect((await announced(PASS)).ids).toEqual(['new', 'rareHeld']);
      }
    });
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

describe('no match is left out of an alert', () => {
  const lamp = (n: number) => ({ id: `i${n}`, title: `Lamp ${n}`, price: 10, saleId: 's1', sale: { title: 'S', city: 'Paw Paw', state: 'MI' } });
  /** The database holds this many matches. */
  const holds = (total: number) => {
    mockItemFindMany.mockImplementation(async ({ take }: any) => Array.from({ length: Math.min(take, total) }, (_, n) => lamp(n)));
    mockItemCount.mockResolvedValue(total);
  };
  const check = async () => {
    const res = mockRes();
    await checkNewMatches({ user: { id: 'u1' } } as any, res);
    expect(res.status).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].matches;
  };
  const idsIn = (where: any): string[] => where.AND.find((gate: any) => gate.id)?.id.in;

  it('counts every match, names the newest few and links to the search with all of them', async () => {
    holds(47);
    mockSearchFindMany.mockResolvedValue([
      { id: 'ss1', name: 'Lamps', filters: { q: 'lamp', category: 'Home & Garden', saleStatus: 'all', priceMin: 20 }, lastNotifiedAt: null, createdAt: new Date('2026-10-01') },
    ]);
    const [match] = await check();
    expect(match.count).toBe(47);
    expect(match.searchPathIgnoresDistance).toBe(false);
    expect(match.items.map((item: any) => item.id)).toEqual(['i0', 'i1', 'i2', 'i3', 'i4']);
    // the 20 of an old search are dollars
    expect(match.searchPath).toBe('/search?q=lamp&category=Home+%26+Garden&priceMin=2000&tab=items&sort=newest');
    expect(mockItemCount.mock.calls[0][0].where).toEqual(mockItemFindMany.mock.calls[0][0].where);
    expect(mockSearchUpdate).toHaveBeenCalledTimes(1);
  });

  it('a few matches need no second query', async () => {
    holds(3);
    expect((await check())[0].count).toBe(3);
    expect(mockItemCount).not.toHaveBeenCalled();
  });

  it('a search text with more items than one query may hold is counted in parts, each item once', async () => {
    mockFound = Array.from({ length: 12000 }, (_, n) => `x${n}`);
    const seen: string[][] = [];
    mockItemFindMany.mockImplementation(async ({ where, take }: any) => idsIn(where).slice(0, take).map((id) => ({ ...lamp(0), id })));
    mockItemCount.mockImplementation(async ({ where }: any) => seen.push(idsIn(where)) && idsIn(where).length);
    const [match] = await check();
    expect(match.count).toBe(12000);
    expect(seen.map((ids) => ids.length)).toEqual([5000, 5000, 2000]);
    expect(seen.flat()).toEqual(mockFound);
    expect(match.items).toHaveLength(5);
  });

  it('looks for the radius in the database, so matches nearby never hide behind newer ones far away', async () => {
    holds(1);
    mockSaleFindMany.mockResolvedValue([{ id: 'near', lat: 42.22, lng: -85.89 }, { id: 'far', lat: 41.88, lng: -87.63 }, { id: 'nowhere', lat: null, lng: null }]);
    mockSearchFindMany.mockResolvedValue([
      { id: 'ss1', name: 'Lamps', filters: { q: 'lamp', lat: 42.2178, lng: -85.8911, radius: 25 }, lastNotifiedAt: null, createdAt: new Date('2026-10-01') },
    ]);
    const [match] = await check();
    expect(match.count).toBe(1);
    expect(match.searchPathIgnoresDistance).toBe(true); // the search page has no distance: it shows the far ones too
    expect(mockItemFindMany.mock.calls[0][0].where.AND).toContainEqual({ saleId: { in: ['near'] } });
    expect(mockSaleFindMany.mock.calls[0][0].where.items.some.AND).toContainEqual({ id: { in: ['i1'] } }); // only sales with a match
  });

  it('without the table of the holds (the migration runs just after the deploy) the alerts still come', async () => {
    holds(2);
    mockBackfill.mockRejectedValue(new Error('The table does not exist'));
    expect((await check())[0].count).toBe(2);
  });

  it('a search that cannot be checked keeps its cursor, and the others still get their alert', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockSearchFindMany.mockResolvedValue(['bad', 'good'].map((id) => ({ id, name: id, filters: { q: 'lamp' }, lastNotifiedAt: null, createdAt: new Date('2026-10-01') })));
    holds(2);
    mockItemFindMany.mockRejectedValueOnce(new Error('canceling statement'));
    expect((await check()).map((match: any) => match.savedSearchId)).toEqual(['good']);
    expect(mockSearchUpdate.mock.calls.map(([args]) => args.where.id)).toEqual(['good']);
    quiet.mockRestore();
  });
});
