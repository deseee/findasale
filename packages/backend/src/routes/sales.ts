import { Router } from 'express';
import { canonicalCitySlug, CITY_SLUG_PATTERN } from '../utils/citySlug';
import {
  listSales,
  getMySales,
  getSale,
  createSale,
  updateSale,
  updateSaleStatus,
  getSalePublishReadinessHandler,
  redateSale,
  deleteSale,
  searchSales,
  generateQRCode,
  trackQrScan,
  generateIcal,
  getSalesByNeighborhood,
  getSalesByCity,
  cloneSale,
  getSaleActivity,
  generateSaleDescriptionHandler,
  getCities,
  updateMarkdownConfig,
  getMarkdownConfig,
  cancelSale,
  recordVisit,
  checkInToSale,
} from '../controllers/saleController';
import { generateMarketingKit } from '../controllers/marketingKitController';
import { getSaleLabels } from '../controllers/labelController'; // W2
import { getHeatmapHandler } from '../controllers/heatmapController'; // Feature #28
import rippleRoutes from './ripples'; // Feature #51: Sale Ripples
import photoOpsRoutes from './photoOps'; // Feature #39: Photo Op Stations
import treasureHuntQRRoutes from './treasureHuntQR'; // Feature #85: Treasure Hunt QR
import { createAlaCarteSquarePayment } from '../controllers/squarePaymentController'; // #132: À La Carte (2026-09-18: migrated from dead Stripe checkout to Square)
import { getApproachNotes, updateApproachNotes, sendApproachNotification } from '../controllers/arrivalController'; // Feature #84: Approach Notes
import { exportSaleToEbay } from '../controllers/ebayController'; // Feature #244: eBay CSV export
import { exportCommerceManagerFeed } from '../controllers/exportController'; // Commerce Manager data feed
import { returnItemsToInventoryHandler } from '../controllers/returnToInventoryController'; // Feature #300: Return to Inventory
import { toggleSaleRSVP, removeRSVP, getRSVPCount, getMyRSVPStatus, getRSVPAttendees, setRSVPNameVisibility } from '../controllers/rsvpController'; // Feature #154: Sale RSVP
import { authenticate, optionalAuthenticate, lenientOptionalAuthenticate, AuthRequest } from '../middleware/auth';
import { requireOrganizer } from '../middleware/auth';
import { getSaleStatusForViewer } from '../controllers/saleStatusController';
import { requireTier } from '../middleware/requireTier';
import { trackScanLimiter } from '../middleware/trackScanLimiter'; // per-IP/per-sale cap for the public track-scan route
import { aiAnalyzeLimiter } from '../middleware/rateLimiter';
import { prisma } from '../lib/prisma';
import { geocodeCityStateWithStatus, type GeocodeCityStateResult } from '../services/geocodingService'; // ADR-091: radius-aware city pages
import { getSaleOgBuyerCount } from '../services/badgeService'; // Feature #404: OG Buyer count
import { redactSalesForViewer, notEmbargoedForPublicWhere } from '../lib/saleLocationPrivacy'; // public address gate + early-access embargo
import { PUBLIC_ITEM_FILTER } from '../helpers/itemQueries';
import { canAccessOrganizerSales } from '../utils/saleStaffAccess';
import { listSitemapSales } from '../utils/thinSale'; // 2026-11-19: thin sales stay out of the sitemap

const router = Router();

// ---------------------------------------------------------------------------
// RETAIL suppression filter — S934 data-quality audit
// Suppresses junk scraped rows from city×category SEO pages at query time.
// No database mutations — filter only.
// ---------------------------------------------------------------------------

// Canadian province codes to exclude from US SEO pages
const CANADIAN_PROVINCES = new Set([
  'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT',
]);

// Clean RETAIL suffix categories (0–4% junk). Anything NOT in this list is suppressed.
// Audit ref: §3 — clean categories verified via heuristic scan.
const RETAIL_CLEAN_SUFFIXES = new Set([
  'Antique Mall',
  'Pawn Shop',
  'Thrift Store',
  'Resale Shop',
  'Used Furniture Store',
  'Auction House',
  'Surplus Store',
  'Record Store',
  'Salvage Store',
  'Used Electronics',
  'Antique Dealer',
  'Vintage Shop',
  'Jewelry Resale',
  'Used Bookstore',
  'Used Sporting Goods',
  'Coin Dealer',
  'Estate Liquidator',
]);

// Non-resale business keywords — suppress any RETAIL title containing these terms.
// Catches residual junk inside otherwise-clean categories (e.g. dental center in Antique Mall).
// Audit ref: §2 — heuristic blocklist used to classify 1,312 junk rows.
export const RETAIL_JUNK_KEYWORDS = [ // exported for #567 companyDirectoryController
  'real estate', 'realty', 'realtor', 'bienes raices',
  'brewing', 'brewery', 'brew',
  'barber', 'barbershop',
  'smoke shop', 'vape', 'kratom',
  'restaurant', 'cafe', 'coffee', 'diner',
  'church', 'cathedral', 'chapel',
  'university', 'college', 'school',
  'attorney', 'law firm', 'legal',
  'dental', 'dentist', 'orthodontic',
  'medical', 'clinic', 'hospital',
  'insurance',
  'salon', 'spa', 'beauty',
  'manufacturing', 'industries', 'industrial',
  'dealership', 'auto sales', 'motors',
  'theatre', 'theater',
  'funeral', 'mortuary',
  'pool', 'aquatic',
  'racquet', 'tennis',
];

