/**
 * ebayTaxonomyService.ts — Phase C Taxonomy + Catalog + AI Suggest
 *
 * Provides three services for eBay listing data parity:
 * 1. getAspectsForCategory — fetch item aspect schema for a category
 * 2. searchCatalogProduct, findCertainCatalogMatch — find EPID by UPC/EAN/ISBN or brand+MPN
 * 3. suggestIdentifiersFromItem — extract identifiers using Claude Haiku
 *
 * Uses in-memory caching with TTL for aspects.
 */

import { prisma } from '../lib/prisma';
import { isAnthropicAvailable } from './cloudAIService';
import axios from 'axios';
import { isAICostCeilingExceeded, trackAITokens, estimateTokensForRequest, recordApiUsage, ANTHROPIC_COST_PER_M_TOKENS, recordAnthropicUsageOrEstimate, isAIDailyCallCapAvailable, trackAICall } from '../lib/aiCostTracker';
import { isEbayRateLimited, trackEbayCall } from '../lib/ebayRateLimiter';

// ── Vercel Proxy Helpers ────────────────────────────────────────────────────
// Railway DNS cannot resolve api.ebay.com directly, so all eBay API calls route
// through the Vercel proxy at /api/proxy/ebay. These helpers ensure consistent
// URL and header construction.
const ebayProxyUrl = (path: string): string =>
  `${process.env.FRONTEND_URL ?? 'https://finda.sale'}/api/proxy/ebay?path=${path}`;

const ebayProxyHeaders = (): Record<string, string> => {
  const secret = process.env.EBAY_PROXY_SECRET;
  return secret ? { 'X-Proxy-Secret': secret } : {};
};

// ── Simple in-memory aspect cache (24h TTL) ──────────────────────────────────

interface CachedAspect {
  data: any;
  expiresAt: number;
}

const aspectCache = new Map<string, CachedAspect>();

function getCachedAspects(categoryId: string): any | null {
  const cached = aspectCache.get(categoryId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  if (cached) {
    aspectCache.delete(categoryId);
  }
  return null;
}

function setCachedAspects(categoryId: string, data: any): void {
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000; // 24 hours
  aspectCache.set(categoryId, { data, expiresAt });
}

// ── Taxonomy API: Get aspects for category ────────────────────────────────────

/**
 * Fetch eBay's item aspect schema for a given category ID.
 * Returns the raw eBay response or parsed aspects.
 * Uses in-memory cache with 24h TTL.
 *
 * @param accessToken eBay OAuth access token
 * @param categoryId eBay category ID
 * @returns Aspect schema or null on error
 */
export async function getAspectsForCategory(
  accessToken: string,
  categoryId: string
): Promise<any | null> {
  try {
    // Check cache first
    const cached = getCachedAspects(categoryId);
    if (cached) {
      return cached;
    }

    // Fetch from eBay Taxonomy API
    // 2026-09-23 fix (confirmed live -- this endpoint 400'd on every call): the proxy at
    // /api/proxy/ebay (packages/frontend/pages/api/proxy/ebay.ts) only reads its OWN
    // `path` query param and forwards that exact string on to eBay as the request path --
    // any OTHER query param sent to the proxy itself (like `category_id` below, previously
    // a sibling key in `params`) is never appended to the eBay-bound request and eBay 400s
    // on the missing required parameter. ebayPublishService.ts's getRequiredAspectsForCategory
    // does this correctly (confirmed working via live Gap1/Gap2 evidence, 2026-09-23) by
    // embedding category_id directly in the single `path` string instead. Match that pattern.
    const ebayPath = `/commerce/taxonomy/v1/category_tree/0/get_item_aspects_for_category?category_id=${encodeURIComponent(categoryId)}`;
    const response = await axios.get(
      `${process.env.FRONTEND_URL ?? 'https://finda.sale'}/api/proxy/ebay`,
      {
        params: {
          path: ebayPath,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...ebayProxyHeaders(),
        },
        timeout: 10000,
      }
    );

    const aspects = response.data;

    // Cache the result
    setCachedAspects(categoryId, aspects);

    return aspects;
  } catch (error: any) {
    console.error(`[ebayTaxonomy] getAspectsForCategory error for ${categoryId}:`, error.message || error);
    return null;
  }
}

// ── Catalog API: Search for product by identifier ────────────────────────────

interface CatalogSearchParams {
  upc?: string;
  isbn?: string;
  ean?: string;
  mpn?: string;
  brand?: string;
}

interface CatalogProduct {
  epid: string;
  title: string;
  image?: string;
  brand?: string;
}

interface CatalogProductDetail extends CatalogProduct {
  gtins: string[];
  mpns: string[];
}

/** Products asked for per lookup. A full page may not be the whole answer, so it never counts as a certain match. */
const CATALOG_PAGE_SIZE = 50;

/**
 * A UPC, EAN or ISBN as 14 digits, so the same product number compares equal however it was written; null when its check
 * digit is wrong. An ISBN-10 becomes its ISBN-13.
 */
export function normalizeGtin(raw: string | null | undefined): string | null {
  let code = String(raw ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(code)) {
    const sum = code.split('').reduce((acc, ch, i) => acc + (ch === 'X' ? 10 : Number(ch)) * (10 - i), 0);
    if (sum % 11 !== 0) return null;
    const body = `978${code.slice(0, 9)}`;
    const s = body.split('').reduce((acc, ch, i) => acc + Number(ch) * (i % 2 ? 3 : 1), 0);
    code = `${body}${(10 - (s % 10)) % 10}`;
  }
  if (!/^(\d{8}|\d{12,14})$/.test(code)) return null;
  const padded = code.padStart(14, '0');
  const sum = padded.split('').reduce((acc, ch, i) => acc + Number(ch) * (i % 2 ? 1 : 3), 0);
  return sum % 10 === 0 && /[1-9]/.test(padded) ? padded : null;
}

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a?.trim() && a.trim().toLowerCase() === b?.trim().toLowerCase();
const asList = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x.trim() !== '');

