/**
 * itemSearchService.ts — Sprint 4a
 * Full-text search across Item records using PostgreSQL tsvector + GIN index.
 * Falls back to ILIKE if FTS is unavailable or query is empty.
 *
 * Uses $queryRawUnsafe with numbered PostgreSQL params ($1, $2, ...) — safe from injection.
 * plainto_tsquery handles multi-word input naturally ("vintage chair" → "vintage & chair").
 */

import { prisma } from '../lib/prisma';
import type { RarityFilter } from '../utils/rarityFilter';
import { conditionFilterValues, canonicalConditionCounts } from '../utils/conditionFilter';
import {
  LEGENDARY_EARLY_ACCESS_HOURS,
  RARE_EARLY_ACCESS_HOURS,
  notEmbargoedForPublicWhere,
  notEmbargoedForViewerWhere,
  viewerEarlyAccess,
} from '../lib/saleLocationPrivacy';

// 2026-10-13: search never lists or counts an item still inside an early-access window for this viewer (Hunt Pass
// embargo, fresh RARE / LEGENDARY rarity delay, Legendary before legendaryVisibleAt). SQL mirror of
// notEmbargoedForViewerWhere (lib/saleLocationPrivacy), used by every raw query below and by GET /api/search/random.
// No viewer: the public rule. The item table must be aliased i.
export function notEmbargoedSql(viewer: unknown): string {
  const { everything, headStartHours } = viewerEarlyAccess(viewer);
  if (everything) return '';
  const hours = Math.trunc(headStartHours); // from utils/rankUtils, never from the request
  const legendary = `(i."isLegendary" = true OR i.rarity = 'LEGENDARY')`;
  const legendaryNow = hours > 0 ? `NOW() + INTERVAL '${hours} hours'` : 'NOW()';
  return `
      AND (i."earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW()${hours > 0 ? ` OR (${legendary} AND i."earlyAccessUntil" <= ${legendaryNow})` : ''})
      AND NOT (i.rarity = 'LEGENDARY' AND i."legendaryVisibleAt" IS NULL AND i."createdAt" > NOW() - INTERVAL '${LEGENDARY_EARLY_ACCESS_HOURS - hours} hours')
      AND NOT (i.rarity = 'RARE' AND i."createdAt" > NOW() - INTERVAL '${RARE_EARLY_ACCESS_HOURS} hours')
      AND NOT (${legendary} AND i."legendaryVisibleAt" IS NOT NULL AND i."legendaryVisibleAt" > ${legendaryNow})`;
}

const RARITY_SQL: Record<RarityFilter, string> = {
  LEGENDARY: `AND (i."isLegendary" = true OR i.rarity = 'LEGENDARY')`,
  RARE: `AND i.rarity = 'RARE'`,
  RARE_OR_LEGENDARY: `AND (i."isLegendary" = true OR i.rarity IN ('RARE', 'LEGENDARY'))`,
};

export interface SearchQuery {
  q?: string;
  category?: string;
  condition?: string;
  rarity?: RarityFilter;
  saleId?: string;
  priceMin?: number;
  priceMax?: number;
  /** The signed-in member asking (req.user). Their results are personal: never let a shared cache keep them. */
  viewer?: unknown;
  sort?: 'relevance' | 'newest' | 'price_asc' | 'price_desc';
  limit?: number;
  offset?: number;
}

/** What narrows the items, and who is asking: every list, count and facet query of one search gets the same set. */
type ItemFilters = Pick<SearchQuery, 'category' | 'condition' | 'rarity' | 'saleId' | 'priceMin' | 'priceMax' | 'viewer'>;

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
// searchItems — primary FTS query path with ILIKE fallback
// ---------------------------------------------------------------------------
export async function searchItems(query: SearchQuery): Promise<SearchResponse> {
  const {
    q = '',
    category,
    condition,
    rarity,
    saleId,
    priceMin,
    priceMax,
    viewer,
    sort = 'relevance',
    limit: rawLimit = 20,
    offset: rawOffset = 0,
  } = query;

  const limit = Math.min(Math.max(1, rawLimit), 100);
  const offset = Math.max(0, rawOffset);
  const qTrimmed = q.trim();

  let data: ItemSearchResult[];
  let total: number;

  if (qTrimmed.length > 0) {
    // FTS path — tsvector + plainto_tsquery
    ({ data, total } = await ftsSearch({
      q: qTrimmed,
      category,
      condition,
      rarity,
      saleId,
      priceMin,
      priceMax,
      viewer,
      sort,
      limit,
      offset,
    }));
  } else {
    // No query — return all available items with filters applied
    ({ data, total } = await filteredSearch({
      category,
      condition,
      rarity,
      saleId,
      priceMin,
      priceMax,
      viewer,
      sort,
      limit,
      offset,
    }));
  }

  const facets = await getItemFacets({ category, condition, rarity, saleId, priceMin, priceMax, viewer });

  return { data, total, limit, offset, facets };
}