/**
 * Extract the suffix category from a RETAIL title of the form:
 *   "Shop Name — Category in City, ST"
 * Returns null if the title has no suffix (raw scraped business name with no category).
 */
function extractRetailSuffix(title: string): string | null {
  const match = title.match(/— (.+?) in /);
  return match ? match[1] : null;
}

/**
 * Returns true if a RETAIL sale row should be suppressed from public SEO pages.
 * Suppression rules (in priority order):
 *  1. Canadian region gate — exclude if state is a Canadian province code
 *  2. No-suffix bucket — raw scraped names with no "— Category in City" pattern (28% junk)
 *  3. Excluded suffix categories — Estate Sale Company (39% junk), Consignment Shop (22% junk)
 *  4. Business-keyword blocklist — non-resale businesses in any suffix category
 * Deduplification is handled separately in the calling code.
 */
function shouldSuppressRetailRow(sale: { title: string; state: string }): boolean {
  const stateUpper = sale.state.toUpperCase();

  // Rule 1: Canadian region gate
  if (CANADIAN_PROVINCES.has(stateUpper)) return true;

  const suffix = extractRetailSuffix(sale.title);

  // Rule 2: No-suffix raw-name bucket — 3,459 rows, 28% junk, not salvageable
  if (suffix === null) return true;

  // Rule 3: Excluded suffix categories
  if (!RETAIL_CLEAN_SUFFIXES.has(suffix)) return true;

  // Rule 4: Business-keyword blocklist (case-insensitive)
  const titleLower = sale.title.toLowerCase();
  for (const kw of RETAIL_JUNK_KEYWORDS) {
    if (titleLower.includes(kw)) return true;
  }

  return false;
}

/**
 * Deduplicate an array of sales by title (case-insensitive).
 * Keeps the first occurrence (earliest startDate, as the query is ordered by startDate asc).
 * Removes 1,478 duplicate rows per S934 audit §4.
 */