/**
 * One product_summary/search call. eBay's Catalog API spec (developer.ebay.com, catalog_api.json): the call "must include
 * at least the q parameter, or the category_ids, gtin, or mpn parameter"; it has no brand parameter; it takes a seller's
 * token with the sell.inventory scope, not the application token. Null when no answer came back. Never throws.
 */
async function fetchCatalogProducts(accessToken: string, query: { gtin: string } | { mpn: string }): Promise<CatalogProductDetail[] | null> {
  if (isEbayRateLimited()) return null; // the daily eBay call limit shared with the other eBay features
  const [name, value] = 'gtin' in query ? ['gtin', query.gtin] : ['mpn', query.mpn];
  try {
    trackEbayCall();
    const response = await axios.get(
      `${process.env.FRONTEND_URL ?? 'https://finda.sale'}/api/proxy/ebay`,
      {
        // The proxy forwards only `path`, so the search itself has to be part of it.
        params: { path: `/commerce/catalog/v1_beta/product_summary/search?${name}=${encodeURIComponent(value)}&limit=${CATALOG_PAGE_SIZE}` },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
          ...ebayProxyHeaders(),
        },
        timeout: 10000,
      }
    );
    const products: any[] = Array.isArray(response.data?.productSummaries) ? response.data.productSummaries : [];
    return products.map((p) => ({
      epid: p.epid,
      title: p.title,
      image: p.image?.imageUrl,
      brand: p.brand,
      gtins: [...asList(p.gtin), ...asList(p.upc), ...asList(p.ean), ...asList(p.isbn)],
      mpns: asList(p.mpn),
    }));
  } catch (error: any) {
    console.warn('[ebayTaxonomy] catalog search failed:', error?.response?.status ?? error?.message ?? error);
    return null;
  }
}

/**
 * Search eBay's Catalog API for a product by UPC, ISBN or EAN, or by MPN (narrowed to the brand when one is given).
 *
 * @param accessToken The seller's eBay OAuth access token
 * @param params Search parameters (a product number or an MPN is required)
 * @returns Up to 3 matching products or empty array
 */
