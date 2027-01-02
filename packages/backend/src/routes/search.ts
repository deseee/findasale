import { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { getVisionLabels } from '../services/cloudAIService';
import { upload } from '../controllers/uploadController';
import { notifyOnSearch } from '../controllers/searchNotificationController'; // #455
import { publicItemsSql, searchItemIds } from '../services/itemSearchService';
import { parseRarityFilter, shownRarity } from '../utils/rarityFilter';
import { searchableItemGates } from '../lib/publicSaleGate';
import { searchLimiter } from '../middleware/rateLimiter';
import { optionalAuthenticate, AuthRequest } from '../middleware/auth';
import { isAICostCeilingExceeded } from '../lib/aiCostTracker';
import { takeVisitorAiCall, recordVisitorVisionCall } from '../lib/visitorAiBudget';
import { captureUnmetDemand } from '../services/unmetDemandService';
import { categoryPatterns, distinctNames, escapeLike } from '../utils/categoryFilter';
import { saleDateFields, withSaleDateFields } from '../utils/saleTimeZone';
import { isDateUnconfirmed } from '../lib/dateUnconfirmed';
import { stripImportBoilerplate } from '../lib/importBoilerplate';

const router = Router();

/** Who is asking: a member, or nobody. A member's answer holds the items their pass or rank opens early, so no cache keeps it. */
function viewerOf(req: AuthRequest, res: Response) {
  if (!req.user) return undefined;
  res.set('Cache-Control', 'private, no-store');
  return req.user;
}

/** Loads the items a search found, in the order of the search. */
async function loadItems(ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await prisma.item.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      title: true,
      description: true,
      price: true,
      photoUrls: true,
      category: true,
      condition: true,
      rarity: true, // the badge on the item card
      isLegendary: true,
      status: true,
      priceBeforeMarkdown: true,
      markdownApplied: true,
      sale: {
        select: {
          id: true,
          title: true,
          city: true,
          state: true,
          status: true,
          startDate: true,
          endDate: true,
          sourceName: true,
          organizer: { select: { timezone: true } },
        },
      },
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => byId.get(id) ?? []).map(({ isLegendary, ...item }: any) => ({
    ...item,
    rarity: shownRarity({ rarity: item.rarity, isLegendary }),
    sale: item.sale && withSaleDateFields(item.sale),
    price: item.price != null ? Number(item.price) : null,
  }));
}

// Above this many sellers the name is an everyday word ("estate"), and the newest sales already fill the page.
const MAX_SELLERS = 200;

/**
 * The sales whose seller has q in their name. The sellers are looked up first, on their own index: asked as part of one big
 * OR, Postgres joined every organizer (106,000) and every user to answer a search (Sentry FINDASALE-NODEJS-68, up to 3.5 s).
 * With the ids in hand every part of the OR has an index.
 */
async function sellersNamed(q: string): Promise<Prisma.SaleWhereInput[]> {
  const named = { businessName: { contains: q, mode: 'insensitive' as const }, user: { role: 'ORGANIZER' as const } };
  const sellers = await prisma.organizer.findMany({ where: named, select: { id: true }, take: MAX_SELLERS + 1 });
  if (sellers.length > MAX_SELLERS) return [{ organizer: named }];
  return sellers.length > 0 ? [{ organizerId: { in: sellers.map((s) => s.id) } }] : [];
}

/** The sellers called exactly q, whatever the case. */
async function sellersExactlyNamed(q: string): Promise<string[]> {
  const where = { businessName: { equals: escapeLike(q), mode: 'insensitive' as const } };
  return (await prisma.organizer.findMany({ where, select: { id: true }, take: MAX_SELLERS })).map((s) => s.id);
}

// Search query validation schemas
const searchQuerySchema = z.object({
  q: z.string().trim().min(2, 'Search query must be at least 2 characters'),
  type: z.enum(['all', 'sales', 'items']).optional().default('all'),
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().min(1).max(20).optional().default(10),
  priceMin: z.coerce.number().int().optional(),
  priceMax: z.coerce.number().int().optional(),
  condition: z.string().optional(),
  rarity: z.string().optional().transform(parseRarityFilter), // RARE, LEGENDARY or RARE_OR_LEGENDARY; items only
  category: z.string().optional(),
  saleStatus: z.string().optional().default('all'),
  sortBy: z.string().optional().default('recent'),
  saleType: z.string().optional(),
  // ADR-023 Phase 2: allow filtering /api/search sale results by saleSubtype, same pattern as saleType
  saleSubtype: z.string().optional(),
  // The asOf of an earlier page. One that isn't a time is ignored, not refused.
  asOf: z.coerce.date().optional().catch(undefined),
});

