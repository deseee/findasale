/**
 * Items search (services/itemSearchService): one rule for which items match, behind the rows, the total, the filter
 * counts and the sales. The shopper condition filter matches canonical AND legacy stored values, the SQL stays
 * parameterized, and the condition counts are folded onto the canonical four.
 * Prisma is a jest stand-in (no database).
 */
const mockPrisma: any = { $queryRawUnsafe: jest.fn() };
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));

import { getItemCategories, newItemIdsFor, notEmbargoedSql, publicItemsSql, searchItemIds, searchItems } from '../services/itemSearchService';
import { searchItemsHandler } from '../controllers/searchController';

const sqlOf = (call: any[]) => String(call[0]);
const paramsOf = (call: any[]) => call.slice(1);

type Kind = 'probe' | 'list' | 'count' | 'category' | 'condition' | 'price' | 'sales';
/** Which of a search's queries this is. */
const kindOf = (sql: string): Kind => {
  if (sql.includes('SELECT EXISTS')) return 'probe';
  if (sql.includes('GROUP BY i.category')) return 'category';
  if (sql.includes('GROUP BY i.condition')) return 'condition';
  if (sql.includes('MIN(i.price)')) return 'price';
  if (sql.includes('SELECT DISTINCT i."saleId"')) return 'sales';
  return sql.includes('COUNT(*)') ? 'count' : 'list';
};
const calls = () => mockPrisma.$queryRawUnsafe.mock.calls as any[][];
const callOf = (kind: Kind) => calls().find((call) => kindOf(sqlOf(call)) === kind)!;

let answers: Record<Kind, any[]>;
beforeEach(() => {
  jest.clearAllMocks();
  answers = {
    probe: [{ found: true }], // some item has the words
    list: [],
    count: [{ count: 1 }],
    category: [],
    condition: [
      { name: 'USED', count: 10 },
      { name: 'GOOD', count: 3 },
      { name: 'LIKE_NEW', count: 2 },
      { name: 'NEW', count: 4 },
      { name: 'POOR', count: 1 },
    ],
    price: [{ min: null, max: null }],
    sales: [],
  };
  mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => answers[kindOf(sql)]);
});

/** Every bound value is used, and nothing asks for one that isn't there: Postgres refuses both. */
const expectAllBound = (call: any[]) => {
  const used = new Set((sqlOf(call).match(/\$\d+/g) ?? []).map((name) => Number(name.slice(1))));
  expect([...used].sort((a, b) => a - b)).toEqual(paramsOf(call).map((_, i) => i + 1));
};
/** The FROM ... WHERE of a query with its values filled in, without what comes after its filters. */
const matched = (call: any[]) =>
  sqlOf(call)
    .replace(/\s+/g, ' ')
    .replace(/^.*? FROM /, '')
    .replace(/ (ORDER BY|AND i\.(category|condition) IS NOT NULL GROUP BY) .*$/, '')
    .replace(/\$(\d+)/g, (_, n) => JSON.stringify(paramsOf(call)[Number(n) - 1]))
    .trim();
/** The pattern for a search text that has no pattern characters in it. */
const phrase = (q: string) => `(^|[^[:alnum:]])${q}('?s)?([^[:alnum:]]|$)`;
/** Runs with the text index out of order. */
const withoutIndex = async (run: () => Promise<unknown>) => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
    if (sql.includes('tsquery')) throw new Error('no such column');
    return answers[kindOf(sql)];
  });
  await run();
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
};