function deduplicateByTitle(sales: Array<{ title: string; [key: string]: unknown }>): typeof sales {
  const seen = new Set<string>();
  const out: typeof sales = [];
  for (const s of sales) {
    const key = s.title.toLowerCase().trim();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------

// Public routes
router.get('/', listSales);
router.get('/search', searchSales);
router.get('/cities', getCities); // Get cities with active sales counts
router.get('/heatmap', getHeatmapHandler); // Feature #28: Neighborhood heatmap
router.get('/neighborhood/:slug', getSalesByNeighborhood); // U2: SEO landing pages
router.get('/city/:city', getSalesByCity); // Bug fix: City page route


// SEO: GET /sales/by-city/:citySlug — city landing page data
// citySlug format: "grand-rapids-mi", "chicago-il", etc.
//
// ADR-091 (2026-07-21): radius-aware. The old exact city-string match missed real
// nearby inventory whenever a scraped Sale's `city` field didn't exactly equal the
// searched town (e.g. real EstateSalesNet listings tagged "Fairhope"/"Daphne"/"Mobile"
// never matched a "foley-al" page even though they're 20-30mi away). Sale.lat/lng are
// 98.7%+ populated (verified live 2026-07-21) so a haversine radius query against the
// city-slug's geocoded centroid surfaces that inventory instead. Falls back to the
// original exact-match behavior if the city-slug cannot be geocoded at all (network
// failure, Nominatim down) so the page still renders something rather than erroring.
const RADIUS_MILES = 35;
const EARTH_RADIUS_MILES = 3959;

function haversineMiles(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_MILES * c;
}

// Resolve a city-slug to a lat/lng centroid: persistent-cache hit, else geocode + persist.
// Returns geocoderStatus alongside the centroid so /by-city can tell a confirmed
// nonexistent place (not_found) apart from a geocoder outage (error) -- both used
// to collapse into the same `null` centroid, which is how a fake city slug like
// "zzqqxx-mi" rendered a 200 (fell through to the exact-match fallback and simply
// returned 0 sales, indistinguishable from a real city having 0 sales right now).
async function resolveCityCoordinate(
  slug: string,
  cityName: string,
  stateCode: string
): Promise<{ centroid: { lat: number; lng: number } | null; geocoderStatus: GeocodeCityStateResult['status'] }> {
  const cached = await prisma.cityCoordinate.findUnique({ where: { slug } });
  if (cached) return { centroid: { lat: cached.lat, lng: cached.lng }, geocoderStatus: 'ok' };

  const { result: geocoded, status } = await geocodeCityStateWithStatus(cityName, stateCode);
  if (!geocoded) return { centroid: null, geocoderStatus: status };

  try {
    await prisma.cityCoordinate.upsert({
      where: { slug },
      create: {
        slug,
        city: cityName,
        state: stateCode,
        lat: geocoded.lat,
        lng: geocoded.lng,
        source: geocoded.source,
      },
      update: {
        lat: geocoded.lat,
        lng: geocoded.lng,
        source: geocoded.source,
        geocodedAt: new Date(),
      },
    });
  } catch (err) {
    // Non-fatal — worst case we re-geocode next request instead of hitting cache.
    console.error('[sales/by-city] CityCoordinate persist error (non-fatal):', err);
  }

  return { centroid: { lat: geocoded.lat, lng: geocoded.lng }, geocoderStatus: 'ok' };
}

router.get('/by-city/:citySlug', async (req, res) => {
  try {
    const { citySlug } = req.params;
    const { category } = req.query as { category?: string };

    // Validate slug format: word-chars-state e.g. "grand-rapids-mi"
    if (!CITY_SLUG_PATTERN.test(citySlug)) {
      return res.status(400).json({ error: 'Invalid city slug format' });
    }

    // Parse city + state from slug: last 2-char segment is state
    const parts = citySlug.split('-');
    const stateCode = parts[parts.length - 1].toUpperCase();
    const cityName = parts
      .slice(0, -1)
      .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');

    // Map category slug → saleType enum
    const categoryMap: Record<string, string> = {
      'estate-sales': 'ESTATE',
      'yard-sales': 'YARD',
      'auctions': 'AUCTION',
      'flea-markets': 'FLEA_MARKET',
      'resale': 'RETAIL',
    };
    const saleTypeFilter = category ? categoryMap[category] : undefined;

    // Problem C: expand city match to known borough/alias sets — still used as the
    // fallback path when geocoding is unavailable.
    const cityAliases: Record<string, string[]> = {
      'New York': ['New York City', 'NYC', 'Brooklyn', 'Queens', 'Bronx', 'Staten Island', 'Manhattan'],
      'Los Angeles': ['LA', 'Los Angeles City'],
      'Chicago': ['Chicago City'],
    };

    const { centroid, geocoderStatus } = await resolveCityCoordinate(citySlug, cityName, stateCode);

    // Base "active" condition, same convention as /sales/city-slugs's activeRows query.
    const activeDateClause = { OR: [{ isOngoing: true }, { endDate: { gte: new Date() } }] };

    let candidateSales: Array<Record<string, any>>;
    let usedRadiusMatch = false;

    if (centroid) {
      usedRadiusMatch = true;
      // Bounding-box prefilter (cheap, indexable) before the precise haversine cut.
      // 1 degree latitude ≈ 69 miles everywhere; 1 degree longitude ≈ 69*cos(lat) miles.
      const latDelta = RADIUS_MILES / 69;
      const lngDelta = RADIUS_MILES / (69 * Math.max(Math.cos((centroid.lat * Math.PI) / 180), 0.1));

      candidateSales = await prisma.sale.findMany({
        where: {
          status: 'PUBLISHED',
          deletedAt: null,
          ...activeDateClause,
          lat: { gte: centroid.lat - latDelta, lte: centroid.lat + latDelta },
          lng: { gte: centroid.lng - lngDelta, lte: centroid.lng + lngDelta },
        },
        select: {
          id: true,
          title: true,
          saleType: true,
          startDate: true,
          endDate: true,
          city: true,
          state: true,
          address: true,
          photoUrls: true,
          status: true,
          isOngoing: true,
          sourceUrl: true,
          sourceName: true,
          scrapedMetadata: true,
          lat: true,
          lng: true,
          organizer: { select: { id: true, businessName: true, timezone: true } }, // timezone: address gate input only, stripped below
        },
        take: 2000, // bounding box can be broad in dense metros; trimmed by haversine + fetchLimit below
      });

      candidateSales = candidateSales.filter(
        (s) => s.lat != null && s.lng != null && haversineMiles(centroid.lat, centroid.lng, s.lat as number, s.lng as number) <= RADIUS_MILES
      );
    } else {
      // OBSERVABILITY (2026-07-28): this branch used to degrade result quality in total
      // silence. The endpoint still answered 200, just with the far narrower exact
      // city-string result set, so a city page rendering nothing was indistinguishable
      // from a city that genuinely has nothing. Measured against production the same
      // day: 1,088 of the 2,710 city slugs with active inventory had no CityCoordinate
      // row at all, and spot-checked slugs (burton-mi, beltsville-md) returned 50 sales
      // each once a centroid existed while showing 0 without one.
      // Logged at warn level with a stable, greppable token so a regression is visible
      // in Railway logs without a metrics backend — search: EXACT-FALLBACK.
      // The durable fix is jobs/cityCoordinateBackfillJob.ts, which warms this cache
      // ahead of traffic; this log is how we find out when it has stopped keeping up.
      console.warn(
        `[sales/by-city] EXACT-FALLBACK slug=${citySlug} city="${cityName}" state=${stateCode} ` +
          `- no CityCoordinate row and geocoding returned nothing; serving exact city-string ` +
          `match instead of the ${RADIUS_MILES}mi radius query.`
      );

      // Fallback: original exact-string-match behavior (geocoding failed entirely).
      const aliases = cityAliases[cityName] ?? [];
      const whereClause: any = {
        status: 'PUBLISHED',
        deletedAt: null,
        ...activeDateClause,
        state: { equals: stateCode, mode: 'insensitive' },
      };
      if (aliases.length > 0) {
        whereClause.city = { in: [cityName, ...aliases], mode: 'insensitive' };
      } else {
        whereClause.city = { equals: cityName, mode: 'insensitive' };
      }

      candidateSales = await prisma.sale.findMany({
        where: whereClause,
        select: {
          id: true,
          title: true,
          saleType: true,
          startDate: true,
          endDate: true,
          city: true,
          state: true,
          address: true,
          photoUrls: true,
          status: true,
          isOngoing: true,
          sourceUrl: true,
          sourceName: true,
          scrapedMetadata: true,
          organizer: { select: { id: true, businessName: true, timezone: true } }, // timezone: address gate input only, stripped below
        },
        take: 2000,
      });

      console.warn(
        `[sales/by-city] EXACT-FALLBACK slug=${citySlug} served ${candidateSales.length} row(s) ` +
          `from the exact city-string query.`
      );
    }

    // activeByType — computed from this SAME radius (or fallback exact-match) set,
    // across ALL sale types, so gating (noindex) and rendering (what's shown) never
    // disagree. Mirrors /sales/city-slugs's activeRows definition (PUBLISHED + active date).
    const activeByType: Record<string, number> = {};
    for (const s of candidateSales) {
      activeByType[s.saleType] = (activeByType[s.saleType] ?? 0) + 1;
    }

    const saleTypeScoped = saleTypeFilter ? candidateSales.filter((s) => s.saleType === saleTypeFilter) : candidateSales;

    // Fetch more rows when RETAIL is in scope so post-suppression result set is still
    // populated after junk is removed (audit: ~55% of RETAIL rows are suppressed).
    const isRetailQuery = saleTypeFilter === 'RETAIL' || !saleTypeFilter;
    const fetchLimit = isRetailQuery ? 300 : 50;

    const sales = saleTypeScoped
      .sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime() || new Date(a.endDate).getTime() - new Date(b.endDate).getTime())
      .slice(0, fetchLimit);

    // ---------------------------------------------------------------------------
    // Geo-mismatch suppression — exclude scraped rows whose city/state could NOT be
    // confirmed to match the scraped address (geoConfidence='unresolved' in
    // scrapedMetadata, set by facebook-events-discovery.ts parsePlace()). The flag was
    // being written but nothing acted on it, so mismatched rows (e.g. a "Phoenix, AZ"
    // sale whose real scraped address is in Modesto, CA) rendered on the wrong city
    // page. Post-query, no DB mutation — same pattern as RETAIL suppression below.
    // (claude_docs/STATE.md Blocked Queue — Facebook Events Scraper)
    // ---------------------------------------------------------------------------
    let filteredSales = sales.filter((s: any) => {
      const meta = s.scrapedMetadata as Record<string, unknown> | null;
      return !(meta && meta.geoConfidence === 'unresolved');
    });
    if (isRetailQuery) {
      filteredSales = filteredSales.filter((s: any) => {
        // Only apply suppression to RETAIL rows; pass non-RETAIL through unchanged
        if (s.saleType !== 'RETAIL') return true;
        return !shouldSuppressRetailRow({ title: s.title, state: s.state });
      });

      // Collapse exact-title duplicates (1,478 redundant rows per audit §4)
      const nonRetail = filteredSales.filter((s: any) => s.saleType !== 'RETAIL');
      const retailOnly = filteredSales.filter((s: any) => s.saleType === 'RETAIL');
      const deduped = deduplicateByTitle(retailOnly as Array<{ title: string; [key: string]: unknown }>);
      filteredSales = [...nonRetail, ...(deduped as typeof sales)];
    }

    // Cap final output at 50 rows after suppression
    const capped = filteredSales.slice(0, 50);

    // Derive available categories from the full radius/fallback set (ignoring the
    // category filter for the sidebar), same intent as the original implementation.
    const categorySet = new Set<string>(candidateSales.map((s: any) => s.saleType));
    const categories = Array.from(categorySet);

    // Street address gate (2026-10-13): this public route has no auth, so every caller is anonymous and
    // gets city-level location only (lib/saleLocationPrivacy.ts). Online-only sales keep an empty address.
    const serialized = redactSalesForViewer(capped as Array<Record<string, any>>, (req as any).user).map((s: any) => {
      const { scrapedMetadata, lat, lng, ...rest } = s;
      const { timezone: _tz, ...organizer } = (rest.organizer ?? {}) as Record<string, any>;
      return {
        ...rest,
        ...(rest.organizer ? { organizer } : {}),
        startDate: s.startDate instanceof Date ? s.startDate.toISOString() : s.startDate,
        endDate: s.endDate instanceof Date ? s.endDate.toISOString() : s.endDate,
        photoUrl: s.photoUrls?.[0] ?? null,
      };
    });

    return res.json({
      city: cityName,
      state: stateCode,
      slug: citySlug,
      sales: serialized,
      totalCount: serialized.length,
      categories,
      activeByType,
      activeCount: Object.values(activeByType).reduce((a, b) => a + b, 0),
      matchMode: usedRadiusMatch ? 'radius' : 'exact-fallback',
      // 'not_found'  -- geocoder confirmed this slug isn't a real place (or the
      //                 state/province code isn't recognized at all).
      // 'error'      -- the geocoder call itself failed/timed out; unknown either way.
      // 'ok'         -- geocoder succeeded (or a cached centroid already existed).
      // Frontend 404s ONLY on 'not_found', never on 'error' (see companies-deindex
      // fix pattern) or 'ok' (even with 0 sales -- the place is real, just quiet).
      geocoderStatus,
    });
  } catch (err) {
    console.error('[sales/by-city] error:', err);
    return res.status(500).json({ error: 'Failed to fetch city sales' });
  }
});

// SEO: GET /sales/city-slugs — returns all available city slugs for sitemaps/getStaticPaths
router.get('/city-slugs', async (req, res) => {
  try {
    const rows = await prisma.$queryRaw<Array<{ city: string; state: string; count: bigint }>>`
      SELECT
        city,
        state,
        COUNT(*) AS count
      FROM "Sale"
      WHERE status IN ('PUBLISHED', 'ENDED')
        AND city IS NOT NULL
        AND state IS NOT NULL
      GROUP BY city, state
      ORDER BY count DESC
      LIMIT 200
    `;

    // S1071 crawl-budget: per-saleType ACTIVE counts per city, so the sitemap can emit
    // city×type URLs only where real inventory exists. "Active" mirrors /sales/by-city:
    // status='PUBLISHED' AND endDate >= NOW(). saleType values per schema.prisma:
    // ESTATE | YARD | AUCTION | FLEA_MARKET | RETAIL.
    const activeRows = await prisma.$queryRaw<Array<{ city: string; state: string; saleType: string; count: bigint }>>`
      SELECT city, state, "saleType", COUNT(*) AS count
      FROM "Sale"
      WHERE status = 'PUBLISHED'
        AND "endDate" >= NOW()
        AND city IS NOT NULL
        AND state IS NOT NULL
      GROUP BY city, state, "saleType"
    `;

    const activeByCity = new Map<string, { total: number; byType: Record<string, number> }>();
    for (const r of activeRows) {
      const key = `${r.city.toLowerCase()}|${r.state.toLowerCase()}`;
      const entry = activeByCity.get(key) ?? { total: 0, byType: {} };
      const n = Number(r.count);
      entry.total += n;
      entry.byType[r.saleType] = (entry.byType[r.saleType] ?? 0) + n;
      activeByCity.set(key, entry);
    }

    // 2026-07-28: the slug is now built in JS by the single canonical generator
    // (utils/citySlug.ts) instead of in SQL, so this endpoint — which feeds the
    // sitemap AND every city getStaticPaths — can no longer drift from the metro
    // index (indexController) or the ISR revalidation trigger (revalidationService).
    // canonicalCitySlug() returns null for rows that cannot yield a valid slug
    // (non-Latin city names exist in Sale.city); those are dropped rather than
    // emitted as URLs the API would reject with a 400.
    //
    // Distinct (city, state) rows can legitimately collapse onto ONE canonical
    // slug — production has 18 such pairs, e.g. ('Washington','DC') and
    // ('Washington','D.C.') both -> "washington-dc", ('St Petersburg','FL') and
    // ('St. Petersburg','FL') both -> "st-petersburg-fl". Emitting a slug twice
    // would push duplicate paths into getStaticPaths and duplicate <url> entries
    // into the sitemap, so counts are merged. Rows arrive ORDER BY count DESC, so
    // the first row for a slug supplies the display city/state.
    type CitySlugRow = {
      slug: string;
      city: string;
      state: string;
      count: number;
      activeCount: number;
      activeByType: Record<string, number>;
    };
    const bySlug = new Map<string, CitySlugRow>();

    for (const r of rows) {
      const slug = canonicalCitySlug(r.city, r.state);
      if (!slug) continue;

      const active = activeByCity.get(`${r.city.toLowerCase()}|${r.state.toLowerCase()}`);
      const existing = bySlug.get(slug);

      if (!existing) {
        bySlug.set(slug, {
          slug,
          city: r.city,
          state: r.state,
          count: Number(r.count),
          // S1071 additive fields — existing slug/city/state/count consumers are unaffected
          activeCount: active?.total ?? 0,
          activeByType: { ...(active?.byType ?? {}) },
        });
        continue;
      }

      existing.count += Number(r.count);
      existing.activeCount += active?.total ?? 0;
      for (const [saleType, n] of Object.entries(active?.byType ?? {})) {
        existing.activeByType[saleType] = (existing.activeByType[saleType] ?? 0) + n;
      }
    }

    const slugs = Array.from(bySlug.values()).sort((a, b) => b.count - a.count);

    return res.json({ slugs, total: slugs.length });
  } catch (err) {
    console.error('[sales/city-slugs] error:', err);
    if (res.headersSent) return; // Sentry FINDASALE-NODEJS-91: the request timeout already answered 503
    return res.status(500).json({ error: 'Failed to fetch city slugs' });
  }
});

// SEO: GET /sales/sitemap — returns all PUBLISHED sale IDs + updatedAt for sitemaps
// Returns at most 5000 most recently updated sales to stay within sitemap limits.
// No auth, no endDate filter (expired sales still have indexable pages).
// PUBLISHED + not deleted already keeps pruned (hard-deleted), ENDED, CANCELLED and ARCHIVED sales out.
// 2026-11-19: thin sales (no public items, no photos, description under 50 chars; utils/thinSale.ts) are
// noindex on /sales/[id], so they are left out here too: a sitemap must not list noindex pages.
router.get('/sitemap', async (req, res) => {
  try {
    const sales = await listSitemapSales(5000);
    return res.json({ sales });
  } catch (err) {
    console.error('[sales/sitemap] error:', err);
    return res.status(500).json({ error: 'Failed to fetch sitemap sales' });
  }
});

// /mine must be registered before /:id so Express doesn't treat "mine" as an ID
router.get('/mine', authenticate, getMySales);

// Specific /:id/* routes MUST come before generic /:id to prevent catch-all matching
router.get('/:id/activity', getSaleActivity); // Real-time activity feed (public)
// Feature #14: Real-time status. Public subset (items remaining) for everyone; revenue / sold / holds only
// for the sale's organizer, staff and admin (2026-10-13, see controllers/saleStatusController).
router.get('/:id/status', optionalAuthenticate, getSaleStatusForViewer);
router.get('/:id/calendar.ics', lenientOptionalAuthenticate, generateIcal); // BUG FIX #184: public, no auth needed — must be before /:id. Lenient: a calendar app or a plain link cannot refresh an expired token, so a bad/expired token is anonymous (city-level calendar), never a 401.
router.get('/:saleId/labels', authenticate, getSaleLabels); // W2: all-items label PDF
router.get('/:id/markdown-config', authenticate, getMarkdownConfig);
// Feature #91: Auto-Markdown. 2026-09-29 (Patrick D3): the default Day-2 (50%) / Day-3+ (75%) schedule is a
// FREE-TIER feature, so there is no route-level tier gate any more. The handler only accepts
// markdownEnabled + markdownFloor (nothing custom), so nothing here needs PRO; PRO-only automation
// (markdown cycles, marketplace price propagation) lives in routes/markdownCycles.ts.
router.put('/:id/markdown-config', authenticate, updateMarkdownConfig);

router.post('/', authenticate, createSale);
router.post('/generate-description', authenticate, requireOrganizer, aiAnalyzeLimiter, generateSaleDescriptionHandler); // AI sale description generator
router.post('/:id/visit', authenticate, recordVisit); // Phase 2a: Record visit and award XP
router.post('/:saleId/checkin', authenticate, checkInToSale); // Award XP for QR check-in
router.post('/:id/track-scan', trackScanLimiter, trackQrScan); // public, no auth needed; capped per IP + sale (middleware/trackScanLimiter.ts)
router.post('/:id/generate-qr', authenticate, generateQRCode);
router.post('/:id/generate-marketing-kit', authenticate, generateMarketingKit);
router.post('/:id/ala-carte-checkout', authenticate, createAlaCarteSquarePayment); // #132: À La Carte (2026-09-18: Square)
router.post('/:id/cancel', authenticate, cancelSale); // #120: Sale cancellation audit

// Fix 1: Dedicated coordinates endpoint (must come before generic /:id routes)
router.patch('/:id/coordinates', authenticate, requireOrganizer, async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const { lat, lng } = req.body;
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ message: 'lat and lng must be numbers' });
    }
    // Verify this organizer owns the sale (organizerId references Organizer.id, not User.id)
    const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user!.id } });
    if (!organizerProfile) return res.status(403).json({ message: 'Organizer profile not found' });
    const sale = await prisma.sale.findFirst({ where: { id, organizerId: organizerProfile.id } });
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
    const updated = await prisma.sale.update({ where: { id }, data: { lat, lng } });
    return res.json({ lat: updated.lat, lng: updated.lng });
  } catch (err: any) {
    console.error('Coordinates update error:', err);
    return res.status(500).json({ message: 'Failed to update coordinates' });
  }
});

