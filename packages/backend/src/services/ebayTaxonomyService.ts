/**
 * ebayTaxonomyService.ts — Phase C Taxonomy + Catalog + AI Suggest
 *
 * Provides three services for eBay listing data parity:
 * 1. getAspectsForCategory — fetch item aspect schema for a category
 * 2. searchCatalogProduct — find EPID by UPC/ISBN/MPN/brand
 * 3. suggestIdentifiersFromItem — extract identifiers using Claude Haiku
 *
 * Uses in-memory caching with TTL for aspects.
 */

import { prisma } from '../lib/prisma';
import { isAnthropicAvailable } from './cloudAIService';
import axios from 'axios';
import { isAICostCeilingExceeded, trackAITokens, estimateTokensForRequest, recordApiUsage, ANTHROPIC_COST_PER_M_TOKENS, recordAnthropicUsageOrEstimate, isAIDailyCallCapAvailable, trackAICall } from '../lib/aiCostTracker';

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

/**
 * Search eBay's Catalog API for a product by UPC, ISBN, EAN, MPN, or brand+MPN.
 * Returns top 3 matches (if multiple found) with epid, title, image, brand.
 *
 * @param accessToken eBay OAuth access token
 * @param params Search parameters (at least one required)
 * @returns Array of matching products or empty array
 */
export async function searchCatalogProduct(
  accessToken: string,
  params: CatalogSearchParams
): Promise<CatalogProduct[]> {
  try {
    // Validate at least one param provided
    if (!params.upc && !params.isbn && !params.ean && !params.mpn && !params.brand) {
      console.warn('[ebayTaxonomy] searchCatalogProduct: no search parameters provided');
      return [];
    }

    // Determine endpoint and query param
    let searchUrl = 'https://api.ebay.com/commerce/catalog/v1_beta/product_summary/search';
    let queryParam: any = {};

    // Priority: GTIN (UPC/ISBN/EAN) > MPN+brand
    if (params.upc || params.isbn || params.ean) {
      const gtin = params.upc || params.isbn || params.ean;
      queryParam.gtin = gtin;
    } else if (params.mpn && params.brand) {
      queryParam.mpn = params.mpn;
      queryParam.brand = params.brand;
    } else if (params.mpn) {
      queryParam.mpn = params.mpn;
    }

    const response = await axios.get(
      `${process.env.FRONTEND_URL ?? 'https://finda.sale'}/api/proxy/ebay`,
      {
        params: {
          path: '/commerce/catalog/v1_beta/product_summary/search',
          ...queryParam,
          limit: 3,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...ebayProxyHeaders(),
        },
        timeout: 10000,
      }
    );

    const products = response.data.productSummaries ?? [];

    // Parse each product: extract epid, title, image, brand
    const results: CatalogProduct[] = products.slice(0, 3).map((p: any) => ({
      epid: p.epid,
      title: p.title,
      image: p.imageUrl,
      brand: p.brand,
    }));

    return results;
  } catch (error: any) {
    console.error('[ebayTaxonomy] searchCatalogProduct error:', error.message || error);
    return [];
  }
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
