/**
 * metroSyncCron.ts — ADR-074: Metro Sync
 *
 * Nightly cron job (04:00 UTC) that polls eBay for sold items matching estate sale keywords
 * for major US metro areas, then upserts the top 12 results into MetroTopFinds table.
 *
 * Used by city pages to display regional sales trends and market data to organizers.
 */

import cron from 'node-cron';
import { Decimal } from '@prisma/client/runtime/library';
import { prisma } from '../lib/prisma';
import { cronGuard } from '../utils/cronGuard';
import { parseCitySlug, slugMatchesCity } from '../utils/cityFinds';

// Phase 1: 20 major metro markets (can expand to 50+ in Phase 2)
interface MetroConfig {
  slug: string;      // e.g., "grand-rapids-mi"
  metro: string;     // Display name: "Grand Rapids, MI"
  ebayLocation: string; // eBay search location filter
}

const METRO_CITIES: MetroConfig[] = [
  { slug: 'grand-rapids-mi', metro: 'Grand Rapids, MI', ebayLocation: 'Grand Rapids, Michigan' },
  { slug: 'chicago-il', metro: 'Chicago, IL', ebayLocation: 'Chicago, Illinois' },
  { slug: 'detroit-mi', metro: 'Detroit, MI', ebayLocation: 'Detroit, Michigan' },
  { slug: 'cleveland-oh', metro: 'Cleveland, OH', ebayLocation: 'Cleveland, Ohio' },
  { slug: 'columbus-oh', metro: 'Columbus, OH', ebayLocation: 'Columbus, Ohio' },
  { slug: 'cincinnati-oh', metro: 'Cincinnati, OH', ebayLocation: 'Cincinnati, Ohio' },
  { slug: 'indianapolis-in', metro: 'Indianapolis, IN', ebayLocation: 'Indianapolis, Indiana' },
  { slug: 'milwaukee-wi', metro: 'Milwaukee, WI', ebayLocation: 'Milwaukee, Wisconsin' },
  { slug: 'minneapolis-mn', metro: 'Minneapolis, MN', ebayLocation: 'Minneapolis, Minnesota' },
  { slug: 'st-louis-mo', metro: 'St. Louis, MO', ebayLocation: 'St. Louis, Missouri' },
  { slug: 'kansas-city-mo', metro: 'Kansas City, MO', ebayLocation: 'Kansas City, Missouri' },
  { slug: 'nashville-tn', metro: 'Nashville, TN', ebayLocation: 'Nashville, Tennessee' },
  { slug: 'louisville-ky', metro: 'Louisville, KY', ebayLocation: 'Louisville, Kentucky' },
  { slug: 'memphis-tn', metro: 'Memphis, TN', ebayLocation: 'Memphis, Tennessee' },
  { slug: 'atlanta-ga', metro: 'Atlanta, GA', ebayLocation: 'Atlanta, Georgia' },
  { slug: 'charlotte-nc', metro: 'Charlotte, NC', ebayLocation: 'Charlotte, North Carolina' },
  { slug: 'pittsburgh-pa', metro: 'Pittsburgh, PA', ebayLocation: 'Pittsburgh, Pennsylvania' },
  { slug: 'buffalo-ny', metro: 'Buffalo, NY', ebayLocation: 'Buffalo, New York' },
  { slug: 'richmond-va', metro: 'Richmond, VA', ebayLocation: 'Richmond, Virginia' },
  { slug: 'baltimore-md', metro: 'Baltimore, MD', ebayLocation: 'Baltimore, Maryland' },
];

interface EbaySoldItem {
  title: string;
  price: {
    value: string;
    currency: string;
  };
  condition?: string;
  image?: {
    imageUrl: string;
  };
  itemId: string;
}

interface OwnItem {
  id: string;
  title: string;
  category: string | null;
  price: number | null;
  photoUrls: string[];
  createdAt: Date;
  sale: {
    city: string;
    state: string;
  } | null;
}