// #403: Family Bundle Pricing — public bundle list for a sale
router.get('/:id/bundles', async (req, res) => {
  try {
    const { id } = req.params;
    // Public list: only bundles of publicly viewable sales, and never an item that is hidden or still inside
    // its early-access window (anonymous-level, same rule as the public item lists).
    const bundles = await prisma.itemBundle.findMany({
      where: { saleId: id, isActive: true, sale: { status: { in: ['PUBLISHED', 'ENDED'] }, deletedAt: null } },
      include: {
        items: {
          where: { AND: [PUBLIC_ITEM_FILTER, notEmbargoedForPublicWhere(new Date())] },
          select: { id: true, title: true, photoUrls: true, status: true }
        }
      },
      orderBy: { createdAt: 'asc' }
    });
    res.json(bundles);
  } catch (err) {
    console.error('bundles fetch error:', err);
    res.status(500).json({ message: 'Failed to fetch bundles' });
  }
});

// Security fix (2026-11-04, #142/#143/#144): true when every id is an item of this sale, so a bundle
// can never link (and rewrite Item.bundleId on) another organizer's items.
async function allItemsInSale(itemIds: unknown[], saleId: string): Promise<boolean> {
  if (!itemIds.every((id) => typeof id === 'string')) return false;
  const unique = Array.from(new Set(itemIds as string[]));
  if (unique.length === 0) return true;
  const found = await prisma.item.count({ where: { id: { in: unique }, saleId } });
  return found === unique.length;
}

