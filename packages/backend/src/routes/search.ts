import { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { getVisionLabels } from '../services/cloudAIService';
import { upload } from '../controllers/uploadController';
import { notifyOnSearch } from '../controllers/searchNotificationController'; // #455
import { notEmbargoedSql, searchItemSaleIds } from '../services/itemSearchService';
import { parseRarityFilter, rarityWhere, shownRarity } from '../utils/rarityFilter';
import { PUBLIC_ITEM_FILTER } from '../helpers/itemQueries'; // Phase 1B: Rapidfire Mode public item filtering
import { searchLimiter } from '../middleware/rateLimiter';
import { optionalAuthenticate, AuthRequest } from '../middleware/auth';
import { isAICostCeilingExceeded } from '../lib/aiCostTracker';
import { takeVisitorAiCall, recordVisitorVisionCall } from '../lib/visitorAiBudget';
import { captureUnmetDemand } from '../services/unmetDemandService';
import { conditionFilterValues } from '../utils/conditionFilter';
import { saleDateFields, withSaleDateFields } from '../utils/saleTimeZone';
import { notEmbargoedForPublicWhere, notEmbargoedForViewerWhere } from '../lib/saleLocationPrivacy'; // 2026-10-13: public lists never show items still in an early-access window

const router = Router();

/** The early access rule for whoever asks: a member's own, or the public one. A member's answer is kept by no cache. */
function earlyAccessFor(req: AuthRequest, res: Response, now: Date): Prisma.ItemWhereInput {
  if (!req.user) return notEmbargoedForPublicWhere(now);
  res.set('Cache-Control', 'private, no-store');
  return notEmbargoedForViewerWhere(req.user, now);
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
 * GET /api/search?q=&type=all|sales|items&page=&limit=&priceMin=&priceMax=&condition=&category=&saleStatus=&sortBy=
 * Phase 29: Full-text search across published sales and available items with advanced filters.
 * hasMoreSales says whether type=sales has another page after this one (type=all always holds the first sales page).
 * asOf is the time the sale dates were held against. Send it back with the next page, so a sale that ends in between
 * doesn't move the pages along and hide another.
 * A signed-in shopper also finds the held items their pass or rank opens early, so their answer is never cached for others.
 */
router.get('/', searchLimiter, optionalAuthenticate, async (req: AuthRequest, res: Response) => {
  try {
    const viewer = req.user ?? undefined;
    const validatedQuery = searchQuerySchema.parse(req.query);
    const { q, type, page, limit, priceMin, priceMax, condition, rarity, category, saleStatus, sortBy, saleType, saleSubtype, asOf } = validatedQuery;
    const skip = (page - 1) * limit;

    // Strip ", ST" state suffix so "san diego, CA" → "san diego" for city matching
    const cityQuery = q.replace(/,\s*[A-Za-z]{2}$/, '').trim();

    // Sale status filter, for sales and for the sale an item is in. A permanent shop's dates are frozen, so it is
    // always active and never upcoming.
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
    const itemSaleGates = [
      ...(endingSoon ? [notEnded] : []), // a sale that is over isn't ending soon
      ...(Object.keys(saleStatusWhere).length > 0 ? [saleStatusWhere] : []),
    ];

    // Build item filters
    const itemWhere: any = {
      OR: [
        { title: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ],
      sale: {
        status: 'PUBLISHED',
        ...(saleType ? { saleType } : {}),
        ...(saleSubtype ? { saleSubtype } : {}),
        ...(itemSaleGates.length > 0 ? { AND: itemSaleGates } : {}),
      },
      // AND-ed, not spread: PUBLIC_ITEM_FILTER's own `status` key used to overwrite status: 'AVAILABLE' (2026-10-13)
      AND: [
        PUBLIC_ITEM_FILTER,
        { status: 'AVAILABLE' },
        earlyAccessFor(req, res, now),
        ...(rarity ? [rarityWhere(rarity)] : []),
      ],
    };

    // Apply price filters
    if (priceMin != null || priceMax != null) {
      itemWhere.price = {};
      if (priceMin != null) itemWhere.price.gte = priceMin / 100;
      if (priceMax != null) itemWhere.price.lte = priceMax / 100;
    }

    // Apply condition filter
    // Canonical value plus legacy spellings (LIKE_NEW, GOOD, FAIR, POOR, ...), so USED finds old rows too.
    const conditionValues = conditionFilterValues(condition);
    if (conditionValues) {
      itemWhere.condition = { in: conditionValues, mode: 'insensitive' as const };
    }

    // Apply category filter
    if (category) {
      itemWhere.category = { equals: category, mode: 'insensitive' as const };
    }

    // Determine sort order
    let itemOrderBy: any = { createdAt: 'desc' };
    if (sortBy === 'price_asc') {
      itemOrderBy = { price: 'asc' };
    } else if (sortBy === 'price_desc') {
      itemOrderBy = { price: 'desc' };
    } else if (endingSoon) {
      itemOrderBy = [{ sale: { isOngoing: 'asc' } }, { sale: { endDate: 'asc' } }, { createdAt: 'desc' }]; // nested form for a related sale; ongoing sales have no real end, so they come last
    }

    const [itemsResult, itemSaleIds] = await Promise.all([
      type !== 'sales'
        ? prisma.item.findMany({
            where: itemWhere,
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
            take: limit,
            skip: type === 'items' ? skip : 0,
            orderBy: itemOrderBy,
          })
        : Promise.resolve([]),
      // Sales with a matching item, held to the same item filters as the item list (dollars here, cents in the request)
      type !== 'items'
        ? searchItemSaleIds({
            q,
            category,
            condition,
            rarity,
            viewer,
            priceMin: priceMin !== undefined ? priceMin / 100 : undefined,
            priceMax: priceMax !== undefined ? priceMax / 100 : undefined,
          })
        : Promise.resolve([]),
    ]);

    // One query for every way a sale can match (its own text, its seller's name, an item in it), so the filters,
    // the order and the paging hold for all of them.
    const saleMatches: Prisma.SaleWhereInput[] = [
      { title: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
      { city: { contains: cityQuery, mode: 'insensitive' } },
      { organizer: { businessName: { contains: q, mode: 'insensitive' }, user: { role: 'ORGANIZER' } } },
      ...(itemSaleIds.length > 0 ? [{ id: { in: itemSaleIds } }] : []),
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
    const exactName = { equals: q.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
    const [salesResult, exactSales] = await Promise.all([
      type !== 'items' ? findSales([], limit + 1, type === 'sales' ? skip : 0) : [], // one more than a page, to know if there is another
      // A sale or seller with exactly this name comes first, however old it is
      type !== 'items' && page === 1 && !endingSoon
        ? findSales([{ OR: [{ title: exactName }, { organizer: { businessName: exactName } }] }], 5, 0)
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
      sales: salesPage.map((sale: any) => withSaleDateFields(sale)),
      hasMoreSales,
      asOf: saleNow.toISOString(),
      items: itemsResult.map(({ isLegendary, ...item }: any) => ({
        ...item,
        rarity: shownRarity({ rarity: item.rarity, isLegendary }),
        sale: item.sale && withSaleDateFields(item.sale),
        price: item.price != null ? Number(item.price) : null,
      })),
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
 * GET /api/search/categories/:category?page=&limit=
 * Phase 29: Browse available items by category across all published sales.
 * A signed-in shopper also gets the held items their pass or rank opens early.
 */
router.get('/categories/:category', optionalAuthenticate, async (req: AuthRequest, res: Response) => {
  try {
    const earlyAccess = earlyAccessFor(req, res, new Date());
    const { category } = req.params;
    const validatedQuery = categoriesQuerySchema.parse(req.query);
    const { page, limit } = validatedQuery;
    const skip = (page - 1) * limit;

    const where = {
      category: { equals: category, mode: 'insensitive' as const },
      sale: { status: 'PUBLISHED' },
      // AND-ed, not spread: PUBLIC_ITEM_FILTER's own `status` key used to overwrite status: 'AVAILABLE' (2026-10-13)
      AND: [PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }, earlyAccess],
    };

    const [items, total] = await Promise.all([
      prisma.item.findMany({
        where,
        select: {
          id: true,
          title: true,
          description: true,
          price: true,
          photoUrls: true,
          category: true,
          condition: true,
          priceBeforeMarkdown: true,
          markdownApplied: true,
          sale: {
            select: {
              id: true,
              title: true,
              city: true,
              state: true,
              startDate: true,
              endDate: true,
              sourceName: true,
              organizer: { select: { timezone: true } },
            },
          },
        },
        take: limit,
        skip,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.item.count({ where }),
    ]);

    res.json({
      category,
      items: items.map((item: any) => ({
        ...item,
        sale: item.sale && withSaleDateFields(item.sale),
        price: item.price != null ? Number(item.price) : null,
      })),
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
    const viewer = req.user ?? undefined;
    if (viewer) res.set('Cache-Control', 'private, no-store');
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

    const categoryCondition = category
      ? Prisma.sql`AND LOWER(i.category) = LOWER(${category})`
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

    // Same gates as PUBLIC_ITEM_FILTER, in SQL: no hidden, grace-locked, consignor-tag or soft-deleted items. Plus the
    // early access rule of item search: nothing this viewer has to wait for (built from constants, never from the request).
    const embargoCondition = Prisma.sql`
        AND i."isActive" = true
        AND i."listingType" IS DISTINCT FROM 'CONSIGNOR_TAG'
        AND i."deletedAt" IS NULL
        AND s."deletedAt" IS NULL${Prisma.raw(notEmbargoedSql(viewer))}`;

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
      FROM "Item" i
      JOIN "Sale" s ON i."saleId" = s.id
      JOIN "Organizer" o ON s."organizerId" = o.id
      WHERE
        i.status = 'AVAILABLE'
        AND s.status = 'PUBLISHED'
        AND (s."isOngoing" = true OR s."endDate" >= NOW())
        AND i."draftStatus" = 'PUBLISHED'
        ${embargoCondition}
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
        sale: { status: 'PUBLISHED' },
        // AND-ed, not spread: PUBLIC_ITEM_FILTER's own `status` key used to overwrite status: 'AVAILABLE' (2026-10-13)
        AND: [PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }, earlyAccessFor(req as AuthRequest, res, new Date())],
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
