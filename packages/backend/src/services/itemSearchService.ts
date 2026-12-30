/**
 * itemSearchService.ts: which items a shopper's search finds.
 * The rows, the total, the filter counts and the sales of one search all come from matching() below, so they agree.
 *
 * Uses $queryRawUnsafe with numbered PostgreSQL params ($1, $2, ...). Everything a shopper sends is a bound value.
 */

import { prisma } from '../lib/prisma';
import { categoryPatterns, escapeLike } from '../utils/categoryFilter';
import { conditionFilterValues, canonicalConditionCounts } from '../utils/conditionFilter';

// 2026-10-13: public search never lists or counts an item still inside an early-access window (Hunt Pass
// embargo, fresh RARE / LEGENDARY rarity delay, Legendary before legendaryVisibleAt). SQL mirror of
// notEmbargoedForPublicWhere (lib/saleLocationPrivacy).
const NOT_EMBARGOED_SQL = `
      AND (i."earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW())
      AND NOT (i.rarity = 'LEGENDARY' AND i."createdAt" > NOW() - INTERVAL '12 hours')
      AND NOT (i.rarity = 'RARE' AND i."createdAt" > NOW() - INTERVAL '6 hours')
      AND NOT (i."isLegendary" = true AND i."legendaryVisibleAt" IS NOT NULL AND i."legendaryVisibleAt" > NOW())`;

/** Every item the public may see, as i, with its sale s and its seller o. Every raw query on public items starts here. */
export const PUBLIC_ITEMS_SQL = `
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND s."deletedAt" IS NULL
      AND i."deletedAt" IS NULL
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."listingType" IS DISTINCT FROM 'CONSIGNOR_TAG'
      AND i."inInventory" = false${NOT_EMBARGOED_SQL}`;

export interface SearchQuery {
  q?: string;
  /** A shopper's category name, or several: an item in any of them matches. */
  category?: string | string[];
  condition?: string;
  saleId?: string;
  saleType?: string;
  saleSubtype?: string;
  /** Running now, or not started yet. A permanent shop's dates are frozen, so it is always active and never upcoming. */
  saleStatus?: 'active' | 'upcoming';
  priceMin?: number;
  priceMax?: number;
  /** Leaves out the items of a sale that is over. */
  notOver?: boolean;
  /** ending_soon always means notOver too. */
  sort?: 'relevance' | 'newest' | 'price_asc' | 'price_desc' | 'ending_soon';
  limit?: number;
  offset?: number;
  /** The time sale dates are held against. Early access is always held against the real time. */
  now?: Date;
}

export interface ItemSearchResult {
  id: string;
  title: string;
  price: number | null;
  photoUrls: string[];
  category: string | null;
  condition: string | null;
  /** Grade letter for used goods (shown to shoppers as plain words); null when not graded. */
  conditionGrade: string | null;
  saleId: string;
  organizerId: string;
  businessName: string;
  relevanceScore?: number;
}

export interface SearchFacets {
  /** Stored category names. The page adds up the ones a filter name covers, see utils/categoryFilter. */
  categories: { name: string; count: number }[];
  conditions: { name: string; count: number }[];
  priceRange: { min: number; max: number } | null;
}

export interface SearchResponse {
  data: ItemSearchResult[];
  total: number;
  limit: number;
  offset: number;
  facets: SearchFacets;
}

// ---------------------------------------------------------------------------
// The search text
// ---------------------------------------------------------------------------
interface TextMatch {
  q: string;
  /** The text index query, or null where the index can't be used and the words are looked for with ILIKE. */
  index: { fn: 'plainto_tsquery' | 'to_tsquery'; words: string } | null;
}

/** The bound values of one query: bind adds one and gives its name in the SQL. */
function boundValues() {
  const params: (string | number | Date)[] = [];
  return { params, bind: (value: string | number | Date) => `$${params.push(value)}` };
}

// More than anyone types from a title. A much longer pattern finds nothing and keeps the database busy for seconds.
const MAX_PHRASE = 100;

/** The search text as a pattern for ~*: whole words, an s at the end allowed, any run of spaces for a space. */
const wholeWords = (q: string): string =>
  `(^|[^[:alnum:]])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}('?s)?([^[:alnum:]]|$)`;

/**
 * The items that have q as whole words, so "lamp" doesn't find a clamp. The index leaves out common words and keeps
 * "PS4/PS5" as one, so "the who" and "PS5" are also looked for in the title and the description as they are typed.
 */