// #403: Bundle CRUD — organizer-only create/update/delete
router.post('/:saleId/bundles', authenticate, requireOrganizer, async (req: AuthRequest, res) => {
  try {
    const { saleId } = req.params;
    const { title, description, bundlePrice, itemIds } = req.body;
    if (!title || typeof bundlePrice !== 'number' || !Array.isArray(itemIds)) {
      return res.status(400).json({ message: 'title, bundlePrice (number), and itemIds (array) are required' });
    }
    const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user!.id } });
    if (!organizerProfile) return res.status(403).json({ message: 'Organizer profile not found' });
    const sale = await prisma.sale.findFirst({ where: { id: saleId, organizerId: organizerProfile.id } });
    if (!sale) return res.status(404).json({ message: 'Sale not found or access denied' });
    if (!(await allItemsInSale(itemIds, sale.id))) return res.status(400).json({ message: 'Every item must belong to this sale' });
    const bundle = await prisma.itemBundle.create({
      data: {
        saleId,
        title,
        description: description ?? null,
        bundlePrice,
        isActive: true,
        items: { connect: itemIds.map((id: string) => ({ id })) },
      },
      include: { items: { select: { id: true, title: true, price: true, photoUrls: true } } },
    });
    return res.status(201).json(bundle);
  } catch (err) {
    console.error('bundle create error:', err);
    return res.status(500).json({ message: 'Failed to create bundle' });
  }
});

