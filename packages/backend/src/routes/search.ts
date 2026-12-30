import { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { getVisionLabels } from '../services/cloudAIService';
import { upload } from '../controllers/uploadController';
import { notifyOnSearch } from '../controllers/searchNotificationController'; // #455
import { searchItems } from '../services/itemSearchService';
import { PUBLIC_ITEM_FILTER } from '../helpers/itemQueries'; // Phase 1B: Rapidfire Mode public item filtering
import { searchLimiter } from '../middleware/rateLimiter';
import { optionalAuthenticate, AuthRequest } from '../middleware/auth';
import { isAICostCeilingExceeded } from '../lib/aiCostTracker';
import { takeVisitorAiCall, recordVisitorVisionCall } from '../lib/visitorAiBudget';
import { captureUnmetDemand } from '../services/unmetDemandService';
import { conditionFilterValues } from '../utils/conditionFilter';
import { saleDateFields, withSaleDateFields } from '../utils/saleTimeZone';
import { notEmbargoedForPublicWhere } from '../lib/saleLocationPrivacy'; // 2026-10-13: public lists never show items still in an early-access window

const router = Router();

// Search query validation schemas
const searchQuerySchema = z.object({
  q: z.string().min(2, 'Search query must be at least 2 characters'),
  type: z.enum(['all', 'sales', 'items']).optional().default('all'),
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().min(1).max(20).optional().default(10),
  priceMin: z.coerce.number().int().optional(),
  priceMax: z.coerce.number().int().optional(),
  condition: z.string().optional(),
  category: z.string().optional(),
  saleStatus: z.string().optional().default('all'),
  sortBy: z.string().optional().default('recent'),
  saleType: z.string().optional(),
  // ADR-023 Phase 2: allow filtering /api/search sale results by saleSubtype, same pattern as saleType
  saleSubtype: z.string().optional(),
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
 */
router.get('/', searchLimiter, async (req: Request, res: Response) => {
  try {
    const validatedQuery = searchQuerySchema.parse(req.query);
    const { q, type, page, limit, priceMin, priceMax, condition, category, saleStatus, sortBy, saleType, saleSubtype } = validatedQuery;
    const skip = (page - 1) * limit;

    // Strip ", ST" state suffix so "san diego, CA" → "san diego" for city matching
    const cityQuery = q.replace(/,\s*[A-Za-z]{2}$/, '').trim();

    const textWhere = {
      OR: [
        { title: { contains: q, mode: 'insensitive' as const } },
        { description: { contains: q, mode: 'insensitive' as const } },
        { city: { contains: cityQuery, mode: 'insensitive' as const } },
      ],
    };

    // Build sale status filter
    const now = new Date();
    const notEnded = { OR: [{ isOngoing: true }, { endDate: { gte: now } }] };
    const endingSoon = sortBy === 'ending_soon';
    let saleStatusWhere = {};
    if (saleStatus === 'active') {
      saleStatusWhere = {
        startDate: { lte: now },
        OR: [{ isOngoing: true }, { endDate: { gte: now } }],
      };
    } else if (saleStatus === 'upcoming') {
      saleStatusWhere = { startDate: { gt: now } };
    }

    // Build item filters
    const itemWhere: any = {
      OR: [
        { title: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ],
      sale: { status: 'PUBLISHED', ...saleStatusWhere, ...(endingSoon ? { AND: [notEnded] } : {}) }, // a sale that is over isn't ending soon
      // AND-ed, not spread: PUBLIC_ITEM_FILTER's own `status` key used to overwrite status: 'AVAILABLE' (2026-10-13)
      AND: [PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }, notEmbargoedForPublicWhere(now)],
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

    const [salesResult, itemsResult, itemSearchResult, organizerSearchResult] = await Promise.all([
      type !== 'items'
        ? prisma.sale.findMany({
            where: { ...textWhere, status: 'PUBLISHED', deletedAt: null, isInventoryContainer: false, AND: [{ OR: [{ isOngoing: true }, { endDate: { gte: new Date() } }] }], ...(saleType ? { saleType } : {}), ...(saleSubtype ? { saleSubtype } : {}) },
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
            take: limit,
            skip: type === 'sales' ? skip : 0,
            orderBy: endingSoon ? [{ isOngoing: 'asc' as const }, { endDate: 'asc' as const }] : { startDate: 'asc' as const },
          })
        : Promise.resolve([]),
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
      // Search items by FTS to find sale IDs that have matching items
      type !== 'items' && q
        ? searchItems({ q, limit: 100, offset: 0 })
        : Promise.resolve(null),
      // Search organizers by business name
      type !== 'items' && q
        ? prisma.organizer.findMany({
            where: {
              businessName: { contains: q, mode: 'insensitive' },
              user: { role: 'ORGANIZER' },
            },
            select: {
              id: true,
            },
            take: 100,
          })
        : Promise.resolve([]),
    ]);

    // If searching sales, merge in sales from items that match and from organizers that match
    let finalSalesResult = salesResult;
    if (type !== 'items' && q.length >= 2) {
      const saleIdsToFetch = new Set<string>();

      // Get sale IDs from items that match the query (skip null saleId — inventory items)
      if (itemSearchResult) {
        itemSearchResult.data.forEach((item) => { if (item.saleId) saleIdsToFetch.add(item.saleId); });
      }

      // Get sale IDs from organizers whose names match the query
      if (organizerSearchResult && organizerSearchResult.length > 0) {
        const organizerIds = organizerSearchResult.map((org) => org.id);
        const salesByOrganizer = await prisma.sale.findMany({
          where: {
            organizerId: { in: organizerIds },
            status: 'PUBLISHED',
            deletedAt: null,
            isInventoryContainer: false,
            OR: [{ isOngoing: true }, { endDate: { gte: new Date() } }],
          },
          select: { id: true },
          take: 200, // P2: bound unbounded public findMany — final result is sliced to `limit` anyway
        });
        salesByOrganizer.forEach((sale) => saleIdsToFetch.add(sale.id));
      }

      // Fetch all matching sales (from items and organizers)
      if (saleIdsToFetch.size > 0) {
        const salesFromMatches = await prisma.sale.findMany({
          where: {
            id: { in: Array.from(saleIdsToFetch) },
            status: 'PUBLISHED',
            deletedAt: null,
            ...notEnded,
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
        });
        // Merge: deduplicate by ID, keep the original sale results and add any new ones
        const saleIdSet = new Set(finalSalesResult.map((s: any) => s.id));
        const newSales = salesFromMatches.filter((s: any) => !saleIdSet.has(s.id));
        const merged = [...finalSalesResult, ...newSales];
        if (endingSoon && page === 1) merged.sort((a, b) => Number(a.isOngoing) - Number(b.isOngoing) || a.endDate.getTime() - b.endDate.getTime()); // later pages keep their own sales first
        finalSalesResult = merged.slice(0, limit);
      }
    }

    // Feature #453: Capture unmet demand signals for low-result queries
    const totalResults = finalSalesResult.length + itemsResult.length;
    if (totalResults <= 2 && q && q.length >= 2 && q.length <= 100) {
      // fire-and-forget — do not await
      captureUnmetDemand(q, cityQuery || null, null, totalResults).catch(() => {});
    }

    res.json({
      query: q,
      sales: finalSalesResult.map((sale: any) => withSaleDateFields(sale)),
      items: itemsResult.map((item: any) => ({
        ...item,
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
 */
router.get('/categories/:category', async (req: Request, res: Response) => {
  try {
    const { category } = req.params;
    const validatedQuery = categoriesQuerySchema.parse(req.query);
    const { page, limit } = validatedQuery;
    const skip = (page - 1) * limit;

    const where = {
      category: { equals: category, mode: 'insensitive' as const },
      sale: { status: 'PUBLISHED' },
      // AND-ed, not spread: PUBLIC_ITEM_FILTER's own `status` key used to overwrite status: 'AVAILABLE' (2026-10-13)
      AND: [PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }, notEmbargoedForPublicWhere(new Date())],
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
 */
router.get('/random', async (req: Request, res: Response) => {
  try {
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

    // Same gates as PUBLIC_ITEM_FILTER + notEmbargoedForPublicWhere, in SQL: no hidden, grace-locked, consignor-tag
    // or soft-deleted items, and nothing still inside an early-access window (Hunt Pass embargo, fresh RARE /
    // LEGENDARY rarity delay, Legendary before legendaryVisibleAt).
    const embargoCondition = Prisma.sql`
        AND i."isActive" = true
        AND i."listingType" IS DISTINCT FROM 'CONSIGNOR_TAG'
        AND i."deletedAt" IS NULL
        AND s."deletedAt" IS NULL
        AND (i."earlyAccessUntil" IS NULL OR i."earlyAccessUntil" <= NOW())
        AND NOT (i.rarity = 'LEGENDARY' AND i."createdAt" > NOW() - INTERVAL '12 hours')
        AND NOT (i.rarity = 'RARE' AND i."createdAt" > NOW() - INTERVAL '6 hours')
        AND NOT (i."isLegendary" = true AND i."legendaryVisibleAt" IS NOT NULL AND i."legendaryVisibleAt" > NOW())`;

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
        AND: [PUBLIC_ITEM_FILTER, { status: 'AVAILABLE' }, notEmbargoedForPublicWhere(new Date())],
      },
      select: {
        id: true,
        title: true,
        description: true,
        price: true,
        photoUrls: true,
        category: true,
        condition: true,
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
      results: items.map((item: any) => ({
        ...item,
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