function hasWords(q: string, tsquery: string, bind: (value: string) => string): string {
  const inIndex = `i."searchVector" @@ ${tsquery}`;
  if (q.length > MAX_PHRASE) return inIndex;
  const pattern = bind(wholeWords(q));
  return `${inIndex} OR i.title ~* ${pattern} OR i.description ~* ${pattern}`;
}

/**
 * How the index looks for q: whole words. When no public item has them, the last one counts as the start of a word, so
 * "lampsh" finds a lampshade. The other filters have no say in this, so ticking one never changes which items the text
 * means.
 */
async function indexMatch(q: string): Promise<TextMatch> {
  const whole: TextMatch = { q, index: { fn: 'plainto_tsquery', words: q } };
  const words = q.match(/[\p{L}\p{N}]+/gu);
  if (!words) return whole;
  const { params, bind } = boundValues();
  const wordsMatch = hasWords(q, `plainto_tsquery('english', ${bind(q)})`, bind);
  const [row] = await prisma.$queryRawUnsafe<{ found: boolean }[]>(
    `SELECT EXISTS (SELECT 1 ${PUBLIC_ITEMS_SQL}
      AND (${wordsMatch})) AS found`,
    ...params,
  );
  return row?.found ? whole : { q, index: { fn: 'to_tsquery', words: `${words.join(' & ')}:*` } };
}

/** Works out the text match once and runs the whole search with it. If the index fails, all of it runs on ILIKE. */
async function withTextMatch<T>(q: string | undefined, run: (text: TextMatch | null) => Promise<T>): Promise<T> {
  const text = (q ?? '').trim();
  if (!text) return run(null);
  try {
    return await run(await indexMatch(text));
  } catch (err) {
    // The index might not exist yet on this environment
    console.warn('[itemSearch] FTS failed, falling back to ILIKE:', (err as Error).message);
    return run({ q: text, index: null });
  }
}

// ---------------------------------------------------------------------------
// matching: the FROM and WHERE of one search
// ---------------------------------------------------------------------------
/** The items a search finds. `leaveOut` drops one filter, for the counts beside that filter's own choices. */
function matching(query: SearchQuery, text: TextMatch | null, leaveOut?: 'category' | 'condition' | 'price') {
  const { params, bind } = boundValues();
  const sql = [PUBLIC_ITEMS_SQL];
  let score = 'NULL';

  if (text) {
    const like = bind(`%${escapeLike(text.q)}%`);
    const tag = bind(text.q);
    let words = `i.title ILIKE ${like} OR i.description ILIKE ${like} OR i.category ILIKE ${like}`;
    if (text.index) {
      const tsquery = `${text.index.fn}('english', ${bind(text.index.words)})`;
      words = hasWords(text.q, tsquery, bind);
      score = `ts_rank_cd(i."searchVector", ${tsquery})`;
    }
    sql.push(`AND (${words}
        OR o."businessName" ILIKE ${like}
        OR i.tags @> ARRAY[${tag}]
        OR s.tags @> ARRAY[${tag}])`);
  }

  const { category, condition, saleId, saleType, saleSubtype, saleStatus, priceMin, priceMax, sort, now = new Date() } = query;
  const notOver = query.notOver || sort === 'ending_soon';
  const categories = [category ?? []].flat().filter((name) => name.trim());
  if (categories.length > 0 && leaveOut !== 'category') {
    // The names are held against each stored category once, not against every item. OFFSET 0 keeps the two steps
    // apart: without it Postgres moves the patterns back into the scan of the items.
    sql.push(`AND i.category IN (SELECT c FROM (SELECT DISTINCT category AS c FROM "Item" OFFSET 0) d
        WHERE c ILIKE ANY(ARRAY[${categories.flatMap(categoryPatterns).map(bind).join(', ')}]))`);
  }
  // Condition matches the canonical value AND legacy spellings (LIKE_NEW, GOOD, FAIR, POOR, ...), so old rows and
  // old bookmarked links still resolve. Case-insensitive; see utils/conditionFilter.ts.
  const conditionValues = leaveOut === 'condition' ? null : conditionFilterValues(condition);
  if (conditionValues) sql.push(`AND UPPER(i.condition) IN (${conditionValues.map(bind).join(', ')})`);
  if (saleId) sql.push(`AND i."saleId" = ${bind(saleId)}`);
  if (saleType) sql.push(`AND s."saleType" = ${bind(saleType)}`);
  if (saleSubtype) sql.push(`AND s."saleSubtype" = ${bind(saleSubtype)}`);
  if (saleStatus === 'active') {
    const at = bind(now);
    sql.push(`AND (s."isOngoing" = true OR (s."startDate" <= ${at} AND s."endDate" >= ${at}))`);
  } else if (saleStatus === 'upcoming') {
    sql.push(`AND s."isOngoing" = false AND s."startDate" > ${bind(now)}`);
  }
  if (notOver) sql.push(`AND (s."isOngoing" = true OR s."endDate" >= ${bind(now)})`);
  if (leaveOut !== 'price') {
    if (priceMin !== undefined && priceMin !== null) sql.push(`AND i.price >= ${bind(priceMin)}`);
    if (priceMax !== undefined && priceMax !== null) sql.push(`AND i.price <= ${bind(priceMax)}`);
  }

  return { sql: sql.join('\n      '), params, bind, score };
}

