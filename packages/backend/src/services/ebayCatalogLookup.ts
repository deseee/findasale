/**
 * eBay Catalog Lookup Service
 *
 * Barcode → eBay Browse API product enrichment.
 * Routes through the Vercel proxy (ebayProxyUrl) — Railway cannot reach api.ebay.com directly.
 * Uses the same app-level OAuth token as all other eBay features (getEbayAccessToken).
 */

import { getEbayAccessToken, refreshEbayAccessToken } from '../controllers/ebayController';
import { isEbayRateLimited, trackEbayCall } from '../lib/ebayRateLimiter';
import { findCertainCatalogMatch, normalizeGtin } from './ebayTaxonomyService';

export interface EbayCatalogResult {
  found: true;
  title: string;
  brand?: string;
  mpn?: string;
  upc?: string;
  ean?: string;
  weightOz?: number;
  lengthIn?: number;
  widthIn?: number;
  heightIn?: number;
  productImageUrl?: string;
  ebayCategoryId?: string;
  ebayCategoryName?: string;
}

// ── Unit conversion helpers ─────────────────────────────────────────────────

/** Parse a numeric value from an eBay aspect string like "2.5 lbs" or "400g". */
function parseNumeric(raw: string): number | null {
  const m = raw.match(/^[\s]*([0-9]+(?:\.[0-9]+)?)/);
  return m ? parseFloat(m[1]) : null;
}

/**
 * Normalize eBay weight aspect to total ounces. Returns null if no unit recognized.
 * SUMS compound units: "1.5 lb 6 oz" → 30 oz (24 + 6), not 24 oz. Same shipping-accuracy
 * fix as the voice regex — eBay catalog occasionally returns compound formats for
 * heavier items (e.g. media weights as "2 lb 4 oz"). Returns null only if NO unit
 * substring matches anywhere in the string.
 */
function toOzFromAspect(raw: string): number | null {
  const lower = raw.toLowerCase();
  // Each unit is matched per-occurrence via a global regex, then summed.
  // Order: most-specific first to prevent "g" matching inside "kg" / "kilogram".
  const patterns: Array<{ re: RegExp; mult: number }> = [
    { re: /(\d+(?:\.\d+)?)\s*(?:lbs?|pounds?)\b/gi, mult: 16 },
    { re: /(\d+(?:\.\d+)?)\s*(?:kg|kilograms?)\b/gi, mult: 35.274 },
    { re: /(\d+(?:\.\d+)?)\s*(?:oz|ounces?)\b/gi, mult: 1 },
    { re: /(\d+(?:\.\d+)?)\s*(?:g|grams?)\b/gi, mult: 0.03527396 },
  ];
  let totalOz = 0;
  let matched = false;
  for (const { re, mult } of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(lower)) !== null) {
      totalOz += parseFloat(m[1]) * mult;
      matched = true;
    }
  }
  return matched ? Math.round(totalOz) : null;
}

/**
 * Normalize eBay dimension aspect to inches. Returns null if unit is unknown.
 * Uses word-boundary regex for "in" to avoid false positives on substrings like
 * "origin" or "thin". The other units (cm, mm) are unambiguous as substrings.
 */
function toInchesFromAspect(raw: string): number | null {
  const num = parseNumeric(raw);
  if (num === null) return null;
  const lower = raw.toLowerCase();
  if (/\bcm\b|centimeter/.test(lower)) return parseFloat((num / 2.54).toFixed(2));
  if (/\bmm\b|millimeter/.test(lower)) return parseFloat((num / 25.4).toFixed(2));
  if (lower.includes('"') || /\b(?:in|inch|inches)\b/.test(lower)) return parseFloat(num.toFixed(2));
  if (/\b(?:ft|feet|foot)\b/.test(lower)) return parseFloat((num * 12).toFixed(2));
  return null;
}

// ── Aspect map helpers ──────────────────────────────────────────────────────