// ---------------------------------------------------------------------------
// ftsSearch — uses searchVector @@ plainto_tsquery
// ---------------------------------------------------------------------------
async function ftsSearch(params: {
  q: string;
  category?: string | undefined;
  condition?: string | undefined;
  rarity?: RarityFilter | undefined;
  viewer?: unknown;
  saleId?: string | undefined;
  priceMin?: number | undefined;
  priceMax?: number | undefined;
  sort: NonNullable<SearchQuery['sort']>;
  limit: number;
  offset: number;
}) {
  const { q, category, condition, rarity, saleId, priceMin, priceMax, viewer, sort, limit, offset } = params;

  const sqlParts: string[] = [];
  const sqlParams: (string | number)[] = [];
  let idx = 1;

  // Base SELECT with FTS rank
  // Search item title + description + item tags + sale tags + organizer businessName
  sqlParts.push(`
    SELECT
      i.id,
      i.title,
      i.price,
      i."photoUrls",
      i.category,
      i.condition,
      i."conditionGrade",
      i."saleId",
      s."organizerId",
      o."businessName",
      ts_rank_cd(i."searchVector", plainto_tsquery('english', $${idx})) AS "relevanceScore"
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(viewer)}
      AND (
        i."searchVector" @@ plainto_tsquery('english', $${idx + 1})
        OR o."businessName" ILIKE '%' || $${idx} || '%'
        OR i.tags @> ARRAY[$${idx}]
        OR s.tags @> ARRAY[$${idx}]
      )
  `);
  sqlParams.push(q, q);
  idx += 2;

  idx = appendFilters(sqlParts, sqlParams, idx, { category, condition, rarity, saleId, priceMin, priceMax, viewer });

  // ORDER BY
  sqlParts.push(orderByClause(sort));

  // LIMIT / OFFSET
  sqlParts.push(`LIMIT $${idx} OFFSET $${idx + 1}`);
  sqlParams.push(limit, offset);

  const sql = sqlParts.join('\n');

  try {
    const rows = (await prisma.$queryRawUnsafe<any[]>(sql, ...sqlParams)).map(mapRow);
    const total = await countFts(q, { category, condition, rarity, saleId, priceMin, priceMax, viewer });
    return { data: rows, total };
  } catch (err) {
    // FTS index might not exist yet on this environment — fall back to ILIKE
    console.warn('[itemSearch] FTS failed, falling back to ILIKE:', (err as Error).message);
    return ilikeSearch(params);
  }
}