export async function searchCatalogProduct(
  accessToken: string,
  params: CatalogSearchParams
): Promise<CatalogProduct[]> {
  const gtin = params.upc || params.isbn || params.ean;
  if (!gtin && !params.mpn) {
    console.warn('[ebayTaxonomy] searchCatalogProduct: no product number or MPN provided');
    return [];
  }
  const products = await fetchCatalogProducts(accessToken, gtin ? { gtin } : { mpn: params.mpn as string });
  return (products ?? [])
    .filter((p) => !!gtin || !params.brand || sameText(p.brand, params.brand))
    .slice(0, 3)
    .map(({ epid, title, image, brand }) => ({ epid, title, image, brand }));
}

/**
 * The one catalog product that is certainly this item, or null. Certain means: exactly one catalog product carries the
 * item's UPC, EAN or ISBN, and its brand does not contradict the item's; or, for an item with no product number, exactly
 * one product carries both its brand and its part number. Anything else (no match, several, a full page) is null.
 */
export async function findCertainCatalogMatch(
  accessToken: string,
  item: { gtin?: string | null; brand?: string | null; mpn?: string | null }
): Promise<{ epid: string; title: string; brand?: string } | null> {
  const brand = item.brand?.trim();
  const mpn = item.mpn?.trim();
  let matches: CatalogProductDetail[] = [];
  if (item.gtin?.trim()) {
    const gtin = normalizeGtin(item.gtin);
    if (!gtin) return null;
    // eBay takes the number as printed, without padding; an ISBN-10 goes as its ISBN-13.
    const printed = item.gtin.replace(/[\s-]/g, '');
    const products = await fetchCatalogProducts(accessToken, { gtin: /^(\d{8}|\d{12,14})$/.test(printed) ? printed : gtin.slice(1) });
    if (!products || products.length >= CATALOG_PAGE_SIZE) return null;
    matches = products.filter((p) => p.gtins.some((g) => normalizeGtin(g) === gtin));
    if (matches.length === 1 && brand && matches[0].brand && !sameText(matches[0].brand, brand)) return null;
  } else if (brand && mpn) {
    const products = await fetchCatalogProducts(accessToken, { mpn });
    if (!products || products.length >= CATALOG_PAGE_SIZE) return null;
    matches = products.filter((p) => sameText(p.brand, brand) && p.mpns.some((m) => sameText(m, mpn)));
  }
  if (matches.length !== 1 || !matches[0].epid) return null;
  return { epid: String(matches[0].epid), title: matches[0].title, brand: matches[0].brand };
}

// ── AI Suggest: Extract identifiers from item data ───────────────────────────

interface ItemIdentifiersInput {
  id: string;
  title: string;
  description: string | null;
  tags: string[];
  brand: string | null;
  mpn: string | null;
  upc: string | null;
  isbn: string | null;
  ean: string | null;
}

/**
 * Use Claude Haiku to extract product identifiers from item data.
 * Only suggests identifiers that are NOT already filled.
 * Returns { brand?, mpn?, upc?, isbn?, ean? } with only new suggestions.
 *
 * @param item Item object with title, description, tags, and existing identifier fields
 * @returns Object with suggested identifiers (only new ones, not overwriting existing)
 */