/** Extract a value from eBay's localizedAspects array by name (case-insensitive). */
function getAspect(aspects: Array<{ name: string; value: string }>, ...names: string[]): string | null {
  for (const name of names) {
    const found = aspects.find((a) => a.name.toLowerCase() === name.toLowerCase());
    if (found) return found.value;
  }
  return null;
}

// ── Proxy URL builder (mirrors pattern in ebayController.ts) ────────────────
const ebayProxyUrl = (path: string): string =>
  `${process.env.FRONTEND_URL ?? 'https://finda.sale'}/api/proxy/ebay?path=${encodeURIComponent(path)}`;

const ebayProxyHeaders = (): Record<string, string> => {
  const secret = process.env.EBAY_PROXY_SECRET;
  return secret ? { 'X-Proxy-Secret': secret } : {};
};

// ── Product numbers ─────────────────────────────────────────────────────────

/** Barcode types that carry a product number (UPC, EAN, ISBN), as the scanners name them. */
const PRODUCT_NUMBER_TYPES = new Set([
  'UPC', 'UPC_A', 'UPC-A', 'UPC_E', 'UPC-E',
  'EAN', 'EAN_13', 'EAN-13', 'EAN_8', 'EAN-8',
  'ISBN',
]);

/** The 12-digit UPC-A behind an 8-digit short-form UPC-E. Null when it is not one. */
function expandUpcE(code: string): string | null {
  const m = code.match(/^([01])(\d)(\d)(\d)(\d)(\d)(\d)(\d)$/);
  if (!m) return null;
  const [, sys, a, b, c, d, e, last, check] = m;
  if (last <= '2') return `${sys}${a}${b}${last}0000${c}${d}${e}${check}`;
  if (last === '3') return `${sys}${a}${b}${c}00000${d}${e}${check}`;
  if (last === '4') return `${sys}${a}${b}${c}${d}00000${e}${check}`;
  return `${sys}${a}${b}${c}${d}${e}0000${last}${check}`;
}

/** A scanned product number: `gtin` to compare with, `printed` to ask eBay for. Null when the check digit is wrong. */
function readProductNumber(raw: string, codeType: string): { gtin: string; printed: string } | null {
  const digits = raw.replace(/[\s-]/g, '');
  const full = /^UPC/i.test(codeType) && digits.length === 8 ? expandUpcE(digits) : digits; // an 8-digit UPC is always the short form
  const gtin = normalizeGtin(full);
  if (!gtin || !full) return null;
  if (full.length === 8) return { gtin, printed: full };
  return { gtin, printed: gtin.startsWith('00') ? gtin.slice(2) : gtin.startsWith('0') ? gtin.slice(1) : gtin };
}

// ── Which product the listings are ──────────────────────────────────────────

const SEARCH_SIZE = 10;
/** A plain-text search has no product number behind it, so this many listings have to name the same catalog product. */
const TEXT_MIN_AGREEING = 3;

const titleWords = (title: unknown): Set<string> =>
  new Set(String(title ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));

/** Two listings name the same product: the same eBay catalog number, or, where one has none, mostly the same title words. */
function sameProduct(a: any, b: any): boolean {
  if (a?.epid && b?.epid) return String(a.epid) === String(b.epid);
  const x = titleWords(a?.title);
  const y = titleWords(b?.title);
  const shared = Array.from(x).filter((w) => y.has(w)).length;
  return shared >= 2 && shared >= Math.min(x.size, y.size) / 2;
}

/** The listing most of the others agree with, and how many (itself included) do. Null unless that is more than half. */
function agreedListing(listings: any[]): { listing: any; agreeing: number } | null {
  let best: { listing: any; agreeing: number } | null = null;
  for (const listing of listings) {
    const agreeing = 1 + listings.filter((other) => other !== listing && sameProduct(listing, other)).length;
    if (!best || agreeing > best.agreeing) best = { listing, agreeing };
  }
  return best && best.agreeing > listings.length / 2 ? best : null;
}