const categoriesQuerySchema = z.object({
  // More categories for the same page, with | between them
  also: z.string().optional().default(''),
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().min(1).max(30).optional().default(20),
});

const randomQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(24).optional().default(12),
  maxPrice: z.coerce.number().positive().optional(),
  category: z.string().optional(),
  lat: z.coerce.number().optional(),
  lng: z.coerce.number().optional(),
  radiusMiles: z.coerce.number().positive().optional(),
});

/**
 * GET /api/search?q=&type=all|sales|items&page=&limit=&priceMin=&priceMax=&condition=&rarity=&category=&saleStatus=&sortBy=
 * Phase 29: Full-text search across published sales and available items with advanced filters.
 * totalItems is how many items the search finds, of which items holds one page. type=sales looks for no items and has none.
 * hasMoreSales says whether type=sales has another page after this one (type=all always holds the first sales page).
 * asOf is the time the sale dates were held against. Send it back with the next page, so a sale that ends in between
 * doesn't move the pages along and hide another.
 * A signed-in shopper also finds the held items their pass or rank opens early, so their answer is never cached for others.
 */
router.get('/', searchLimiter, optionalAuthenticate, async (req: AuthRequest, res: Response) => {
  try {
    const viewer = viewerOf(req, res);
    const validatedQuery = searchQuerySchema.parse(req.query);
    const { q, type, page, limit, priceMin, priceMax, condition, rarity, category, saleStatus, sortBy, saleType, saleSubtype, asOf } = validatedQuery;
    const skip = (page - 1) * limit;

    // Strip ", ST" state suffix so "san diego, CA" → "san diego" for city matching
    const cityQuery = q.replace(/,\s*[A-Za-z]{2}$/, '').trim();

    // Sale status filter for the sales; itemSearchService holds the items to the same. A permanent shop's dates are
    // frozen, so it is always active and never upcoming.
    const now = new Date(); // early access is always held against the real time
    const asOfAge = asOf ? now.getTime() - asOf.getTime() : -1;
    const saleNow = asOf && asOfAge >= 0 && asOfAge <= 60 * 60 * 1000 ? asOf : now;
    const notEnded: Prisma.SaleWhereInput = { OR: [{ isOngoing: true }, { endDate: { gte: saleNow } }] };
    const endingSoon = sortBy === 'ending_soon';
    let saleStatusWhere: Prisma.SaleWhereInput = {};
    if (saleStatus === 'active') {
      saleStatusWhere = { OR: [{ isOngoing: true }, { startDate: { lte: saleNow }, endDate: { gte: saleNow } }] };
    } else if (saleStatus === 'upcoming') {
      saleStatusWhere = { isOngoing: false, startDate: { gt: saleNow } };
    }

    // The items and their total, and the sales with a matching item, from one search (dollars there, cents in the request)
    const found = await searchItemIds(
      {
        q,
        category,
        condition,
        rarity,
        saleType,
        saleSubtype,
        saleStatus: saleStatus === 'active' || saleStatus === 'upcoming' ? saleStatus : undefined,
        priceMin: priceMin !== undefined ? priceMin / 100 : undefined,
        priceMax: priceMax !== undefined ? priceMax / 100 : undefined,
        sort: sortBy === 'price_asc' || sortBy === 'price_desc' || sortBy === 'ending_soon' ? sortBy : 'newest',
        limit,
        offset: type === 'items' ? skip : 0,
        now: saleNow,
        viewer,
      },
      { items: type !== 'sales', sales: type !== 'items' },
    );
    const itemsResult = await loadItems(found.ids);

    // One query for every way a sale can match (its own text, its seller's name, an item in it), so the filters,
    // the order and the paging hold for all of them.
    const exactFirst = type !== 'items' && page === 1 && !endingSoon;
    const [sellers, exactSellerIds] = await Promise.all([
      type !== 'items' ? sellersNamed(q) : [],
      exactFirst ? sellersExactlyNamed(q) : [],
    ]);
    const saleMatches: Prisma.SaleWhereInput[] = [
      { title: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
      { city: { contains: cityQuery, mode: 'insensitive' } },
      ...sellers,
      ...(found.saleIds.length > 0 ? [{ id: { in: found.saleIds } }] : []),
    ];
    const findSales = (also: Prisma.SaleWhereInput[], take: number, skipSales: number) =>
        prisma.sale.findMany({
          where: {
            status: 'PUBLISHED',
            deletedAt: null,
            isInventoryContainer: false,
            ...(saleType ? { saleType } : {}),
            ...(saleSubtype ? { saleSubtype } : {}),
            AND: [notEnded, saleStatusWhere, { OR: saleMatches }, ...also],
          },
          select: {
            id: true,
            title: true,
            description: true,
            city: true,
            state: true,
            startDate: true,
            endDate: true,
            isOngoing: true,
            photoUrls: true,
            isAuctionSale: true,
            saleType: true,
            sourceName: true,
            scrapedMetadata: true, // only for the date flag below; never sent
            organizer: { select: { id: true, businessName: true, reputationTier: true, timezone: true } },
          },
          take,
          skip: skipSales,
          // id settles ties, so a sale doesn't show up on two pages. Price sorts are for items; sales stay newest first.
          orderBy: endingSoon
            ? [{ isOngoing: 'asc' as const }, { endDate: 'asc' as const }, { id: 'asc' as const }]
            : [{ createdAt: 'desc' as const }, { id: 'asc' as const }],
        });
    // Prisma matches this as a pattern, so \, % and _ in the search are escaped to mean themselves
    const exactName = { equals: escapeLike(q), mode: 'insensitive' as const };
    const [salesResult, exactSales] = await Promise.all([
      type !== 'items' ? findSales([], limit + 1, type === 'sales' ? skip : 0) : [], // one more than a page, to know if there is another
      // A sale or seller with exactly this name comes first, however old it is
      exactFirst
        ? findSales([{ OR: [{ title: exactName }, ...(exactSellerIds.length > 0 ? [{ organizerId: { in: exactSellerIds } }] : [])] }], 5, 0)
        : [],
    ]);
    const hasMoreSales = salesResult.length > limit;
    // Exact names are extra: page 1 can hold up to 5 more than the limit. It isn't cut back to the limit, because page 2
    // starts at `limit`, so a sale cut here would show nowhere. A sale put first can come again on a later page; the
    // search page leaves out one it already shows.
    const exactIds = new Set(exactSales.map((sale) => sale.id));
    const salesPage = [...exactSales, ...salesResult.slice(0, limit).filter((sale) => !exactIds.has(sale.id))];

    // Feature #453: Capture unmet demand signals for low-result queries
    // Page 1 only: a short last page of a longer list isn't unmet demand
    const totalResults = salesPage.length + itemsResult.length;
    if (page === 1 && totalResults <= 2 && q && q.length >= 2 && q.length <= 100) {
      // fire-and-forget — do not await
      captureUnmetDemand(q, cityQuery || null, null, totalResults).catch(() => {});
    }

    res.json({
      query: q,
      sales: salesPage.map(({ scrapedMetadata, ...sale }: any) => ({
        ...withSaleDateFields({ ...sale, description: stripImportBoilerplate(sale.description) }),
        ...(isDateUnconfirmed(scrapedMetadata) ? { dateUnconfirmed: true } : {}),
      })),
      hasMoreSales,
      asOf: saleNow.toISOString(),
      items: itemsResult,
      ...(type !== 'sales' ? { totalItems: found.total } : {}),
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: err.errors });
    }
    console.error('GET /api/search error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /api/search/categories/:category?page=&limit=&also=
 * Phase 29: Browse available items by category across all published sales. also: one card on /categories can stand for
 * several stored categories with the same name ("Kitchen:Tins", "Collectibles:Tins"), and opens all of them.
 * A signed-in shopper also gets the held items their pass or rank opens early.
 */
router.get('/categories/:category', searchLimiter, optionalAuthenticate, async (req: AuthRequest, res: Response) => {
  try {
    const viewer = viewerOf(req, res);
    const { category } = req.params;
    const validatedQuery = categoriesQuerySchema.parse(req.query);
    const { page, limit, also } = validatedQuery;
    const skip = (page - 1) * limit;

    const categories = distinctNames([category, ...also.split('|')]);
    const { ids, total } = await searchItemIds({ category: categories, sort: 'newest', limit, offset: skip, viewer }, { items: true });
    const items = await loadItems(ids);

    res.json({
      category,
      items,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: err.errors });
    }
    console.error('GET /api/search/categories error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /api/search/random?lat=&lng=&radiusMiles=&maxPrice=&category=&limit=12
 * Feature #10: Serendipity Search — returns random available items from active sales.
 * All query params are optional. If lat/lng/radiusMiles provided, filters by proximity.
 * Uses ORDER BY RANDOM() for genuine serendipity on every request.
 * A signed-in shopper also gets the held items their pass or rank opens early.
 */
router.get('/random', optionalAuthenticate, async (req: AuthRequest, res: Response) => {
  try {
    const viewer = viewerOf(req, res);
    const validatedQuery = randomQuerySchema.parse(req.query);
    const { limit, maxPrice, category, lat, lng, radiusMiles } = validatedQuery;

    type RawItem = {
      id: string;
      title: string;
      description: string | null;
      price: number | null;
      photo_urls: string[] | null;
      category: string | null;
      condition: string | null;
      price_before_markdown: number | null;
      markdown_applied: boolean;
      sale_id: string;
      sale_title: string;
      sale_city: string;
      sale_state: string;
      sale_start_date: Date;
      sale_end_date: Date;
      sale_source_name: string | null;
      organizer_timezone: string | null;
    };

    // Build optional SQL fragments using Prisma.sql for safe parameterization
    const priceCondition = maxPrice !== undefined && !isNaN(maxPrice)
      ? Prisma.sql`AND i.price <= ${maxPrice}`
      : Prisma.empty;

    const categoryCondition = category?.trim()
      ? Prisma.sql`AND i.category ILIKE ANY(ARRAY[${Prisma.join(categoryPatterns(category))}])`
      : Prisma.empty;

    // If location filter requested, add haversine distance condition
    const useLocation = lat !== undefined && lng !== undefined && radiusMiles !== undefined;

    const radiusKm = useLocation ? (radiusMiles as number) * 1.60934 : 0;

    // 2026-10-13 address gate: the radius test runs against the coarse (2 decimal, ~1 km) sale position, the
    // same precision the public API returns, so probing with different lat/lng/radius values cannot recover
    // the exact pin that stands in for the withheld street address.
    const locationCondition = useLocation
      ? Prisma.sql`AND s.lat IS NOT NULL AND s.lng IS NOT NULL AND (
          6371 * acos(
            LEAST(1.0, cos(radians(${lat as number})) * cos(radians(ROUND(s.lat::numeric, 2)::float8)) *
            cos(radians(ROUND(s.lng::numeric, 2)::float8) - radians(${lng as number})) +
            sin(radians(${lat as number})) * sin(radians(ROUND(s.lat::numeric, 2)::float8)))
          )
        ) <= ${radiusKm}`
      : Prisma.empty;

    // #105: SQL Injection hardening - already using Prisma.sql template with Prisma.raw conditions
    const rows = await prisma.$queryRaw<RawItem[]>(Prisma.sql`
      SELECT
        i.id,
        i.title,
        i.description,
        i.price,
        i."photoUrls" AS photo_urls,
        i.category,
        i.condition,
        s.id AS sale_id,
        s.title AS sale_title,
        s.city AS sale_city,
        s.state AS sale_state,
        s."startDate" AS sale_start_date,
        s."endDate" AS sale_end_date,
        s."sourceName" AS sale_source_name,
        o.timezone AS organizer_timezone
      ${Prisma.raw(publicItemsSql(viewer))}
        AND (s."isOngoing" = true OR s."endDate" >= NOW())
        ${priceCondition}
        ${categoryCondition}
        ${locationCondition}
      ORDER BY RANDOM()
      LIMIT ${limit}
    `);

    const items = rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      price: row.price != null ? Number(row.price) : null,
      photoUrls: row.photo_urls ?? [],
      category: row.category,
      condition: row.condition,
      sale: {
        id: row.sale_id,
        title: row.sale_title,
        city: row.sale_city,
        state: row.sale_state,
        startDate: row.sale_start_date,
        endDate: row.sale_end_date,
        ...saleDateFields({
          startDate: row.sale_start_date,
          endDate: row.sale_end_date,
          state: row.sale_state,
          sourceName: row.sale_source_name,
          organizer: { timezone: row.organizer_timezone },
        }),
      },
    }));

    return res.json({ items, count: items.length });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: err.errors });
    }
    console.error('GET /api/search/random error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * POST /api/search/visual
 * CD2 Phase 3: Visual search — upload photo, extract Vision API labels, search items.
 * Accepts: multipart form data with image file
 * Returns: { detectedLabels: string[], results: Item[] }
 * A signed-in shopper also gets the held items their pass or rank opens early.
 */
router.post('/visual', searchLimiter, optionalAuthenticate, upload.single('photo'), async (req: Request, res: Response) => { // public, no auth needed — visual search is open to guests
  try {
    const file = req.file as Express.Multer.File | undefined;
    if (!file) {
      return res.status(400).json({ error: 'No image provided' });
    }

    // Before spending: the shared monthly AI ceiling applies to everyone, and signed-out visitors have a daily
    // allowance of their own that is not charged to the organizers' share.
    if (await isAICostCeilingExceeded()) {
      return res.status(503).json({ error: "Photo search isn't available right now. Please search by keyword instead." });
    }
    const isVisitor = !(req as AuthRequest).user;
    if (isVisitor && !(await takeVisitorAiCall('visual_search'))) {
      return res.status(429).json({ error: 'Photo search is used up for visitors today. Sign in to keep using it, or search by keyword.' });
    }

    // Call Google Vision API to extract labels
    let labels: string[] = [];
    try {
      const image = file.buffer.toString('base64');
      const visionResult = isVisitor ? await getVisionLabels(image, recordVisitorVisionCall) : await getVisionLabels(image);
      // Visual search just needs search terms — combine object/shape labels and detected text.
      // (The objectLabels/detectedText split matters for AI identification confidence in
      // cloudAIService's Haiku prompts; it's not needed for this simple keyword search.)
      labels = [...visionResult.detectedText, ...visionResult.objectLabels].slice(0, 5);
    } catch (err) {
      console.error('Vision API error:', err);
      return res.status(500).json({ error: 'Failed to analyze image' });
    }

    if (labels.length === 0) {
      return res.json({ detectedLabels: [], results: [] });
    }

    const viewer = viewerOf(req as AuthRequest, res);
    // Build search query: OR logic across all detected labels
    const searchQuery = labels.join(' ');

    // Query items matching any of the detected labels
    const items = await prisma.item.findMany({
      where: {
        OR: [
          { title: { contains: labels[0], mode: 'insensitive' } },
          ...(labels.length > 1 ? labels.slice(1).map(label => ({ title: { contains: label, mode: 'insensitive' as const } })) : []),
          { description: { contains: labels[0], mode: 'insensitive' } },
          ...(labels.length > 1 ? labels.slice(1).map(label => ({ description: { contains: label, mode: 'insensitive' as const } })) : []),
        ],
        sale: { status: 'PUBLISHED', deletedAt: null },
        // AND-ed, not spread: PUBLIC_ITEM_FILTER's own `status` key used to overwrite status: 'AVAILABLE' (2026-10-13)
        AND: searchableItemGates(viewer), // the same items as text search
      },
      select: {
        id: true,
        title: true,
        description: true,
        price: true,
        photoUrls: true,
        category: true,
        condition: true,
        rarity: true, // the badge on the item card
        isLegendary: true,
        status: true,
        priceBeforeMarkdown: true,
        markdownApplied: true,
        sale: {
          select: {
            id: true,
            title: true,
            city: true,
            state: true,
            status: true,
          },
        },
      },
      take: 20,
      orderBy: { createdAt: 'desc' },
    });

    res.json({
      detectedLabels: labels,
      results: items.map(({ isLegendary, ...item }: any) => ({
        ...item,
        rarity: shownRarity({ rarity: item.rarity, isLegendary }),
        price: item.price != null ? Number(item.price) : null,
      })),
    });
  } catch (err) {
    console.error('POST /api/search/visual error:', err);
    res.status(500).json({ error: 'Visual search failed' });
  }
});

// #455: Anonymous search-query email alert
router.post('/notify', searchLimiter, notifyOnSearch);

export default router;