// Token cache — eBay tokens last 2 hours; refresh 5 min early
let cachedToken: { token: string; expires: number } | null = null;

/**
 * Extract state abbreviation from slug (e.g., "grand-rapids-mi" → "MI").
 * Takes the last 2 characters and uppercases them.
 */
function getStateFromSlug(slug: string): string {
  return slug.slice(-2).toUpperCase();
}

/**
 * Extract city name from slug (e.g., "grand-rapids-mi" → "grand rapids").
 * Removes the last 3 characters (state abbrev + hyphen) and replaces remaining hyphens with spaces.
 */
function getCityFromSlug(slug: string): string {
  const withoutState = slug.slice(0, -3); // Remove "-MI"
  return withoutState.replace(/-/g, ' ');
}

/**
 * Fetch up to 12 own items (from our platform) for a given metro area.
 * Filters by state and recent creation (last 30 days).
 */
async function getOwnItemsForMetro(metro: MetroConfig): Promise<OwnItem[]> {
  try {
    const stateAbbrev = getStateFromSlug(metro.slug);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const items = await prisma.item.findMany({
      where: {
        isActive: true,
        sale: {
          status: 'PUBLISHED',
          deletedAt: null,
          state: {
            equals: stateAbbrev,
            mode: 'insensitive',
          },
          // ADR-074 wiring fix (2026-09-29): this used to filter by STATE only, so every Michigan
          // metro row was stamped with all Michigan items. Pre-filter by the city's distinctive
          // word here; the exact city match is enforced after the query (slugMatchesCity).
          ...(parseCitySlug(metro.slug)
            ? { city: { contains: parseCitySlug(metro.slug)!.matchToken, mode: 'insensitive' as const } }
            : {}),
        },
        createdAt: {
          gte: thirtyDaysAgo,
        },
      },
      select: {
        id: true,
        title: true,
        category: true,
        price: true,
        photoUrls: true,
        createdAt: true,
        sale: {
          select: {
            city: true,
            state: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      // Over-fetch, then keep only exact city matches (SQL contains is a pre-filter).
      take: 60,
    });

    return items
      .filter((it) => it.sale && slugMatchesCity(metro.slug, it.sale.city, it.sale.state))
      .slice(0, 12);
  } catch (error) {
    console.error(`[MetroSync] Error fetching own items for ${metro.slug}:`, error);
    return [];
  }
}

/**
 * Map an own Item to MetroTopFinds upsert data.
 */
function mapOwnItemToMetroTopFinds(item: OwnItem, metro: MetroConfig) {
  const soldPrice = item.price ?? 0;
  return {
    citySlug: metro.slug,
    metro: metro.metro,
    itemTitle: item.title,
    itemCategory: item.category,
    soldPrice: new Decimal(soldPrice),
    imageUrl: item.photoUrls[0] ?? null,
    ebayListingId: `local-${item.id}`,
    soldAt: new Date(),
  };
}

/**
 * Fetch an eBay OAuth token directly from eBay using Railway's credentials.
 * Bypasses the Vercel proxy — the backend has EBAY_CLIENT_ID/SECRET directly.
 * Returns the access_token string, or null on failure.
 */
async function fetchEbayToken(): Promise<string | null> {
  if (cachedToken && cachedToken.expires > Date.now()) {
    return cachedToken.token;
  }

  const clientId = process.env.EBAY_CLIENT_ID;
  const clientSecret = process.env.EBAY_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error('[MetroSync] EBAY_CLIENT_ID or EBAY_CLIENT_SECRET not set in Railway env');
    return null;
  }

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  try {
    const response = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope',
    });

    if (!response.ok) {
      const body = await response.text();
      console.error(`[MetroSync] Token fetch failed: ${response.status}`, body.slice(0, 300));
      return null;
    }

    const data = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      console.error('[MetroSync] Token response missing access_token');
      return null;
    }

    // Cache for (expires_in - 5 min), default 2h - 5min = 115 min
    const ttlMs = ((data.expires_in ?? 7200) - 300) * 1000;
    cachedToken = { token: data.access_token, expires: Date.now() + ttlMs };
    console.log('[MetroSync] eBay OAuth token fetched successfully');
    return data.access_token;
  } catch (error) {
    console.error('[MetroSync] Token fetch error:', error);
    return null;
  }
}