/** The listings of that same product. */
function listingsOf(listings: any[], listing: any): any[] {
  const epid = listing.epid ? String(listing.epid) : null;
  return listings.filter((l) => l === listing || (sameProduct(listing, l) && (!epid || String(l.epid) === epid)));
}

/** What sellers add to a title about their own copy: its grade, its state, the shipping. */
const SELLER_WORDS = new Set((
  'psa cgc cbcs bgs wata vga graded sealed unopened nib bnib nisb misb nwt nwot bnwt nos htf rare tested working used'
).split(' '));

/**
 * A title without what its seller put before or after the product's name ("PSA graded 9.8 A+ ...", "...-NIB-C250").
 * Only a seller word at an end, that most listings of the product don't use, is cut, with what stands outside it.
 * Everything else stays exactly as written, because other sellers may write the same name in another way.
 */
function withoutSellerWords(title: string, listings: any[]): string {
  const wordsIn = (t: unknown) => Array.from(String(t ?? '').matchAll(/[\p{L}\p{M}\p{N}]+/gu));
  const all = listings.map((l) => new Set(wordsIn(l.title).map((m) => m[0].toLowerCase())));
  const words = wordsIn(title);
  const text = words.map((m) => m[0].toLowerCase());
  const isShared = text.map((w) => all.filter((other) => other.has(w)).length > all.length / 2);
  if (all.length < 3 || isShared.filter(Boolean).length < 2) return title;
  const first = isShared.indexOf(true);
  const last = isShared.lastIndexOf(true);
  // "free" and "ship" alone can be the product ("Fragrance Free", "Pirate Ship"), so those only count as a pair
  const pairAt = (n: number): boolean => /^(brand new|(free|fast) (ship|ships|shipping)|ships (free|fast))$/.test(`${text[n]} ${text[n + 1]}`);
  const sellers = (n: number): boolean => SELLER_WORDS.has(text[n]) || pairAt(n);

  // Before the name: up to the last seller word, and the grade or "new" that belongs to it
  let from = 0;
  for (let n = 0; n < first; n++) if (sellers(n)) from = Math.min(n + (pairAt(n) ? 2 : 1), first);
  while (from > 0 && from < first && /^(\d+|.|new)$/u.test(text[from])) from++;
  // After the name: from the first seller word on, with a "new" in front of it
  let end = words.length;
  for (let n = words.length - 1; n > last; n--) if (sellers(n) || (text[n] === 'new' && (n === words.length - 1 || end === n + 1))) end = n;

  let kept = title;
  if (end < words.length) kept = kept.slice(0, words[end].index ?? 0).replace(/[\s,:;|/([*~!-]+$/, '');
  if (from > 0) {
    const start = words[from].index ?? 0;
    kept = kept.slice(/["\u201c([#$]/.test(title[start - 1]) ? start - 1 : start);
  }
  return kept.replace(/\s+/g, ' ').trim();
}

/**
 * Of the listings of that same product, the one whose title has the words most of them use and few others: a bundle names
 * an extra game, say. It has to have its own majority too.
 */
function plainestListing(listings: any[], agreed: { listing: any; agreeing: number }): { listing: any; agreeing: number } {
  const same = listingsOf(listings, agreed.listing);
  const words = same.map((l) => titleWords(l.title));
  const score = (l: any): number =>
    Array.from(titleWords(l.title)).reduce((n, w) => n + (words.filter((other) => other.has(w)).length > same.length / 2 ? 1 : -1), 0);
  return same
    .map((listing) => ({ listing, agreeing: 1 + listings.filter((other) => other !== listing && sameProduct(listing, other)).length }))
    .filter((c) => c.agreeing > listings.length / 2)
    .reduce((a, b) => (score(b.listing) > score(a.listing) ? b : a), agreed);
}

// ── eBay calls ──────────────────────────────────────────────────────────────

/** One Browse API read through the proxy, counted against the daily allowance. Null when no usable answer came back. */
async function browseGet(token: string, path: string): Promise<any | null> {
  if (isEbayRateLimited()) return null;
  try {
    trackEbayCall(); // every attempt uses the daily allowance, with or without a match
    const res = await fetch(ebayProxyUrl(path), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        ...ebayProxyHeaders(),
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '(unreadable)');
      console.error(`[ebayCatalog] Browse API ${res.status}: ${body.slice(0, 300)}`);
      return null;
    }
    return await res.json();
  } catch (err: any) {
    console.error('[ebayCatalog] Fetch error:', err?.message ?? err);
    return null;
  }
}

// ── Remembered answers ──────────────────────────────────────────────────────
// The same barcode is often in several photos of one item, and on several copies of it. Only answers eBay gave are kept;
// a failed call is not an answer.

const ANSWER_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ANSWERS = 500;
const answers = new Map<string, { at: number; value: EbayCatalogResult | null }>();

function remember(key: string, value: EbayCatalogResult | null): EbayCatalogResult | null {
  if (answers.size >= MAX_ANSWERS) {
    const oldest = answers.keys().next().value;
    if (oldest !== undefined) answers.delete(oldest);
  }
  answers.set(key, { at: Date.now(), value });
  return value;
}

/** Test hook: forget the remembered answers. */
export function _clearBarcodeAnswers(): void {
  answers.clear();
}

// ── Main lookup function ────────────────────────────────────────────────────

/**
 * Look up a product by barcode using the eBay Browse API. Returns a product only when it is certain, otherwise null, so
 * the seller fills the item in.
 *
 * How eBay does this (developer.ebay.com, Browse API): item_summary/search takes the product number in its own `gtin`
 * parameter, which cannot be combined with q, and has no upc filter. Its results are sellers' listings, carrying a
 * title, epid and categories but no brand, part number, product number or item specifics; those come from getItem.
 *
 *   UPC, EAN, ISBN: the listings found under that number have to be mostly the same product, and the one read in full
 *     must not state a different number. When it states none, at least two listings have to agree.
 *   Text (a QR code, say): only when several listings carry the same catalog number and it has every word of the text.
 *     A web address or a bare number names no product, so nothing is asked.
 *
 * At most two calls. `includeItemMeasures` adds the item's own weight and size, for a form the seller reviews; without
 * it only a packed weight counts, because these fields price the shipping.
 */
export async function lookupByBarcode(
  code: string,
  codeType: string,
  opts: { includeItemMeasures?: boolean } = {},
): Promise<EbayCatalogResult | null> {
  const isProductNumber = PRODUCT_NUMBER_TYPES.has(codeType.toUpperCase());
  const number = isProductNumber ? readProductNumber(code, codeType) : null;
  const text = code.trim();
  if (isProductNumber && !number) return null; // misread: the check digit does not fit
  if (!isProductNumber && (/:\/\/|^www\./i.test(text) || titleWords(text).size < 2)) return null;

  const cacheKey = `${number ? `gtin:${number.gtin}` : `text:${text.toLowerCase()}`}|${opts.includeItemMeasures ? 'measures' : ''}`;
  const known = answers.get(cacheKey);
  if (known && Date.now() - known.at < ANSWER_TTL_MS) return known.value;

  const token = await getEbayAccessToken();
  if (!token) {
    console.warn('[ebayCatalog] No eBay app token available, lookup skipped');
    return null;
  }

  const query = number ? `gtin=${number.printed}` : `q=${encodeURIComponent(text)}`;
  const found = await browseGet(token, `/buy/browse/v1/item_summary/search?${query}&limit=${SEARCH_SIZE}`);
  if (!found) return null;
  const listings: any[] = (Array.isArray(found.itemSummaries) ? found.itemSummaries : []).filter((l: any) => l?.itemId && l?.title);

  const most = agreedListing(listings);
  if (!most) return remember(cacheKey, null);
  const agreed = number ? plainestListing(listings, most) : most; // a text search is held to the words of the one listing it matched
  if (!number) {
    const sameEpid = agreed.listing.epid ? listings.filter((l) => l.epid && String(l.epid) === String(agreed.listing.epid)).length : 0;
    const named = titleWords(agreed.listing.title);
    if (sameEpid < TEXT_MIN_AGREEING || !Array.from(titleWords(text)).every((w) => named.has(w))) return remember(cacheKey, null);
  }

  const item = await browseGet(token, `/buy/browse/v1/item/${encodeURIComponent(String(agreed.listing.itemId))}`);
  if (!item) return null;
  if (number) {
    const stated = typeof item.gtin === 'string' && item.gtin.trim() ? normalizeGtin(item.gtin) : null;
    if (stated ? stated !== number.gtin : agreed.agreeing < 2) return remember(cacheKey, null);
  }
  const result = toCatalogResult(item, agreed.listing, number?.printed ?? null, !!opts.includeItemMeasures);
  if (number) result.title = withoutSellerWords(result.title, listingsOf(listings, agreed.listing));
  return remember(cacheKey, result);
}

/** The product fields of a listing read in full. */
function toCatalogResult(item: any, listing: any, printed: string | null, includeItemMeasures: boolean): EbayCatalogResult {
  const aspects: Array<{ name: string; value: string }> = (Array.isArray(item.localizedAspects) ? item.localizedAspects : [])
    .filter((a: any) => typeof a?.name === 'string' && typeof a?.value === 'string');

  // ── Extract weight ──────────────────────────────────────────────────────
  // eBay uses various aspect names; try the most common ones in order.
  const weightRaw = getAspect(aspects, 'Shipping Weight', 'Package Weight', ...(includeItemMeasures ? ['Item Weight', 'Weight', 'Net Weight'] : []));
  const weightOz = weightRaw ? toOzFromAspect(weightRaw) ?? undefined : undefined;

  // ── Extract dimensions ──────────────────────────────────────────────────
  // eBay sometimes bundles as "Item Dimensions L x W x H" or splits into separate aspects.
  let lengthIn: number | undefined;
  let widthIn: number | undefined;
  let heightIn: number | undefined;

  const dimBundled = includeItemMeasures ? getAspect(aspects, 'Item Dimensions LxWxH', 'Item Dimensions', 'Dimensions') : null;
  if (dimBundled) {
    // Common formats: "10 x 5 x 3 inches", "25.4 x 12.7 x 7.62 cm", "100 x 50 x 30 mm",
    // "2 x 1 x 0.5 ft". Detect unit from string context — defaults to inches only if
    // NO recognized unit is present (which is typical for unitless "10x5x3" strings).
    // Earlier version defaulted everything-not-cm to inches, which silently mis-parsed
    // mm strings as 100-inch boxes. Now we explicitly check each unit.
    const parts = dimBundled.split(/[xX×]/);
    if (parts.length >= 3) {
      const lower = dimBundled.toLowerCase();
      const factor = /\bcm\b|centimeter/.test(lower) ? (1 / 2.54)
        : /\bmm\b|millimeter/.test(lower) ? (1 / 25.4)
        : /\b(?:ft|feet|foot)\b/.test(lower) ? 12
        : 1; // default inches
      const convert = (raw: string): number | undefined => {
        const num = parseNumeric(raw.trim());
        if (num === null) return undefined;
        return parseFloat((num * factor).toFixed(2));
      };
      lengthIn = convert(parts[0]);
      widthIn = convert(parts[1]);
      heightIn = convert(parts[2]);
    }
  } else if (includeItemMeasures) {
    // Try split aspects
    const lRaw = getAspect(aspects, 'Length', 'Item Length');
    const wRaw = getAspect(aspects, 'Width', 'Item Width');
    const hRaw = getAspect(aspects, 'Height', 'Item Height');
    lengthIn = lRaw ? toInchesFromAspect(lRaw) ?? undefined : undefined;
    widthIn = wRaw ? toInchesFromAspect(wRaw) ?? undefined : undefined;
    heightIn = hRaw ? toInchesFromAspect(hRaw) ?? undefined : undefined;
  }

  // ── Category: the leaf, with its name from the search result or the end of the path ──
  const categories: Array<{ categoryId: string; categoryName?: string }> = Array.isArray(listing.categories) ? listing.categories : [];
  const ebayCategoryId: string | undefined = item.categoryId ? String(item.categoryId) : listing.leafCategoryIds?.[0] ? String(listing.leafCategoryIds[0]) : undefined;
  const pathName = typeof item.categoryPath === 'string' && item.categoryPath.includes('|') ? item.categoryPath.split('|').pop()?.trim() : undefined;
  const ebayCategoryName = categories.find((c) => ebayCategoryId && String(c.categoryId) === ebayCategoryId)?.categoryName ?? (pathName || undefined);

  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return {
    found: true,
    title: text(item.title) ?? listing.title,
    brand: text(item.brand),
    mpn: text(item.mpn),
    upc: printed?.length === 12 ? printed : undefined,
    ean: printed && printed.length !== 12 ? printed : undefined,
    weightOz,
    lengthIn,
    widthIn,
    heightIn,
    productImageUrl: text(item.image?.imageUrl) ?? text(listing.image?.imageUrl),
    ebayCategoryId,
    ebayCategoryName,
  };
}

// ── Catalog Enrichment (ADR 2026-06-14) ─────────────────────────────────────

/**
 * Derive a normalized model/part token from an item's mpn or title.
 * Prefers an explicit mpn; otherwise regex-extracts a model-looking token from
 * the title (e.g. "AP-40", "XR500", "B 3"). Returns the normalized token
 * (uppercased, single internal hyphen) or null. Used by the price comps search.
 */
export function modelTokenFrom(opts: { mpn?: string | null; title?: string | null }): string | null {
  const normalize = (raw: string): string =>
    raw.trim().toUpperCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');

  // 1. Prefer an explicit mpn (still validate it looks like a model token).
  if (opts.mpn && opts.mpn.trim()) {
    const m = opts.mpn.match(/[A-Z]{0,4}[-\s]?\d{1,5}[A-Z]?/i);
    if (m) return normalize(m[0]);
    // mpn present but no alphanumeric model shape — still return normalized mpn
    return normalize(opts.mpn);
  }

  // 2. Else scan the title for a model-looking token.
  if (opts.title && opts.title.trim()) {
    const m = opts.title.match(/\b[A-Z]{1,4}[-\s]?\d{1,4}[A-Z]?\b/);
    if (m) return normalize(m[0]);
  }

  return null;
}

/** The catalog product an item certainly is. */
export interface CatalogEnrichmentResult {
  identifiers: { epid: string; brand?: string };
  matchedTitle?: string;
}

/**
 * eBay catalog number for an item, only when the match is certain (findCertainCatalogMatch): one catalog product with
 * the same UPC, EAN or ISBN, or with the same brand and part number. The part number has to be the item's own; one guessed
 * from the title is not used. Uses the seller's own eBay sign-in, which the Catalog API requires, so a seller without eBay
 * connected gets no match. Returns null on no match or any error (never throws).
 */
export async function enrichItemFromCatalog(
  item: { brand?: string | null; mpn?: string | null; gtin?: string | null },
  organizerId: string | null | undefined,
): Promise<CatalogEnrichmentResult | null> {
  try {
    if (!organizerId || (!item.gtin?.trim() && !(item.brand?.trim() && item.mpn?.trim()))) return null;
    const token = await refreshEbayAccessToken(organizerId);
    if (!token) return null;
    const match = await findCertainCatalogMatch(token, item);
    if (!match) return null;
    return { identifiers: { epid: match.epid, ...(match.brand ? { brand: match.brand } : {}) }, matchedTitle: match.title };
  } catch (err: any) {
    console.warn('[ebayCatalog] enrichItemFromCatalog failed:', err?.message ?? err);
    return null;
  }
}