describe('searchItems condition filter', () => {
  it('filteredSearch (no q): USED matches USED and the legacy used words with bound parameters', async () => {
    await searchItems({ condition: 'USED' });
    const call = callOf('list');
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
    let call = callOf('list');
    expect(paramsOf(call)).toEqual(expect.arrayContaining(['USED', 'LIKE_NEW']));

    mockPrisma.$queryRawUnsafe.mockClear();
    await searchItems({ condition: 'Poor' });
    call = callOf('list');
    expect(paramsOf(call)).toEqual(expect.arrayContaining(['PARTS_OR_REPAIR', 'POOR']));
    expect(paramsOf(call)).not.toContain('USED');
  });

  it('placeholder numbering stays consistent when other filters come before and after the condition', async () => {
    await searchItems({ condition: 'NEW', category: 'Furniture', priceMin: 5, limit: 10, offset: 0 });
    const call = callOf('list');
    const sql = sqlOf(call);
    const params = paramsOf(call);
    expect(sql).toContain('WHERE c ILIKE ANY(ARRAY[$1, $2, $3, $4])');
    expect(sql).toContain('AND UPPER(i.condition) IN ($5)');
    expect(sql).toContain('AND i.price >= $6');
    expect(sql).toContain('LIMIT $7 OFFSET $8');
    expect(params).toEqual(['Furniture', 'Furniture:%', 'Furniture &%', 'Furniture,%', 'NEW', 5, 10, 0]);
  });

  it('text search applies the same condition clause', async () => {
    await searchItems({ q: 'chair', condition: 'REFURBISHED' });
    const call = callOf('list');
    expect(sqlOf(call)).toMatch(/UPPER\(i\.condition\) IN \(/);
    expect(paramsOf(call)).toEqual(expect.arrayContaining(['REFURBISHED', 'SELLER_REFURBISHED']));
    const count = callOf('count');
    expect(sqlOf(count)).toMatch(/UPPER\(i\.condition\) IN \(/);
  });

  it('no condition adds no condition clause', async () => {
    await searchItems({});
    for (const call of calls()) expect(sqlOf(call)).not.toMatch(/i\.condition (ILIKE|IN)|UPPER\(i\.condition\)/);
  });

  it('selects and returns the grade string for used goods', async () => {
    answers.list = [{ id: 'i1', title: 'Chair', price: '12', photoUrls: [], category: null, condition: 'USED', conditionGrade: 'B', saleId: 's1', organizerId: 'o1', businessName: 'B', relevanceScore: null }];
    const res = await searchItems({});
    const call = callOf('list');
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

const get = async (query: Record<string, string>) => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  await searchItemsHandler({ query } as any, res);
  expect(res.status).not.toHaveBeenCalled(); // 200
};
const kinds = () => calls().map((call) => kindOf(sqlOf(call))).sort();

describe('sale type, subtype and status', () => {
  const hostile = "YARD' OR '1'='1";

  it.each([
    ['full text search', { q: 'chair' }, false],
    ['plain text matching', { q: 'chair' }, true],
    ['no search text', {}, false],
  ])('%s: the list, the total and the filter counts all narrow by them, as bound values', async (_label, query, indexFails) => {
    const run = () => get({ ...query, saleType: hostile, saleSubtype: 'moving', priceMin: '5' });
    await (indexFails ? withoutIndex(run) : run());
    const search = ['category', 'condition', 'count', 'list', 'price'];
    expect(kinds()).toEqual('q' in query ? [...search, 'probe'] : search);
    for (const call of calls()) {
      expectAllBound(call);
      if (kindOf(sqlOf(call)) === 'probe') continue;
      const [, type, subtype] = sqlOf(call).match(/AND s\."saleType" = \$(\d+)\s+AND s\."saleSubtype" = \$(\d+)/)!;
      expect(paramsOf(call)[Number(type) - 1]).toBe(hostile);
      expect(paramsOf(call)[Number(subtype) - 1]).toBe('moving');
      expect(sqlOf(call)).not.toContain(hostile);
      expect(sqlOf(call)).not.toContain('moving');
    }
  });

  it('the filter counts are for the same sales, and never for a deleted one', async () => {
    await get({ q: 'chair', saleType: 'YARD', saleSubtype: 'moving' });
    const facetCalls = (['category', 'condition', 'price'] as const).map(callOf);
    for (const call of facetCalls) {
      expect(matched(call)).toMatch(/s\.status = 'PUBLISHED' AND s\."deletedAt" IS NULL .* AND s\."saleType" = "YARD" AND s\."saleSubtype" = "moving"/);
    }
  });

  it('a request without them asks for neither', async () => {
    await get({ q: 'chair', saleType: ' ' });
    for (const call of calls()) {
      expect(sqlOf(call)).not.toMatch(/saleType|saleSubtype|startDate|endDate/);
      expectAllBound(call);
    }
    expect(paramsOf(callOf('list'))).toEqual(['%chair%', 'chair', 'chair', phrase('chair'), 20, 0]);
  });

  it('active and upcoming hold the sale dates against one time; a permanent shop is always active and never upcoming', async () => {
    await get({ saleStatus: 'active' });
    const times = calls().map((call) => {
      const [, start, end] = sqlOf(call).match(/AND \(s\."isOngoing" = true OR \(s\."startDate" <= \$(\d+) AND s\."endDate" >= \$(\d+)\)\)/)!;
      expect(start).toBe(end);
      return paramsOf(call)[Number(start) - 1];
    });
    expect(times).toHaveLength(5);
    expect(new Set(times.map(Number)).size).toBe(1);
    expect(Math.abs(Date.now() - Number(times[0]))).toBeLessThan(5000);

    mockPrisma.$queryRawUnsafe.mockClear();
    const now = new Date('2026-12-01T10:00:00Z');
    await searchItemIds({ saleStatus: 'upcoming', now }, { items: true, sales: true });
    expect(kinds()).toEqual(['count', 'list', 'sales']);
    for (const call of calls()) {
      expect(sqlOf(call)).toContain('AND s."isOngoing" = false AND s."startDate" > $1');
      expect(paramsOf(call)[0]).toBe(now);
    }
  });

  it('a status that does not exist is ignored', async () => {
    for (const saleStatus of ['all', 'over', '']) await get({ saleStatus });
    for (const call of calls()) expect(sqlOf(call)).not.toMatch(/isOngoing|startDate|endDate/);
  });
});

describe('one rule for which items match', () => {
  const query = { q: 'oak chair', category: 'Furniture', condition: 'USED', rarity: 'RARE_OR_LEGENDARY' as const, priceMin: 12.5, priceMax: 99, saleType: 'YARD', saleStatus: 'active' as const, now: new Date('2026-12-01T10:00:00Z') };
  const GATES = [
    "i.status = 'AVAILABLE'", "s.status = 'PUBLISHED'", 's."deletedAt" IS NULL', 'i."deletedAt" IS NULL', 'i."isActive" = true',
    `i."draftStatus" = 'PUBLISHED'`, `i."listingType" IS DISTINCT FROM 'CONSIGNOR_TAG'`, 'i."inInventory" = false',
    '(i."earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW())', `NOT (i.rarity = 'LEGENDARY'`, `NOT (i.rarity = 'RARE'`, 'i."legendaryVisibleAt" > NOW()',
  ];

  it('every query has every public gate, and no value in its text', async () => {
    await searchItems(query);
    await searchItemIds(query, { items: true, sales: true });
    await newItemIdsFor('oak chair', new Date());
    await getItemCategories();
    await withoutIndex(() => searchItems(query));
    expect(new Set(kinds()).size).toBe(7);
    for (const call of calls()) {
      for (const gate of GATES) expect(sqlOf(call)).toContain(gate);
      for (const value of ['oak chair', 'Furniture', '12.5', 'YARD']) expect(sqlOf(call)).not.toContain(value);
      expectAllBound(call);
    }
  });

  it('every query is about the items the member asking may see', async () => {
    const viewer = { id: 'sage', explorerRank: 'SAGE' };
    await searchItems({ ...query, viewer });
    await searchItemIds({ ...query, viewer }, { items: true, sales: true });
    await newItemIdsFor('oak chair', new Date(), viewer);
    await withoutIndex(() => searchItems({ ...query, viewer }));
    expect(new Set(kinds()).size).toBe(7);
    expect(publicItemsSql(viewer)).not.toBe(publicItemsSql());
    for (const call of calls()) {
      expect(sqlOf(call)).toContain(publicItemsSql(viewer));
      expect(sqlOf(call)).not.toContain('sage');
      expectAllBound(call);
    }
  });

  it('the rarity narrows the rows, the total, the filter counts and the sales, and Legendary includes what its organizer marked', async () => {
    const parts = { LEGENDARY: `AND (i."isLegendary" = true OR i.rarity = 'LEGENDARY')`, RARE: `AND i.rarity = 'RARE' AND i."isLegendary" = false` };
    for (const [rarity, part] of Object.entries(parts)) {
      mockPrisma.$queryRawUnsafe.mockClear();
      await searchItems({ q: 'chair', rarity: rarity as keyof typeof parts });
      await searchItemIds({ q: 'chair', rarity: rarity as keyof typeof parts }, { sales: true });
      expect(new Set(kinds())).toEqual(new Set(['category', 'condition', 'count', 'list', 'price', 'probe', 'sales']));
      // The test for the words asks about the text alone, so a filter never changes which items the text means
      for (const call of calls()) expect(sqlOf(call).includes(part)).toBe(kindOf(sqlOf(call)) !== 'probe');
    }
  });

  it('the rows, the total and the sales are of the same items', async () => {
    await searchItems(query);
    const rows = matched(callOf('list'));
    expect(matched(callOf('count'))).toBe(rows);
    mockPrisma.$queryRawUnsafe.mockClear();
    await searchItemIds(query, { items: true, sales: true });
    expect(kinds()).toEqual(['count', 'list', 'probe', 'sales']); // the text is worked out once
    for (const kind of ['list', 'count', 'sales'] as const) expect(matched(callOf(kind))).toBe(rows);
  });

  it('each filter count leaves out its own filter and nothing else, so it is the total that ticking it gives', async () => {
    await searchItems(query);
    const counted = { category: matched(callOf('category')), condition: matched(callOf('condition')), price: matched(callOf('price')) };
    expect(new Set(Object.values(counted)).size).toBe(3);
    const without = async (...left: (keyof typeof query)[]) => {
      mockPrisma.$queryRawUnsafe.mockClear();
      await searchItems({ ...query, ...Object.fromEntries(left.map((key) => [key, undefined])) });
      return matched(callOf('count'));
    };
    expect(counted.category).toBe(await without('category'));
    expect(counted.condition).toBe(await without('condition'));
    expect(counted.price).toBe(await without('priceMin', 'priceMax'));
  });

  it('gives the counts as they are stored, and the price range of what was found', async () => {
    answers.category = [{ name: 'Collectibles:Comics', count: 20 }, { name: 'Collectibles', count: 5 }];
    answers.price = [{ min: 2, max: 40.5 }];
    expect((await searchItems({ q: 'chair' })).facets).toMatchObject({ categories: answers.category, priceRange: { min: 2, max: 40.5 } });
    expect(await getItemCategories()).toEqual({ 'Collectibles:Comics': 20, Collectibles: 5 });
  });

  it('several categories find the items of any of them, and blank ones count for nothing', async () => {
    await searchItemIds({ category: ['Kitchen:Tins', '', 'Collectibles:Tins'] }, { items: true });
    expect(paramsOf(callOf('count'))).toEqual(['Kitchen:Tins', 'Collectibles:Tins'].flatMap((name) => [name, `${name}:%`, `${name} &%`, `${name},%`]));
    mockPrisma.$queryRawUnsafe.mockClear();
    await searchItemIds({ category: ' ' }, { items: true });
    expect(sqlOf(callOf('count'))).not.toContain('ILIKE');
  });

  it('category names are held against the stored categories once, not against every item', async () => {
    await searchItems({ category: 'Home' });
    for (const call of calls()) {
      const sql = sqlOf(call).replace(/\s+/g, ' ');
      if (kindOf(sql) === 'category') expect(sql).not.toContain('ILIKE');
      else expect(sql).toContain('AND i.category IN (SELECT c FROM (SELECT DISTINCT category AS c FROM "Item" OFFSET 0) d WHERE c ILIKE ANY(ARRAY[$1, $2, $3, $4]))');
      expect(sql).not.toContain('i.category ILIKE');
      expectAllBound(call);
    }
  });

  it('every order ends in the id, so no item is on two pages', async () => {
    const orderFor = async (sort: any, q?: string) => {
      mockPrisma.$queryRawUnsafe.mockClear();
      await searchItemIds({ sort, q }, { items: true });
      return sqlOf(callOf('list')).match(/ORDER BY (.*)/)![1];
    };
    expect(await orderFor('newest')).toBe('i."createdAt" DESC, i.id');
    expect(await orderFor(undefined)).toBe('i."createdAt" DESC, i.id');
    expect(await orderFor('relevance', 'chair')).toBe('"relevanceScore" DESC, i."createdAt" DESC, i.id');
    expect(await orderFor('price_asc')).toBe('i.price ASC NULLS LAST, i."createdAt" DESC, i.id');
    expect(await orderFor('price_desc')).toBe('i.price DESC NULLS LAST, i."createdAt" DESC, i.id');
    expect(await orderFor('ending_soon')).toBe('s."isOngoing" ASC, s."endDate" ASC, i."createdAt" DESC, i.id');
  });

  it.each([
    ['ending soon', { sort: 'ending_soon' as const }],
    ['notOver with another order', { sort: 'newest' as const, notOver: true }],
  ])('%s leaves out the items of a sale that is over, in the rows, the total, the counts and the sales', async (_label, query) => {
    const now = new Date('2026-12-01T10:00:00Z');
    await searchItemIds({ ...query, now }, { items: true, sales: true });
    await searchItems({ ...query, now });
    expect(new Set(kinds())).toEqual(new Set(['category', 'condition', 'count', 'list', 'price', 'sales']));
    for (const call of calls()) {
      expect(sqlOf(call)).toContain('AND (s."isOngoing" = true OR s."endDate" >= $1)');
      expect(paramsOf(call)[0]).toBe(now);
    }
  });
});

describe('GET /api/items/search as the Items tab asks beside ending soon', () => {
  it('finds the same items whatever the order, and takes ending soon as an order', async () => {
    const found = async (query: Record<string, string>) => {
      mockPrisma.$queryRawUnsafe.mockClear();
      await get({ q: 'chair', ...query });
      return { over: sqlOf(callOf('count')).includes('s."endDate" >='), order: sqlOf(callOf('list')).match(/ORDER BY (\S+)/)![1] };
    };
    expect(await found({ notOver: 'true', sort: 'ending_soon' })).toEqual({ over: true, order: 's."isOngoing"' });
    expect(await found({ notOver: 'true', sort: 'price_asc' })).toEqual({ over: true, order: 'i.price' });
    expect(await found({ notOver: 'true' })).toEqual({ over: true, order: '"relevanceScore"' });
    for (const notOver of ['false', '', '1']) expect((await found({ notOver })).over).toBe(false);
  });
});

describe('the search text', () => {
  /** The part of a query that looks for the text, with its values filled in. */
  const textOf = (call: any[]) => matched(call).match(/AND \((?:i\."searchVector"|i\.title).*? OR s\.tags @> ARRAY\[.*?\]\)/)![0];
  const textsOf = () => new Set(calls().filter((call) => kindOf(sqlOf(call)) !== 'probe').map(textOf));
  const typed = (q: string) => `OR i.title ~* ${JSON.stringify(phrase(q))} OR i.description ~* ${JSON.stringify(phrase(q))}`;
  const others = (q: string) => `OR o."businessName" ILIKE "%${q}%" OR i.tags @> ARRAY["${q}"] OR s.tags @> ARRAY["${q}"])`;

  it('looks for whole words when some public item has them, the same way in every query', async () => {
    await searchItems({ q: ' lamp ', category: 'Home' });
    await searchItemIds({ q: 'lamp' }, { items: true, sales: true });
    expect([...textsOf()]).toEqual([`AND (i."searchVector" @@ plainto_tsquery('english', "lamp") ${typed('lamp')} ${others('lamp')}`]);
  });

  it('the test for the words looks for them the same way, in the index and as they are typed', async () => {
    await searchItemIds({ q: 'the who' }, { items: true });
    expect(matched(callOf('probe'))).toContain(`AND (i."searchVector" @@ plainto_tsquery('english', "the who") OR i.title ~* ${JSON.stringify(phrase('the\\s+who'))} OR i.description ~*`);
    expectAllBound(callOf('probe'));
    mockPrisma.$queryRawUnsafe.mockClear();
    await newItemIdsFor('the who', new Date()); // alerts too
    expect(paramsOf(callOf('list'))[3]).toBe(phrase('the\\s+who'));
  });

  it.each([
    ['the who', ['The Who LP', 'Signed by the  WHO, 1970'], ['Whole set', 'The Whole Who', 'Bathe who']],
    ['PS5', ['PS4/PS5 controller', 'ps5'], ['PS50 board', 'XPS5']],
    ['saucer', ['Cup/Saucer set', 'saucers'], ['Saucerful']],
    ['lamp', ['Lamp', 'two lamps', "the lamp's shade"], ['Clamp set', 'Lampshade']],
    ['1950', ['1950s radio', "1950's radio"], ['Lot 19502', '21950']],
    ['c++ (2nd)', ['Learn C++ (2nd) ed.'], ['Learn C (2nd) ed.', 'cccc 2nd']],
    ['$5.00', ['Now $5.00'], ['Now $5x00']],
    ['a|b[c]{2}\\d^', ['a|b[c]{2}\\d^'], ['a', 'bcc5']],
    ['.*', [], ['anything', '']],
    ['caf\u00e9', ['Caf\u00e9/bar'], ['Caf\u00e9teria']],
  ])('%s as it is typed', async (q, finds, misses) => {
    await searchItemIds({ q }, { items: true });
    // Read as Postgres reads it: nothing in the pattern differs but the name of the letters and digits
    const pattern = new RegExp(String(paramsOf(callOf('list'))[3]).replace(/\[:alnum:\]/g, '\\p{L}\\p{N}'), 'iu');
    expect([...finds, ...misses].filter((title) => pattern.test(title))).toEqual(finds);
  });

  it('a text longer than any title is looked for in the index alone', async () => {
    await searchItems({ q: 'chair '.repeat(17) });
    for (const call of calls()) {
      expect(sqlOf(call)).not.toContain('~*');
      expect(sqlOf(call)).toContain('plainto_tsquery(');
      expectAllBound(call);
    }
    mockPrisma.$queryRawUnsafe.mockClear();
    await searchItems({ q: 'c'.repeat(100) });
    for (const call of calls()) expect(sqlOf(call)).toContain('~*');
  });

  it('when none has them, the last word is the start of a word, and the filters have no say in that', async () => {
    answers.probe = [{ found: false }];
    await searchItems({ q: 'floor lampsh', category: 'Home', condition: 'NEW', priceMax: 5, saleType: 'YARD' });
    expect(paramsOf(callOf('probe'))).toEqual(['floor lampsh', phrase('floor\\s+lampsh')]);
    expect(sqlOf(callOf('probe'))).not.toMatch(/ILIKE|UPPER|i\.price|saleType/);
    expect([...textsOf()]).toEqual([`AND (i."searchVector" @@ to_tsquery('english', "floor & lampsh:*") ${typed('floor\\s+lampsh')} ${others('floor lampsh')}`]);
    expect(sqlOf(callOf('list'))).toMatch(/ts_rank_cd\(i\."searchVector", to_tsquery\('english', \$3\)\) AS "relevanceScore"/);
  });

  it.each([
    ["o'neil & sons | !(x):* <-> \\", 'o & neil & sons & x:*'],
    ['caf\u00e9 m\u00f6bel 1950s', 'caf\u00e9 & m\u00f6bel & 1950s:*'],
  ])('only letters and digits of %s reach the word query', async (q, words) => {
    answers.probe = [{ found: false }];
    await searchItemIds({ q }, { items: true });
    expect(paramsOf(callOf('list'))[2]).toBe(words);
    expectAllBound(callOf('list'));
  });

  it('a search without a letter or digit stays a plain one, without asking first', async () => {
    await searchItemIds({ q: '%% !' }, { items: true });
    expect(kinds()).toEqual(['count', 'list']);
    expect(sqlOf(callOf('list'))).toContain('@@ plainto_tsquery(');
  });

  it('%, _ and \\ typed by a shopper mean themselves in a pattern, and stay as typed for the tags', async () => {
    await searchItemIds({ q: '50%_off\\' }, { items: true });
    expect(paramsOf(callOf('list')).slice(0, 2)).toEqual(['%50\\%\\_off\\\\%', '50%_off\\']);
  });

  it('when the index fails, all of the search is done again with plain text matching', async () => {
    const plain = `AND (i.title ILIKE "%lamp%" OR i.description ILIKE "%lamp%" OR i.category ILIKE "%lamp%" ${others('lamp')}`;
    await withoutIndex(() => searchItems({ q: 'lamp' }));
    expect(kinds()).toEqual(['category', 'condition', 'count', 'list', 'price', 'probe']);
    expect([...textsOf()]).toEqual([plain]);
    mockPrisma.$queryRawUnsafe.mockClear();
    await withoutIndex(() => searchItemIds({ q: 'lamp' }, { items: true, sales: true }));
    expect([...textsOf()]).toEqual([plain]);
    mockPrisma.$queryRawUnsafe.mockClear();
    await withoutIndex(() => newItemIdsFor('lamp', new Date()));
    expect([...textsOf()]).toEqual([plain]);
  });

  it('an index that fails half way starts over too, so no part keeps the other way of matching', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    answers.count = [{ count: 9 }];
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (kindOf(sql) === 'count' && sql.includes('tsquery')) throw new Error('canceled');
      return sql.includes('tsquery') && kindOf(sql) !== 'probe' ? [{ id: 'from the index' }] : answers[kindOf(sql)];
    });
    expect(await searchItemIds({ q: 'lamp' }, { items: true })).toEqual({ ids: [], total: 9, saleIds: [] });
    warn.mockRestore();
  });
});

describe('searchItemIds: sales', () => {
  const query = { q: 'oak chair', category: 'Furniture', condition: 'USED', priceMin: 12.5, priceMax: 99 };

  it('finds the sales of the items, once each, in a fixed order and bounded, and looks for nothing else', async () => {
    answers.sales = [{ saleId: 'b' }, { saleId: 'a' }];
    expect(await searchItemIds(query, { sales: true })).toEqual({ ids: [], total: 0, saleIds: ['b', 'a'] });
    expect(kinds()).toEqual(['probe', 'sales']);
    const ids = callOf('sales');
    expect(paramsOf(ids).at(-1)).toBe(5000);
    expect(sqlOf(ids)).toMatch(new RegExp(`ORDER BY i\\."saleId" DESC LIMIT \\$${paramsOf(ids).length}$`));
  });
});

describe('searchItemIds: items', () => {
  it('gives a page of ids in the order of the search, with the total of all of it', async () => {
    answers.list = [{ id: 'b' }, { id: 'a' }];
    answers.count = [{ count: 37 }];
    expect(await searchItemIds({ q: 'lamp', limit: 2, offset: 4 }, { items: true })).toEqual({ ids: ['b', 'a'], total: 37, saleIds: [] });
    expect(paramsOf(callOf('list')).slice(-2)).toEqual([2, 4]);
  });
});

describe('newItemIdsFor', () => {
  it('finds what the search text finds, listed after a time', async () => {
    const since = new Date('2026-12-01T10:00:00Z');
    answers.list = [{ id: 'n' }];
    expect(await newItemIdsFor(' lamp ', since)).toEqual(['n']);
    const call = callOf('list');
    expect(sqlOf(call)).toContain(`AND (i."createdAt" > $5::timestamp OR NOT (true${notEmbargoedSql(undefined, '$5::timestamp')})) ORDER BY`);
    expect(paramsOf(call)).toEqual(['%lamp%', 'lamp', 'lamp', phrase('lamp'), since]);
    expect(sqlOf(call)).not.toContain('LIMIT'); // one left out would never be announced
  });

  it('also what was first public after that time, by stamps younger than the backfill', async () => {
    const since = new Date('2026-12-30T10:00:00Z');
    const sqlFor = async (viewer: unknown, stampedSince: Date) => {
      mockPrisma.$queryRawUnsafe.mockClear();
      await newItemIdsFor('lamp', since, viewer, stampedSince);
      expectAllBound(callOf('list'));
      return { sql: sqlOf(callOf('list')), params: paramsOf(callOf('list')).slice(5) };
    };
    const later = new Date('2026-12-30T11:00:00Z');
    const plain = (n: number) => `OR (NOT (i."isLegendary" = true OR i.rarity = 'LEGENDARY') AND i."legendaryVisibleAt" > $${n}::timestamp AND i."legendaryVisibleAt" <= NOW())`;
    const visitor = await sqlFor(undefined, new Date('2026-12-29T00:00:00Z'));
    expect(visitor.sql).toContain(plain(6));
    expect(visitor.params).toEqual([since]);
    const pass = await sqlFor({ explorerRank: 'GRANDMASTER' }, later);
    expect(pass.sql).toContain(`${plain(6)} OR ((i."isLegendary" = true OR i.rarity = 'LEGENDARY') AND i."legendaryVisibleAt" > $7::timestamp)`);
    expect(pass.params).toEqual([later, new Date('2026-12-30T23:00:00Z')]);
  });

  it('for a member: also what was held for them at that time, by their own rank, and nothing was with a pass', async () => {
    const since = new Date('2026-12-01T10:00:00Z');
    const added = async (viewer: unknown) => {
      mockPrisma.$queryRawUnsafe.mockClear();
      await newItemIdsFor('lamp', since, viewer);
      expectAllBound(callOf('list'));
      return sqlOf(callOf('list')).match(/ AND (\(i\."createdAt" > \$5[^]*\)) ORDER BY/)![1];
    };
    const sage = { explorerRank: 'SAGE' };
    expect(await added(sage)).toBe(`(i."createdAt" > $5::timestamp OR NOT (true${notEmbargoedSql(sage, '$5::timestamp')}))`);
    expect(await added({ explorerRank: 'GRANDMASTER' })).toBe('(i."createdAt" > $5::timestamp)');
    // A pass that has run out since then: held now, but not at that time
    expect(await added({ huntPassActive: true, huntPassExpiry: new Date('2026-12-01T11:00:00Z') })).toBe('(i."createdAt" > $5::timestamp)');
  });

  it('a pass or rank from after that time: what was held goes by what they had then', async () => {
    const grandmaster = { explorerRank: 'GRANDMASTER' };
    await newItemIdsFor('lamp', new Date('2026-12-01T10:00:00Z'), grandmaster, null, { everything: false, headStartHours: 4 });
    const sql = sqlOf(callOf('list'));
    expect(sql).toContain(publicItemsSql(grandmaster)); // what they may see today
    expect(sql).toContain(`OR NOT (true${notEmbargoedSql({ explorerRank: 'SAGE' }, '$5::timestamp')})`);
  });
});