/**
 * Search eBay for sold items matching estate sale keywords in a specific metro.
 * Returns top 12 results sorted by most recent sale.
 */
async function fetchEbaySoldItems(metro: MetroConfig): Promise<EbaySoldItem[]> {
  try {
    const accessToken = await fetchEbayToken();
    if (!accessToken) {
      console.error(`[MetroSync] Skipping ${metro.slug} — no eBay token`);
      return [];
    }

    // Build search query: unquoted keywords with OR so eBay treats them as boolean operators.
    // Note: eBay Browse API does not support location: query syntax — city association
    // is handled at the DB level (citySlug). Results are national listings.
    // Note: Do NOT wrap terms in double quotes — eBay Browse API sends %22 as literal
    // characters, causing zero results. Unquoted OR is the correct syntax.
    const query = encodeURIComponent('estate sale OR yard sale OR garage sale OR flea market');

    // eBay Browse API endpoint through Vercel proxy
    const frontendUrl = process.env.FRONTEND_URL ?? 'https://finda.sale';
    const proxySecret = process.env.EBAY_PROXY_SECRET;

    // Browse API: active listings matching estate/yard/garage sale keywords.
    // No conditions filter — it combined with quoted phrases to produce zero results.
    const apiPath = `/buy/browse/v1/item_summary/search?q=${query}&sort=newlyListed&limit=12`;

    const response = await fetch(
      `${frontendUrl}/api/proxy/ebay?path=${encodeURIComponent(apiPath)}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`,
          ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {}),
        },
      }
    );

    if (!response.ok) {
      console.error(
        `[MetroSync] eBay API error for ${metro.slug}: ${response.status}`
      );
      return [];
    }

    const rawText = await response.text();
    console.log(`[MetroSync] Raw eBay response (first 500 chars): ${rawText.slice(0, 500)}`);
    const data = JSON.parse(rawText) as { itemSummaries?: EbaySoldItem[]; total?: number; warnings?: unknown[] };
    console.log(`[MetroSync] itemSummaries count: ${data.itemSummaries?.length ?? 0}, total: ${data.total ?? 'N/A'}`);
    return data.itemSummaries || [];
  } catch (error) {
    console.error(`[MetroSync] Fetch error for ${metro.slug}:`, error);
    return [];
  }
}

/**
 * Sync sold items for a single metro area.
 * Prefers own organizer items (last 30 days) — only falls back to eBay if < 8 own items.
 */