router.put('/:saleId/bundles/:bundleId', authenticate, requireOrganizer, async (req: AuthRequest, res) => {
  try {
    const { saleId, bundleId } = req.params;
    const { title, description, bundlePrice, itemIds } = req.body;
    const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user!.id } });
    if (!organizerProfile) return res.status(403).json({ message: 'Organizer profile not found' });
    const sale = await prisma.sale.findFirst({ where: { id: saleId, organizerId: organizerProfile.id } });
    if (!sale) return res.status(404).json({ message: 'Sale not found or access denied' });
    // Security fix (2026-11-04, #142): the bundle must belong to this (owned) sale.
    const ownedBundle = await prisma.itemBundle.findFirst({ where: { id: bundleId, saleId: sale.id }, select: { id: true } });
    if (!ownedBundle) return res.status(404).json({ message: 'Bundle not found' });
    if (Array.isArray(itemIds) && !(await allItemsInSale(itemIds, sale.id))) {
      return res.status(400).json({ message: 'Every item must belong to this sale' });
    }
    const updateData: any = {};
    if (title !== undefined) updateData.title = title;
    if (description !== undefined) updateData.description = description;
    if (bundlePrice !== undefined) updateData.bundlePrice = bundlePrice;
    if (Array.isArray(itemIds)) {
      updateData.items = { set: itemIds.map((id: string) => ({ id })) };
    }
    const bundle = await prisma.itemBundle.update({
      where: { id: bundleId },
      data: updateData,
      include: { items: { select: { id: true, title: true, price: true, photoUrls: true } } },
    });
    return res.json(bundle);
  } catch (err) {
    console.error('bundle update error:', err);
    return res.status(500).json({ message: 'Failed to update bundle' });
  }
});