// ---------------------------------------------------------------------------
// ilikeSearch — ILIKE fallback (slower but always available)
// ---------------------------------------------------------------------------
async function ilikeSearch(params: {
  q: string;
  category?: string | undefined;
  condition?: string | undefined;
  rarity?: RarityFilter | undefined;
  viewer?: unknown;
  saleId?: string | undefined;
  priceMin?: number | undefined;
  priceMax?: number | undefined;
  sort: NonNullable<SearchQuery['sort']>;
  limit: number;
  offset: number;
}) {
  const { q, category, condition, rarity, saleId, priceMin, priceMax, viewer, sort, limit, offset } = params;

  const sqlParts: string[] = [];
  const sqlParams: (string | number)[] = [];
  let idx = 1;

  sqlParts.push(`
    SELECT
      i.id,
      i.title,
      i.price,
      i."photoUrls",
      i.category,
      i.condition,
      i."conditionGrade",
      i."saleId",
      s."organizerId",
      o."businessName",
      0.5 AS "relevanceScore"
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(viewer)}
      AND (
        i.title ILIKE '%' || $${idx} || '%'
        OR i.description ILIKE '%' || $${idx} || '%'
        OR i.category ILIKE '%' || $${idx} || '%'
        OR o."businessName" ILIKE '%' || $${idx} || '%'
        OR i.tags @> ARRAY[$${idx}]
        OR s.tags @> ARRAY[$${idx}]
      )
  `);
  sqlParams.push(q);
  idx += 1;

  idx = appendFilters(sqlParts, sqlParams, idx, { category, condition, rarity, saleId, priceMin, priceMax, viewer });

  sqlParts.push(orderByClause(sort, false));
  sqlParts.push(`LIMIT $${idx} OFFSET $${idx + 1}`);
  sqlParams.push(limit, offset);

  const sql = sqlParts.join('\n');
  const rows = (await prisma.$queryRawUnsafe<any[]>(sql, ...sqlParams)).map(mapRow);
  const total = await countIlike(q, { category, condition, rarity, saleId, priceMin, priceMax, viewer });
  return { data: rows, total };
}

// ---------------------------------------------------------------------------
// searchItemSaleIds: every sale with an item that searchItems would find, without the rows, the count or the facets
// ---------------------------------------------------------------------------
// The ids go back into one `id IN (...)`, and Postgres allows 32767 bound values in a statement.
const MAX_ITEM_SALE_IDS = 5000;

export async function searchItemSaleIds(
  query: Pick<SearchQuery, 'q' | 'category' | 'condition' | 'rarity' | 'priceMin' | 'priceMax' | 'viewer'>,
): Promise<string[]> {
  const q = (query.q ?? '').trim();
  if (!q) return [];

  const run = async (textMatch: string): Promise<string[]> => {
    const sqlParts: string[] = [`
    SELECT DISTINCT i."saleId"
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(query.viewer)}
      AND (
        ${textMatch}
        OR o."businessName" ILIKE '%' || $1 || '%'
        OR i.tags @> ARRAY[$1]
        OR s.tags @> ARRAY[$1]
      )
  `];
    const sqlParams: (string | number)[] = [q];
    const idx = appendFilters(sqlParts, sqlParams, 2, query);
    // A fixed order, so every page of one search works from the same sales if there are ever more than the bound
    sqlParts.push(`ORDER BY i."saleId" DESC LIMIT $${idx}`);
    sqlParams.push(MAX_ITEM_SALE_IDS);
    const rows = await prisma.$queryRawUnsafe<{ saleId: string }[]>(sqlParts.join('\n'), ...sqlParams);
    return rows.map((row) => row.saleId);
  };

  try {
    return await run(`i."searchVector" @@ plainto_tsquery('english', $1)`);
  } catch (err) {
    console.warn('[itemSearch] FTS failed, falling back to ILIKE:', (err as Error).message);
    return run(`i.title ILIKE '%' || $1 || '%'
        OR i.description ILIKE '%' || $1 || '%'
        OR i.category ILIKE '%' || $1 || '%'`);
  }
}

// ---------------------------------------------------------------------------
// filteredSearch — no q, return all items matching filters
// ---------------------------------------------------------------------------
async function filteredSearch(params: Omit<SearchQuery, 'q'> & Required<Pick<SearchQuery, 'limit' | 'offset' | 'sort'>>) {
  const { category, condition, rarity, saleId, priceMin, priceMax, viewer, sort, limit, offset } = params;

  const sqlParts: string[] = [];
  const sqlParams: (string | number)[] = [];
  let idx = 1;

  sqlParts.push(`
    SELECT
      i.id,
      i.title,
      i.price,
      i."photoUrls",
      i.category,
      i.condition,
      i."conditionGrade",
      i."saleId",
      s."organizerId",
      o."businessName",
      NULL AS "relevanceScore"
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(viewer)}
  `);

  idx = appendFilters(sqlParts, sqlParams, idx, { category, condition, rarity, saleId, priceMin, priceMax, viewer });

  sqlParts.push(orderByClause(sort, false));
  sqlParts.push(`LIMIT $${idx} OFFSET $${idx + 1}`);
  sqlParams.push(limit, offset);

  const sql = sqlParts.join('\n');
  const rows = (await prisma.$queryRawUnsafe<any[]>(sql, ...sqlParams)).map(mapRow);
  const total = await countFiltered({ category, condition, rarity, saleId, priceMin, priceMax, viewer });
  return { data: rows, total };
}

