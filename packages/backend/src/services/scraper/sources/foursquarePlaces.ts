/**
 * ADR-077: Foursquare Places API Business Directory Scraper
 * Ingests secondhand/resale businesses as unmanaged organizer directory entries.
 * Uses Foursquare Places Search API (new places-api.foursquare.com host, max 50 results per query).
 *
 * Businesses sourced here get:
 * - Organizer record with isUnmanagedListing=true, businessCategory
 * - RETAIL (or FLEA_MARKET) Sale record spanning 1 year (auto-renewed by existing RETAIL logic)
 * - Enrichment triggered immediately
 * - Claim email delivered by existing claimEmailService when campaign runs
 *
 * Auth: Service API Key in Authorization: Bearer header + X-Places-Api-Version header.
 * New endpoint: places-api.foursquare.com (migrated from api.foursquare.com/v3).
 * Lat/lng now included in free tier response.
 */

import { ScrapedItem } from '../index';
import { PLACES_QUERIES, GOOGLE_PLACES_METROS, BUSINESS_NAME_BLOCKLIST } from './scraperConfig';

const FOURSQUARE_API_BASE = 'https://places-api.foursquare.com/places/search';

/**
 * Foursquare category name substrings that indicate a valid secondary-sale business.
 * Case-insensitive match against categories[].name from the API response.
 * If a place has NO categories OR none match this list → skip it.
 */
const ACCEPTABLE_FOURSQUARE_CATEGORY_SUBSTRINGS = [
  'thrift',
  'antique',
  'consignment',
  'auction',
  'estate sale',
  'flea market',
  'flea & outdoor',
  'pawn',
  'secondhand',
  'second-hand',
  'second hand',
  'vintage',
  'resale',
  'liquidat',
  'salvage',
  'used',
  'swap meet',
  'bazaar',
];
const FOURSQUARE_API_VERSION = '2025-06-17';
const REQUEST_DELAY_MS = 300;

// Canadian metros — matches HERE Places + Facebook Events 17-metro list (S705)
// Excluding Montreal/Quebec City: Bill 96 French language law (roadmap #369)
const CANADIAN_METROS = [
  // Ontario (Phase 1)
  'Toronto, ON',
  'Ottawa, ON',
  'Hamilton, ON',
  'London, ON',
  'Kitchener, ON',
  'Windsor, ON',
  'St. Catharines, ON',
  // British Columbia (Phase 1)
  'Vancouver, BC',
  'Victoria, BC',
  'Kelowna, BC',
  'Abbotsford, BC',
  // Alberta (Phase 1)
  'Calgary, AB',
  'Edmonton, AB',
  // Manitoba (Phase 2)
  'Winnipeg, MB',
  // Saskatchewan (Phase 2)
  'Saskatoon, SK',
  'Regina, SK',
  // Atlantic (Phase 2)
  'Halifax, NS',
];

interface FoursquarePlace {
  fsq_place_id: string;
  name: string;
  latitude?: number;
  longitude?: number;
  location?: {
    address?: string;
    locality?: string;  // city
    region?: string;    // state
    country?: string;
    postcode?: string;
  };
  categories?: Array<{
    name: string;
  }>;
  tel?: string;
  website?: string;
}

interface FoursquarePlacesResponse {
  results: FoursquarePlace[];
  context?: {
    geo_bounds?: any;
  };
}

function hasFoursquareAcceptableCategory(place: FoursquarePlace): boolean {
  if (!place.categories || place.categories.length === 0) {
    // No category data — allow through (older API responses may omit this)
    return true;
  }
  const lowerNames = place.categories.map((c) => c.name.toLowerCase());
  return lowerNames.some((name) =>
    ACCEPTABLE_FOURSQUARE_CATEGORY_SUBSTRINGS.some((sub) => name.includes(sub))
  );
}

/**
 * Fetch one page of Foursquare Places Search results
 */