export async function suggestIdentifiersFromItem(item: ItemIdentifiersInput): Promise<Record<string, string>> {
  if (!isAnthropicAvailable()) {
    return {};
  }

  if (await isAICostCeilingExceeded()) {
    console.warn('[ebayTaxonomy] AI cost ceiling exceeded, skipping');
    return {};
  }

  // Fix B: absolute daily AI call-count cap
  if (!(await isAIDailyCallCapAvailable())) {
    console.warn('[ebayTaxonomy] AI daily call cap reached (AI_DAILY_CALL_CAP), skipping');
    return {};
  }

  try {
    // Build context from item
    const titleContext = item.title ? `Title: ${item.title}` : '';
    const descContext = item.description ? `Description: ${item.description.substring(0, 500)}` : '';
    const tagsContext = item.tags && item.tags.length > 0 ? `Tags: ${item.tags.join(', ')}` : '';

    const prompt = `Extract product identifiers from this secondhand-item listing. Return JSON only.

${titleContext}
${descContext}
${tagsContext}

Return: { "brand": string | null, "mpn": string | null, "upc": string | null, "isbn": string | null, "ean": string | null }
Only return identifiers that appear explicitly in the text. If unclear, return null for that field.`;

    const estimatedTokens = estimateTokensForRequest(prompt, false);
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
        max_tokens: 300,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      },
      {
        headers: {
          'x-api-key': process.env.ANTHROPIC_API_KEY as string,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        timeout: 15000,
      }
    );

    const content: string = response.data.content?.[0]?.text ?? '';
    const responseTokens = Math.ceil(content.length / 4) + 50; // estimate fallback only
    await recordAnthropicUsageOrEstimate('anthropic:ebay_taxonomy', process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001', response.data.usage, estimatedTokens + responseTokens);
    await trackAICall();

    // Parse JSON response (strip markdown if present)
    const raw = content.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(raw);

    // Filter out fields that are already populated in the item
    const suggestions: Record<string, string> = {};

    if (parsed.brand && !item.brand) {
      suggestions.brand = parsed.brand;
    }
    if (parsed.mpn && !item.mpn) {
      suggestions.mpn = parsed.mpn;
    }
    if (parsed.upc && !item.upc) {
      suggestions.upc = parsed.upc;
    }
    if (parsed.isbn && !item.isbn) {
      suggestions.isbn = parsed.isbn;
    }
    if (parsed.ean && !item.ean) {
      suggestions.ean = parsed.ean;
    }

    return suggestions;
  } catch (error: any) {
    // Haiku extraction is best-effort — return empty object on error
    console.warn('[ebayTaxonomy] suggestIdentifiersFromItem error:', error.message || error);
    return {};
  }
}

// ── In-memory category suggestion cache (1h TTL) ──────────────────────────────

interface CachedCategorySuggestion {
  data: CategorySuggestion[];
  expiresAt: number;
}

interface CategorySuggestion {
  categoryId: string;
  categoryName: string;
  categoryTreeNodeLevel: number;
  l1CategoryName?: string; // eBay L1 (top-level) category name
}

const categorySuggestionCache = new Map<string, CachedCategorySuggestion>();

// ── Helper: Map leaf category names to eBay L1 category names ──────────────────

/**
 * Map a leaf category name to its eBay L1 (top-level) category.
 * Uses pattern matching on common product keywords.
 * Fallback: "Everything Else" if no pattern matches.
 */
function getL1CategoryName(leafCategoryName: string): string {
  const L1_PATTERNS: Array<{ pattern: RegExp; l1: string }> = [
    { pattern: /guitar|amp|drum|keyboard|piano|violin|instrument|music gear|microphone|mixing|dj/i, l1: 'Musical Instruments & Gear' },
    { pattern: /furniture|chair|table|sofa|dresser|cabinet|shelf|desk|couch|ottoman/i, l1: 'Home & Garden' },
    { pattern: /jewelry|watch|ring|necklace|bracelet|earring|pendant|brooch/i, l1: 'Jewelry & Watches' },
    { pattern: /clothing|shirt|dress|pants|shoes|jacket|coat|sweater|blouse|shorts/i, l1: 'Clothing, Shoes & Accessories' },
    // FIX (2026-09-03): split comics out -- eBay's real taxonomy places them under
    // Collectibles, not Books & Magazines. See config/ebayCategories.ts DOMAIN_KEYWORD_MAP
    // for the canonical, actually-consumed version of this same fix (this table is currently
    // unused dead code -- l1CategoryName has no callers -- kept in sync anyway in case it's
    // revived).
    { pattern: /\bcomic(s)?\b|graphic novel|manga/i, l1: 'Collectibles' },
    { pattern: /book|magazine|novel|textbook|poetry/i, l1: 'Books & Magazines' },
    { pattern: /electronics|tv|stereo|radio|camera|phone|laptop|computer|tablet|headphone/i, l1: 'Consumer Electronics' },
    { pattern: /antique|vintage|collectible|coin|stamp|memorabilia|rare|old|retro/i, l1: 'Collectibles' },
    { pattern: /art|painting|print|sculpture|photograph|drawing|watercolor|canvas/i, l1: 'Art' },
    { pattern: /tool|hardware|power tool|hand tool|drill|saw|wrench|hammer/i, l1: 'Tools & Hardware' },
    { pattern: /toy|game|puzzle|doll|lego|action figure|board game/i, l1: 'Toys & Hobbies' },
    { pattern: /sport|bike|bicycle|fitness|golf|fishing|camping|outdoor|bicycle|skate/i, l1: 'Sporting Goods' },
  ];
  for (const { pattern, l1 } of L1_PATTERNS) {
    if (pattern.test(leafCategoryName)) return l1;
  }
  return 'Everything Else';
}