// ---------------------------------------------------------------------------
// COUNT helpers
// ---------------------------------------------------------------------------
async function countFts(
  q: string,
  filters: ItemFilters,
): Promise<number> {
  const sqlParts: string[] = [];
  const sqlParams: (string | number)[] = [];
  let idx = 1;

  sqlParts.push(`
    SELECT COUNT(*)::int AS count
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(filters.viewer)}
      AND (
        i."searchVector" @@ plainto_tsquery('english', $${idx})
        OR o."businessName" ILIKE '%' || $${idx} || '%'
        OR i.tags @> ARRAY[$${idx}]
        OR s.tags @> ARRAY[$${idx}]
      )
  `);
  sqlParams.push(q);
  idx += 1;
  appendFilters(sqlParts, sqlParams, idx, filters);

  const rows = await prisma.$queryRawUnsafe<{ count: number }[]>(sqlParts.join('\n'), ...sqlParams);
  return rows[0]?.count ?? 0;
}

async function countIlike(
  q: string,
  filters: ItemFilters,
): Promise<number> {
  const sqlParts: string[] = [];
  const sqlParams: (string | number)[] = [];
  let idx = 1;

  sqlParts.push(`
    SELECT COUNT(*)::int AS count
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(filters.viewer)}
      AND (
        i.title ILIKE '%' || $${idx} || '%'
        OR i.description ILIKE '%' || $${idx} || '%'
        OR i.category ILIKE '%' || $${idx} || '%'
        OR o."businessName" ILIKE '%' || $${idx} || '%'
        OR i.tags @> ARRAY[$${idx}]
        OR s.tags @> ARRAY[$${idx}]
      )
  `);
  sqlParams.push(q);
  idx += 1;
  appendFilters(sqlParts, sqlParams, idx, filters);

  const rows = await prisma.$queryRawUnsafe<{ count: number }[]>(sqlParts.join('\n'), ...sqlParams);
  return rows[0]?.count ?? 0;
}

async function countFiltered(
  filters: ItemFilters,
): Promise<number> {
  const sqlParts: string[] = [];
  const sqlParams: (string | number)[] = [];
  let idx = 1;

  sqlParts.push(`
    SELECT COUNT(*)::int AS count
    FROM "Item" i
    JOIN "Sale" s ON i."saleId" = s.id
    JOIN "Organizer" o ON s."organizerId" = o.id
    WHERE i.status = 'AVAILABLE'
      AND s.status = 'PUBLISHED'
      AND i."isActive" = true
      AND i."draftStatus" = 'PUBLISHED'
      AND i."inInventory" = false
      AND i."saleId" IS NOT NULL${notEmbargoedSql(filters.viewer)}
  `);
  appendFilters(sqlParts, sqlParams, idx, filters);

  const rows = await prisma.$queryRawUnsafe<{ count: number }[]>(sqlParts.join('\n'), ...sqlParams);
  return rows[0]?.count ?? 0;
}