async function fetchFoursquarePage(
  apiKey: string,
  query: string,
  city: string,
  state: string,
  limit: number = 50
): Promise<FoursquarePlacesResponse | null> {
  try {
    const url = new URL(FOURSQUARE_API_BASE);
    url.searchParams.set('query', query);
    url.searchParams.set('near', `${city}, ${state}`);
    url.searchParams.set('limit', String(limit));

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'X-Places-Api-Version': FOURSQUARE_API_VERSION,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    if (!response.ok) {
      let body = '(no body)';
      try {
        body = await Promise.race([
          response.text(),
          new Promise<string>((_, rej) => setTimeout(() => rej(new Error('body timeout')), 5000)),
        ]);
      } catch (e) {
        body = `(body read failed: ${e instanceof Error ? e.message : String(e)})`;
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(`[Foursquare] Auth failure HTTP ${response.status} for "${query}" in ${city}, ${state} — ${body.slice(0, 400)}`);
      }
      throw new Error(`[Foursquare] HTTP ${response.status} for "${query}" in ${city}, ${state} — ${body.slice(0, 400)}`);
    }
    return (await response.json()) as FoursquarePlacesResponse;
  } catch (err) {
    console.warn(`[Foursquare] Fetch error for "${query}":`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Fetch detailed information for a single Foursquare place.
 * Retrieves hours, photos, description, and other metadata.
 */
interface FoursquarePlaceDetails {
  hours?: {
    display?: string;
    open_now?: boolean;
    regular?: Array<{ day: number; open: string; close: string }>;
  };
  photos?: Array<{
    prefix: string;
    suffix: string;
    width?: number;
    height?: number;
  }>;
  description?: string;
  rating?: number;
}

async function fetchFoursquareDetails(
  apiKey: string,
  fsqId: string
): Promise<FoursquarePlaceDetails | null> {
  try {
    const url = new URL(`https://places-api.foursquare.com/places/${fsqId}`);
    url.searchParams.set('fields', 'hours,photos,description,rating');

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'X-Places-Api-Version': FOURSQUARE_API_VERSION,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    if (!response.ok) {
      console.warn(`[Foursquare Details] HTTP ${response.status} for fsqId=${fsqId}`);
      return null;
    }

    return (await response.json()) as FoursquarePlaceDetails;
  } catch (err) {
    console.warn(`[Foursquare Details] Fetch error for fsqId=${fsqId}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Parse city and state from Foursquare location or metro fallback
 */
function parseCityState(
  place: FoursquarePlace,
  metroFallback: string
): { city: string; state: string } {
  if (place.location?.locality && place.location?.region) {
    return { city: place.location.locality, state: place.location.region };
  }
  // Fallback: parse from metro string "City, ST"
  const fallbackMatch = metroFallback.match(/^(.+),\s*([A-Z]{2})$/);
  if (fallbackMatch) {
    return { city: fallbackMatch[1].trim(), state: fallbackMatch[2] };
  }
  return { city: 'Unknown', state: 'US' };
}

/**
 * Scrape Foursquare for a single query + metro combination.
 * Returns up to 50 results per query (new API max per request).
 */
export async function scrapeFoursquareQuery(
  apiKey: string,
  queryConfig: any,
  metro: string
): Promise<ScrapedItem[]> {
  // Parse metro into city and state
  const metroMatch = metro.match(/^(.+),\s*([A-Z]{2,3})$/);
  if (!metroMatch) {
    console.warn(`[Foursquare] Invalid metro format: ${metro}`);
    return [];
  }
  const city = metroMatch[1].trim();
  const state = metroMatch[2];

  const results: ScrapedItem[] = [];
  const seenIds = new Set<string>();

  const response = await fetchFoursquarePage(apiKey, queryConfig.query, city, state);

  if (!response || response.results.length === 0) {
    return results;
  }

  for (const place of response.results) {
    if (seenIds.has(place.fsq_place_id)) continue;
    seenIds.add(place.fsq_place_id);

    // Apply global business name blocklist (case-insensitive)
    const nameLower = place.name.toLowerCase();
    if (BUSINESS_NAME_BLOCKLIST.some((blocked) => nameLower.includes(blocked.toLowerCase()))) continue;

    // Apply per-query blocklist
    if (queryConfig.blocklist) {
      if (queryConfig.blocklist.some((block: string) => nameLower.includes(block))) continue;
    }

    // Apply Foursquare category allowlist — skip businesses with no matching category
    if (!hasFoursquareAcceptableCategory(place)) {
      console.log(`[Foursquare] Skipping "${place.name}" — no acceptable category (${place.categories?.map((c) => c.name).join(', ') || 'none'})`);
      continue;
    }

    const { city: placeCity, state: placeState } = parseCityState(place, metro);
    const now = new Date();
    const endDate = new Date(now);
    endDate.setFullYear(endDate.getFullYear() + 1);

    // NOTE: Detail calls (hours, photos, description) are skipped during scraping.
    // Foursquare free tier allows only ~500 detail calls/day — far below the volume
    // needed for national scraping. Base search fields are sufficient for initial ingest.
    // Hours/photos/description can be enriched in a separate pass.

    const item: ScrapedItem = {
      title: place.name,
      address: place.location?.address ?? '',
      city: placeCity,
      state: placeState,
      countryCode: place.location?.country,
      zip: place.location?.postcode ?? '',
      startDate: now,
      endDate,
      // Bug fix (566-row TODAY/Live badge bug, S1130 diagnostic): this is a directory
      // listing (antique mall, consignment shop, etc.), not a dated event — it never
      // "ends." Without isOngoing, the frozen scrape-time startDate/endDate window
      // eventually renders a nonsensical multi-month TODAY/Live badge as real time
      // drifts past the frozen dates (non-RETAIL saleTypes are create-only on rescrape).
      isOngoing: true,
      description: undefined,
      saleType: queryConfig.saleType,
      organizerName: place.name,
      organizerPhone: place.tel ?? undefined,
      organizerWebsite: place.website ?? undefined,
      businessCategory: queryConfig.category,
      sourceName: 'Foursquare',
      sourceUrl: `https://foursquare.com/v/${place.name.replace(/\s+/g, '-').toLowerCase()}/${place.fsq_place_id}`,
      sourceItemId: place.fsq_place_id,
      photoUrls: [],
      scrapedMetadata: {
        businessCategory: queryConfig.category,
        fsqId: place.fsq_place_id,
        lat: place.latitude ?? null,
        lng: place.longitude ?? null,
        phone: place.tel ?? null,
        website: place.website ?? null,
        formattedAddress: place.location?.address ?? null,
        searchQuery: queryConfig.query,
        hours: null,
        hours_display: null,
        rating: null,
      },
    };

    results.push(item);
  }

  return results;
}

/**
 * Main scraper function for Foursquare Places
 */
export async function runFoursquareScraper(metros?: string[], batch?: 1 | 2): Promise<ScrapedItem[]> {
  const apiKey = process.env.FOURSQUARE_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('FOURSQUARE_API_KEY is not set');
  }

  const allMetros = metros && metros.length > 0 ? metros : [...GOOGLE_PLACES_METROS, ...CANADIAN_METROS];

  // Apply batch filtering if specified
  let targetMetros = allMetros;
  if (batch === 1) {
    targetMetros = allMetros.slice(0, 50);
  } else if (batch === 2) {
    targetMetros = allMetros.slice(50, 100);
  }

  console.log(
    `[Foursquare] Starting: ${targetMetros.length} metros × ${PLACES_QUERIES.length} queries (batch: ${batch ?? 'all'})`
  );

  const allItems: ScrapedItem[] = [];
  const seenIds = new Set<string>();
  let metroCount = 0;
  let apiErrors = 0;

  for (const metro of targetMetros) {
    metroCount++;
    let metroTotal = 0;

    for (const queryConfig of PLACES_QUERIES) {
      try {
        const items = await scrapeFoursquareQuery(apiKey, queryConfig, metro);
        for (const item of items) {
          const itemId = item.sourceItemId;
          if (itemId && !seenIds.has(itemId)) {
            seenIds.add(itemId);
            allItems.push(item);
            metroTotal++;
          }
        }
      } catch (err) {
        apiErrors++;
        console.error(
          `[Foursquare] Error — metro=${metro} query="${queryConfig.query}":`,
          err instanceof Error ? err.message : String(err)
        );
      }

      await new Promise((resolve) => setTimeout(resolve, REQUEST_DELAY_MS));
    }

    console.log(
      `[Foursquare] (${metroCount}/${targetMetros.length}) ${metro}: +${metroTotal} new (total: ${allItems.length})`
    );
  }

  console.log(
    `[Foursquare] Scraping complete — ${allItems.length} unique businesses, ${apiErrors} API errors`
  );

  if (allItems.length === 0 && apiErrors > 0) {
    throw new Error(`[Foursquare] Completed with zero results and ${apiErrors} API errors — source may be unavailable or blocking`);
  }
  if (allItems.length === 0) {
    throw new Error('[Foursquare] Completed with zero results — source may be unavailable or blocking');
  }

  return allItems;
}