function getCachedSuggestions(query: string): CategorySuggestion[] | null {
  const cached = categorySuggestionCache.get(query);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  if (cached) {
    categorySuggestionCache.delete(query);
  }
  return null;
}

function setCachedSuggestions(query: string, data: CategorySuggestion[]): void {
  const expiresAt = Date.now() + 60 * 60 * 1000; // 1 hour
  categorySuggestionCache.set(query, { data, expiresAt });
}

/**
 * Suggest eBay categories based on item title.
 * Calls eBay's get_category_suggestions endpoint and returns top 5 results.
 * Caches results in-memory for 1 hour.
 *
 * @param accessToken eBay OAuth access token (app token)
 * @param query Item title or search query
 * @returns Array of category suggestions or empty array on error
 */
export async function suggestCategories(
  accessToken: string,
  query: string
): Promise<CategorySuggestion[]> {
  try {
    if (!query || query.trim().length === 0) {
      return [];
    }

    // Check cache first (keyed by what is sent to eBay)
    const q = query.slice(0, 100);
    const cached = getCachedSuggestions(q);
    if (cached) {
      return cached;
    }

    // Fetch from eBay Taxonomy API
    const treeId = '0'; // EBAY_US
    // q must be embedded in the path query string — Vercel proxy forwards `path` only and drops other params
    const taxonomyPath = `/commerce/taxonomy/v1/category_tree/${treeId}/get_category_suggestions?q=${encodeURIComponent(q)}`;
    const response = await axios.get(
      `${process.env.FRONTEND_URL ?? 'https://finda.sale'}/api/proxy/ebay`,
      {
        params: {
          path: taxonomyPath,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...ebayProxyHeaders(),
        },
        timeout: 10000,
      }
    );

    const suggestions = response.data.categorySuggestions ?? [];
    console.log(`[ebayTaxonomy] suggestCategories q="${q}" status=${response.status} count=${suggestions.length}`);

    // Extract top 5 results
    const results: CategorySuggestion[] = suggestions.slice(0, 5).map((s: any) => ({
      categoryId: s.category?.categoryId ?? s.categoryId,
      categoryName: s.category?.categoryName ?? s.categoryName,
      categoryTreeNodeLevel: s.categoryTreeNodeLevel,
      l1CategoryName: getL1CategoryName(s.category?.categoryName ?? s.categoryName ?? ''),
    }));

    // Cache the result
    setCachedSuggestions(q, results);

    return results;
  } catch (error: any) {
    const status = error?.response?.status;
    const bodySnippet = JSON.stringify(error?.response?.data ?? {}).slice(0, 300);
    console.error(
      `[ebayTaxonomy] suggestCategories FAILED q="${query}" status=${status ?? 'n/a'} msg="${error.message}" body=${bodySnippet}`
    );
    return [];
  }
}