// ---------------------------------------------------------------------------
// appendFilters — shared filter builder (mutates sqlParts + sqlParams, returns next idx)
// ---------------------------------------------------------------------------
function appendFilters(
  sqlParts: string[],
  sqlParams: (string | number)[],
  startIdx: number,
  filters: ItemFilters,
): number {
  let idx = startIdx;
  const { category, condition, rarity, saleId, priceMin, priceMax } = filters;

  if (category) {
    sqlParts.push(`AND i.category ILIKE $${idx}`);
    sqlParams.push(category);
    idx++;
  }
  // Condition matches the canonical value AND legacy spellings (LIKE_NEW, GOOD, FAIR, POOR, ...), so old rows and
  // old bookmarked links still resolve. Case-insensitive; see utils/conditionFilter.ts.
  const conditionValues = conditionFilterValues(condition);
  if (conditionValues) {
    const placeholders = conditionValues.map((_, k) => `$${idx + k}`).join(', ');
    sqlParts.push(`AND UPPER(i.condition) IN (${placeholders})`);
    sqlParams.push(...conditionValues);
    idx += conditionValues.length;
  }
  if (rarity) sqlParts.push(RARITY_SQL[rarity]);
  if (saleId) {
    sqlParts.push(`AND i."saleId" = $${idx}`);
    sqlParams.push(saleId);
    idx++;
  }
  if (priceMin !== undefined && priceMin !== null) {
    sqlParts.push(`AND i.price >= $${idx}`);
    sqlParams.push(priceMin);
    idx++;
  }
  if (priceMax !== undefined && priceMax !== null) {
    sqlParts.push(`AND i.price <= $${idx}`);
    sqlParams.push(priceMax);
    idx++;
  }

  return idx;
}

// ---------------------------------------------------------------------------
// orderByClause — SQL ORDER BY fragment
// ---------------------------------------------------------------------------
function orderByClause(
  sort: SearchQuery['sort'],
  hasFtsRank = true,
): string {
  switch (sort) {
    case 'price_asc':
      return 'ORDER BY i.price ASC NULLS LAST, i."createdAt" DESC';
    case 'price_desc':
      return 'ORDER BY i.price DESC NULLS LAST, i."createdAt" DESC';
    case 'newest':
      return 'ORDER BY i."createdAt" DESC';
    case 'relevance':
    default:
      return hasFtsRank
        ? 'ORDER BY "relevanceScore" DESC, i."createdAt" DESC'
        : 'ORDER BY i."createdAt" DESC';
  }
}

// ---------------------------------------------------------------------------
// mapRow — normalize raw DB row to ItemSearchResult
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
// getItemFacets — counts by category, condition, price range (for filter UI)
// ---------------------------------------------------------------------------
export async function getItemFacets(
  filters: ItemFilters = {},
): Promise<SearchFacets> {
  const early = filters.viewer ? notEmbargoedForViewerWhere(filters.viewer) : notEmbargoedForPublicWhere();
  const [categoryRows, conditionRows, priceRows] = await Promise.all([
    prisma.item.groupBy({
      by: ['category'],
      where: { status: 'AVAILABLE', sale: { status: 'PUBLISHED' }, category: { not: null }, draftStatus: 'PUBLISHED', AND: [early] },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
    }),
    prisma.item.groupBy({
      by: ['condition'],
      where: { status: 'AVAILABLE', sale: { status: 'PUBLISHED' }, condition: { not: null }, draftStatus: 'PUBLISHED', AND: [early] },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
    }),
    prisma.item.aggregate({
      where: { status: 'AVAILABLE', sale: { status: 'PUBLISHED' }, price: { not: null }, AND: [early] },
      _min: { price: true },
      _max: { price: true },
    }),
  ]);

  return {
    categories: categoryRows.map(r => ({ name: r.category!, count: r._count.id })),
    // Folded onto NEW / USED / REFURBISHED / PARTS_OR_REPAIR so the filter's counts match what the filter returns.
    conditions: canonicalConditionCounts(conditionRows.map(r => ({ name: r.condition!, count: r._count.id }))),
    priceRange:
      priceRows._min.price !== null && priceRows._max.price !== null
        ? { min: Number(priceRows._min.price), max: Number(priceRows._max.price) }
        : null,
  };
}

// ---------------------------------------------------------------------------
// getItemCategories — all active categories with item counts (metadata endpoint)
// ---------------------------------------------------------------------------
export async function getItemCategories(): Promise<Record<string, number>> {
  const rows = await prisma.item.groupBy({
    by: ['category'],
    where: { status: 'AVAILABLE', isActive: true, sale: { status: 'PUBLISHED' }, category: { not: null }, draftStatus: 'PUBLISHED', AND: [notEmbargoedForPublicWhere(new Date())] },
    _count: { id: true },
    orderBy: { _count: { id: 'desc' } },
  });

  return Object.fromEntries(rows.map(r => [r.category!, r._count.id]));
}