// ---------------------------------------------------------------------------
// What a search is asked for
// ---------------------------------------------------------------------------
const pageOf = ({ limit = 20, offset = 0 }: SearchQuery) => ({
  limit: Math.min(Math.max(1, limit), 100),
  offset: Math.max(0, offset),
});

/** One page of the search, in its order. */
async function findRows<T>(columns: string, query: SearchQuery, text: TextMatch | null): Promise<T[]> {
  const { sql, params, bind, score } = matching(query, text);
  const { limit, offset } = pageOf(query);
  return prisma.$queryRawUnsafe<T[]>(
    `SELECT ${columns}, ${score} AS "relevanceScore" ${sql}
    ${orderByClause(query.sort, !!text)}
    LIMIT ${bind(limit)} OFFSET ${bind(offset)}`,
    ...params,
  );
}

async function countMatches(query: SearchQuery, text: TextMatch | null): Promise<number> {
  const { sql, params } = matching(query, text);
  const rows = await prisma.$queryRawUnsafe<{ count: number }[]>(`SELECT COUNT(*)::int AS count ${sql}`, ...params);
  return rows[0]?.count ?? 0;
}

// The ids go back into one `id IN (...)`, and Postgres allows 32767 bound values in a statement.
const MAX_IDS = 5000;

async function findSaleIds(query: SearchQuery, text: TextMatch | null): Promise<string[]> {
  const { sql, params, bind } = matching(query, text);
  // A fixed order, so every page of one search works from the same sales if there are ever more than the bound
  const rows = await prisma.$queryRawUnsafe<{ saleId: string }[]>(
    `SELECT DISTINCT i."saleId" ${sql} ORDER BY i."saleId" DESC LIMIT ${bind(MAX_IDS)}`,
    ...params,
  );
  return rows.map((row) => row.saleId);
}

/** How many items each stored value of a column has, for one filter's choices. */
async function countBy(column: 'category' | 'condition', query: SearchQuery, text: TextMatch | null) {
  const { sql, params } = matching(query, text, column);
  return prisma.$queryRawUnsafe<{ name: string; count: number }[]>(
    `SELECT i.${column} AS name, COUNT(*)::int AS count ${sql}
      AND i.${column} IS NOT NULL
    GROUP BY i.${column}
    ORDER BY count DESC, name ASC`,
    ...params,
  );
}

/** The counts beside the filters. Each one keeps the search and every other filter, so it is what a tick would find. */
async function findFacets(query: SearchQuery, text: TextMatch | null): Promise<SearchFacets> {
  const price = matching(query, text, 'price');
  const [categories, conditions, [prices]] = await Promise.all([
    countBy('category', query, text),
    countBy('condition', query, text),
    prisma.$queryRawUnsafe<{ min: number | null; max: number | null }[]>(
      `SELECT MIN(i.price) AS min, MAX(i.price) AS max ${price.sql}`,
      ...price.params,
    ),
  ]);
  return {
    categories,
    // Folded onto NEW / USED / REFURBISHED / PARTS_OR_REPAIR so the filter's counts match what the filter returns.
    conditions: canonicalConditionCounts(conditions),
    priceRange: prices?.min != null && prices.max != null ? { min: Number(prices.min), max: Number(prices.max) } : null,
  };
}