async function syncMetroTopFinds(metro: MetroConfig): Promise<number> {
  let count = 0;

  try {
    console.log(`[MetroSync] Starting sync for ${metro.metro}...`);

    // Step 1: Fetch own items from our platform
    const ownItems = await getOwnItemsForMetro(metro);
    console.log(`[MetroSync] ${metro.metro}: found ${ownItems.length} own items`);

    // Step 2: Upsert own items
    for (const item of ownItems) {
      try {
        const data = mapOwnItemToMetroTopFinds(item, metro);
        await prisma.metroTopFinds.upsert({
          where: {
            citySlug_ebayListingId: {
              citySlug: metro.slug,
              ebayListingId: data.ebayListingId,
            },
          },
          update: {
            itemTitle: data.itemTitle,
            itemCategory: data.itemCategory,
            soldPrice: data.soldPrice,
            imageUrl: data.imageUrl,
            updatedAt: new Date(),
          },
          create: data,
        });

        count++;
      } catch (err) {
        console.warn(
          `[MetroSync] Failed to upsert own item ${item.id} for ${metro.slug}:`,
          err
        );
        // Continue — one item failure shouldn't block others
      }
    }

    // Step 3: If < 8 own items, fetch eBay items for remainder
    if (ownItems.length < 8) {
      const ebayNeeded = 12 - ownItems.length;
      console.log(`[MetroSync] ${metro.metro}: fetching ${ebayNeeded} eBay items (own: ${ownItems.length})`);

      const ebayItems = await fetchEbaySoldItems(metro);

      // Take only what we need
      const ebayItemsNeeded = ebayItems.slice(0, ebayNeeded);

      // Upsert eBay items
      for (const item of ebayItemsNeeded) {
        try {
          const soldPrice = parseFloat(item.price?.value || '0');
          if (soldPrice <= 0) continue; // Skip invalid prices

          await prisma.metroTopFinds.upsert({
            where: {
              citySlug_ebayListingId: {
                citySlug: metro.slug,
                ebayListingId: item.itemId,
              },
            },
            update: {
              itemTitle: item.title,
              itemCategory: item.condition,
              soldPrice: new Decimal(soldPrice),
              imageUrl: item.image?.imageUrl || null,
              updatedAt: new Date(),
            },
            create: {
              citySlug: metro.slug,
              metro: metro.metro,
              itemTitle: item.title,
              itemCategory: item.condition,
              soldPrice: new Decimal(soldPrice),
              imageUrl: item.image?.imageUrl || null,
              ebayListingId: item.itemId,
              soldAt: new Date(),
            },
          });

          count++;
        } catch (err) {
          console.warn(
            `[MetroSync] Failed to upsert eBay item ${item.itemId} for ${metro.slug}:`,
            err
          );
          // Continue — one item failure shouldn't block others
        }
      }
    } else {
      console.log(`[MetroSync] ${metro.metro}: ${ownItems.length} own items (eBay skipped)`);
    }

    console.log(
      `[MetroSync] ${metro.metro}: ${ownItems.length} own + ${count - ownItems.length} eBay items synced (total: ${count})`
    );
  } catch (error) {
    console.error(`[MetroSync] Error syncing ${metro.slug}:`, error);
  }

  return count;
}

/**
 * Main cron function: sync all metro areas.
 */
async function syncAllMetros(): Promise<void> {
  const startTime = new Date();
  let totalSynced = 0;

  try {
    console.log('[MetroSync] Starting nightly sync (04:00 UTC)...');

    // Process metros sequentially to avoid eBay rate limits
    for (const metro of METRO_CITIES) {
      const synced = await syncMetroTopFinds(metro);
      totalSynced += synced;

      // Small delay between metros to avoid rate limiting
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    const elapsed = Math.round((Date.now() - startTime.getTime()) / 1000);
    console.log(
      `[MetroSync] Sync complete: ${totalSynced} items across ${METRO_CITIES.length} metros in ${elapsed}s`
    );
  } catch (error) {
    console.error('[MetroSync] Fatal error:', error);
  }
}

/**
 * Initialize and schedule the cron job.
 * Gated by METRO_SYNC_ENABLED env var.
 */
export function initMetroSyncCron(): void {
  if (process.env.METRO_SYNC_ENABLED !== 'true') {
    console.log('[MetroSync] Disabled (METRO_SYNC_ENABLED not set to true)');
    return;
  }

  // Cron format: minute hour dayOfMonth month dayOfWeek
  cron.schedule('3 4 * * *', cronGuard({ jobName: 'metroSyncCron' }, async () => { // staggered off pricingEngineCircuitBreakerRecovery's 0 4 * * * 2026-08-04 cost-optimization batch
    await syncAllMetros();
  }));

  console.log('[MetroSync] Cron registered — runs daily at 04:00 UTC');
}