router.delete('/:saleId/bundles/:bundleId', authenticate, requireOrganizer, async (req: AuthRequest, res) => {
  try {
    const { saleId, bundleId } = req.params;
    const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user!.id } });
    if (!organizerProfile) return res.status(403).json({ message: 'Organizer profile not found' });
    const sale = await prisma.sale.findFirst({ where: { id: saleId, organizerId: organizerProfile.id } });
    if (!sale) return res.status(404).json({ message: 'Sale not found or access denied' });
    // Security fix (2026-11-04, #143): only a bundle of this (owned) sale.
    const deactivated = await prisma.itemBundle.updateMany({ where: { id: bundleId, saleId: sale.id }, data: { isActive: false } });
    if (deactivated.count === 0) return res.status(404).json({ message: 'Bundle not found' });
    return res.json({ message: 'Bundle deactivated' });
  } catch (err) {
    console.error('bundle delete error:', err);
    return res.status(500).json({ message: 'Failed to deactivate bundle' });
  }
});

// #450: EventSeries — public endpoint for recurring organizer sales (used by SSR JSON-LD)
// GET /sales/organizer/:organizerId/recurring?saleType=ESTATE
router.get('/organizer/:organizerId/recurring', async (req, res) => {
  try {
    const { organizerId } = req.params;
    const { saleType } = req.query as { saleType?: string };

    if (!organizerId || typeof organizerId !== 'string') {
      return res.status(400).json({ error: 'organizerId is required' });
    }

    const where: Record<string, unknown> = {
      organizerId,
      status: { in: ['PUBLISHED', 'ENDED'] },
    };
    if (saleType && typeof saleType === 'string') {
      where.saleType = saleType;
    }

    const sales = await prisma.sale.findMany({
      where,
      orderBy: { startDate: 'desc' },
      take: 10,
      select: {
        id: true,
        title: true,
        startDate: true,
        endDate: true,
        city: true,
        state: true,
        saleType: true,
        organizer: {
          select: { id: true, businessName: true },
        },
      },
    });

    const isRecurring = sales.length >= 3;
    const organizerName = sales[0]?.organizer?.businessName || null;
    const resolvedSaleType = saleType || (sales[0]?.saleType ?? null);

    return res.json({
      isRecurring,
      organizerName,
      saleType: resolvedSaleType,
      sales: sales.map((s) => ({
        id: s.id,
        title: s.title,
        startDate: s.startDate,
        endDate: s.endDate,
        city: s.city,
        state: s.state,
      })),
    });
  } catch (err) {
    console.error('[recurring] error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Generic /:id routes (last so they don't intercept specific subroutes)
router.get('/:id', optionalAuthenticate, getSale);
router.put('/:id', authenticate, updateSale);
router.patch('/:id/status', authenticate, updateSaleStatus);
router.get('/:id/publish-readiness', authenticate, getSalePublishReadinessHandler); // 2026-10-23: publish dialog item list
router.post('/:id/redate', authenticate, redateSale); // 2026-10-23: one-click "pick new dates"
router.delete('/:id', authenticate, deleteSale);
router.post('/:id/clone', authenticate, cloneSale);

// Feature #84: Approach Notes — day-of notifications with parking/entrance info
router.get('/:saleId/approach-notes', optionalAuthenticate, getApproachNotes); // optional auth (2026-10-13): the controller's own inline optionalAuthenticate fallback only runs when req.user is unset, so this does not double-identify. Public read for saved sales, organizer only for unsaved
router.post('/:saleId/approach-notes', authenticate, requireOrganizer, updateApproachNotes); // Organizer only
router.post('/:saleId/send-approach-notification', authenticate, requireOrganizer, sendApproachNotification); // Organizer triggers notification

// Feature #244: eBay CSV export
// PRO: every other marketplace export (QuickBooks, Amazon, Commerce Manager feed owner tools) is PRO; this one was the gap.
router.get('/:saleId/ebay-export', authenticate, requireOrganizer, requireTier('PRO'), exportSaleToEbay);

// Facebook Commerce Manager data feed — public, no auth (FB crawler has no session token)
router.get('/:saleId/export/commerce-feed', exportCommerceManagerFeed);

// Feature #300: Return to Inventory — return unsold items from ENDED sale to inventory
// PRO: the destination is Persistent Inventory (roadmap #25, PRO; GET /api/item-inventory is PRO), and the
// only UI entry (flip-report ReturnToInventoryPanel) is already PRO. Without this a SIMPLE organizer could
// strand items in an inventory they cannot open. Resolved decision 2026-09-29 (Inventory tier).
router.post('/:saleId/return-items', authenticate, requireOrganizer, requireTier('PRO'), returnItemsToInventoryHandler);

// Feature #154: Sale RSVP — shoppers can RSVP to attend a sale
router.post('/:id/rsvp', authenticate, toggleSaleRSVP); // Toggle RSVP for current user + award XP + trigger notification
router.delete('/:id/rsvp', authenticate, removeRSVP); // Remove RSVP for current user
router.get('/:id/rsvp/count', getRSVPCount); // Get count of people going (public)
router.get('/:id/rsvp/mine', authenticate, getMyRSVPStatus); // Check if current user has RSVP'd
router.get('/:id/rsvp/attendees', optionalAuthenticate, getRSVPAttendees); // Who is going: count for the public (names only for opted-in shoppers, first name + last initial); full names for the sale's organizer/staff/admin
router.put('/:id/rsvp/name-visibility', authenticate, setRSVPNameVisibility); // Shopper opt-in (default off) to be named in the public going list

// Feature #51: Sale Ripples — social proof activity tracking
router.use('/:saleId/ripples', rippleRoutes);

// Feature #39: Photo Op Stations — photo spot management
// Optional auth for the public station list only (GET /:saleId/photo-ops): runs, then next() falls through to the
// mounted router below. Scoped to that one GET so the public share/like POSTs keep their current anonymous behavior.
// photoOpController.listStations keeps its inline fallback, which only runs when req.user is unset.
router.get('/:saleId/photo-ops', optionalAuthenticate);
router.use('/:saleId/photo-ops', photoOpsRoutes);

// Feature #85: Treasure Hunt QR — per-sale scavenger hunt
router.use('/:saleId/treasure-hunt-qr', treasureHuntQRRoutes);

// Feature #228: Lifecycle stage management
// PATCH /api/sales/:saleId/lifecycle — update sale lifecycle stage
router.patch('/:saleId/lifecycle', authenticate, requireOrganizer, async (req: AuthRequest, res) => {
  try {
    const { saleId } = req.params;
    const { stage } = req.body;
    const validStages = ['LEAD', 'CONTRACTED', 'PREP', 'LIVE', 'POST_SALE', 'CLOSED'];

    if (!stage || !validStages.includes(stage)) {
      return res.status(400).json({ message: `Invalid stage. Must be one of: ${validStages.join(', ')}` });
    }

    const sale = await prisma.sale.findFirst({
      where: { id: saleId, organizer: { userId: req.user?.id } },
      select: { id: true },
    });
    if (!sale) return res.status(404).json({ message: 'Sale not found or access denied.' });

    const updated = await prisma.sale.update({
      where: { id: saleId },
      data: { lifecycleStage: stage },
      select: { id: true, lifecycleStage: true },
    });

    // Also update settlement if it exists
    await prisma.saleSettlement.updateMany({
      where: { saleId },
      data: { lifecycleStage: stage },
    });

    res.json(updated);
  } catch (error) {
    console.error('lifecycle update error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #404: OG Buyer count — for organizer dashboard
router.get('/:saleId/og-buyer-count', authenticate, requireOrganizer, async (req: AuthRequest, res) => {
  try {
    const { saleId } = req.params;
    const sale = await prisma.sale.findUnique({ where: { id: saleId }, select: { organizerId: true } });
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
    if (!(await canAccessOrganizerSales(req.user, sale.organizerId))) {
      return res.status(403).json({ message: 'Access denied. You can only see your own sales.' });
    }
    const count = await getSaleOgBuyerCount(saleId);
    res.json({ count: Math.min(count, 100), limit: 100 });
  } catch (error) {
    console.error('[og-buyer-count] error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
