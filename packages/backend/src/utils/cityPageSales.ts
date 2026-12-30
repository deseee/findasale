/**
 * Which sales a city page (/city/:slug and its category pages) shows. One rule for the page (GET /sales/by-city) and the list
 * of cities the sitemap is built from (GET /sales/city-slugs), so the sitemap can't list a page that shows nothing.
 * Moved here from routes/sales.ts, 2026-12-29.
 */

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
export const RETAIL_JUNK_KEYWORDS = [ // also used by services/companyDirectory (#567)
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
 * False for a RETAIL listing the filter above hides, and for a scraped sale whose city could not be confirmed against its
 * address (geoConfidence 'unresolved', set by facebook-events-discovery.ts parsePlace()): a "Phoenix, AZ" sale whose real
 * address is in Modesto, CA was shown on the Phoenix page. Read-only, nothing in the database changes.
 */
export function isShownOnCityPage(sale: { title: string; state: string; saleType: string; scrapedMetadata?: unknown }): boolean {
  const meta = sale.scrapedMetadata as Record<string, unknown> | null | undefined;
  if (meta && meta.geoConfidence === 'unresolved') return false;
  return sale.saleType !== 'RETAIL' || !shouldSuppressRetailRow(sale);
}

/** Still running or yet to come: what a city page counts and shows. */
export function activeSaleWhere(now: Date = new Date()) {
  return {
    status: 'PUBLISHED',
    deletedAt: null,
    OR: [{ isOngoing: true }, { endDate: { gte: now } }],
  };
}