// ---------------------------------------------------------------------------
// searchItems: a page of items with the total and the filter counts (GET /api/items/search)
// ---------------------------------------------------------------------------
export async function searchItems(query: SearchQuery): Promise<SearchResponse> {
  const search = { ...query, now: query.now ?? new Date() }; // one time for all of it
  return withTextMatch(query.q, async (text) => {
    const [rows, total, facets] = await Promise.all([
      findRows<any>(
        `i.id, i.title, i.price, i."photoUrls", i.category, i.condition, i."conditionGrade", i."saleId",
      s."organizerId", o."businessName"`,
        search,
        text,
      ),
      countMatches(search, text),
      findFacets(search, text),
    ]);
    return { data: rows.map(mapRow), total, ...pageOf(search), facets };
  });
}

// ---------------------------------------------------------------------------
// searchItemIds: the same search for a caller that loads the rows itself (GET /api/search, category pages)
// ---------------------------------------------------------------------------
export interface ItemIds {
  /** One page of items, in the order of the search. */
  ids: string[];
  /** How many items the whole search finds. */
  total: number;
  /** Every sale with an item the search finds. */
  saleIds: string[];
}

/** Only what is asked for is looked up; the rest comes back empty. */
export async function searchItemIds(query: SearchQuery, want: { items?: boolean; sales?: boolean }): Promise<ItemIds> {
  const search = { ...query, now: query.now ?? new Date() };
  return withTextMatch(query.q, async (text) => {
    const [rows, total, saleIds] = await Promise.all([
      want.items ? findRows<{ id: string }>('i.id', search, text) : [],
      want.items ? countMatches(search, text) : 0,
      want.sales ? findSaleIds(search, text) : [],
    ]);
    return { ids: rows.map((row) => row.id), total, saleIds };
  });
}

/** The items listed after a time that a search text finds, newest first, for saved search alerts. */
export async function newItemIdsFor(q: string, since: Date): Promise<string[]> {
  return withTextMatch(q, async (text) => {
    const { sql, params, bind } = matching({}, text);
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT i.id ${sql} AND i."createdAt" > ${bind(since)} ORDER BY i."createdAt" DESC, i.id LIMIT ${bind(MAX_IDS)}`,
      ...params,
    );
    return rows.map((row) => row.id);
  });
}

// ---------------------------------------------------------------------------
// orderByClause: SQL ORDER BY fragment. i.id settles ties, so an item doesn't show up on two pages.
// ---------------------------------------------------------------------------
function orderByClause(sort: SearchQuery['sort'], hasText: boolean): string {
  switch (sort) {
    case 'price_asc':
      return 'ORDER BY i.price ASC NULLS LAST, i."createdAt" DESC, i.id';
    case 'price_desc':
      return 'ORDER BY i.price DESC NULLS LAST, i."createdAt" DESC, i.id';
    case 'ending_soon':
      // Permanent shops have no real end, so they come last
      return 'ORDER BY s."isOngoing" ASC, s."endDate" ASC, i."createdAt" DESC, i.id';
    case 'newest':
      return 'ORDER BY i."createdAt" DESC, i.id';
    case 'relevance':
    default:
      return hasText ? 'ORDER BY "relevanceScore" DESC, i."createdAt" DESC, i.id' : 'ORDER BY i."createdAt" DESC, i.id';
  }
}

// ---------------------------------------------------------------------------
// mapRow: normalize raw DB row to ItemSearchResult
// ---------------------------------------------------------------------------
function mapRow(row: any): ItemSearchResult {
  return {
    id: row.id,
    title: row.title,
    price: row.price !== null && row.price !== undefined ? Number(row.price) : null,
    photoUrls: row.photoUrls ?? [],
    category: row.category ?? null,
    condition: row.condition ?? null,
    conditionGrade: row.conditionGrade ?? null,
    saleId: row.saleId,
    organizerId: row.organizerId,
    businessName: row.businessName,
    relevanceScore: row.relevanceScore !== null ? Number(row.relevanceScore) : undefined,
  };
}

// ---------------------------------------------------------------------------
// getItemCategories: every stored category with its item count (GET /api/items/categories)
// ---------------------------------------------------------------------------
export async function getItemCategories(): Promise<Record<string, number>> {
  const rows = await countBy('category', {}, null);
  return Object.fromEntries(rows.map((row) => [row.name, row.count]));
}
