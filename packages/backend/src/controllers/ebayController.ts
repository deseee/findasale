import { BOX_REFUSED_MESSAGE, handednessFromTitle, isCalculatedShippingPolicy, putInventoryWithBoxFallback } from '../utils/ebayReviseFixes';
import crypto from 'crypto';
import https from 'https';
import express, { Request, Response } from 'express';
import sanitizeHtml from 'sanitize-html';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { isUniqueViolation } from '../utils/uniqueViolation'; // 2026-11-05: Item.ebayListingId / ebayOfferId unique when set
import { userCanPublish, emailNotVerifiedBody } from '../lib/publishGate'; // 2026-10-23: verify to publish (eBay push included)
import { isBulkLotsEnabled } from '../services/bulkLot/bulkLotConfig'; // ADR-136 (#659): bulk lots are never pushed to eBay in v1
import { bulkChannelRefusal, findBulkLotItemIds, isBulkLotError, type BulkLotDb } from '../services/bulkLot/bulkLotService';
import { isBulkEbayEnabled } from '../services/bulkLot/bulkLotEbayConfig'; // ADR-136 Addendum C (#659): bulk lots list on eBay as fixed-size bundles behind CARD_BULK_EBAY_ENABLED
import { applyBulkBundleOverlay, type PushAdapterDb } from '../services/bulkLot/bulkLotEbayPushAdapter';
import { ebayProxyUrl, ebayProxyHeaders, ebayUserHeaders, getEbayAccessToken, refreshEbayAccessToken, getEbayNotificationPublicKey } from '../services/ebayHttp';
import { noteFailedListingEnd } from '../services/ebayEndRetry';
import { checkEbayListingFee } from '../lib/ebayListingFeeCheck';
import { canonicalFromEbayCondition, fillBlankCondition } from '../utils/ebayConditionImport'; // inbound eBay condition: grade only when eBay supplies a level
import { planEnrichWrites, needsEnrichFetch } from '../utils/ebayEnrichPlan'; // background enrich: organizer intent wins, held/dirty never touched
import { desiredEbayCondition, buildEbayConditionDescription } from '../utils/conditionMapping'; // U4: one condition vocabulary (first push and edit-sync share one table)
import { fetchLiveEbayListings, itemIdFromFasSku, lookupOfferIdForSku } from '../services/ebayLiveListingsService'; // eBay sync hardening (2026-10-01): relist adoption + live ActiveList
import { recordFreeEbayInsertion } from '../lib/ebayInsertionsQuotaTracker';
// Re-export the OAuth helpers so existing external importers of these from './ebayController' keep resolving (Phase 1 relocation).
export { getEbayAccessToken, refreshEbayAccessToken } from '../services/ebayHttp';
// Phase 2 relocation: category/condition/aspect helpers now live in ebayPublishService.
import {
  getAcceptedConditionsForCategory,
  ensureConditionValidForCategory,
  getRequiredAspectsForCategory,
  resolveCoinConditionOverride,
  ebayPublishWithSelfHeal,
  toConditionDescriptorPayload,
  type EbayConditionDescriptorPayload,
  type RequiredAspect,
} from '../services/ebayPublishService';
// ADR-134 #643 (B5): pinned card categories and card-derived item specifics. Both are pure modules.
import { getPinnedCardCategory, isPinnedCardCategoryId } from '../config/cardEbayCategories';
import { buildCardAspects, mergeCardAspects } from '../services/ebayCardAspects';
import { applyFccIdAspect } from '../utils/ebayFccAspect'; // FCC ID item specific, shared with ebayItemPushService
// Re-export so external importers of ensureConditionValidForCategory / RequiredAspect from
// './ebayController' keep resolving (same pattern S1048 used for the OAuth token fns).
export { ensureConditionValidForCategory } from '../services/ebayPublishService';
export type { RequiredAspect } from '../services/ebayPublishService';
import { resolveBookIsbn } from '../services/productEnrichment';
import { getWatermarkedUrl, getWatermarkedUrlWithQR, ensureQrCodeAsset } from '../utils/cloudinaryWatermark';
import { canRemoveWatermark, WatermarkPolicyOrganizer } from '../utils/watermarkPolicy';
import { classifyEbayShipping } from '../utils/ebayShippingClassifier';
import { getIO } from '../lib/socket';
import { isEbayRateLimited, trackEbayCall, getEbayRateLimitStatus } from '../lib/ebayRateLimiter';
import { canCallEbayPriceComps, trackEbayPriceComps } from '../lib/aiCostTracker';
import {
  parseWeightTiers,
  classifyPolicy,
  EbayFulfillmentPolicySummary,
  // ADR-102 (roadmap #622): matchWeightTier/matchCubicTier/toOunces/ParsedWeightTier/
  // WeightTierMapping/CubicTierMapping were only used by the now-retired weight-tier-ladder
  // cascade match (resolvePoliciesForItem). detectWeightTierGaps/computeGapFillBuckets
  // followed them out with the gap-fill endpoints (2026-08-16 removal above). All are
  // still exported from ebayPolicyParser.ts -- only parseWeightTiers/classifyPolicy are
  // imported here, by getEbaySetupData's suggested-tier + classification display.
} from '../utils/ebayPolicyParser';
import { getTierLimit, SubscriptionTier } from '../constants/tierLimits';
import { domainToL1 } from '../config/ebayCategories';
import { ensureCalculatedFulfillmentPolicy, ensureCalculatedPolicyWithHandling } from '../services/ebayCalculatedPolicyService';
import { ebayTokenErrorForLog, ebayTokenForStorage, storedEbayAccessToken } from '../services/ebayTokenStore';
import { ensureFvfFlatRatePolicy } from '../services/ebayFlatRatePolicyService';
import {
  computeCheapestForOrigin,
  classifyPackageSurchargeTrigger,
  USPS_RATE_EFFECTIVE_DATE,
  UPS_RATE_EFFECTIVE_DATE,
  FEDEX_RATE_EFFECTIVE_DATE,
  ShippingHardBlockError,
  // (roadmap #624) Cheap local pre-gate for the Standard Envelope lookup below -- the
  // authoritative eligibility check still lives in evaluateStandardEnvelope.
  EBAY_STANDARD_ENVELOPE_MAX_WEIGHT_OZ,
  EBAY_STANDARD_ENVELOPE_MAX_PRICE_USD,
} from '../services/ebayRateEstimateService';
import { resolveItemShipping } from '../services/ebayShippingResolver';
import { checkLiveShippingPolicy, liveShippingProblem } from '../services/ebayLiveShippingPolicy';
import { computeNetProceeds, suggestPriceForMargin } from '../services/ebayNetProceedsService';
import { estimatePackageProfile, isNeverShippableItem } from '../services/ebayPackageEstimateService';
import { modelTokenFrom } from '../services/ebayCatalogLookup';
import { fetchAndCacheEbayStoreSubscription } from '../services/ebayStoreSubscriptionService';
import { csvCell } from '../utils/csvSafe'; // CSV formula-injection-safe cell writer
import { inStockOf } from '../services/inventoryStockMath'; // 2026-10-13: the ONE in-stock number (pure module, no import cycle with inventoryStockSync)
import { loadKitComponentLines, withKitIncludes } from '../services/itemKitListing'; // 2026-10-13: a kit's eBay description lists its components
import { resolveItemOwnerOrganizer } from '../utils/itemOwner'; // B1: inventory-safe, default-deny item ownership
import { buildBestOfferTerms } from '../utils/ebayBestOfferThresholds'; // 2026-10-28: never send Best Offer thresholds at or above the price

/**
 * Feature #229: AI Price Comps Tool
 * Feature #244 Phase 1: eBay CSV Export
 * Feature #244 Phase 2: eBay OAuth + Inventory API Push
 *
 * eBay API integration for price comparison, CSV export, OAuth, and direct inventory push.
 */

// EPN Campaign ID for affiliate tracking — S725: kept
const EBAY_EPN_CAMPID = '5339148447';

// In-memory cache for Finding API comps results (1-hour TTL)
// Prevents rate-limit errors (errorId 10001) when the same title is looked up repeatedly
const findingApiCache = new Map<string, { result: any; expiresAt: number }>();
const FINDING_API_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Builds the eBay Custom Label (SKU) for a given item and organizer.
 * Base: FAS-{itemId}
 * Optional appends (organizer toggles): date, costBasis, roomTag
 * Format: "FAS-abc123 2026-05-20 $10.50 Living Room"
 */
export function buildCustomLabel(
  itemId: string,
  organizer: { skuAppendDate?: boolean; skuAppendCost?: boolean; skuAppendLocation?: boolean },
  item: { createdAt?: Date | null; costBasis?: number | null; roomTag?: string | null }
): string {
  const parts: string[] = [`FAS-${itemId}`];
  if (organizer.skuAppendDate && item.createdAt) {
    parts.push(item.createdAt.toISOString().slice(0, 10)); // YYYY-MM-DD
  }
  if (organizer.skuAppendCost && item.costBasis != null) {
    parts.push(`$${item.costBasis.toFixed(2)}`);
  }
  if (organizer.skuAppendLocation && item.roomTag) {
    parts.push(item.roomTag);
  }
  return parts.join(' ');
}


// Decode common HTML entities (eBay Description arrives entity-encoded inside XML)
function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

// Module-scope XML helpers (used in Trading API + Shopping API parsing)
function xmlVal(block: string, tag: string): string | null {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`));
  return m ? m[1].trim() : null;
}
function xmlAll(block: string, tag: string): string[] {
  const results: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) results.push(m[1]);
  return results;
}

// Secondary category map: tag keywords to eBay category IDs.
// DISABLED (2026-06-13): these values are ROOT categories, not leaves. eBay
// rejects non-leaf secondary categories with errorId 25005 "category selected
// is not a leaf category" (param SECONDARY_CATEGORY_ID), so every item tagged
// with these always failed to publish. The offer payload no longer reads this
// map. Do NOT re-enable until the values are replaced with real eBay LEAF
// category IDs (one specific leaf per tag, verified via the Taxonomy API).
// Kept here as a placeholder for that future leaf-id mapping.
const SECONDARY_CATEGORY_MAP: Record<string, string> = {
  vintage: '1',          // Collectibles root — NON-LEAF, invalid as secondary
  antique: '20081',      // Antiques root — NON-LEAF, invalid as secondary
  handmade: '14339',     // Crafts root — NON-LEAF, invalid as secondary
  rare: '1',             // Collectibles root — NON-LEAF, invalid as secondary
  collectible: '1',      // Collectibles root — NON-LEAF, invalid as secondary
};

// HTML sanitizer for descriptions
function sanitizeDescriptionForEbay(raw: string | null | undefined): string {
  if (!raw) return '';
  const clean = sanitizeHtml(raw, {
    allowedTags: ['p', 'br', 'b', 'strong', 'em', 'i', 'u', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'a', 'img', 'table', 'tr', 'td', 'th', 'tbody', 'thead'],
    allowedAttributes: { a: ['href'], img: ['src', 'alt'] },
    allowedSchemes: ['http', 'https'],
  });
  return clean.length > 4000 ? clean.substring(0, 4000) : clean;
}

// Condition description for eBay: built by buildEbayConditionDescription (utils/conditionMapping.ts), the one table
// shared with the edit-sync push (services/ebayItemPushService.ts) and the re-analyze sync, so the first line always
// matches the condition (no grade text on Refurbished, New or Parts or repair items).
function buildConditionDescription(item: { condition: string | null; conditionGrade: string | null; description: string | null; conditionNotes: string | null; tags: string[] }): string | undefined {
  return buildEbayConditionDescription(item);
}

/**
 * Fetch eBay price comps for an item based on title, category, condition
 * Exported for use by jobs and controllers alike
 *
 * Used by:
 * - getComps route handler (HTTP endpoint)
 * - fetchEbayCompsForItem job (async background job)
 */
export async function fetchEbayPriceComps(params: {
  title: string;
  category?: string;
  condition?: string;
  maxResults?: number;
  /** Answer from the one-hour cache only: an uncached title comes back with no listings and no eBay call is made. */
  cacheOnly?: boolean;
}): Promise<{
  min: number;
  max: number;
  median: number;
  count: number;
  suggestedPrice: number;
  compsRunAt: string;
  listings: Array<{ title: string; price: number; condition: string; url: string; imageUrl?: string }>;
  isMockData?: boolean;
  message?: string;
}> {
  return getEbayPriceComps(params.title, params.condition, params.maxResults || 10, params.cacheOnly === true);
}

/**
 * Internal: Get eBay price comps for an item based on title and condition
 *
 * Uses the eBay Browse API to search active fixed-price listings.
 * Returns live eBay listings with prices, images, and raw itemWebUrl listing URLs.
 * EPN affiliate tracking parameters are appended client-side (EbayCompTiles.tsx)
 * using the current EPN direct-link format — rover.ebay.com is deprecated.
 *
 * Note: findCompletedItems (Finding API XML) would return actual sold prices but
 * requires separate eBay production approval; Browse API is the modern replacement.
 */
async function getEbayPriceComps(
  title: string,
  conditionGrade: string | null | undefined,
  limit: number = 10,
  cacheOnly: boolean = false
): Promise<{
  min: number;
  max: number;
  median: number;
  count: number;
  suggestedPrice: number;
  compsRunAt: string;
  listings: Array<{ title: string; price: number; condition: string; url: string; imageUrl?: string }>;
  isMockData?: boolean;
  message?: string;
}> {
  try {
    const clientId = process.env.EBAY_CLIENT_ID;
    const clientSecret = process.env.EBAY_CLIENT_SECRET;

    // Fallback to mock data if no credentials (clientId is used as APP_ID for Finding API)
    if (!clientId || !clientSecret) {
      console.warn('[eBay] EBAY_CLIENT_ID or EBAY_CLIENT_SECRET not configured for comps');
      return {
        min: 25,
        max: 75,
        median: 45,
        count: 0,
        suggestedPrice: 45,
        compsRunAt: new Date().toISOString(),
        listings: [],
        isMockData: true,
        message: 'eBay credentials not configured. Showing sample data.',
      };
    }

    // Check in-memory cache first to avoid rate-limit errors (errorId 10001)
    const cacheKey = `${title.toLowerCase().trim()}:${conditionGrade ?? ''}:${limit}`;
    const cached = findingApiCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
    if (cacheOnly) {
      return {
        min: 0, max: 0, median: 0, count: 0, suggestedPrice: 0,
        compsRunAt: new Date().toISOString(), listings: [],
      };
    }

    // Daily quota-protection cap (Ops investigation 2026-07-18) — checked AFTER the cache lookup
    // so a cache hit never consumes quota; only a real outbound eBay Browse call does. Not a kill
    // switch (this feature is live and must keep working) — sized generously, see aiCostTracker.ts.
    if (!(await canCallEbayPriceComps())) {
      console.warn('[eBay] Price comps skipped — daily call cap reached (EBAY_PRICE_COMPS_DAILY_CAP)');
      return {
        min: 25, max: 75, median: 45, count: 0, suggestedPrice: 45,
        compsRunAt: new Date().toISOString(), listings: [], isMockData: true,
        message: 'Daily price comps limit reached. Showing sample data.',
      };
    }

    // Get OAuth token (reuses cached token from getEbayAccessToken)
    const token = await getEbayAccessToken();
    if (!token) {
      return {
        min: 25, max: 75, median: 45, count: 0, suggestedPrice: 45,
        compsRunAt: new Date().toISOString(), listings: [], isMockData: true,
        message: 'eBay token unavailable. Showing sample data.',
      };
    }

    // Browse API: search active fixed-price listings as a proxy for market value.
    // The Finding API (findCompletedItems) requires special eBay approval for production;
    // the Browse API is the modern OAuth-based replacement available to all production apps.

    // Clean the title down to brand + model for a tighter search.
    // Full item titles ("Zoom B3 Multi-Effects Processor, Rec, Model B3") return
    // accessories and unrelated items; trimming to the core identifier fixes this.
    const cleanTitle = (raw: string): string => {
      // Strip anything after common separator patterns
      let cleaned = raw
        .replace(/,.*$/, '')           // remove everything after first comma
        .replace(/\s+[-–]\s+.*$/, '')  // remove everything after standalone dash (not hyphenated words)
        .replace(/\s*\(.*\)/, '')      // remove parentheticals
        .replace(/(vintage|used|new|model|item|lot|set|piece|rare|original|authentic|antique|collectible|condition|excellent|good|fair|poor|grade|circa)/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

      // If the result is too short, fall back to first 4 words of original
      const words = cleaned.split(/\s+/);
      if (words.length < 2) {
        return raw.split(/\s+/).slice(0, 4).join(' ');
      }
      // Cap at 5 words to avoid over-specificity
      return words.slice(0, 5).join(' ');
    };

    // Catalog Enrichment (ADR 2026-06-14): enforce a model token so comps don't drift
    // across near-name models (AP-4 / AP-100 vs AP-40). Comps only has the title here.
    const compsModelToken = modelTokenFrom({ title });
    const cleanedTitle = cleanTitle(title);
    const queryText = compsModelToken && !cleanedTitle.toUpperCase().includes(compsModelToken)
      ? `${cleanedTitle} ${compsModelToken}`
      : cleanedTitle;
    const query = encodeURIComponent(queryText);
    console.log(`[eBay] Price comps query: "${queryText}" (from: "${title.slice(0, 60)}"${compsModelToken ? `, model token: ${compsModelToken}` : ''})`);
    const browseUrl =
      `https://api.ebay.com/buy/browse/v1/item_summary/search?` +
      `q=${query}&` +
      `filter=buyingOptions%3A%7BFIXED_PRICE%7D&` +
      `sort=bestMatch&` +
      `limit=${Math.min(limit, 50)}`;

    const response = await fetch(browseUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      },
    });

    // Real outbound call completed — track it now regardless of status (a 4xx/5xx still consumes
    // eBay's shared Browse quota). No quota is charged for the cache-hit or cap-exceeded paths
    // above, since neither one reaches this line.
    await trackEbayPriceComps();

    if (!response.ok) {
      const errBody = await response.text().catch(() => '(unreadable)');
      console.error(`[eBay] Browse API failed: ${response.status} — body: ${errBody.slice(0, 500)}`);
      return {
        min: 25, max: 75, median: 45, count: 0, suggestedPrice: 45,
        compsRunAt: new Date().toISOString(), listings: [], isMockData: true,
        message: 'eBay API error. Showing sample data.',
      };
    }

    const data = (await response.json()) as any;
    let items = data.itemSummaries || [];

    // Model-token post-filter: drop listings whose title lacks the exact model token.
    // If filtering leaves fewer than 2 comps, fall back to the unfiltered set (never empty).
    if (compsModelToken && items.length) {
      const tokenLower = compsModelToken.toLowerCase();
      const filtered = items.filter((it: any) =>
        (it?.title ?? '').toLowerCase().includes(tokenLower)
      );
      if (filtered.length >= 2) {
        items = filtered;
      }
    }

    if (!items.length) {
      const emptyResult = {
        min: 25, max: 75, median: 45, count: 0, suggestedPrice: 45,
        compsRunAt: new Date().toISOString(), listings: [], isMockData: false,
      };
      findingApiCache.set(cacheKey, { result: emptyResult, expiresAt: Date.now() + FINDING_API_CACHE_TTL_MS });
      return emptyResult;
    }

    const prices = items
      .map((item: any) => parseFloat(item.price?.value || '0'))
      .filter((p: number) => p > 0)
      .sort((a: number, b: number) => a - b);

    if (prices.length === 0) {
      const emptyResult = {
        min: 25, max: 75, median: 45, count: 0, suggestedPrice: 45,
        compsRunAt: new Date().toISOString(), listings: [], isMockData: false,
      };
      findingApiCache.set(cacheKey, { result: emptyResult, expiresAt: Date.now() + FINDING_API_CACHE_TTL_MS });
      return emptyResult;
    }

    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const median = prices[Math.floor(prices.length / 2)];

    const listings = items.slice(0, 10).map((item: any) => ({
      title: item.title || 'Unknown',
      price: parseFloat(item.price?.value || '0'),
      condition: item.condition || 'Unknown',
      url: item.itemWebUrl || '',
      imageUrl: item.image?.imageUrl || undefined,
    }));

    console.log(`[eBay] Browse API: ${prices.length} listings for "${title}" (min=$${min.toFixed(2)}, median=$${median.toFixed(2)}, max=$${max.toFixed(2)})`);

    const result = {
      min, max, median,
      count: prices.length,
      suggestedPrice: median,
      compsRunAt: new Date().toISOString(),
      listings,
    };
    findingApiCache.set(cacheKey, { result, expiresAt: Date.now() + FINDING_API_CACHE_TTL_MS });
    return result;
  } catch (error) {
    console.error('[eBay] Price comps error:', error);
    // Fallback to mock data on any error
    return {
      min: 25,
      max: 75,
      median: 45,
      count: 0,
      suggestedPrice: 45,
      compsRunAt: new Date().toISOString(),
      listings: [],
      isMockData: true,
      message: 'Error fetching eBay data. Showing sample data.',
    };
  }
}

/**
 * POST /api/items/:id/comps
 * Get price comps for an item from eBay
 */
export const getComps = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Fetch item with sale and organizer info
    const item = await prisma.item.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        conditionGrade: true,
        aiSuggestedPrice: true,
        saleId: true,
        organizerId: true,
        sale: {
          select: {
            organizerId: true,
            organizer: { select: { id: true, userId: true, subscriptionTier: true, lat: true, lng: true } },
          },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }

    // Verify the caller owns this item. Sale items resolve through sale.organizer; inventory items
    // (no sale) resolve through item.organizerId + userId. Default deny (B1).
    const owner = await resolveItemOwnerOrganizer(item, userId);
    if (!owner) {
      return res.status(403).json({ message: 'Not authorized to access this item' });
    }

    // Get comps from eBay
    const comps = await fetchEbayPriceComps({
      title: item.title,
      condition: item.conditionGrade || undefined,
      maxResults: 10
    });

    // Update item with suggested price if available. B4: write only when the value actually changed
    // (a no-op update still bumps Item.updatedAt, and this endpoint fires when the Edit page opens).
    // This is an automated write, so it never stamps lastEditedAt.
    if (comps.count > 0) {
      const nextSuggested = Number(comps.suggestedPrice);
      const currentSuggested = item.aiSuggestedPrice != null ? Number(item.aiSuggestedPrice) : null;
      const suggestedChanged =
        Number.isFinite(nextSuggested) &&
        (currentSuggested == null || !Number.isFinite(currentSuggested) || Math.abs(currentSuggested - nextSuggested) >= 0.005);
      if (suggestedChanged) {
        await prisma.item.update({
          where: { id },
          data: {
            aiSuggestedPrice: comps.suggestedPrice,
          },
        });
      }
    }

    res.json(comps);
  } catch (error) {
    console.error('[eBay] getComps error:', error);
    res.status(500).json({
      min: 25,
      max: 75,
      median: 45,
      count: 0,
      suggestedPrice: 45,
      compsRunAt: new Date().toISOString(),
      listings: [],
      isMockData: true,
      message: 'Server error. Showing sample data.',
    });
  }
};

/**
 * Map (condition, grade) to a universal eBay Condition ID for the CSV export and the preview.
 *
 * U4 (one condition vocabulary): goes through desiredEbayCondition (utils/conditionMapping.ts), the same
 * table first push and edit-sync use, so a USED grade A item exports as Used, never New. Only the universal
 * numeric ids are produced (2000/4000/5000/6000 are category-specific and rejected when the category is
 * unknown), so the three used tiers share 3000. Unknown or empty input falls back to 3000 (Used), as before.
 */
export function mapConditionGradeToEbayId(
  condition: string | null | undefined,
  grade: string | null | undefined,
): string {
  const idByEnum: Record<string, string> = {
    NEW: '1000',
    SELLER_REFURBISHED: '2500',
    USED_VERY_GOOD: '3000',
    USED_GOOD: '3000',
    USED_ACCEPTABLE: '3000',
    FOR_PARTS_OR_NOT_WORKING: '7000',
  };
  return idByEnum[desiredEbayCondition(condition, grade)] || '3000'; // Default to Used
}

/**
 * Generate eBay CSV for a sale's items
 * Matches eBay Seller Hub bulk upload draft listings template format
 */
function generateEbayCsv(
  items: Array<{
    id: string;
    title: string;
    description: string | null;
    price: number | null;
    category: string | null;
    condition?: string | null;
    conditionGrade: string | null;
    ebayCategoryId: string | null;
    photoUrls: string[];
    estimatedValue: any;
    aiSuggestedPrice: any;
  }>,
  saleTitle: string,
  includeWatermark: boolean = false,
  organizer: WatermarkPolicyOrganizer | null = null
): string {
  // Escape CSV values: RFC 4180 quoting plus formula-injection neutralisation (a text cell that starts
  // with = + - @ / tab / CR gets a leading apostrophe). Numbers stay numeric. See utils/csvSafe.ts.
  const escapeCsvValue = (value: string | number): string => csvCell(value);

  // eBay template header rows (required for Seller Hub bulk upload)
  const infoRows: string[] = [
    '#INFO,Version=0.0.2,Template= eBay-draft-listings-template_US,,,,,,,,',
    '#INFO Action and Category ID are required fields. 1) Set Action to Draft 2) Please find the category ID for your listings here: https://pages.ebay.com/sellerinformation/news/categorychanges.html,,,,,,,,,,',
    '"#INFO After you\'ve successfully uploaded your draft from the Seller Hub Reports tab, complete your drafts to active listings here: https://www.ebay.com/sh/lst/drafts",,,,,,,,,,',
    '#INFO,,,,,,,,,,',
  ];

  // Column header row (exact format required by eBay)
  const headerLine = 'Action(SiteID=US|Country=US|Currency=USD|Version=1193|CC=UTF-8),Custom label (SKU),Category ID,Title,UPC,Price,Quantity,Item photo URL,Condition ID,Description,Format';

  const rows: string[] = [...infoRows, headerLine];

  items.forEach((item) => {
    // Extract first photo URL or use empty string
    let photoUrl = '';
    if (item.photoUrls && item.photoUrls.length > 0) {
      photoUrl = item.photoUrls[0];
      if (includeWatermark && photoUrl) {
        if (!canRemoveWatermark(organizer)) {
          photoUrl = getWatermarkedUrl(photoUrl);
        }
      }
    }

    // Truncate title to 80 chars for eBay
    const truncatedTitle = item.title.substring(0, 80);

    // Clean description: strip HTML tags, limit to 500 chars
    const cleanDescription = (item.description || '')
      .replace(/<[^>]*>/g, '') // Remove HTML tags
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .trim()
      .substring(0, 500);

    // Determine price: the item's own price wins; aiSuggestedPrice and estimatedValue are fallbacks only
    // (same precedence as the live push paths, see the 2026-04-14 fix in pushSaleToEbay).
    let price = 0.99;
    if (item.price && Number(item.price) > 0) {
      price = Number(item.price);
    } else if (item.aiSuggestedPrice) {
      price = Number(item.aiSuggestedPrice);
    } else if (item.estimatedValue) {
      price = Number(item.estimatedValue);
    }

    // Get condition ID mapping
    const conditionId = mapConditionGradeToEbayId(item.condition, item.conditionGrade);

    // Use stored ebayCategoryId if available; otherwise use '99' (fallback)
    const ebayCategoryId = item.ebayCategoryId || '99';

    // Build data row in correct column order
    const row = [
      escapeCsvValue('Draft'), // Action
      escapeCsvValue(item.id.substring(0, 12)), // Custom label (SKU) — use truncated ID
      escapeCsvValue(ebayCategoryId), // Category ID (stored or fallback)
      escapeCsvValue(truncatedTitle), // Title
      escapeCsvValue(''), // UPC
      escapeCsvValue(price.toFixed(2)), // Price
      escapeCsvValue('1'), // Quantity
      escapeCsvValue(photoUrl), // Item photo URL
      escapeCsvValue(conditionId), // Condition ID
      escapeCsvValue(cleanDescription), // Description
      escapeCsvValue('FixedPrice'), // Format
    ];

    rows.push(row.join(','));
  });

  return rows.join('\n');
}

/**
 * GET /api/organizer/sales/:saleId/ebay-export
 * Generate and download eBay CSV for a sale
 */
export const exportSaleToEbay = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    const { photoMode, itemIds } = req.query as { photoMode?: string; itemIds?: string };
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Parse selected item IDs if provided
    const selectedIds = itemIds ? itemIds.split(',').filter(Boolean) : null;

    // Fetch sale with organizer and items
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: {
        id: true,
        title: true,
        organizerId: true,
        items: {
          where: {
            status: 'AVAILABLE',
            ...(selectedIds && selectedIds.length > 0 ? { id: { in: selectedIds } } : {}),
          },
          select: {
            id: true,
            title: true,
            description: true,
            price: true,
            category: true,
            condition: true,
            conditionGrade: true,
            ebayCategoryId: true,
            photoUrls: true,
            estimatedValue: true,
            aiSuggestedPrice: true,
          },
        },
      },
    });

    if (!sale) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    // Verify organizer owns this sale
    // userId is User.id, but sale.organizerId is Organizer.id, so we need to look up the organizer first
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      select: { id: true, subscriptionTier: true },
    });
    if (!organizer || sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Not authorized to export this sale' });
    }

    // Check tier for clean photo export (TEAMS only)
    if (photoMode === 'clean') {
      if (organizer.subscriptionTier !== 'TEAMS') {
        return res.status(403).json({
          message: 'Clean photo export requires TEAMS tier',
        });
      }
    }

    if (sale.items.length === 0) {
      return res.status(400).json({
        message: 'No available items to export',
      });
    }

    // Generate CSV (includeWatermark = true when photoMode is not 'clean')
    const includeWatermark = photoMode !== 'clean';
    const csv = generateEbayCsv(sale.items, sale.title, includeWatermark, organizer);

    // Set response headers for file download
    const timestamp = new Date().toISOString().split('T')[0];
    const safeTitle = sale.title.replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').trim() || 'sale';
    const filename = `ebay-export-${safeTitle}-${timestamp}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (error) {
    console.error('[eBay] Export error:', error);
    res.status(500).json({ message: 'Failed to generate CSV export' });
  }
};

/**
 * Feature #244 Phase 2: eBay OAuth + Inventory API
 */

/**
 * Call eBay Taxonomy API getCategorySuggestions to resolve a real LEAF
 * categoryId for an item based on its title. eBay's suggestions are always
 * leaves (which is what Inventory API requires) so this eliminates the
 * 25021 "condition is invalid for primary category" errors caused by the
 * hardcoded name→ID map resolving to branch categories.
 *
 * IMPORTANT: Taxonomy API requires an APPLICATION access token (client
 * credentials), NOT the organizer's user token. User tokens do not carry
 * commerce.taxonomy scope and return 403 errorId 1100 ACCESS/REQUEST.
 *
 * Returns null on any failure so caller can fall back to the static map.
 * US marketplace tree id is '0'.
 */
/**
 * Fetch eBay category suggestions for a title, sorted deepest-level first.
 * Returns up to 5 candidates. Deeper = more likely to be a leaf category.
 */
interface EbayCategoryCandidate {
  categoryId: string;
  categoryName: string;
  level: number;
  /** Original eBay relevance order (0 = top-ranked). Preserve this — do NOT depth-sort. */
  index: number;
  /** Ancestor path top→leaf, e.g. [{Pet Supplies}, {Fish & Aquariums}, {Pumps}]. */
  ancestors: Array<{ categoryId: string; categoryName: string }>;
}

async function getEbayCategoryCandidates(
  title: string
): Promise<EbayCategoryCandidate[]> {
  try {
    const appToken = await getEbayAccessToken();
    if (!appToken) {
      console.warn('[eBay Taxonomy] App token unavailable — check EBAY_CLIENT_ID/SECRET');
      return [];
    }
    const treeId = '0'; // EBAY_US
    const q = encodeURIComponent(title.slice(0, 100));
    const path = encodeURIComponent(`/commerce/taxonomy/v1/category_tree/${treeId}/get_category_suggestions?q=${q}`);
    const res = await fetch(ebayProxyUrl(path), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${appToken}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US',
        ...ebayProxyHeaders(),
      },
    });
    if (!res.ok) {
      const body = await res.text();
      console.error(`[eBay Taxonomy] getCategorySuggestions ${res.status}: ${body.slice(0, 200)}`);
      return [];
    }
    const data = (await res.json()) as {
      categorySuggestions?: Array<{
        category: { categoryId: string; categoryName: string };
        categoryTreeNodeLevel?: number;
        categoryTreeNodeAncestors?: Array<{ categoryId: string; categoryName: string }>;
      }>;
    };
    const suggestions = data.categorySuggestions ?? [];
    // PRESERVE eBay's relevance order. eBay returns candidates ranked by relevance;
    // re-sorting deepest-first (the prior behavior) promoted wrong-domain deep leaves
    // (the Danner aquarium pump landed under Fishing › Bait Buckets — 2026-06-14).
    // `index` captures the original rank so the domain-aware selector can use it as
    // the within-domain tiebreaker.
    return suggestions.slice(0, 5).map((s, index) => ({
      categoryId: s.category.categoryId,
      categoryName: s.category.categoryName,
      level: s.categoryTreeNodeLevel ?? 0,
      index,
      // eBay returns ancestors leaf→root in get_category_suggestions; normalize to a
      // plain id+name list (order not relied on — we match on membership).
      ancestors: (s.categoryTreeNodeAncestors ?? []).map((a) => ({
        categoryId: a.categoryId,
        categoryName: a.categoryName,
      })),
    }));
  } catch (err) {
    console.error('[eBay Taxonomy] Error:', err);
    return [];
  }
}

/**
 * Map a free-text AI domain hint (item.category / summary.suggestedCategory) and/or
 * title to the eBay top-level (L1) ancestor name(s) we expect the correct category to
 * live under. The keyword map and the canonical L1 name set now live in the shared
 * config module (ebayCategories.ts) so this resolver and the AI prompt that produces
 * `item.category` cannot drift. Empty array = no domain constraint.
 */
function ebayTopLevelForDomain(domainHint: string | null | undefined): string[] {
  return domainToL1(domainHint);
}

const isCatchAllCategory = (name: string): boolean =>
  /\b(other|misc|miscellaneous|everything\s+else)\b/i.test(name);

/**
 * Domain-aware eBay category resolver (ADR 2026-06-14).
 *
 * Selection order:
 *   1. If a domainHint maps to expected eBay top-level(s), prefer candidates whose
 *      ancestor path contains a matching top-level — taking the best eBay relevance
 *      rank (lowest index) among those, skipping catch-all buckets.
 *   2. Else any non-catch-all candidate in eBay relevance order.
 *   3. Else candidates[0].
 *
 * The depth re-sort is gone: relevance order is the tiebreaker WITHIN the right
 * domain. The domain hint is what prevents cross-domain misfiles (aquarium pump →
 * Pet Supplies, not Fishing › Bait Buckets).
 *
 * @param domainHint Free-text AI category (item.category / summary.suggestedCategory).
 * @returns { categoryId, categoryName } or null if eBay returned nothing.
 */
export async function suggestEbayCategoryForTitle(
  title: string,
  domainHint?: string | null
): Promise<{ categoryId: string; categoryName: string } | null> {
  const candidates = await getEbayCategoryCandidates(title);
  if (candidates.length === 0) {
    console.warn(`[eBay Taxonomy] No suggestions for "${title.slice(0, 60)}"`);
    return null;
  }

  // In eBay relevance order (candidates already preserve it; sort defensively by index).
  const byRelevance = [...candidates].sort((a, b) => a.index - b.index);

  // Domain match: ancestor path (or the candidate's own name) contains an expected L1.
  // Detect the domain from the AI category hint AND the title — the AI's free-text
  // category is unreliable (e.g. an aquarium air pump was labeled "Electronics"), but
  // the title ("...Aquarium Aerator...") carries the real signal. Combining both makes
  // the resolver robust to a wrong AI category. (S975)
  const expectedL1 = ebayTopLevelForDomain([domainHint, title].filter(Boolean).join(' '));
  const matchesDomain = (c: EbayCategoryCandidate): boolean => {
    if (expectedL1.length === 0) return false;
    const names = [c.categoryName, ...c.ancestors.map((a) => a.categoryName)].map((n) => n.toLowerCase());
    return expectedL1.some((l1) => names.some((n) => n.includes(l1.toLowerCase())));
  };

  // 1. matching-domain, non-catch-all, best relevance
  const domainPick = byRelevance.find((c) => matchesDomain(c) && !isCatchAllCategory(c.categoryName));
  // 2. any non-catch-all, best relevance
  const nonCatchAll = byRelevance.find((c) => !isCatchAllCategory(c.categoryName));
  // 3. candidates[0] (eBay top-ranked, even if catch-all)
  const best = domainPick ?? nonCatchAll ?? byRelevance[0];

  if (!domainPick && expectedL1.length > 0) {
    console.warn(
      `[eBay Taxonomy] "${title.slice(0, 40)}" hint="${domainHint}" (expect L1 ${expectedL1.join('/')}) → no ancestor match; falling back to ${best.categoryId} (${best.categoryName})`
    );
  }
  if (best === byRelevance[0] && isCatchAllCategory(best.categoryName)) {
    console.warn(
      `[eBay Taxonomy] "${title.slice(0, 40)}" → only catch-all categories returned; using ${best.categoryId} (${best.categoryName})`
    );
  }
  console.log(
    `[eBay Taxonomy] "${title.slice(0, 40)}" hint="${domainHint ?? ''}" → ${best.categoryId} (${best.categoryName}) level=${best.level} index=${best.index}${domainPick ? ' [domain-matched]' : ''}`
  );
  return { categoryId: best.categoryId, categoryName: best.categoryName };
}

/**
 * Fetch organizer's real business policies from eBay and store them
 * Called after OAuth connect completes. Fire-and-forget on error.
 * marketplace_id=EBAY_US is required by the Account API.
 */
export async function fetchAndStoreEbayPolicies(organizerId: string, accessToken: string): Promise<void> {
  try {
    // Fetch payment policies
    const paymentRes = await fetch(ebayProxyUrl('/sell/account/v1/payment_policy?marketplace_id=EBAY_US'), {
      method: 'GET',
      headers: {
        ...ebayUserHeaders(accessToken),
        ...ebayProxyHeaders(),
      },
    });

    // Fetch fulfillment policies
    const fulfillmentRes = await fetch(ebayProxyUrl('/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US'), {
      method: 'GET',
      headers: {
        ...ebayUserHeaders(accessToken),
        ...ebayProxyHeaders(),
      },
    });

    // Fetch return policies
    const returnRes = await fetch(ebayProxyUrl('/sell/account/v1/return_policy?marketplace_id=EBAY_US'), {
      method: 'GET',
      headers: {
        ...ebayUserHeaders(accessToken),
        ...ebayProxyHeaders(),
      },
    });

    let paymentPolicyId: string | null = null;
    let fulfillmentPolicyId: string | null = null;
    let returnPolicyId: string | null = null;

    // Extract payment policy ID — prefer EBAY_US with default flag, fall back to filtered list, then unfiltered
    if (paymentRes.ok) {
      const paymentData = (await paymentRes.json()) as any;
      const allPolicies = paymentData.paymentPolicies || [];
      const ebayUsPolicies = allPolicies.filter((p: any) => p.marketplaceId === 'EBAY_US');
      const defaultPolicy = ebayUsPolicies.find((p: any) => p.categoryTypes?.some((ct: any) => ct.default === true));
      const fallbackEbayUs = ebayUsPolicies[0];
      const fallbackAny = allPolicies[0];
      const chosen = defaultPolicy || fallbackEbayUs || fallbackAny;
      if (chosen) {
        paymentPolicyId = chosen.paymentPolicyId;
      }
    } else {
      console.warn(`[eBay] Failed to fetch payment policies: ${paymentRes.status}`);
    }

    // Extract fulfillment policy ID — prefer EBAY_US with default flag, fall back to filtered list, then unfiltered
    if (fulfillmentRes.ok) {
      const fulfillmentData = (await fulfillmentRes.json()) as any;
      const allPolicies = fulfillmentData.fulfillmentPolicies || [];
      const ebayUsPolicies = allPolicies.filter((p: any) => p.marketplaceId === 'EBAY_US');
      const defaultPolicy = ebayUsPolicies.find((p: any) => p.categoryTypes?.some((ct: any) => ct.default === true));
      const fallbackEbayUs = ebayUsPolicies[0];
      const fallbackAny = allPolicies[0];
      const chosen = defaultPolicy || fallbackEbayUs || fallbackAny;
      if (chosen) {
        fulfillmentPolicyId = chosen.fulfillmentPolicyId;
      }
    } else {
      console.warn(`[eBay] Failed to fetch fulfillment policies: ${fulfillmentRes.status}`);
    }

    // Extract return policy ID — prefer EBAY_US with default flag, fall back to filtered list, then unfiltered
    if (returnRes.ok) {
      const returnData = (await returnRes.json()) as any;
      const allPolicies = returnData.returnPolicies || [];
      const ebayUsPolicies = allPolicies.filter((p: any) => p.marketplaceId === 'EBAY_US');
      const defaultPolicy = ebayUsPolicies.find((p: any) => p.categoryTypes?.some((ct: any) => ct.default === true));
      const fallbackEbayUs = ebayUsPolicies[0];
      const fallbackAny = allPolicies[0];
      const chosen = defaultPolicy || fallbackEbayUs || fallbackAny;
      if (chosen) {
        returnPolicyId = chosen.returnPolicyId;
      }
    } else {
      console.warn(`[eBay] Failed to fetch return policies: ${returnRes.status}`);
    }

    // Update EbayConnection with policy IDs (at least one may be null)
    if (paymentPolicyId || fulfillmentPolicyId || returnPolicyId) {
      await prisma.ebayConnection.update({
        where: { organizerId },
        data: {
          paymentPolicyId,
          fulfillmentPolicyId,
          returnPolicyId,
          policiesFetchedAt: new Date(),
        },
      });
      console.log(
        `[eBay] Stored policies for organizer ${organizerId}: payment=${paymentPolicyId}, fulfillment=${fulfillmentPolicyId}, return=${returnPolicyId}`
      );
    } else {
      console.warn(`[eBay] No policies could be fetched for organizer ${organizerId}`);
    }
  } catch (error) {
    console.error('[eBay] Error fetching and storing policies:', error);
    // Don't throw — policy fetch failure should not break OAuth callback
  }
}

/**
 * Fetch ALL eBay policies (fulfillment, return, payment) for the organizer.
 * Returns structured arrays of policies for UI consumption + setup.
 */
export async function fetchAllEbayPolicies(organizerId: string, accessToken: string): Promise<{
  fulfillmentPolicies: Array<{ fulfillmentPolicyId: string; name: string; description?: string }>;
  returnPolicies: Array<{ returnPolicyId: string; name: string; description?: string }>;
  paymentPolicies: Array<{ paymentPolicyId: string; name: string; description?: string }>;
}> {
  const headers = ebayUserHeaders(accessToken);

  async function fetchAll(endpoint: string, resultKey: string): Promise<any[]> {
    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(
          ebayProxyUrl(`/sell/account/v1/${endpoint}?marketplace_id=EBAY_US&limit=100`),
          {
            headers: {
              ...headers,
              ...ebayProxyHeaders(),
            },
          }
        );
        if (!res.ok) {
          const isRetryableStatus = res.status >= 500 && res.status <= 599;
          if (isRetryableStatus && attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            continue;
          }
          console.error(
            `[eBay] ${endpoint} fetch failed: ${res.status}${isRetryableStatus ? ' (after retry)' : ''}`
          );
          return [];
        }
        trackEbayCall();
        const data = await res.json();
        return data[resultKey] || [];
      } catch (err) {
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          continue;
        }
        console.error(`[eBay] ${endpoint} error (after retry):`, err);
        return [];
      }
    }
    return [];
  }

  const [fulfillmentPolicies, returnPolicies, paymentPolicies] = await Promise.all([
    fetchAll('fulfillment_policy', 'fulfillmentPolicies'),
    fetchAll('return_policy', 'returnPolicies'),
    fetchAll('payment_policy', 'paymentPolicies'),
  ]);

  return { fulfillmentPolicies, returnPolicies, paymentPolicies };
}

/**
 * Fetch eBay merchant locations for the organizer.
 * Used to populate location selector and merchantLocationSource options.
 */
export async function fetchEbayMerchantLocations(organizerId: string, accessToken: string): Promise<Array<{
  merchantLocationKey: string;
  name: string;
  locationTypes?: string[];
  address?: any;
}>> {
  const headers = ebayUserHeaders(accessToken);
  try {
    const res = await fetch(ebayProxyUrl('/sell/inventory/v1/location?limit=100'), {
      headers: {
        ...headers,
        ...ebayProxyHeaders(),
      },
    });
    if (!res.ok) {
      console.error(`[eBay] fetch locations failed: ${res.status}`);
      return [];
    }
    trackEbayCall();
    const data = await res.json();
    return (data.locations || []).map((loc: any) => ({
      merchantLocationKey: loc.merchantLocationKey,
      name: loc.name || loc.merchantLocationKey,
      locationTypes: loc.locationTypes,
      address: loc.location?.address,
    }));
  } catch (err) {
    console.error('[eBay] fetchEbayMerchantLocations error:', err);
    return [];
  }
}

/**
 * Handler: GET /api/ebay/setup-data
 * Returns current policies, locations, and existing policy mapping for UI configuration.
 * Used to populate the eBay Policy Routing Settings page.
 */
export async function getEbaySetupData(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const organizer = await prisma.organizer.findFirst({
      where: { userId: req.user!.id },
      include: { ebayConnection: true, ebayPolicyMapping: true },
    });
    if (!organizer) return res.status(404).json({ error: 'Organizer not found' });
    if (!organizer.ebayConnection) return res.status(400).json({ error: 'eBay not connected' });

    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) return res.status(500).json({ error: 'Failed to refresh eBay token' });

    const [allPolicies, locations] = await Promise.all([
      fetchAllEbayPolicies(organizer.id, accessToken),
      fetchEbayMerchantLocations(organizer.id, accessToken),
    ]);

    const suggestedWeightTiers = parseWeightTiers(
      allPolicies.fulfillmentPolicies as EbayFulfillmentPolicySummary[]
    );

    const classifiedFulfillment = allPolicies.fulfillmentPolicies.map((p) => ({
      ...p,
      classification: classifyPolicy(p.name),
    }));

    return res.json({
      fulfillmentPolicies: classifiedFulfillment,
      returnPolicies: allPolicies.returnPolicies,
      paymentPolicies: allPolicies.paymentPolicies,
      merchantLocations: locations,
      currentMapping: organizer.ebayPolicyMapping,
      suggestedWeightTiers,
      handlingTimeDays: organizer.ebayConnection.handlingTimeDays ?? 3,
    });
  } catch (err: any) {
    console.error('[eBay] getEbaySetupData error:', err);
    return res.status(500).json({ error: err.message || 'Failed to load setup data' });
  }
}

/**
 * Handler: GET /api/ebay/organizer/unknown-classification-count
 * Returns a simple count of the authenticated organizer's own items currently
 * classified ebayShippingClassification === 'UNKNOWN' (auto-classification failed --
 * not a physical property like HEAVY_OVERSIZED/FRAGILE). Used by the eBay settings
 * page (ebay.tsx) to show the organizer the real blast radius of their "For items
 * we couldn't automatically categorize" routing choice (UX audit finding 3,
 * claude_docs/ux-spotchecks/ebay-shipping-settings-simplification-2026-08-06.md).
 * Read-only, standard organizer-ownership scoping via `sale: { organizerId }` --
 * same pattern as getUnconfirmedWeightListings above. No cross-tenant read possible.
 */
export async function getUnknownShippingClassificationCount(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Authentication required' });

    const organizer = await prisma.organizer.findUnique({ where: { userId } });
    if (!organizer) return res.status(404).json({ message: 'Organizer profile not found' });

    const count = await prisma.item.count({
      where: {
        sale: { organizerId: organizer.id },
        ebayShippingClassification: 'UNKNOWN',
        listingType: { not: 'CONSIGNOR_TAG' }, // price-tag sales are not shippable inventory
      },
    });

    return res.json({ count });
  } catch (err: any) {
    console.error('[eBay] getUnknownShippingClassificationCount error:', err);
    return res.status(500).json({ message: err.message || 'Failed to count items' });
  }
}

/**
 * Handler: GET /api/ebay/organizer/check-policies
 * "Check my policies" (UX audit finding 5) -- read-only liveness check for every
 * eBay fulfillment policyId this organizer has stored anywhere on the settings
 * page. Reuses fetchAllEbayPolicies() (already called by getEbaySetupData above,
 * same /sell/account/v1/fulfillment_policy endpoint the push cascade's
 * fetchFulfillmentPolicies()/getFulfillmentPoliciesOnce() closures call -- see
 * resolvePoliciesForItem's smartPickContext) rather than adding a new eBay
 * integration. This is a call against the organizer's OWN already-connected eBay
 * OAuth token, not a metered/billed third-party API -- no SPEND-gate implications.
 * No writes. Standard organizer-ownership scoping (organizer.findFirst by
 * req.user.id) -- no cross-tenant read possible.
 */
export async function checkEbayPolicyLiveness(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Authentication required' });

    const organizer = await prisma.organizer.findFirst({
      where: { userId },
      include: { ebayConnection: true, ebayPolicyMapping: true },
    });
    if (!organizer) return res.status(404).json({ message: 'Organizer profile not found' });
    if (!organizer.ebayConnection) return res.status(400).json({ message: 'eBay account not connected' });

    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) return res.status(500).json({ message: 'Failed to refresh eBay access token' });

    const { fulfillmentPolicies } = await fetchAllEbayPolicies(organizer.id, accessToken);
    const livePolicyIds = new Set(fulfillmentPolicies.map((p: any) => p.fulfillmentPolicyId));

    // Collect every stored policyId + a plain-language label for it, from every
    // place a policy can be pinned on this settings page (UX spec Dev Handoff 2b list).
    const stored: Array<{ policyId: string; label: string }> = [];
    const mapping = organizer.ebayPolicyMapping;
    if (mapping) {
      // (2026-08-16) weightTierMappings / cubicTierMappings are NOT scanned here any
      // more. ADR-102 retired ladder matching from routing and this session removed the
      // last non-routing consumer (the Google Merchant feed), so those policy ids can no
      // longer affect a single listing or feed row. Reporting them as "stale policies"
      // sent organizers chasing repairs that changed nothing. The rows themselves are
      // untouched in the database.
      const categoryOverrides = (mapping.categoryOverrides as any[]) || [];
      for (const c of categoryOverrides) {
        if (c?.policyId) stored.push({ policyId: c.policyId, label: c.policyName || `Category override (${c.categoryName || c.categoryId})` });
      }
      if (mapping.heavyOversizedPolicyId) stored.push({ policyId: mapping.heavyOversizedPolicyId, label: 'Heavy/oversized items rule' });
      if (mapping.fragilePolicyId) stored.push({ policyId: mapping.fragilePolicyId, label: 'Fragile items rule' });
      if (mapping.unknownPolicyId) stored.push({ policyId: mapping.unknownPolicyId, label: "Items we couldn't categorize rule" });
      if (mapping.defaultFulfillmentPolicyId) stored.push({ policyId: mapping.defaultFulfillmentPolicyId, label: 'Default Fulfillment Policy' });
    }
    if (organizer.ebayDefaultShippingPolicyId) {
      stored.push({ policyId: organizer.ebayDefaultShippingPolicyId, label: 'Push Defaults -- default shipping policy' });
    }

    // De-dupe by policyId (the same policy can legitimately be reused across
    // several rules) before checking liveness.
    const seen = new Set<string>();
    const staleMap = new Map<string, string>();
    for (const s of stored) {
      if (seen.has(s.policyId)) continue;
      seen.add(s.policyId);
      if (!livePolicyIds.has(s.policyId)) {
        staleMap.set(s.policyId, s.label);
      }
    }
    const stalePolicies = Array.from(staleMap.entries()).map(([policyId, label]) => ({ policyId, label }));

    return res.json({
      checkedCount: seen.size,
      staleCount: stalePolicies.length,
      stalePolicies,
    });
  } catch (err: any) {
    console.error('[eBay] checkEbayPolicyLiveness error:', err);
    return res.status(500).json({ message: err.message || 'Failed to check policies' });
  }
}

/**
 * (2026-08-16) Allowed values for EbayPolicyMapping.fallbackStrategy — the organizer's
 * explicit choice for what resolvePoliciesForItem does when no routing rule matched.
 * Kept as a plain const (not a Prisma enum) to match shippingMode's existing pattern in
 * this model and to avoid an enum migration for a settings-page dropdown.
 */
export const FALLBACK_STRATEGIES = ['CALCULATED', 'FLAT_RATE', 'POLICY', 'LOCAL_PICKUP', 'BLOCK'] as const;
export type FallbackStrategy = (typeof FALLBACK_STRATEGIES)[number];

/**
 * Handler: POST /api/ebay/policy-mapping
 * Saves organizer's policy routing configuration (weight tiers, category overrides, defaults, etc).
 */
export async function saveEbayPolicyMapping(req: AuthRequest, res: Response): Promise<Response> {
  try {
    const organizer = await prisma.organizer.findFirst({
      where: { userId: req.user!.id },
    });
    if (!organizer) return res.status(404).json({ error: 'Organizer not found' });

    const body = req.body || {};
    const data = {
      defaultFulfillmentPolicyId: body.defaultFulfillmentPolicyId ?? null,
      defaultReturnPolicyId: body.defaultReturnPolicyId ?? null,
      defaultPaymentPolicyId: body.defaultPaymentPolicyId ?? null,
      defaultDescriptionHtml: body.defaultDescriptionHtml ?? null,
      weightTierMappings: body.weightTierMappings ?? [],
      // (S1197) cubicTierMappings was read by the routing cascade (ADR-099) but never
      // accepted here -- the Settings UI could show cubic tiers but any edit made
      // through it would silently vanish on save. Same shape/pattern as weightTierMappings.
      cubicTierMappings: body.cubicTierMappings ?? [],
      categoryOverrides: body.categoryOverrides ?? [],
      heavyOversizedPolicyId: body.heavyOversizedPolicyId ?? null,
      fragilePolicyId: body.fragilePolicyId ?? null,
      unknownPolicyId: body.unknownPolicyId ?? null,
      pushAsDraft: body.pushAsDraft ?? false,
      merchantLocationSource: body.merchantLocationSource || 'SALE_ADDRESS',
      shippingMode: body.shippingMode === 'FLAT_TIERS' ? 'FLAT_TIERS' : 'CALCULATED',
      freeShippingOptIn: body.freeShippingOptIn === true,
      // (2026-08-16) Organizer-chosen routing fallback. Whitelisted, never free text --
      // an unrecognised value would land in the cascade's last resort and silently
      // soft-block every unmatched item. Unknown/absent => CALCULATED (the recommended
      // default), which is also the column default.
      fallbackStrategy: FALLBACK_STRATEGIES.includes(String(body.fallbackStrategy || '').toUpperCase() as FallbackStrategy)
        ? (String(body.fallbackStrategy).toUpperCase() as FallbackStrategy)
        : 'CALCULATED',
    };

    // POLICY fallback is meaningless without a policy to fall back TO -- reject rather
    // than save a configuration that can only ever soft-block.
    if (data.fallbackStrategy === 'POLICY' && !data.defaultFulfillmentPolicyId) {
      return res.status(400).json({
        error: 'Pick the shipping policy you want used as your fallback, or choose a different fallback option.',
      });
    }

    const mapping = await prisma.ebayPolicyMapping.upsert({
      where: { organizerId: organizer.id },
      create: { organizerId: organizer.id, ...data },
      update: data,
    });

    // Persist handling time on the connection (feeds the calculated fulfillment policy).
    if (typeof body.handlingTimeDays === 'number' && body.handlingTimeDays >= 0) {
      await prisma.ebayConnection.updateMany({
        where: { organizerId: organizer.id },
        data: { handlingTimeDays: Math.min(30, Math.round(body.handlingTimeDays)) },
      });
    }

    // When CALCULATED mode is selected, provision the calculated fulfillment policy
    // so it's ready at push time. Best-effort: failure is non-fatal (push will retry).
    if (data.shippingMode === 'CALCULATED') {
      ensureCalculatedFulfillmentPolicy(organizer.id).catch((err) =>
        console.warn('[eBay] calculated policy provisioning on save failed', err)
      );
    }

    return res.json({ success: true, mapping });
  } catch (err: any) {
    console.error('[eBay] saveEbayPolicyMapping error:', err);
    return res.status(500).json({ error: err.message || 'Failed to save mapping' });
  }
}

// (2026-08-16, Patrick-authorised removal) previewWeightTierGapFill /
// fillWeightTierGaps and their resolveOrganizerFromZip helper lived here. They
// provisioned real, permanent eBay fulfillment policies into the weight-tier ladder
// that ADR-102 (roadmap #622) retired from routing, so nothing prices from what they
// created. Their routes (/weight-tier-gaps/preview, /weight-tier-gaps/fill) and the
// settings-page panel that called them were removed in the same pass. The shipping-preset
// routes are the supported way for an organizer to create a policy they actually use.

/**
 * Create per-organizer eBay ORDER_CONFIRMATION subscription
 * Uses the organizer's user token (from OAuth) to subscribe to order notifications
 * Stores the subscriptionId on the Organizer record for later deletion
 */
async function createEbayOrderSubscription(organizerId: string, userAccessToken: string): Promise<void> {
  const endpointUrl = process.env.EBAY_NOTIFICATION_ENDPOINT_URL;
  const EBAY_NOTIFY_BASE = 'https://api.ebay.com/commerce/notification/v1';

  try {
    // Destinations are app-scoped — must look them up with the app token, not the user token
    const appToken = await getEbayAccessToken();
    if (!appToken) {
      console.warn(`[eBay Notify] Could not get app token for destination lookup (organizer ${organizerId})`);
      return;
    }
    const destListResp = await fetch(`${EBAY_NOTIFY_BASE}/destination`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/json' },
    });
    if (!destListResp.ok) {
      console.warn(`[eBay Notify] Could not list destinations for organizer ${organizerId}`);
      return;
    }
    const destData = await destListResp.json();
    const destination = (destData.destinations || []).find((d: any) => d.deliveryConfig?.endpoint === endpointUrl);
    if (!destination) {
      console.warn(`[eBay Notify] No matching destination found for endpoint ${endpointUrl}`);
      return;
    }

    // Create subscription using the organizer's user token (ORDER_CONFIRMATION is user-scoped)
    const subResp = await fetch(`${EBAY_NOTIFY_BASE}/subscription`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userAccessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId: 'ORDER_CONFIRMATION',
        status: 'ENABLED',
        destinationId: destination.destinationId,
        payload: { deliveryProtocol: 'HTTPS', format: 'JSON', schemaVersion: '1.0' },
      }),
    });

    if (subResp.ok || subResp.status === 204) {
      const subText = await subResp.text();
      const subData = subText ? JSON.parse(subText) : {};
      const subscriptionId = subData.subscriptionId;
      if (subscriptionId) {
        await prisma.organizer.update({ where: { id: organizerId }, data: { ebaySubscriptionId: subscriptionId } });
        console.log(`[eBay Notify] ORDER_CONFIRMATION subscription created for organizer ${organizerId} (id: ${subscriptionId})`);
      } else {
        console.log(`[eBay Notify] Subscription created for organizer ${organizerId} (no subscriptionId in response)`);
      }
    } else {
      const err = await subResp.text();
      console.warn(`[eBay Notify] Failed to create subscription for organizer ${organizerId}: HTTP ${subResp.status} — ${err.slice(0, 300)}`);
    }
  } catch (err: any) {
    console.warn(`[eBay Notify] Exception creating subscription for organizer ${organizerId}:`, err.message);
  }
}

/** Short-lived cookie that ties an eBay connection to the browser that started it. Holds the state's nonce. */
export const EBAY_CONNECT_COOKIE = 'ebay_connect';
const EBAY_CONNECT_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * GET /api/ebay/connect
 * Redirect organizer to eBay OAuth authorization URL
 */
export const connectEbayAccount = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Get organizer
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    // Generate state parameter encoding organizerId + nonce.
    // This allows the callback (public endpoint) to identify the organizer.
    // SECURITY: the state is HMAC-signed with JWT_SECRET so it cannot be forged.
    // The callback is a public route hit by eBay's browser redirect (no session
    // cookie), so an unsigned state would let an attacker bind an arbitrary eBay
    // account to any victim organizerId (account-linking IDOR/CSRF). Signing the
    // exact payload bytes and verifying constant-time on the callback closes this.
    // Encoding: `base64url(payloadStr).<sig>` — two dot-separated URL-safe parts,
    // where sig = base64url(HMAC-SHA256(JWT_SECRET, payloadStr)).
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      console.error('[eBay] JWT_SECRET missing — cannot sign OAuth state');
      return res.status(500).json({ message: 'Server misconfigured (missing JWT_SECRET)' });
    }
    const nonce = crypto.randomBytes(16).toString('hex');
    const statePayload = {
      organizerId: organizer.id,
      nonce,
      iat: Date.now(),
    };
    const payloadStr = JSON.stringify(statePayload);
    const stateSig = crypto.createHmac('sha256', jwtSecret).update(payloadStr).digest('base64url');
    const stateToken = `${Buffer.from(payloadStr).toString('base64url')}.${stateSig}`;

    const clientId = process.env.EBAY_CLIENT_ID;
    const redirectUri = process.env.EBAY_OAUTH_REDIRECT_URI;

    if (!clientId || !redirectUri) {
      return res.status(500).json({
        message: 'eBay OAuth not configured (missing EBAY_CLIENT_ID or EBAY_OAUTH_REDIRECT_URI)',
      });
    }

    const authUrl = new URL('https://auth.ebay.com/oauth2/authorize');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', [
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
      'https://api.ebay.com/oauth/api_scope/sell.account',
      'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
      'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
      'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription',
      'openid',
    ].join(' '));
    authUrl.searchParams.set('state', stateToken);
    authUrl.searchParams.set('prompt', 'login');

    res.cookie(EBAY_CONNECT_COOKIE, nonce, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: EBAY_CONNECT_MAX_AGE_MS,
    });
    res.json({ redirectUrl: authUrl.toString() });
  } catch (error) {
    console.error('[eBay] Connect error:', error);
    res.status(500).json({ message: 'Failed to initiate eBay OAuth' });
  }
};

/**
 * GET /api/ebay/callback
 * Exchange authorization code for tokens; store in EbayConnection
 * PUBLIC endpoint — eBay redirects here without FindA.Sale JWT
 * Organizer ID is encoded in the state parameter
 */
export const ebayOAuthCallback = async (req: Request, res: Response) => {
  try {
    const { code, state } = req.query as { code?: string; state?: string };

    if (!code) {
      return res.status(400).json({ message: 'Authorization code missing' });
    }

    if (!state) {
      return res.status(400).json({ message: 'State parameter missing' });
    }

    // SECURITY: verify the HMAC signature BEFORE trusting any field in the state.
    // Encoding (set in connectEbayAccount): `base64url(payloadStr).<sig>` where
    // sig = base64url(HMAC-SHA256(JWT_SECRET, payloadStr)). Without this check the
    // public callback would accept a forged state binding eBay tokens to any
    // organizerId (account-linking IDOR/CSRF).
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      console.error('[eBay] JWT_SECRET missing — cannot verify OAuth state');
      return res.status(500).json({ message: 'Server misconfigured (missing JWT_SECRET)' });
    }
    const dotIdx = state.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === state.length - 1) {
      return res.status(400).json({ message: 'Invalid state parameter' });
    }
    const encodedPayload = state.slice(0, dotIdx);
    const providedSig = state.slice(dotIdx + 1);

    // Decode state to get organizerId
    let statePayload: { organizerId: string; nonce: string; iat: number };
    let payloadStr: string;
    try {
      payloadStr = Buffer.from(encodedPayload, 'base64url').toString('utf-8');
      statePayload = JSON.parse(payloadStr);
    } catch (e) {
      console.error('[eBay] Failed to decode state parameter:', e);
      return res.status(400).json({ message: 'Invalid state parameter' });
    }

    // Recompute the HMAC over the exact payload bytes and compare constant-time.
    const expectedSig = crypto.createHmac('sha256', jwtSecret).update(payloadStr).digest('base64url');
    const providedSigBuf = Buffer.from(providedSig);
    const expectedSigBuf = Buffer.from(expectedSig);
    if (
      providedSigBuf.length !== expectedSigBuf.length ||
      !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)
    ) {
      console.warn('[eBay] OAuth state signature mismatch — possible forgery attempt');
      return res.status(400).json({ message: 'Invalid state signature' });
    }

    // Validate state freshness (max 10 minutes old)
    const stateAge = Date.now() - statePayload.iat;
    if (stateAge > EBAY_CONNECT_MAX_AGE_MS) {
      return res.status(400).json({ message: 'State parameter expired' });
    }

    // The browser that comes back must be the one that started the connection. The cookie lives on the site's own
    // address, so when eBay returns to the API's address instead, hand over to the site once before deciding.
    const siteUrl = process.env.FRONTEND_URL ?? 'https://finda.sale';
    const cookieNonce = req.cookies?.[EBAY_CONNECT_COOKIE];
    if (!statePayload.nonce || cookieNonce !== statePayload.nonce) {
      if (!cookieNonce && req.query.handoff !== '1') {
        const handoff = new URLSearchParams({ code, state, handoff: '1' });
        return res.redirect(`${siteUrl}/api/ebay/callback?${handoff.toString()}`);
      }
      return res.status(400).json({
        message: 'This eBay connection was not started in this browser. Go to Settings and connect eBay again.',
      });
    }
    res.clearCookie(EBAY_CONNECT_COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });

    // Get organizer by ID from state
    const organizer = await prisma.organizer.findUnique({
      where: { id: statePayload.organizerId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const clientId = process.env.EBAY_CLIENT_ID;
    const clientSecret = process.env.EBAY_CLIENT_SECRET;
    const redirectUri = process.env.EBAY_OAUTH_REDIRECT_URI;

    if (!clientId || !clientSecret || !redirectUri) {
      return res.status(500).json({
        message: 'eBay OAuth not configured',
      });
    }

    // Exchange code for tokens
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });

    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const tokenResponse = await fetch(ebayProxyUrl('/identity/v1/oauth2/token'), {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...ebayProxyHeaders(),
      },
      body: params.toString(),
    });

    if (!tokenResponse.ok) {
      const errorData = await tokenResponse.text();
      console.error(`[eBay] Token exchange failed: ${tokenResponse.status} ${errorData}`);
      return res.status(400).json({ message: 'Failed to exchange authorization code' });
    }

    const tokenData = (await tokenResponse.json()) as any;
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token;
    const expiresIn = tokenData.expires_in || 7200;
    const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000);

    // Fetch real eBay display username via Identity API
    // Requires commerce.identity.readonly scope
    let ebayUserId = 'unknown';
    try {
      const identityRes = await fetch('https://apiz.ebay.com/commerce/identity/v1/user/', {
        headers: ebayUserHeaders(accessToken),
      });
      if (identityRes.ok) {
        const identityData = (await identityRes.json()) as any;
        ebayUserId = identityData.username || identityData.userId || 'unknown';
        console.log('[eBay] Identity resolved:', ebayUserId);
      } else {
        // Fallback: decode JWT sub claim (internal eBay user ID, not display name)
        const parts = accessToken.split('.');
        if (parts.length === 3) {
          const decoded = JSON.parse(Buffer.from(parts[1], 'base64').toString());
          // sub is the eBay internal user ID; iss is the issuer URL — never use iss
          ebayUserId = decoded.sub || decoded.user_id || 'unknown';
        }
      }
    } catch (e) {
      console.warn(`[eBay] Could not resolve eBay user identity: ${ebayTokenErrorForLog(e)}`);
    }

    // A different eBay account: what was read from the previous one (policies, store level) does not belong to it.
    const previous = await prisma.ebayConnection.findUnique({
      where: { organizerId: organizer.id },
      select: { ebayUserId: true },
    });
    const accountChanged = !!previous && previous.ebayUserId !== ebayUserId;

    const storedTokens = { accessToken: ebayTokenForStorage(accessToken), refreshToken: ebayTokenForStorage(refreshToken) };

    // Upsert EbayConnection
    const connection = await prisma.ebayConnection.upsert({
      where: { organizerId: organizer.id },
      create: {
        organizerId: organizer.id,
        ...storedTokens,
        tokenExpiresAt,
        ebayUserId,
        connectedAt: new Date(),
        lastRefreshedAt: new Date(),
      },
      update: {
        ...storedTokens,
        tokenExpiresAt,
        ebayUserId,
        lastRefreshedAt: new Date(),
        lastErrorAt: null,
        lastErrorMessage: null,
        ...(accountChanged
          ? {
              paymentPolicyId: null,
              fulfillmentPolicyId: null,
              returnPolicyId: null,
              policiesFetchedAt: null,
              calculatedFulfillmentPolicyId: null,
              calculatedPolicyProvisionedAt: null,
              storeSubscriptionLevel: null,
              freeInsertionsCap: null,
              storeSubscriptionCheckedAt: null,
            }
          : {}),
      },
    });

    // Fire-and-forget: fetch and store organizer's business policies
    fetchAndStoreEbayPolicies(organizer.id, accessToken).catch(err =>
      console.error('[eBay] Failed to fetch policies after OAuth:', err)
    );

    // Fire-and-forget (2026-09-20): detect this organizer's real eBay Store
    // subscription tier and cache the real free-insertion cap, replacing the
    // old flat 250/1000 guess. See ebayStoreSubscriptionService.ts.
    fetchAndCacheEbayStoreSubscription(organizer.id, accessToken).catch(err =>
      console.error('[eBay] Failed to fetch store subscription after OAuth:', err)
    );

    // Fire-and-forget: create ORDER_CONFIRMATION subscription using organizer's user token
    createEbayOrderSubscription(organizer.id, accessToken).catch(err =>
      console.warn('[eBay Notify] Subscription creation failed:', err.message)
    );

    res.redirect(`${siteUrl}/organizer/settings?ebay_connected=true`);
  } catch (error) {
    console.error(`[eBay] OAuth callback error: ${ebayTokenErrorForLog(error)}`);
    res.status(500).json({ message: 'Failed to process OAuth callback' });
  }
};

/**
 * GET /api/ebay/connection
 * Return connection status for the organizer
 */
export const checkEbayConnection = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      include: { ebayConnection: true },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    const connection = organizer.ebayConnection;

    if (!connection) {
      return res.json({
        connected: false,
        ebayUserId: null,
        connectedAt: null,
        error: null,
      });
    }

    const inventorySale = await prisma.sale.findFirst({
      where: { organizerId: organizer.id, title: 'eBay Inventory' },
      select: { id: true },
    });

    res.json({
      connected: true,
      ebayUserId: connection.ebayUserId,
      connectedAt: connection.connectedAt,
      lastRefreshedAt: connection.lastRefreshedAt,
      lastEbayInventorySyncAt: connection.lastEbayInventorySyncAt,
      ebaySaleId: inventorySale?.id ?? null,
      error: connection.lastErrorMessage ? 'TOKEN_REFRESH_FAILED' : null,
      errorMessage: connection.lastErrorMessage,
      fulfillmentPolicyId: connection.fulfillmentPolicyId ?? null,
      returnPolicyId: connection.returnPolicyId ?? null,
      paymentPolicyId: connection.paymentPolicyId ?? null,
      policiesFetchedAt: connection.policiesFetchedAt ?? null,
    });
  } catch (error) {
    console.error('[eBay] Connection status error:', error);
    res.status(500).json({ message: 'Failed to check connection status' });
  }
};

/**
 * DELETE /api/ebay/connection
 * Revoke and delete eBay connection
 */
export const disconnectEbay = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      include: { ebayConnection: true },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    // Delete eBay ORDER_CONFIRMATION subscription if exists
    const accessToken = organizer.ebaySubscriptionId && organizer.ebayConnection ? storedEbayAccessToken(organizer.ebayConnection, organizer.id) : null;
    if (accessToken) {
      // Fire-and-forget subscription deletion — non-fatal if this fails
      fetch(ebayProxyUrl(encodeURIComponent(`/commerce/notification/v1/subscription/${organizer.ebaySubscriptionId}`)), {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...ebayProxyHeaders(),
        },
      }).catch(err => console.warn('[eBay Notify] Failed to delete subscription:', err.message));
    }

    // Delete connection (cascade will clean up any related data)
    await prisma.ebayConnection.deleteMany({
      where: { organizerId: organizer.id },
    });

    // Clear ebaySubscriptionId from organizer
    await prisma.organizer.update({
      where: { id: organizer.id },
      data: { ebaySubscriptionId: null },
    });

    res.json({
      success: true,
      message: 'eBay account disconnected',
    });
  } catch (error) {
    console.error('[eBay] Disconnect error:', error);
    res.status(500).json({ message: 'Failed to disconnect eBay account' });
  }
};

/**
 * ADR-134 #643: the ItemCard columns the eBay layer reads (condition descriptors, pinned category,
 * aspect auto-fill). Shared by every item select in this file that feeds a publish.
 */
const EBAY_CARD_SELECT = {
  game: true,
  productType: true,
  cardName: true,
  setCode: true,
  setName: true,
  collectorNumber: true,
  language: true,
  finish: true,
  rarity: true,
  conditionCode: true,
  grader: true,
  grade: true,
  certNumber: true,
} as const;

/**
 * GET /api/organizer/items/:itemId/ebay-preview
 * Return pre-filled eBay listing data for review modal
 */
export const getEbayPreview = async (req: AuthRequest, res: Response) => {
  try {
    const { itemId } = req.params;
    const { photoMode } = req.query as { photoMode?: string };
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Fetch item with sale info
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        title: true,
        description: true,
        condition: true,
        conditionGrade: true,
        category: true,
        photoUrls: true,
        aiSuggestedPrice: true,
        estimatedValue: true,
        price: true,
        tags: true,
        ebayListingId: true,
        ebayCategoryId: true,
        createdAt: true,
        costBasis: true,
        roomTag: true,
        card: { select: { game: true, productType: true } },
        saleId: true,
        organizerId: true,
        sale: {
          select: {
            organizerId: true,
            organizer: { select: { id: true, userId: true, subscriptionTier: true, lat: true, lng: true } },
          },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }

    // Verify the caller owns this item (sale items via sale.organizer, inventory items via
    // item.organizerId + userId; default deny, B1). The full organizer row is still needed below
    // for the SKU and watermark settings, and must be the same organizer the helper resolved.
    const previewOwner = await resolveItemOwnerOrganizer(item, userId);
    const organizer = previewOwner
      ? await prisma.organizer.findUnique({ where: { userId } })
      : null;

    if (!previewOwner || !organizer || organizer.id !== previewOwner.id) {
      return res.status(403).json({ message: 'Not authorized to preview this item' });
    }

    // Build preview payload
    const sku = buildCustomLabel(item.id, organizer, item);
    const conditionId = mapConditionGradeToEbayId(item.condition, item.conditionGrade);
    // Resolve categoryId: stored → Taxonomy API suggestion → static map fallback
    // (same cascade as pushSaleToEbay). Requires an active user access token
    // for the Taxonomy API call; refresh lazily only when we need to suggest.
    let categoryId: string | null = item.ebayCategoryId || null;
    // ADR-134 #643: a card record in a pinned game gets its pinned category here too, so previewing a card
    // can never persist a title-suggested category that the push path would then keep over the pin.
    if (!categoryId) {
      const pinnedCardCategory = getPinnedCardCategory(item.card);
      if (pinnedCardCategory) {
        categoryId = pinnedCardCategory.id;
        await prisma.item.update({
          where: { id: item.id },
          data: {
            ebayCategoryId: pinnedCardCategory.id,
            ...(pinnedCardCategory.name ? { ebayCategoryName: pinnedCardCategory.name } : {}),
          },
        });
      }
    }
    if (!categoryId) {
      const suggested = await suggestEbayCategoryForTitle(item.title, item.category);
      if (suggested) {
        categoryId = suggested.categoryId;
        await prisma.item.update({
          where: { id: item.id },
          // Persist BOTH id + name so the edit-item Category picker can surface the
          // resolved category (ADR 2026-06-14) instead of rendering blank.
          data: { ebayCategoryId: suggested.categoryId, ebayCategoryName: suggested.categoryName },
        });
      }
    }

    // Determine price: the item's own price wins (matches what the live push sends); AI suggestion and
    // estimated value are fallbacks only.
    let price = 0.99;
    if (item.price && Number(item.price) > 0) {
      price = Number(item.price);
    } else if (item.aiSuggestedPrice) {
      price = Number(item.aiSuggestedPrice);
    } else if (item.estimatedValue) {
      price = Number(item.estimatedValue);
    }

    // Apply watermark/clean to photos
    const photos = item.photoUrls.map((url: string) => {
      if (photoMode === 'clean') {
        return url; // Return clean URL
      }
      if (canRemoveWatermark(organizer)) {
        return url; // TEAMS with toggle: return clean URL
      }
      return getWatermarkedUrl(url); // Return watermarked URL
    });

    // Build aspects from tags
    const aspects: Record<string, string> = {};
    item.tags.forEach((tag: string) => {
      const [key, value] = tag.split(':');
      if (key && value) {
        aspects[key] = value;
      }
    });

    res.json({
      itemId: item.id,
      sku,
      title: item.title.substring(0, 80),
      description: (item.description || '').replace(/<[^>]*>/g, '').substring(0, 4000),
      price,
      conditionId,
      conditionLabel: getConditionLabel(conditionId),
      categoryId,
      categoryLabel: getCategoryLabel(categoryId ?? '99'),
      photos,
      aspects,
      ebayUrl: item.ebayListingId ? `https://www.ebay.com/itm/${item.ebayListingId}` : null,
      alreadyListed: !!item.ebayListingId,
    });
  } catch (error) {
    console.error('[eBay] Preview error:', error);
    res.status(500).json({ message: 'Failed to generate eBay preview' });
  }
};

/**
 * POST /api/organizer/sales/:saleId/ebay-push
 * Push selected items to eBay
 */
/**
 * Pre-publish validation guards (added 2026-07-16). eBay rejects certain items at
 * the PUBLISH step with cryptic error codes that only surface as a brief toast:
 *   - 25016: listing price is below eBay's $0.99 minimum (e.g. a $0.75 item).
 *   - 25101: <ShippingPackage> invalid ("ParcelOrPaddedEnvelope") — a shippable
 *     item with no package weight can't build a parcel for a calculated-shipping
 *     fulfillment policy.
 * These guards catch both conditions BEFORE the offer is created/published and
 * return a clear, user-friendly message instead of the raw eBay error code.
 *
 * IMPORTANT — does NOT change the null-price default: a null/0 price still defaults
 * to $0.99 upstream, so only an EXPLICIT price above 0 but below 0.99 is rejected.
 * LOCAL_PICKUP_ONLY items are exempt from the package-weight check (no parcel needed).
 */
export function validateItemForEbayPublish(item: {
  price?: number | null;
  packageWeightOz?: number | null;
  aiPackageWeightOz?: number | null;
  packageConfirmedByOrganizer?: boolean | null;
  packageLengthIn?: number | null;
  packageWidthIn?: number | null;
  packageHeightIn?: number | null;
  ebayShippingOverride?: string | null;
  isbn?: string | null;
  isBookCategory?: boolean;
}): { code: string; message: string } | null {
  // Guard 1 — eBay minimum price ($0.99). Only reject an explicit sub-minimum
  // price; a null/0 price defaults to 0.99 upstream and must never be blocked.
  const priceNum = item.price != null ? Number(item.price) : null;
  if (priceNum != null && priceNum > 0 && priceNum < 0.99) {
    return {
      code: 'EBAY_PRICE_BELOW_MIN',
      message:
        "eBay requires a minimum listing price of $0.99. Raise this item's price to list it on eBay.",
    };
  }

  // Guard 2 — shippable item without an organizer-confirmed package weight.
  // Two separate failure modes, both blocked:
  //   a. No weight at all → eBay error 25101 (calculated shipping cannot build a parcel).
  //   b. A weight exists but nobody confirmed it. Package-estimation isolation ADR
  //      (2026-08-05): the publish path no longer auto-fills an estimate into this
  //      field -- an organizer must explicitly weigh the item or click "Get AI
  //      estimate" (edit-item/review) and save. Publishing on an unconfirmed estimate
  //      is what shipped a whole sale of wrongly-rated listings before this guard
  //      existed, and the organizer eats that shipping difference on every order.
  //      An estimate must never publish on its own.
  // Local-pickup items are exempt — nothing gets boxed, so no weight is needed.
  const isLocalPickup = item.ebayShippingOverride === 'LOCAL_PICKUP_ONLY';
  if (!isLocalPickup) {
    const hasWeight = item.packageWeightOz != null && Number(item.packageWeightOz) > 0;
    if (!hasWeight) {
      return {
        code: 'EBAY_NO_PACKAGE_WEIGHT',
        message:
          'eBay needs a package weight to calculate shipping. Add a package weight, or mark this item Local pickup only.',
      };
    }
    if (item.packageConfirmedByOrganizer !== true) {
      return {
        code: 'EBAY_WEIGHT_NOT_CONFIRMED',
        message:
          "Confirm this item's shipping weight before publishing. Open the item, weigh it (or use \"Get Smart estimate\" for a starting number), correct the weight and box size, and save. If this item is not shipping, mark it Local pickup only.",
      };
    }

    // Guard 2b (added 2026-08-04) — package dimensions confirmed alongside weight.
    // Box size affects eBay's calculated shipping cost as much as weight does (two
    // items of similar weight but very different size ship for very different
    // prices), but until now only weight was hard-blocked. An item the organizer has
    // marked confirmed must actually have all three dimensions set — a confirmed item
    // with a missing dimension (e.g. confirmed before dimensions were required, or
    // saved through a path that only touched weight) must not silently publish on an
    // AI-estimated or absent box size.
    const lengthIn = item.packageLengthIn != null ? Number(item.packageLengthIn) : null;
    const widthIn = item.packageWidthIn != null ? Number(item.packageWidthIn) : null;
    const heightIn = item.packageHeightIn != null ? Number(item.packageHeightIn) : null;
    if (lengthIn == null || widthIn == null || heightIn == null) {
      return {
        code: 'EBAY_PACKAGE_DIMS_NOT_CONFIRMED',
        message:
          "Confirm this item's package dimensions (length, width, height) before publishing. Box size affects eBay's calculated shipping cost as much as weight does. Open the item, measure the box, and save. If this item is not shipping, mark it Local pickup only.",
      };
    }
  }

  // Guard 3 (ADR-089) — Books category with no ISBN. eBay's Books category (261186) requires a
  // real ISBN item-specific; a missing ISBN fails with errorId 25002 and is structurally
  // unhealable (no safe default for an identifier). The publish-path JIT resolve runs BEFORE this
  // guard, so item.isbn is already populated if resolvable — reaching here means it couldn't be
  // read from photos or found by title. Block with plain English (mirrors the S1128 guards).
  if (item.isBookCategory && (item.isbn == null || String(item.isbn).trim() === '')) {
    return {
      code: 'EBAY_BOOK_NO_ISBN',
      message:
        "This book needs an ISBN to list on eBay. We couldn't read it from the photos or find it by title. Add the book's ISBN (usually near the barcode) and try again.",
    };
  }

  return null;
}

/**
 * Force LOCAL_PICKUP_ONLY for large plumbed/built-in appliances (tankless water
 * heaters, RO/whole-house water filtration, water softeners) that are never
 * realistically shippable via parcel carrier no matter what weight a cascade would
 * guess (ADR-fb-package-weight-estimator scoping note, 2026-07-22, "large appliances"
 * gap). This is a structural classification, not a weight/dims estimate -- it is kept
 * as a persisted side effect (idempotent, materially prevents a broken listing) even
 * though the weight/dims estimate itself (computeEffectivePackageWeight, below) no
 * longer persists anything. Only fires when the organizer hasn't already confirmed a
 * real measured weight or made their own explicit shipping-override decision -- mirrors
 * the ORGANIZER-wins guarantee in estimatePackageProfile(). Split out of the old
 * combined resolvePublishPackageWeight() (2026-08-05 ADR, package-estimation isolation)
 * so callers can get the never-shippable classification without also triggering an
 * unconfirmed weight/dims write to the organizer-facing fields.
 */
export async function applyNeverShippableOverride(item: {
  id: string;
  title?: string | null;
  description?: string | null;
  category?: string | null;
  ebayShippingOverride?: string | null;
  packageConfirmedByOrganizer?: boolean | null;
}, opts: { persist?: boolean } = {}): Promise<{ pickupOnlyForced: true } | null> {
  // Already LOCAL_PICKUP_ONLY (whether from a prior run of this function or an
  // organizer's own override) -- nothing to do.
  if (item.ebayShippingOverride === 'LOCAL_PICKUP_ONLY') return null;

  if (
    !item.packageConfirmedByOrganizer &&
    !item.ebayShippingOverride &&
    isNeverShippableItem(item.title, item.description, item.category)
  ) {
    // persist defaults to true (every existing caller). The fee check passes persist:false so it can
    // classify in memory without writing the Item (B2).
    if (opts.persist !== false) {
      try {
        await prisma.item.update({
          where: { id: item.id },
          data: { ebayShippingOverride: 'LOCAL_PICKUP_ONLY' },
        });
      } catch (e: any) {
        console.warn(
          '[eBay AutoWeight] failed to persist never-shippable pickup-only override for item',
          item.id,
          e?.message || e
        );
      }
    }
    console.log(`[eBay AutoWeight] item=${item.id} matched never-shippable keyword — forced LOCAL_PICKUP_ONLY`);
    return { pickupOnlyForced: true };
  }
  return null;
}

/**
 * Compute an item's effective shipping package (weight + optional dims), and -- as of
 * ADR-package-profile-autoconfirm-2026-08-31 -- conditionally PERSIST it when the match
 * is a curated PackageProfile hit (source CATEGORY/KEYWORD, confidence >= 0.55). Runs the
 * same category/keyword/AI/seed cascade (estimatePackageProfile) the old combined
 * resolvePublishPackageWeight() used.
 *
 * package-estimation isolation ADR (2026-08-05), NARROWED 2026-08-31: an unconfirmed
 * AI-vision guess (source AI) or generic fallback (source SEED) must still never silently
 * land in the organizer-facing packageWeightOz/packageLengthIn/WidthIn/HeightIn fields --
 * those two tiers still require the organizer's own explicit save (see itemController's
 * package-estimate endpoints + edit-item/review "Get AI estimate" button). BUT a curated
 * PackageProfile match (source CATEGORY or KEYWORD -- tiers 1-3 of estimatePackageProfile's
 * waterfall) is now treated as a measured-fact exception, the same tier barcode/catalog
 * enrichment already gets (see AUTHORITATIVE_SOURCES in productEnrichment.ts) -- see
 * claude_docs/architecture/ADR-package-profile-autoconfirm-2026-08-31.md for the full
 * rationale. Callers that only want the resolved number for their own request (e.g.
 * building a Facebook Marketplace payload) can still just use the return value locally --
 * the persist (when it fires) is a side effect on top of, not instead of, the return value.
 *
 * Returns null when nothing needs resolving (already has a usable weight, or the item
 * is LOCAL_PICKUP_ONLY) or when no usable weight could be produced (should not happen,
 * since estimatePackageProfile always falls through to its own SEED default).
 */
export async function computeEffectivePackageWeight(item: {
  id: string;
  title?: string | null;
  description?: string | null;
  category?: string | null;
  ebayCategoryId?: string | null;
  ebayShippingOverride?: string | null;
  packageConfirmedByOrganizer?: boolean | null;
  packageWeightOz?: number | null;
  packageLengthIn?: number | null;
  packageWidthIn?: number | null;
  packageHeightIn?: number | null;
  packageType?: string | null;
  aiPackageWeightOz?: number | null;
  aiPackageDimsJson?: unknown;
  aiPackageConfidence?: number | null;
}): Promise<{
  weightOz: number;
  lengthIn: number | null;
  widthIn: number | null;
  heightIn: number | null;
  packageType: string | null;
  source: string;
  pickupOnlyForced?: boolean;
} | null> {
  // Local-pickup items intentionally carry no shipping weight — never touch them.
  if (item.ebayShippingOverride === 'LOCAL_PICKUP_ONLY') return null;

  // Already has a usable measured/confirmed weight — nothing to resolve.
  if (item.packageWeightOz != null && Number(item.packageWeightOz) > 0) return null;

  let weightOz: number | null = null;
  let dims: { length?: number | null; width?: number | null; height?: number | null } | null = null;
  let packageType: string | null = item.packageType ?? null;
  let source = 'AI';
  // Hoisted out of the try block below (was a `const` scoped inside it) so the
  // ADR-package-profile-autoconfirm-2026-08-31 auto-write check further down can read
  // est.confidence -- see that block for why.
  let est: Awaited<ReturnType<typeof estimatePackageProfile>> | null = null;

  // a. JIT full estimate first — category/keyword/AI/seed cascade. Curated PackageProfile
  //    data (CATEGORY/KEYWORD, with the ADR-092 plausibility guard) is preferred over an
  //    unmeasured single-photo AI guess whenever both exist -- mirrors the FB extension's
  //    decision to never trust an AI-only weight (commit b0af249a). Always returns a usable
  //    value (falls through to its own gated AI tier, then a SEED default).
  try {
    est = await estimatePackageProfile({
      id: item.id,
      title: item.title,
      description: item.description,
      category: item.category,
      ebayCategoryId: item.ebayCategoryId,
      packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
      packageWeightOz: item.packageWeightOz,
      packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
      packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
      packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
      packageType: item.packageType,
      aiEstimatedWeightOz: item.aiPackageWeightOz ?? null,
      aiEstimatedDimensions:
        (item.aiPackageDimsJson as { length: number; width: number; height: number } | null) ?? null,
      aiPackageConfidence: item.aiPackageConfidence != null ? Number(item.aiPackageConfidence) : null,
    });
    if (est && est.weightOz > 0) {
      weightOz = Math.round(est.weightOz);
      dims = est.dims;
      packageType = est.packageType || packageType;
      source = est.source;
    }
  } catch (e: any) {
    console.warn('[eBay AutoWeight] estimatePackageProfile failed for item', item.id, e?.message || e);
  }

  // b. Fallback: raw AI estimate (aiPackageWeightOz + optional dims) only when the curated
  //    cascade above didn't produce a usable weight (e.g. estimatePackageProfile itself
  //    threw) -- should be rare, since the cascade always returns at least its own SEED
  //    default. This tier no longer runs FIRST -- see ADR (2026-07-25): an unmeasured
  //    single-photo AI guess must not pre-empt curated PackageProfile data.
  if ((weightOz == null || weightOz <= 0) && item.aiPackageWeightOz != null && Number(item.aiPackageWeightOz) > 0) {
    weightOz = Math.round(Number(item.aiPackageWeightOz));
    const d = item.aiPackageDimsJson as { length?: number; width?: number; height?: number } | null;
    if (d && d.length != null && d.width != null && d.height != null) {
      dims = { length: Number(d.length), width: Number(d.width), height: Number(d.height) };
    }
    source = 'AI';
  }

  if (weightOz == null || weightOz <= 0) return null;

  const lengthIn = dims && dims.length != null ? Number(dims.length) : null;
  const widthIn = dims && dims.width != null ? Number(dims.width) : null;
  const heightIn = dims && dims.height != null ? Number(dims.height) : null;

  // ADR-package-profile-autoconfirm-2026-08-31: a curated PackageProfile match (source
  // CATEGORY or KEYWORD -- NEVER source AI or SEED) above a confidence floor is treated as
  // a measured-fact exception, same tier as barcode/catalog enrichment (AUTHORITATIVE_SOURCES
  // in productEnrichment.ts) -- it may auto-write to the organizer-facing fields AND set
  // packageConfirmedByOrganizer=true, satisfying every existing Guard-2-style publish check
  // (this file's own Guard 2, ebayListingQueueCron.ts, ebayStuckOfferRetryCron.ts) without
  // touching any of them. AI-vision (source AI) and the generic fallback (source SEED)
  // deliberately do NOT get this exception -- those still require the organizer's own
  // explicit "Get AI estimate" + Save. item.packageConfirmedByOrganizer !== true guards
  // against re-writing an item the organizer (or a prior run of this same block) already
  // confirmed; the weightOz/weightOz>0 checks mirror the guard already used above.
  const CURATED_AUTOCONFIRM_SOURCES = new Set(['CATEGORY', 'KEYWORD']);
  const CURATED_AUTOCONFIRM_MIN_CONFIDENCE = 0.55;
  if (
    weightOz != null &&
    weightOz > 0 &&
    CURATED_AUTOCONFIRM_SOURCES.has(source) &&
    est?.confidence != null &&
    est.confidence >= CURATED_AUTOCONFIRM_MIN_CONFIDENCE &&
    item.packageConfirmedByOrganizer !== true
  ) {
    try {
      const riskTier = classifyPackageSurchargeTrigger(
        { length: lengthIn, width: widthIn, height: heightIn },
        weightOz,
        packageType
      );
      await prisma.item.update({
        where: { id: item.id },
        data: {
          packageWeightOz: weightOz,
          packageLengthIn: lengthIn,
          packageWidthIn: widthIn,
          packageHeightIn: heightIn,
          packageType: packageType,
          packageEstimateSource: source,
          packageEstimateConfidence: est.confidence,
          packageConfirmedByOrganizer: true,
          // ADR-103 Phase 5 (2026-09-03): persisted so "listings at risk of eating margin
          // on shipping" is queryable without recomputing per item.
          shippingMarginRiskTier: riskTier === 'SAFE' ? null : riskTier,
        },
      });
      console.log(
        `[eBay AutoWeight] item=${item.id} curated match auto-confirmed source=${source} confidence=${est.confidence} weightOz=${weightOz} dims=${lengthIn ?? '?'}x${widthIn ?? '?'}x${heightIn ?? '?'}`
      );
    } catch (e: any) {
      console.warn('[eBay AutoWeight] failed to persist curated auto-confirm for item', item.id, e?.message || e);
    }
  } else {
    // No persist for this tier (AI/SEED source, low confidence, or already confirmed) --
    // compute-only, exactly as before this ADR. Callers use the return value for their own
    // request-scoped purpose only.
    console.log(
      `[eBay AutoWeight] item=${item.id} computed (no persist) weightOz=${weightOz} dims=${lengthIn ?? '?'}x${widthIn ?? '?'}x${heightIn ?? '?'} source=${source}`
    );
  }
  return { weightOz, lengthIn, widthIn, heightIn, packageType, source };
}

export const pushSaleToEbay = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    // S725: DRAFT mode removed (eBay Inventory API unpublished offers can't be
    // viewed/published from Seller Hub UI — feature was broken-by-design).
    // All pushes now go LIVE. Use the per-item "Publish to eBay now" button
    // (publishItemOffer) for any item whose ebayOfferId is stale.
    const { itemIds, photoMode, queueOnly, feeCheckOnly } = req.body as {
      itemIds: string[];
      photoMode?: string;
      // eBay Queue Mode tier decision (2026-09-13): when true, this per-item
      // loop stops right after offer creation instead of publishing -- see
      // the queueOnly branch below. Used internally by addToEbayQueue via
      // pushItemsToEbayQueueOnly(), never sent directly by the frontend.
      queueOnly?: boolean;
      // Manual push panel pre-flight fee visibility (2026-09-15, made read-only
      // by B2): when true, the per-item loop takes a strictly read-only path at
      // the top of the loop. It never creates or updates an eBay inventory item
      // or offer, never writes an Item, and never sets ebayQueuedAt. It only
      // asks eBay for the fee of an offer that already exists (item.ebayOfferId);
      // items with no stored offer are reported as not ready. Used internally by
      // checkItemEbayFee via pushItemsToEbayFeeCheckOnly(), never sent
      // directly by the frontend.
      feeCheckOnly?: boolean;
    };
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({ message: 'itemIds required' });
    }

    // 2026-10-23: listing on eBay is publishing, so it needs a verified email (lib/publishGate.ts). The read-only
    // fee check is exempt. Looked up by id because the queue path calls this with a minimal { id } user.
    if (!feeCheckOnly && !(await userCanPublish(userId))) {
      return res.status(403).json(emailNotVerifiedBody());
    }

    // Bulk lots (ADR-136, #659). With CARD_BULK_EBAY_ENABLED off (the default) a count of cards sold by the thousand is
    // never listed on eBay (counter and storefront only); this also covers the queue and fee-check paths, which run
    // through this handler. With it on (ADR-136 Addendum C) a lot passes, and the loop below swaps in its bundle
    // listing (title, price per bundle, bundle count as the quantity, package) on the in-memory item only.
    let bulkLotIdSet = new Set<string>();
    if (isBulkEbayEnabled()) {
      try {
        bulkLotIdSet = await findBulkLotItemIds(prisma as unknown as BulkLotDb, itemIds, true);
      } catch (lotErr) {
        if (isBulkLotError(lotErr)) return res.status(lotErr.status).json({ message: lotErr.message, code: lotErr.code });
        throw lotErr;
      }
    } else {
      const bulkRefusal = await bulkChannelRefusal(prisma as unknown as BulkLotDb, itemIds, isBulkLotsEnabled());
      if (bulkRefusal) return res.status(bulkRefusal.status).json({ message: bulkRefusal.code === 'BULK_CHANNEL_UNSUPPORTED' ? 'Bulk lots cannot be listed on eBay yet. They are sold at your counter and on your storefront.' : bulkRefusal.message, code: bulkRefusal.code });
    }

    // Get organizer and verify tier
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      include: { ebayConnection: true },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    // Check tier gate
    if (organizer.subscriptionTier !== 'PRO' && organizer.subscriptionTier !== 'TEAMS') {
      return res.status(403).json({
        message: 'eBay direct push requires PRO or TEAMS tier',
      });
    }

    // Feature #75: Quota enforcement — eBay push limit check
    const tier = (organizer.subscriptionTier || 'SIMPLE') as SubscriptionTier;
    const ebayPushLimit = getTierLimit(tier, 'ebayPushesPerMonth');

    // Bug fix (ADR-115 review, 2026-09-11): ebayPushesResetAt was written by the
    // increment call further down but NOTHING anywhere ever read it back and
    // compared it to the current month — the counter accumulated forever and
    // would eventually lock an organizer out of eBay pushes permanently, even
    // in a brand-new month. Lazy-reset here, mirroring the working
    // aiTagsQuotaTracker.ts pattern (see ebayInsertionsQuotaTracker.ts, which
    // uses the identical shape for the new, unrelated ADR-115 counter).
    const pushQuotaMonthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const pushResetAt = organizer.ebayPushesResetAt ? new Date(organizer.ebayPushesResetAt) : null;
    let ebayPushesThisMonth = organizer.ebayPushesThisMonth;
    if (!pushResetAt || pushResetAt < pushQuotaMonthStart) {
      await prisma.organizer.update({
        where: { id: organizer.id },
        data: { ebayPushesThisMonth: 0, ebayPushesResetAt: pushQuotaMonthStart },
      });
      ebayPushesThisMonth = 0;
      organizer.ebayPushesResetAt = pushQuotaMonthStart;
    }

    // Check if monthly quota has been exceeded
    if (ebayPushesThisMonth >= ebayPushLimit) {
      return res.status(429).json({
        code: 'EBAY_PUSH_QUOTA_EXCEEDED',
        message: `Monthly eBay push limit reached (${ebayPushLimit} per month for ${tier}). Upgrade to increase limit.`,
        limit: ebayPushLimit,
        used: ebayPushesThisMonth,
      });
    }

    // Verify eBay connection exists
    if (!organizer.ebayConnection) {
      return res.status(400).json({
        message: 'eBay account not connected',
      });
    }

    // Verify eBay connection has at least minimal policy configuration
    // If organizer has not set up EbayPolicyMapping, we will fall back to EbayConnection defaults
    const conn = organizer.ebayConnection;
    const hasEbayConnection = !!conn;
    if (!hasEbayConnection) {
      return res.status(400).json({
        error: 'EBAY_NOT_CONNECTED',
        message: 'Please connect your eBay account first.',
      });
    }

    // Refresh token if needed
    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) {
      return res.status(500).json({
        message: 'Failed to refresh eBay access token',
      });
    }

    // Check eBay daily rate limit (soft cap at 4,500 of 5,000 daily calls)
    if (isEbayRateLimited()) {
      const rateLimitStatus = getEbayRateLimitStatus();
      return res.status(429).json({
        code: 'EBAY_RATE_LIMITED',
        message: 'Daily eBay API limit reached. Push will be available again tomorrow.',
        callCount: rateLimitStatus.callCount,
        limit: rateLimitStatus.limit,
      });
    }

    // Fetch items with Phase B fields and sale address
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: {
        id: true,
        organizerId: true,
        address: true,
        city: true,
        state: true,
        zip: true,
        items: {
          where: {
            id: { in: itemIds },
            status: 'AVAILABLE',
          },
          select: {
            id: true,
            title: true,
            description: true,
            price: true,
            category: true,
            condition: true,
            conditionGrade: true,
            conditionNotes: true,
            photoUrls: true,
            estimatedValue: true,
            aiSuggestedPrice: true,
            tags: true,
            ebayOfferId: true,
            ebayListingId: true,
            ebayListedAt: true,
            ebayCategoryId: true,
            ebayCategoryName: true,
            ebayNeedsReview: true,
            ebayShippingClassification: true,
            packageWeightOz: true,
            aiPackageWeightOz: true,
            packageLengthIn: true,
            packageWidthIn: true,
            packageHeightIn: true,
            packageType: true,
            packageConfirmedByOrganizer: true,
            aiPackageDimsJson: true,
            aiPackageConfidence: true,
            upc: true,
            ean: true,
            isbn: true,
            mpn: true,
            fccId: true,
            brand: true,
            ebayEpid: true,
            ebaySubtitle: true,
            ebaySecondaryCategoryId: true,
            allowBestOffer: true,
            bestOfferAutoAcceptAmt: true,
            bestOfferMinimumAmt: true,
            draftStatus: true,
            ebayShippingOverride: true,
            ebayFulfillmentPolicyOverrideId: true,
            createdAt: true,
            costBasis: true,
            roomTag: true,
            stockTotal: true,
            stockSold: true,
            listingType: true,
            qrAssetReady: true,
            card: { select: EBAY_CARD_SELECT },
          },
        },
      },
    });

    if (!sale) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    if (sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Not authorized to access this sale' });
    }

    if (sale.items.length === 0) {
      return res.status(400).json({ message: 'No available items to push' });
    }

    // Kits (2026-10-13): a kit lists like any item, with its own title, price, photos and the one stock number (quantity below), but its
    // eBay description must also say what is in the box. Built here from the current components; the stored description is not changed.
    const kitIdsInPush = sale.items.filter((i) => i.listingType === 'KIT').map((i) => i.id);
    if (kitIdsInPush.length > 0) {
      const kitLines = await loadKitComponentLines(kitIdsInPush);
      for (const it of sale.items) {
        if (it.listingType === 'KIT') it.description = withKitIncludes(it.description, kitLines.get(it.id) ?? []);
      }
    }

    // Resolve or create a merchant location key (required by eBay for Item.Country)
    const saleAddressHint = sale.address ? {
      address: sale.address,
      city: sale.city || '',
      state: sale.state || '',
      zip: sale.zip || '',
    } : null;
    // B2: a fee check never builds an offer, and getOrCreateMerchantLocation can CREATE a location on
    // the seller's eBay account, so it is skipped entirely for feeCheckOnly. Real pushes are unchanged.
    let merchantLocationKey = '';
    if (!feeCheckOnly) {
      const locationResult = await getOrCreateMerchantLocation(accessToken, saleAddressHint);
      if ('error' in locationResult) {
        return res.status(400).json({
          error: 'MERCHANT_LOCATION_UNAVAILABLE',
          message: 'Seller has no eBay inventory location and sale address is missing. Please add a pickup/warehouse address in eBay Seller Hub or set the sale address in FindA.Sale first.',
        });
      }
      merchantLocationKey = locationResult.merchantLocationKey;
    }

    // S725: All pushes go LIVE. DRAFT mode removed — eBay Inventory API
    // unpublished offers can't be viewed/published from Seller Hub UI.
    // The replacement for "Push as Draft" is the per-item "Publish to eBay now"
    // button (publishItemOffer endpoint) for fixing stale offers in-app.
    console.log(`[eBay Push] saleId=${saleId} mode=LIVE`);

    // Fetch the organizer's eBay fulfillment policies once for shipping smart-pick.
    // Used when organizer.ebayDefaultShippingPolicyId is null and no EbayPolicyMapping rule fires.
    // Stored on the closure so resolvePoliciesForItem doesn't refetch per item.
    let ebayFulfillmentPolicies: any[] | null = null;
    const getFulfillmentPoliciesOnce = async (): Promise<any[]> => {
      if (ebayFulfillmentPolicies !== null) return ebayFulfillmentPolicies;
      const maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const res = await fetch(
            ebayProxyUrl('/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US&limit=100'),
            { headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() } }
          );
          if (res.ok) {
            trackEbayCall();
            const data = (await res.json()) as any;
            ebayFulfillmentPolicies = data.fulfillmentPolicies || [];
            break;
          }
          const isRetryableStatus = res.status >= 500 && res.status <= 599;
          if (isRetryableStatus && attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            continue;
          }
          if (isRetryableStatus) {
            console.warn(
              `[eBay ShippingPick] fulfillment policy fetch failed after retry — treating as unknown, not zero, policies (status ${res.status})`
            );
          }
          ebayFulfillmentPolicies = [];
          break;
        } catch (err) {
          if (attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            continue;
          }
          console.warn('[eBay ShippingPick] fulfillment policy fetch failed after retry — treating as unknown, not zero, policies:', err);
          ebayFulfillmentPolicies = [];
          break;
        }
      }
      return ebayFulfillmentPolicies ?? [];
    };

    // Push each item to eBay
    const frontendUrl = process.env.FRONTEND_URL ?? 'https://finda.sale';
    const proxySecret = process.env.EBAY_PROXY_SECRET;
    const pushStartedAt = new Date();
    const results: any[] = [];

    for (const item of sale.items) {
      try {
        // Bulk lot bundle (ADR-136 Addendum C): replace the lot's counter fields with its bundle listing, in memory only.
        // Refused with a plain message when the lot cannot fill one bundle, has no confirmed box, or has no price.
        let bundleLot = false;
        if (bulkLotIdSet.has(item.id)) {
          const bundleSku = buildCustomLabel(item.id, organizer, item);
          if (queueOnly) {
            results.push({
              itemId: item.id,
              sku: bundleSku,
              status: 'error',
              code: 'BULK_BUNDLE_NO_QUEUE',
              message: 'Bulk lot bundles are listed with List on eBay on the lot, not through the queue.',
            });
            continue;
          }
          const bundleApplied = await applyBulkBundleOverlay(prisma as unknown as PushAdapterDb, item as any, { persistCategory: !feeCheckOnly });
          if (!bundleApplied.ok) {
            results.push({ itemId: item.id, sku: bundleSku, status: 'error', code: bundleApplied.code, message: bundleApplied.message });
            continue;
          }
          bundleLot = true;
        }

        // B2: FEE CHECK, strictly read-only. It must never write an Item, create or update an eBay
        // inventory item or offer, create a policy or a location, or enqueue anything. Everything the real
        // push below does that persists (never-shippable override, category cache, ISBN resolve, shipping
        // policy provisioning, inventory item PUT, offer create/update/delete, ebayOfferId save) is
        // skipped here. eBay can only quote a fee for an offer that already exists, so an item with no
        // stored offer is reported as not ready instead of having one created.
        if (feeCheckOnly) {
          const feeSku = buildCustomLabel(item.id, organizer, item);

          // Already live on eBay: eBay's get_listing_fees only works for unpublished offers, so a check
          // would always come back unknown. Answer not ready without calling eBay at all.
          if (item.ebayListingId) {
            results.push({
              itemId: item.id,
              sku: feeSku,
              status: 'error',
              code: 'EBAY_ALREADY_LISTED',
              message: 'This item is already listed on eBay. Fees are shown on your eBay listing.',
            });
            continue;
          }

          // Never-shippable classification in memory only (persist:false).
          const feeOverride = await applyNeverShippableOverride(
            {
              id: item.id,
              title: item.title,
              description: item.description,
              category: item.category,
              ebayShippingOverride: item.ebayShippingOverride,
              packageConfirmedByOrganizer: (item as any).packageConfirmedByOrganizer,
            },
            { persist: false }
          );
          const feeShippingOverride = feeOverride?.pickupOnlyForced ? 'LOCAL_PICKUP_ONLY' : item.ebayShippingOverride;

          // Same card refusal as the real push, using the stored or pinned category only (no writes).
          if (item.card) {
            const feeCardCategoryId = item.ebayCategoryId || getPinnedCardCategory(item.card)?.id || null;
            if (isPinnedCardCategoryId(feeCardCategoryId)) {
              const feeCoin = await resolveCoinConditionOverride(feeCardCategoryId ?? '99', {
                title: item.title,
                description: item.description,
                tags: item.tags,
                card: item.card,
              });
              if (feeCoin.status === 'unresolved') {
                results.push({
                  itemId: item.id,
                  sku: feeSku,
                  status: 'error',
                  code: 'CARD_CONDITION_UNRESOLVED',
                  message: `This card was not sent to eBay: ${feeCoin.reason}. Fix the grader, grade or condition on the item and push again.`,
                });
                continue;
              }
            }
          }

          // Same price resolution as the real push (organizer price wins, null defaults to 0.99).
          let feePrice = 0.99;
          if (item.price && Number(item.price) > 0) {
            feePrice = Number(item.price);
          } else if (item.aiSuggestedPrice) {
            feePrice = Number(item.aiSuggestedPrice);
          } else if (item.estimatedValue) {
            feePrice = Number(item.estimatedValue);
          }

          // Books: look the ISBN up for the guard below, but keep it in memory only (no Item write).
          const feeIsBook =
            item.ebayCategoryId === '261186' ||
            (typeof item.ebayCategoryName === 'string' && /book/i.test(item.ebayCategoryName));
          let feeIsbn: string | null = item.isbn;
          if (feeIsBook && (feeIsbn == null || String(feeIsbn).trim() === '')) {
            try {
              const feeResolved = await resolveBookIsbn({ title: item.title, brand: item.brand, isbn: item.isbn, tags: item.tags });
              if (feeResolved?.isbn) feeIsbn = feeResolved.isbn;
            } catch (e: any) {
              console.warn('[eBay FeeCheck] ISBN lookup failed for item', item.id, e?.message || e);
            }
          }

          const feeGuardError = validateItemForEbayPublish({
            price: feePrice,
            packageWeightOz: item.packageWeightOz,
            aiPackageWeightOz: item.aiPackageWeightOz,
            packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
            packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
            packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
            packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
            ebayShippingOverride: feeShippingOverride,
            isbn: feeIsbn,
            isBookCategory: feeIsBook,
          });
          if (feeGuardError) {
            results.push({
              itemId: item.id,
              sku: feeSku,
              status: 'error',
              code: feeGuardError.code,
              message: feeGuardError.message,
            });
            continue;
          }

          if (!item.ebayOfferId) {
            results.push({
              itemId: item.id,
              sku: feeSku,
              status: 'error',
              code: 'EBAY_OFFER_NOT_CREATED',
              message:
                'eBay fees cannot be shown yet because this item has not been prepared for eBay. The fee check never creates a listing.',
            });
            continue;
          }

          const feeQuote = await checkEbayListingFee(item.ebayOfferId, accessToken);
          results.push({
            itemId: item.id,
            sku: feeSku,
            ebayListingId: null,
            status: 'fee_checked',
            feeCheck: feeQuote,
          });
          continue;
        }

        const sku = buildCustomLabel(item.id, organizer, item);

        // The items were read before the first one was pushed, and a long push runs for minutes. Read this one's stock
        // again so an item that has sold since is skipped and the quantity sent is the current one.
        const current = await prisma.item.findUnique({
          where: { id: item.id },
          select: { status: true, stockTotal: true, stockSold: true },
        });
        if (current && current.status && current.status !== 'AVAILABLE') {
          results.push({
            itemId: item.id,
            sku,
            status: 'error',
            code: 'ITEM_NOT_AVAILABLE',
            message: 'This item is no longer available, so it was not sent to eBay.',
          });
          continue;
        }
        if (current && !bundleLot && typeof current.stockSold === 'number') {
          item.stockTotal = current.stockTotal;
          item.stockSold = current.stockSold;
        }

        // Never-shippable structural classification (tankless water heater, RO/whole-
        // house filtration, water softener, etc.) -- persisted, kept as-is. Split out of
        // the old combined resolvePublishPackageWeight() (package-estimation isolation
        // ADR, 2026-08-05): the weight/dims ESTIMATE half of that function is no longer
        // called here at all -- validateItemForEbayPublish's Guard 2 unconditionally
        // blocks any item where packageConfirmedByOrganizer !== true, and this call only
        // ever ran for items with no weight yet (which are, by construction, always
        // unconfirmed) -- so the old auto-fill-then-persist never changed whether this
        // push succeeded, it only left a phantom, unmeasured weight in the Item row.
        const overrideResult = await applyNeverShippableOverride({
          id: item.id,
          title: item.title,
          description: item.description,
          category: item.category,
          ebayShippingOverride: item.ebayShippingOverride,
          packageConfirmedByOrganizer: (item as any).packageConfirmedByOrganizer,
        });
        if (overrideResult?.pickupOnlyForced) {
          // applyNeverShippableOverride already persisted ebayShippingOverride to the DB;
          // mirror it in-memory so the routing call right below and the pre-publish guard
          // both see pickup-only on THIS request instead of a stale null override.
          (item as any).ebayShippingOverride = 'LOCAL_PICKUP_ONLY';
        }

        // Resolve policies for this item based on organizer's routing configuration
        const routing = await resolvePoliciesForItem(
          organizer.id,
          {
            id: item.id,
            packageWeightOz: item.packageWeightOz,
            packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
            packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
            packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
            packageType: item.packageType,
            ebayShippingClassification: item.ebayShippingClassification,
            ebayCategoryId: item.ebayCategoryId,
            category: item.category,
            ebayShippingOverride: item.ebayShippingOverride,
            ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId,
            price: item.price ?? null,
            packageConfirmedByOrganizer: (item as any).packageConfirmedByOrganizer,
            // A bulk lot bundle weighs well over 3 oz and lists in a category the envelope does not cover; this makes
            // the refusal explicit instead of relying on those two facts (ADR-136 Addendum C).
            neverStandardEnvelope: bundleLot,
          },
          { fetchFulfillmentPolicies: getFulfillmentPoliciesOnce, fromZip: sale.zip || null }
        );

        if ('error' in routing) {
          // Record per-item error, skip this item, continue with next
          results.push({
            itemId: item.id,
            sku,
            status: 'error',
            code: routing.code,
            message: routing.message,
          });
          continue;
        }

        // Resolve categoryId in this order:
        // 1. Stored ebayCategoryId (from eBay import — always a valid leaf)
        // 2. eBay Taxonomy API getCategorySuggestions by title — returns a leaf,
        //    cache it back to the item so future pushes skip the API call
        // 3. Static name→ID map (last resort; may land on a branch → 25021)
        let categoryId: string | null = item.ebayCategoryId || null;
        // ADR-134 #643: a card record in a pinned game (SINGLE product) uses its pinned eBay category before
        // any title-based suggestion, and never overrides a category the organizer or an import already set.
        // The id is persisted (name only when known) and mirrored onto the in-memory item so the self-heal
        // below, which reads item.ebayCategoryId, sees the same category.
        if (!categoryId) {
          const pinnedCardCategory = getPinnedCardCategory(item.card);
          if (pinnedCardCategory) {
            categoryId = pinnedCardCategory.id;
            item.ebayCategoryId = pinnedCardCategory.id;
            if (pinnedCardCategory.name) item.ebayCategoryName = pinnedCardCategory.name;
            await prisma.item.update({
              where: { id: item.id },
              data: {
                ebayCategoryId: pinnedCardCategory.id,
                ...(pinnedCardCategory.name ? { ebayCategoryName: pinnedCardCategory.name } : {}),
              },
            });
          }
        }
        if (!categoryId) {
          // Domain-aware resolve (ADR 2026-06-14): pass item.category as the domain
          // hint so an aquarium pump lands under Pet Supplies, not Fishing.
          const resolved = await suggestEbayCategoryForTitle(item.title, item.category);
          if (resolved) {
            categoryId = resolved.categoryId;
            // Cache — idempotent, cheap, avoids repeated API calls on re-push.
            // Persist BOTH id + name so the resolved category is visible in edit-item.
            await prisma.item.update({
              where: { id: item.id },
              data: { ebayCategoryId: resolved.categoryId, ebayCategoryName: resolved.categoryName },
            });
          }
        }

        // Resolve condition: grade → inventory enum → remap to category-accepted value
        // Pass item.condition so organizer-set USED/REFURBISHED override S→NEW mapping
        const desiredCondition = mapGradeToInventoryCondition(item.conditionGrade, item.condition);
        let ebayCondition = await ensureConditionValidForCategory(
          desiredCondition,
          categoryId ?? '99'
        );
        console.log(
          `[eBay Push] ${item.title.slice(0, 40)} → category=${categoryId} condition=${ebayCondition} (grade=${item.conditionGrade || 'none'})`
        );
        // eBay Coin/Card Condition Requirements (2026-09-05): categories like Coins &
        // Paper Money require a structured `conditionDescriptors` field alongside
        // `condition` -- a separate mechanism from item-specific aspects (errorId
        // 25064 otherwise). Checks BOTH Graded and Ungraded policies and detects real
        // grading-service text (PCGS/NGC/etc.) in the item's own title/description/
        // tags first, so a professionally certified coin is never silently force-fit
        // into the Ungraded bucket -- it OVERRIDES ebayCondition when the item's own
        // text indicates the other bucket applies. 'not_applicable' means this
        // category has no such policy at all (the vast majority) -- full no-op.
        // 'unresolved' means the policy applies but couldn't be confidently satisfied
        // (e.g. a grading service was named but no parseable grade) -- proceeds with
        // the original condition/no descriptors, same as before this fix existed;
        // the item will 25064 and land in ebayNeedsReview for manual review rather
        // than risk a fabricated or misdescribed condition.
        let conditionDescriptors: EbayConditionDescriptorPayload[] | undefined;
        const coinResolution = await resolveCoinConditionOverride(categoryId ?? '99', {
          title: item.title,
          description: item.description,
          tags: item.tags,
          card: item.card,
        });
        if (coinResolution.status === 'resolved') {
          if (ebayCondition !== coinResolution.condition) {
            console.log(
              `[eBay Push] ${item.title.slice(0, 40)} → coin/card condition override: ${ebayCondition} → ${coinResolution.condition}`
            );
          }
          ebayCondition = coinResolution.condition;
          // toConditionDescriptorPayload copies coin descriptors unchanged and appends a graded card's
          // certification number (27503, additionalInfo).
          conditionDescriptors = toConditionDescriptorPayload(coinResolution);
        } else if (coinResolution.status === 'unresolved') {
          console.warn(`[eBay Push] ${item.title.slice(0, 40)} → coin/card condition policy applies but unresolved: ${coinResolution.reason}`);
          // ADR-134 #643: a CARD in a pinned card category is never published without resolved descriptors.
          // A graded slab whose grader or grade cannot be mapped must not go out as ungraded, and an
          // unresolved ungraded card would only fail at eBay with errorId 25064. Refuse it here with a
          // clear message (same per-item error shape as the routing and pre-publish guards) and move on.
          if (item.card && isPinnedCardCategoryId(categoryId)) {
            results.push({
              itemId: item.id,
              sku,
              status: 'error',
              code: 'CARD_CONDITION_UNRESOLVED',
              message: `This card was not sent to eBay: ${coinResolution.reason}. Fix the grader, grade or condition on the item and push again.`,
            });
            continue;
          }
        }

        // Determine price — organizer-set price always wins.
        // AI suggestions (aiSuggestedPrice, estimatedValue) are fallbacks only
        // for items the organizer never priced. Fixed 2026-04-14: prior ordering
        // sent AI guess to eBay even when organizer had set an explicit price
        // (Patrick: $285 saved, $169.09 on eBay from aiSuggestedPrice override).
        let price = 0.99;
        if (item.price && Number(item.price) > 0) {
          price = Number(item.price);
        } else if (item.aiSuggestedPrice) {
          price = Number(item.aiSuggestedPrice);
        } else if (item.estimatedValue) {
          price = Number(item.estimatedValue);
        }

        // Pre-publish validation guards (2026-07-16): catch eBay 25016 (sub-$0.99)
        // and 25101 (shippable item with no package weight) with a clear, upfront
        // message BEFORE creating/publishing the offer. Validates the FINAL resolved
        // price (so a null price defaulting to 0.99 is never blocked). Records a
        // per-item error and skips, matching the existing routing-error pattern.
        // ADR-089: JIT ISBN resolve for legacy Books items with no ISBN (covers items tagged
        // before auto-ISBN). Fires only for Books-family categories with an empty ISBN.
        const isBookCategory =
          item.ebayCategoryId === '261186' ||
          (typeof item.ebayCategoryName === 'string' && /book/i.test(item.ebayCategoryName));
        if (isBookCategory && (item.isbn == null || String(item.isbn).trim() === '')) {
          try {
            const resolved = await resolveBookIsbn({ title: item.title, brand: item.brand, isbn: item.isbn, tags: item.tags });
            if (resolved?.isbn) {
              const catalogSuggestions = { source: 'openLibrarySearch', sources: ['openLibrarySearch'], fields: { isbn: { value: resolved.isbn, source: 'openLibrarySearch', confidence: resolved.confidence } }, suggestedAt: new Date().toISOString() };
              await prisma.item.update({ where: { id: item.id }, data: { isbn: resolved.isbn, catalogSuggestions } });
              item.isbn = resolved.isbn;
              console.log('[auto-isbn] item=%s isbn=%s source=%s confidence=%s', item.id, resolved.isbn, 'openLibrarySearch', resolved.confidence);
            }
          } catch (e: any) {
            console.warn('[auto-isbn] JIT resolve failed for item', item.id, e?.message || e);
          }
        }
        const prePublishError = validateItemForEbayPublish({
          price,
          packageWeightOz: item.packageWeightOz,
          aiPackageWeightOz: item.aiPackageWeightOz,
          // Read the DB-selected flag, NOT the in-memory value the auto-resolve above
          // may have prefilled — an estimate never counts as organizer confirmation.
          packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
          packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
          packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
          packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
          ebayShippingOverride: item.ebayShippingOverride,
          isbn: item.isbn,
          isBookCategory,
        });
        if (prePublishError) {
          results.push({
            itemId: item.id,
            sku,
            status: 'error',
            code: prePublishError.code,
            message: prePublishError.message,
          });
          continue;
        }

        // Prepare photo URLs
        const photos = item.photoUrls.map((url: string) => {
          if (photoMode === 'clean') {
            return url;
          }
          if (canRemoveWatermark(organizer)) {
            return url; // TEAMS with toggle: return clean URL
          }
          return getWatermarkedUrlWithQR(url, item.id, true, item.qrAssetReady); // QR+name watermark default
        });

        // Generate + store this item's QR overlay asset on Cloudinary once (fire-and-forget,
        // never awaited/blocking) so subsequent calls can use the short public_id instead of
        // re-deriving the external QR-service URL on every photo.
        if (item.qrAssetReady === false) {
          ensureQrCodeAsset(item.id).catch(() => {});
        }

        // Step 1: Create or replace inventory item
        const inventoryPath = encodeURIComponent(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`);
        const inventoryUrl = ebayProxyUrl(inventoryPath);
        // Build aspects: start with user-provided tags, then auto-fill any
        // REQUIRED aspects the category demands (prevents errorId 25002
        // "The item specific X is missing").
        const userAspects = buildAspects(item.tags);
        // ADR-134 #643: for a card, fill Game, Set, Card Name, Card Number, Finish, Language and Manufacturer
        // from the card record BEFORE fillRequiredAspects. Organizer tag aspects win on conflict, and
        // fillRequiredAspects keeps any aspect already present. getRequiredAspectsForCategory is cached, so
        // the second lookup inside fillRequiredAspects costs nothing. Non-card items skip this entirely.
        const cardSeededAspects = item.card
          ? mergeCardAspects(
              userAspects,
              buildCardAspects(item.card, await getRequiredAspectsForCategory(categoryId ?? '99'))
            )
          : userAspects;
        let aspects = await fillRequiredAspects(cardSeededAspects, categoryId ?? '99', {
          title: item.title,
          tags: item.tags,
          description: item.description,
          brand: item.brand,
          mpn: item.mpn,
        });
        // Guarantee organizer-set product identifiers reach eBay's item-specifics
        // (aspects) regardless of whether fillRequiredAspects ran. The Taxonomy API
        // (getRequiredAspectsForCategory) can return null on timeout/failure, in which
        // case fillRequiredAspects bails and the top-level product.brand field alone is
        // NOT treated by eBay as the "Brand" item-specific — causing errorId 25002
        // "The item specific Brand is missing." Inject Brand/MPN into aspects when the
        // organizer set them and fillRequiredAspects did not already choose a value
        // (case-insensitive key check — never overwrite a keyword/Unbranded value it set).
        if ((item.brand && item.brand.trim()) || (item.mpn && item.mpn.trim())) {
          const aspectsObj: Record<string, string[]> = aspects ?? {};
          const hasKey = (key: string): boolean =>
            Object.keys(aspectsObj).some((k) => k.toLowerCase() === key.toLowerCase());
          if (item.brand && item.brand.trim() && !hasKey('Brand')) {
            aspectsObj['Brand'] = [item.brand.trim()];
          }
          if (item.mpn && item.mpn.trim() && !hasKey('MPN')) {
            aspectsObj['MPN'] = [item.mpn.trim()];
          }
          aspects = aspectsObj;
        }
        // Brand+MPN pairing (evidence 2026-06-13, errorId 25002 param BrandMPN):
        // eBay categories that require Brand reject with "Input data for tag
        // <BrandMPN> is invalid or missing" unless MPN is ALSO present. Setting
        // Brand alone is NOT enough. Whenever aspects ends up with a Brand key
        // (case-insensitive) but no MPN key, inject MPN ('Does Not Apply' is
        // eBay's accepted placeholder when there's no real part number).
        if (aspects) {
          const hasAspect = (key: string): boolean =>
            Object.keys(aspects!).some((k) => k.toLowerCase() === key.toLowerCase());
          if (hasAspect('Brand') && !hasAspect('MPN')) {
            aspects['MPN'] = [item.mpn?.trim() || 'Does Not Apply'];
          }
        }
        // ADR-089: ISBN is a REQUIRED item-specific aspect for eBay Books (category 261186).
        // product.isbn alone does NOT satisfy it — the aspect must be set explicitly. This is
        // the actual switch that clears errorId 25002 "The ISBN field is missing." Harmless on
        // non-book categories that don't read the aspect; overrides any "Does Not Apply" default.
        if (item.isbn && item.isbn.trim()) {
          const isbnAspects: Record<string, string[]> = aspects ?? {};
          isbnAspects['ISBN'] = [item.isbn.trim()];
          aspects = isbnAspects;
        }
        // FCC ID (eBay requirement effective 2026-10-13): send the organizer/photo-captured FCC ID as the
        // "FCC ID" item specific, but ONLY when it is non-empty AND the category's aspects (Commerce Taxonomy,
        // verified 2026-10-10: aspect name "FCC ID", STRING, FREE_TEXT, optional) actually include it. Never
        // sends empty or invented values, never overwrites an aspect already set from tags, and never blocks
        // publish (eBay enforces).
        // Shared with the live-edit push (utils/ebayFccAspect.ts) so both paths apply identical rules.
        if (item.fccId && item.fccId.trim()) {
          const fccAspects: Record<string, string[]> = aspects ?? {};
          const fccResult = await applyFccIdAspect(fccAspects, item.fccId, categoryId ?? '99', getRequiredAspectsForCategory, { overwrite: false });
          if (fccResult.status === 'lookup_failed') {
            console.warn(`[eBay Publish] FCC ID aspect lookup failed (non-fatal): ${fccResult.error}`);
          } else if (fccResult.status === 'applied' || fccResult.status === 'kept_existing') {
            aspects = fccAspects;
          }
        }
        const sanitizedDescription = sanitizeDescriptionForEbay(item.description);
        // Bug #424: replace ALL occurrences of {{DESCRIPTION}} in the organizer's template.
        // String.replace() with a string arg only replaces the first match; split/join is
        // equivalent to replaceAll and works across all Node versions.
        // Defined here (before inventoryPayload) so both the inventory item description
        // and the offer listingDescription use the same resolved value.
        const applyDescTemplate = (template: string, desc: string): string =>
          template.includes('{{DESCRIPTION}}')
            ? template.split('{{DESCRIPTION}}').join(desc)
            : template + (desc ? `\n\n${desc}` : '');
        const resolvedDescription = routing.descriptionHtml
          ? applyDescTemplate(routing.descriptionHtml, sanitizedDescription)
          : sanitizedDescription;
        // Resolve product.brand: prefer organizer-set item.brand, fall back to whatever
        // fillRequiredAspects injected into aspects (AI/category-matched Brand).
        // product.brand must be set alongside aspects.Brand or eBay rejects BrandMPN
        // pair (errorId 25002, confirmed 2026-06-30: aspects.Brand alone is not enough).
        const resolvedProductBrand: string | null = (() => {
          if (item.brand && item.brand.trim()) return item.brand.trim();
          if (aspects) {
            const brandKey = Object.keys(aspects).find((k) => k.toLowerCase() === 'brand');
            const val = brandKey ? aspects[brandKey]?.[0] : null;
            if (val && val.toLowerCase() !== 'unbranded') return val;
          }
          return null;
        })();
        const conditionDescriptionText = buildConditionDescription(item);
        const inventoryPayload: Record<string, unknown> = {
          product: {
            title: item.title.substring(0, 80),
            description: resolvedDescription,
            imageUrls: photos,
            ...(aspects ? { aspects } : {}),
            ...(resolvedProductBrand ? { brand: resolvedProductBrand } : {}),
            // Brand+MPN pairing: when brand is sent but no real MPN exists, send
            // 'Does Not Apply' (eBay's accepted placeholder). Sending brand alone
            // triggers errorId 25002 <BrandMPN> on Brand-requiring categories.
            // Use resolvedProductBrand (not item.brand) so the fallback fires even
            // when brand was sourced from aspects rather than item.brand directly.
            ...(item.mpn
              ? { mpn: item.mpn }
              : resolvedProductBrand
                ? { mpn: 'Does Not Apply' }
                : {}),
            ...(item.upc ? { upc: [item.upc] } : {}),
            ...(item.ean ? { ean: [item.ean] } : {}),
            ...(item.isbn ? { isbn: [item.isbn] } : {}),
            ...(item.ebayEpid ? { epid: item.ebayEpid } : {}),
            ...(item.ebaySubtitle ? { subtitle: item.ebaySubtitle } : {}),
          },
          condition: ebayCondition,
          ...(conditionDescriptors ? { conditionDescriptors } : {}),
          ...(conditionDescriptionText ? { conditionDescription: conditionDescriptionText } : {}),
          availability: {
            shipToLocationAvailability: {
              // ADR-085 Track B: real remaining stock, not a hardcoded 1.
              // Floors at 1 -- eBay's Inventory API rejects quantity 0 on an
              // active/publishing offer; a fully-sold item is withdrawn via
              // endEbayListingIfExists rather than pushed with quantity 0.
              quantity: Math.max((item.stockTotal ?? 1) - item.stockSold, 1),
            },
          },
          ...(item.packageWeightOz ? {
            packageWeightAndSize: {
              weight: { unit: 'OUNCE', value: Number(item.packageWeightOz) },
              ...(item.packageLengthIn && item.packageWidthIn && item.packageHeightIn ? {
                dimensions: {
                  unit: 'INCH',
                  length: Number(item.packageLengthIn),
                  width: Number(item.packageWidthIn),
                  height: Number(item.packageHeightIn),
                },
              } : {}),
              // eBay packageType is a strict enum — drop the field if value isn't on the allowlist (avoids err 2004).
              // Also suppress packageType when routing via LSAS calculated shipping (routingReason='calculated-default'):
              // LSAS computes rates from weight+dims alone and rejects incompatible packageType values (err 216314).
              ...((): { packageType?: string } => {
                // LSAS-validated auto policies (calculated + FVF flat-rate buckets) reject
                // box/envelope packageType values incompatible with the weight/dims — e.g.
                // MAILING_BOX for an ~11lb parcel → errorId 25101 / err:216305 MailingBoxes
                // (proven via live eBay API, S975). Weight + dims are sufficient for these
                // paths, so strip packageType. This is why a pump that listed fine via the
                // calculated path failed once it routed through the new flat-rate path.
                const rr = routing.routingReason || '';
                if (
                  rr === 'calculated-default' ||
                  rr.startsWith('calculated') ||
                  rr.startsWith('fvf-flat') ||
                  rr.startsWith('tier-gap-fvf-flat')
                ) {
                  return {};
                }
                const valid = new Set([
                  'LETTER','BULKY_GOODS','CARAVAN','CARS','EUROPALLET','EXPANDABLE_TOUGH_BAGS',
                  'EXTRA_LARGE_PACK','FURNITURE','INDUSTRY_VEHICLES','LARGE_CANADA_POSTBOX',
                  'LARGE_CANADA_POST_BUBBLE_MAILER','LARGE_ENVELOPE','MAILING_BOX',
                  'MEDIUM_CANADA_POST_BOX','MEDIUM_CANADA_POST_BUBBLE_MAILER','MOTORBIKES',
                  'ONE_WAY_PALLET','PACKAGE_THICK_ENVELOPE','PADDED_BAGS',
                  'PARCEL_OR_PADDED_ENVELOPE','ROLL','SMALL_CANADA_POST_BOX',
                  'SMALL_CANADA_POST_BUBBLE_MAILER','TOUGH_BAGS','UPS_LETTER',
                  'USPS_FLAT_RATE_ENVELOPE','USPS_LARGE_PACK','VERY_LARGE_PACK',
                  'WINE_PRESENTATION_BOX',
                ]);
                const pt = item.packageType ? String(item.packageType).trim().toUpperCase().replace(/\s+/g, '_') : '';
                if (pt && valid.has(pt)) return { packageType: pt };
                if (item.packageType) console.warn(`[eBay InventoryPayload] dropping invalid packageType="${item.packageType}" (not in eBay enum)`);
                return {};
              })(),
            },
          } : {}),
        };

        const { res: inventoryResponse, boxRefused } = await putInventoryWithBoxFallback(
          inventoryPayload,
          (body) =>
            fetch(inventoryUrl, {
              method: 'PUT',
              headers: {
                ...ebayUserHeaders(accessToken),
                ...ebayProxyHeaders(),
              },
              body: JSON.stringify(body),
            }),
          () =>
            isCalculatedShippingPolicy(() =>
              fetch(ebayProxyUrl(`/sell/account/v1/fulfillment_policy/${routing.fulfillmentPolicyId}`), {
                headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() },
              })
            )
        );

        if (!inventoryResponse.ok && inventoryResponse.status !== 204) {
          const errorData = await inventoryResponse.text();
          console.error(`[eBay] Inventory creation failed: ${inventoryResponse.status} ${errorData}`);
          const invErrMsg = parseEbayErrorMessage(errorData);
          results.push({
            itemId: item.id,
            sku,
            ebayListingId: null,
            status: 'error',
            error: 'INVENTORY_CREATION_FAILED',
            // Root-cause fix (S1184): include eBay's real error text instead of a
            // bare HTTP status code.
            message: boxRefused
              ? BOX_REFUSED_MESSAGE
              : invErrMsg
              ? `eBay rejected this listing: ${invErrMsg}`
              : `Failed to create inventory item: ${inventoryResponse.status}`,
          });
          continue;
        }

        // Track successful API call toward daily limit
        trackEbayCall();

        // Verify the condition actually stuck on the inventory_item (diagnostic —
        // PUT can return 204 but eBay may silently reject condition changes on
        // pre-existing SKUs from prior failed pushes).
        try {
          const verifyRes = await fetch(inventoryUrl, {
            headers: ebayUserHeaders(accessToken),
          });
          if (verifyRes.ok) {
            trackEbayCall();
            const verifyData = (await verifyRes.json()) as { condition?: string };
            // Only a mismatch is worth a log line; a matching condition is the normal case.
            if (verifyData.condition !== ebayCondition) {
              console.warn(
                `[eBay InventoryVerify] ${sku}: condition did not stick, sent=${ebayCondition} stored=${verifyData.condition || 'null'}`
              );
            }
          }
        } catch (err) {
          console.warn('[eBay InventoryVerify] error:', err);
        }

        // Step 2: Upsert offer — find existing or create new, then update price/policies
        // resolvedDescription was computed above (Bug #424) and already has the
        // organizer's description template applied with all {{DESCRIPTION}} tokens
        // replaced. Use it directly for the offer's listingDescription as well.
        const finalDescription = resolvedDescription;

        const offerPayload: Record<string, unknown> = {
          sku,
          marketplaceId: 'EBAY_US',
          format: 'FIXED_PRICE',
          // P1 fix (S1050 BQ): eBay defaults includeCatalogProductDetails to true and
          // silently overrides organizer/app-computed Brand with its own catalog-matched
          // product data (confirmed live: MXL microphone push got Brand="Access", wrong).
          // Explicitly disabled so our computed item specifics always win.
          includeCatalogProductDetails: false,
          pricingSummary: {
            price: {
              currency: 'USD',
              value: price.toFixed(2),
            },
          },
          categoryId,
          listingDuration: 'GTC',
          merchantLocationKey,
          listingPolicies: {
            paymentPolicyId: routing.paymentPolicyId,
            fulfillmentPolicyId: routing.fulfillmentPolicyId,
            returnPolicyId: routing.returnPolicyId,
          },
          ...(finalDescription ? { listingDescription: finalDescription } : {}),
          // Best Offer thresholds (2026-10-28): the stored dollar amounts are never moved by
          // a markdown, so they can sit at or above the current price, which eBay rejects on
          // offer create AND update. buildBestOfferTerms sends them only when valid for this
          // price and otherwise uses the same safe pair as ebayPriceRevisionService's repair.
          // Stored data is not changed. Used by both the PUT (update) and POST (create) below.
          ...(item.allowBestOffer ? {
            bestOfferTerms: buildBestOfferTerms(price, item.bestOfferAutoAcceptAmt, item.bestOfferMinimumAmt),
          } : {}),
          // Secondary category (evidence 2026-06-13, errorId 25005 param
          // SECONDARY_CATEGORY_ID "category selected is not a leaf category"):
          // eBay rejects any non-leaf secondary category. Only emit
          // item.ebaySecondaryCategoryId when it's a non-empty LEAF id that is
          // NOT a known root ('1' Collectibles, '20081' Antiques, '14339' Crafts)
          // and differs from the primary categoryId. The SECONDARY_CATEGORY_MAP
          // tag→category branch is DISABLED — that map produced only root
          // categories, so every tagged item failed to publish with 25005.
          ...(item.ebaySecondaryCategoryId &&
            typeof item.ebaySecondaryCategoryId === 'string' &&
            item.ebaySecondaryCategoryId.trim() &&
            !['1', '20081', '14339'].includes(item.ebaySecondaryCategoryId.trim()) &&
            item.ebaySecondaryCategoryId.trim() !== categoryId
            ? { secondaryCategoryId: item.ebaySecondaryCategoryId.trim() }
            : {}),
        };

        // Resolve existing offerId: use stored value or look up by SKU on eBay
        let offerId: string | null = item.ebayOfferId || null;
        let existingOfferCategoryId: string | null = null;
        let existingOfferStatus: string | null = null;

        if (!offerId) {
          const getOfferRes = await fetch(
            `${frontendUrl}/api/proxy/ebay?path=${encodeURIComponent(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`)}`,
            {
              headers: {
                ...ebayUserHeaders(accessToken),
                ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {}),
              },
            }
          );
          if (getOfferRes.ok) {
            const getOfferData = (await getOfferRes.json()) as any;
            const existing = getOfferData.offers?.[0];
            if (existing) {
              offerId = existing.offerId;
              existingOfferCategoryId = existing.categoryId || null;
              existingOfferStatus = existing.status || null;
            }
          }
        } else {
          // Fetch current state of the stored offer so we can compare categoryId
          const getOfferRes = await fetch(
            `${frontendUrl}/api/proxy/ebay?path=${encodeURIComponent(`/sell/inventory/v1/offer/${offerId}`)}`,
            {
              headers: {
                ...ebayUserHeaders(accessToken),
                ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {}),
              },
            }
          );
          if (getOfferRes.ok) {
            const getOfferData = (await getOfferRes.json()) as any;
            existingOfferCategoryId = getOfferData.categoryId || null;
            existingOfferStatus = getOfferData.status || null;
          }
        }

        // If an existing UNPUBLISHED offer has a different categoryId than what we
        // want now (e.g. was created under an old bad branch category), eBay's
        // offer PUT may not cleanly swap it — delete and recreate to avoid 25021.
        if (
          offerId &&
          existingOfferStatus &&
          existingOfferStatus.toUpperCase() !== 'PUBLISHED' &&
          existingOfferCategoryId &&
          existingOfferCategoryId !== categoryId
        ) {
          console.log(
            `[eBay Offer] stale category detected: offer=${offerId} had=${existingOfferCategoryId} want=${categoryId} — deleting + recreating`
          );
          await fetch(`${frontendUrl}/api/proxy/ebay?path=${encodeURIComponent(`/sell/inventory/v1/offer/${offerId}`)}`, {
            method: 'DELETE',
            headers: {
              ...ebayUserHeaders(accessToken),
              ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {}),
            },
          });
          offerId = null;
          await prisma.item.update({
            where: { id: item.id },
            data: { ebayOfferId: null },
          });
        }

        // A published offer's PUT is the live revision, so a rejected PUT there is a failed push, never a success.
        const alreadyLive = existingOfferStatus
          ? existingOfferStatus.toUpperCase() === 'PUBLISHED'
          : Boolean(item.ebayListingId);
        let offerUpdateFailed = false;

        if (offerId) {
          // Update existing offer (PUT replaces the offer body)
          const updateRes = await fetch(
            `${frontendUrl}/api/proxy/ebay?path=${encodeURIComponent(`/sell/inventory/v1/offer/${offerId}`)}`,
            {
              method: 'PUT',
              headers: {
                ...ebayUserHeaders(accessToken),
                ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {}),
              },
              body: JSON.stringify(offerPayload),
            }
          );
          if (!updateRes.ok && updateRes.status !== 204) {
            const errText = await updateRes.text();
            console.warn(`[eBay] Offer update failed item=${item.id} live=${alreadyLive}: ${updateRes.status} ${errText}`);
            offerUpdateFailed = true;
            if (alreadyLive) {
              // Publishing an already published offer answers OK without changing anything, so stop here.
              if (!item.ebayOfferId) {
                await prisma.item.update({ where: { id: item.id }, data: { ebayOfferId: offerId } });
              }
              const reason = parseEbayErrorMessage(errText) ?? `HTTP ${updateRes.status}`;
              results.push({
                itemId: item.id,
                sku,
                ebayListingId: null,
                status: 'error',
                error: 'OFFER_UPDATE_FAILED',
                message: `eBay rejected the price and shipping update, so those did not change on the live listing. eBay said: ${reason}`,
              });
              continue;
            }
            // Not published yet: the existing offer may still be publishable. The live shipping is checked below.
          } else {
            trackEbayCall();
          }
        } else {
          // Create new offer
          const createRes = await fetch(`${frontendUrl}/api/proxy/ebay?path=/sell/inventory/v1/offer`, {
            method: 'POST',
            headers: {
              ...ebayUserHeaders(accessToken),
              ...(proxySecret ? { 'X-Proxy-Secret': proxySecret } : {}),
            },
            body: JSON.stringify(offerPayload),
          });
          if (!createRes.ok) {
            const errText = await createRes.text();
            console.error(`[eBay] Offer creation failed: ${createRes.status} ${errText}`);
            const offerErrMsg = parseEbayErrorMessage(errText);
            results.push({
              itemId: item.id,
              sku,
              ebayListingId: null,
              status: 'error',
              error: 'OFFER_CREATION_FAILED',
              // Root-cause fix (S1184): include eBay's real error text (e.g. an
              // invalid fulfillmentPolicyId) instead of a bare HTTP status code.
              message: offerErrMsg
                ? `eBay rejected this listing: ${offerErrMsg}`
                : `Failed to create offer: ${createRes.status}`,
            });
            continue;
          }
          trackEbayCall();
          const createData = (await createRes.json()) as any;
          offerId = createData.offerId;
        }

        // Store offerId + the in-stock number as the ebayQuantityAvailable MIRROR ("last quantity confirmed on eBay").
        // 2026-10-13 (single inventory number): based on inStockOf WITHOUT a floor at 1. The payload above floors at 1 because
        // eBay rejects quantity 0 on a publishing offer, but the mirror must never turn a real 0 into a 1: at 0 the stock sync
        // ends the listing instead of leaving a phantom unit on eBay.
        await prisma.item.update({
          where: { id: item.id },
          data: {
            ebayOfferId: offerId,
            ebayQuantityAvailable: inStockOf(item),
          },
        });

        // eBay Queue Mode fix (2026-09-13, ADR-115 follow-up): Patrick confirmed
        // Queue Mode is PRO/TEAMS-only (matching this function's own tier gate
        // above), so it's now safe for the queue-add endpoint to call this exact
        // pipeline instead of a duplicated one. queueOnly stops here, right after
        // the offer is created and ebayOfferId is persisted, instead of publishing
        // immediately -- the item goes back into ebayQueuedAt so
        // ebayListingQueueCron.ts's existing Phase A fill (live fee-check, then
        // publish) picks it up on its own schedule. This closes the "manually-
        // queued items have no ebayOfferId and can never publish" gap (ADR-115
        // Dev Handoff, 2026-09-11).
        // Manual push panel pre-flight fee check: handled entirely by the read-only block at the top of this
        // loop, which never reaches this point. The branch below is a defensive guard only (a future
        // refactor must not be able to turn a fee check into a push). It deliberately does NOT set
        // ebayQueuedAt, so a fee check can never enroll an item in ebayListingQueueCron.ts's Phase A fill.
        if (feeCheckOnly) {
          const feeCheck = offerId
            ? await checkEbayListingFee(offerId, accessToken)
            : ({ status: 'unknown', reason: 'offerId missing after create/update' } as const);
          results.push({
            itemId: item.id,
            sku,
            ebayListingId: null,
            status: 'fee_checked',
            feeCheck,
          });
          continue;
        }

        if (queueOnly) {
          await prisma.item.update({
            where: { id: item.id },
            data: { ebayQueuedAt: new Date(), ebayFeeBlocked: false },
          });
          results.push({
            itemId: item.id,
            sku,
            ebayListingId: null,
            status: 'queued',
            message: 'Offer created: queued for eBay Queue Mode to publish once a free listing slot is confirmed.',
          });
          continue;
        }

        // ADR-115: check whether publishing this item would incur a real eBay
        // insertion fee. Per Patrick's decision (2026-09-11), bulk manual pushes
        // are NOT blocked on this — clearly surfacing the fee in the per-item
        // result is the requirement, not preventing the push. offerId is typed
        // `string | null` and every non-`continue` path above sets it to a real
        // value, but TS doesn't narrow that through the `any`-typed
        // createData.offerId assignment, so guard explicitly.
        const manualFeeCheck = offerId
          ? await checkEbayListingFee(offerId, accessToken)
          : ({ status: 'unknown', reason: 'offerId missing after create/update' } as const);

        // Step 3: Publish offer LIVE via the consolidated self-heal loop.
        // (Phase 3, ADR 2026-06-30) — replaces the inline 25021/25005/25101/25002
        // passes. The loop attempts publish → parses eBay errorId → dispatches to the
        // matching healer (which mutates live inventory/offer via shared ctx) → re-attempts,
        // capped at 5 iterations. isUsedFamily is derived from DB item.condition inside
        // the loop (canonical source of truth). currentCondition is threaded/excluded there.
        const healResult = await ebayPublishWithSelfHeal({
          item: {
            id: item.id,
            title: item.title,
            condition: item.condition,
            brand: item.brand,
            mpn: item.mpn,
            ebayCategoryId: item.ebayCategoryId,
            ebayCategoryName: item.ebayCategoryName,
            ebayOfferId: offerId,
            category: item.category,
            tags: item.tags,
            description: item.description,
            card: item.card,
          },
          accessToken,
          sku,
        });

        let ebayListingId: string | null = healResult.listingId;

        if (!healResult.published || !ebayListingId) {
          // S1215 fix: this item's offer was already created + persisted
          // (ebayOfferId set above) before this publish attempt ran, so it is now
          // sitting in the "Pending Publish" half-state regardless of WHY publish
          // failed. Previously ebayNeedsReview was only ever set for the 25005
          // category branch below -- any other failure reason (unhealable errorId,
          // or a network/timeout error now caught in attemptPublish instead of
          // escaping uncaught) left the item silently stuck with no flag
          // distinguishing "never retried" from "retried and still broken".
          // Flagging it here unconditionally lets the stuck-offer retry cron
          // (ebayStuckOfferRetryCron.ts) safely skip items it already tried and
          // failed, instead of hammering a permanently-broken offer every run.
          await prisma.item.update({
            where: { id: item.id },
            data: { ebayNeedsReview: true },
          });
          // 25005 exhausted → surface the manual-category-review result (unchanged UX).
          if (healResult.lastErrorId === '25005') {
            console.warn(`[eBay] Category review needed for ${sku} — organizer must set eBay category manually`);
            results.push({
              itemId: item.id,
              sku,
              ebayListingId: null,
              status: 'category_review_needed',
              error: 'CATEGORY_REVIEW_NEEDED',
              message: 'eBay could not find a valid category for this item. Open the item editor, set the eBay Category, and push again.',
            });
          } else {
            console.error(`[eBay] Publish failed and no listingId found (lastErrorId=${healResult.lastErrorId ?? 'none'}) reason=${healResult.lastErrorMessage ?? 'unknown'}`);
            results.push({
              itemId: item.id,
              sku,
              ebayListingId: null,
              status: 'error',
              error: 'PUBLISH_FAILED',
              // Root-cause fix (S1184): surface eBay's real error text instead of a
              // bare status/errorId — this is what actually renders in the organizer's
              // toast, so a stale/invalid fulfillmentPolicyId (or any other eBay
              // rejection reason) is no longer a silent generic "failed" message.
              message: healResult.lastErrorMessage
                ? withFccIdHint(`eBay rejected this listing: ${healResult.lastErrorMessage}`)
                : `Failed to publish offer${healResult.lastErrorId ? ` (eBay error ${healResult.lastErrorId})` : ''}`,
            });
          }
          continue;
        }
        trackEbayCall();

                // Update item with eBay listing ID; auto-publish on FindA.Sale; clear any prior review flag
        await prisma.item.update({
          where: { id: item.id },
          data: {
            ebayListingId,
            listedOnEbayAt: new Date(),
            // ebayListedAt: first listing timestamp — only set once, never overwritten on relist
            ...(item.ebayListedAt == null ? { ebayListedAt: new Date() } : {}),
            // ADR ebay-renewal-forecasting (2026-09-15): this write persists a
            // live-published listingId (first push, relist, or the 25005 self-heal
            // delete+recreate-offer result flowing through healResult above) — the
            // GTC renewal clock effectively (re)starts here, so the anchor moves
            // alongside listedOnEbayAt every time, not just on first-ever push.
            ebayRenewalAnchorAt: new Date(),
            ebayNeedsReview: false,
            // Auto-publish on FindA.Sale when pushed to eBay — item should not
            // remain on the "review & publish" page after a successful eBay push.
            ...(item.draftStatus !== 'PUBLISHED' ? { draftStatus: 'PUBLISHED' } : {}),
          },
        });

        // A revision (or a publish after a rejected offer update) counts only once the live listing shows the policy.
        if (alreadyLive || offerUpdateFailed) {
          const problem = liveShippingProblem(
            await checkLiveShippingPolicy(accessToken, ebayListingId, routing.fulfillmentPolicyId)
          );
          if (problem) {
            results.push({ itemId: item.id, sku, ebayListingId, status: 'error', error: problem.code, message: problem.message });
            continue;
          }
          await prisma.item.update({
            where: { id: item.id },
            data: { ebayFulfillmentPolicyId: routing.fulfillmentPolicyId },
          });
        }

        if (manualFeeCheck.status === 'free') {
          try {
            await recordFreeEbayInsertion(organizer.id);
          } catch (e: any) {
            console.warn(`[eBay Push] item=${item.id} failed to record free-insertion count (non-fatal):`, e?.message || e);
          }
        }
        const feeWarning =
          manualFeeCheck.status === 'fee'
            ? {
                amount: manualFeeCheck.amount,
                currency: manualFeeCheck.currency,
                message: `This listing incurred a $${manualFeeCheck.amount.toFixed(2)} eBay insertion fee. You're outside your free monthly eBay listing allotment.`,
              }
            : manualFeeCheck.status === 'unknown'
            ? {
                amount: null,
                currency: null,
                message: `Could not confirm whether this listing was within your free eBay allotment (${manualFeeCheck.reason}). It may have incurred a fee.`,
              }
            : null;

        results.push({
          itemId: item.id,
          sku,
          ebayListingId,
          status: 'success',
          ebayUrl: `https://www.ebay.com/itm/${ebayListingId}`,
          publishedAt: new Date(),
          feeWarning,
        });
      } catch (itemError) {
        // Structured per-item error log — captures saleId/itemId/category/reason
        // so push failures are diagnosable without sifting stack traces. The
        // loop continues so one bad item never kills the whole push job.
        const errMsg = itemError instanceof Error ? itemError.message : String(itemError);
        const errStack = itemError instanceof Error ? itemError.stack : undefined;
        console.error(
          `[eBay Push Failed] saleId=${saleId} itemId=${item.id} title="${(item.title || '').slice(0, 60)}" category=${item.ebayCategoryId || 'none'} reason=${errMsg}`
        );
        if (errStack) {
          console.error(`[eBay Push Failed] stack: ${errStack.split('\n').slice(0, 4).join(' | ')}`);
        }
        results.push({
          itemId: item.id,
          sku: buildCustomLabel(item.id, organizer, item),
          ebayListingId: null,
          status: 'error',
          error: 'INTERNAL_ERROR',
          message: `Internal server error processing item: ${errMsg.slice(0, 200)}`,
        });
      }
    }

    // Push history rows (real pushes only: never for the read-only fee check or queue mode).
    //  - A successful push now writes a SUCCESS ItemMarketplacePush row per item (trigger REPUSH), so "last push" is current.
    //  - A re-push that is stopped before anything reaches eBay used to leave only a toast. For an item already on eBay, the
    //    blocked attempt is recorded (same table and wording the Update eBay now path uses). A "needs more information"
    //    block (missing package weight and similar, see ebayPushInformational) is informational, not a failure: it is
    //    flagged `informational` in the response and left out of summary.failed, and every failure count skips it.
    const { flagInformationalResults, recordSalePushHistory, summarizeSalePushResults } = await import('../services/ebayItemPushService');
    flagInformationalResults(results);
    if (!feeCheckOnly && !queueOnly) {
      try {
        await recordSalePushHistory({ results, items: sale.items, organizerId: organizer.id, startedAt: pushStartedAt });
      } catch (historyErr) {
        console.warn('[eBay Push] could not record push history rows (non-fatal):', (historyErr as Error).message);
      }
    }

    // Calculate summary. Informational blocks are reported separately and are not failures.
    const summary = summarizeSalePushResults(results);

    // Increment eBay push counter for successful pushes (includes drafts).
    // Wrapped defensively — if the quota update throws, we still want to
    // return the per-item results so the organizer sees what shipped.
    const successCount = results.filter((r: any) => r.status === 'success' || r.status === 'draft').length;
    if (successCount > 0) {
      try {
        await prisma.organizer.update({
          where: { id: organizer.id },
          data: {
            ebayPushesThisMonth: { increment: successCount },
            ebayPushesResetAt: organizer.ebayPushesResetAt || new Date(), // Initialize if not set
          },
        });
      } catch (quotaErr) {
        const msg = quotaErr instanceof Error ? quotaErr.message : String(quotaErr);
        console.error(
          `[eBay Push Failed] quota update failed (results still returned) organizerId=${organizer.id} successCount=${successCount} reason=${msg}`
        );
      }
    }

    res.json({ results, summary });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    console.error(`[eBay Push Failed] saleId=${req.params.saleId} fatal=${msg}`);
    if (stack) {
      console.error(`[eBay Push Failed] stack: ${stack.split('\n').slice(0, 6).join(' | ')}`);
    }
    if (!res.headersSent) {
      res.status(500).json({ message: 'Failed to push items to eBay', error: msg.slice(0, 200) });
    }
  }
};

// ─── Internal invocation wrapper for eBay Queue Mode ("Add to Queue") ────────
// addToEbayQueue (platformStatsController.ts) needs the exact same tier-gate +
// quota + weight/dims + category + shipping-policy + offer-creation pipeline
// pushSaleToEbay already has for real pushes -- not a second, duplicated
// implementation of it (that duplication risk is why this was originally
// routed to Patrick rather than guessed at, per ADR-115 Dev Handoff,
// 2026-09-11). pushSaleToEbay is bound to Express (req, res) rather than
// exported as a plain callable, so this constructs the minimal req/res shape
// it actually reads (req.params.saleId, req.body.itemIds/queueOnly, req.user.id)
// and captures the JSON body it would have sent, instead of forking its
// several-hundred-line per-item pipeline into a parallel function.
export async function pushItemsToEbayQueueOnly(
  userId: string,
  saleId: string,
  itemIds: string[],
): Promise<{ statusCode: number; body: any }> {
  let statusCode = 200;
  let body: any = null;
  const fakeRes = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return fakeRes;
    },
    json(payload: any) {
      body = payload;
      fakeRes.headersSent = true;
      return fakeRes;
    },
  } as unknown as Response;
  const fakeReq = {
    params: { saleId },
    body: { itemIds, queueOnly: true },
    user: { id: userId },
  } as unknown as AuthRequest;

  await pushSaleToEbay(fakeReq, fakeRes);
  return { statusCode, body };
}

// ─── Internal invocation wrapper for bulk lot bundles (ADR-136 Addendum C) ───────────────────────────────
// Lists or relists ONE lot through the same pipeline as a manual push (tier gate, quota, token, policies, publish with
// self-heal). services/bulkLot/bulkLotEbayWiring.ts uses it for "List on eBay" and for the automatic relist when stock
// returns. Same construction as pushItemsToEbayQueueOnly: the minimal req/res pushSaleToEbay reads, JSON body captured.
export async function pushItemsToEbayLive(
  userId: string,
  saleId: string,
  itemIds: string[],
): Promise<{ statusCode: number; body: any }> {
  let statusCode = 200;
  let body: any = null;
  const fakeRes = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return fakeRes;
    },
    json(payload: any) {
      body = payload;
      fakeRes.headersSent = true;
      return fakeRes;
    },
  } as unknown as Response;
  const fakeReq = {
    params: { saleId },
    body: { itemIds },
    user: { id: userId },
  } as unknown as AuthRequest;

  await pushSaleToEbay(fakeReq, fakeRes);
  return { statusCode, body };
}

// ─── Internal invocation wrapper for the manual push panel's pre-flight fee
// check ─────────────────────────
// Same rationale as pushItemsToEbayQueueOnly directly above: pushSaleToEbay already owns the tier
// gate, eBay connection check, token refresh and the pre-publish guards (weight/dims, price, ISBN,
// card condition), so a single-item fee check reuses them via the feeCheckOnly flag instead of
// duplicating them. With feeCheckOnly the per-item path is read-only: it builds no offer. Only ever
// called with one itemId by checkItemEbayFee below.
export async function pushItemsToEbayFeeCheckOnly(
  userId: string,
  saleId: string,
  itemId: string,
): Promise<{ statusCode: number; body: any }> {
  let statusCode = 200;
  let body: any = null;
  const fakeRes = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return fakeRes;
    },
    json(payload: any) {
      body = payload;
      fakeRes.headersSent = true;
      return fakeRes;
    },
  } as unknown as Response;
  const fakeReq = {
    params: { saleId },
    body: { itemIds: [itemId], feeCheckOnly: true },
    user: { id: userId },
  } as unknown as AuthRequest;

  await pushSaleToEbay(fakeReq, fakeRes);
  return { statusCode, body };
}

// Plain-words messages for the expected "not ready" outcomes of the fee check (B2). Keyed by the
// per-item result code from pushSaleToEbay (feeCheckOnly). Unknown codes fall back to the result's own message.
const FEE_CHECK_NOT_READY_MESSAGES: Record<string, string> = {
  EBAY_NO_PACKAGE_WEIGHT: 'Add a package weight to see eBay fees',
  EBAY_WEIGHT_NOT_CONFIRMED: 'Confirm the package weight to see eBay fees',
  EBAY_PACKAGE_DIMS_NOT_CONFIRMED: 'Confirm the package size to see eBay fees',
  EBAY_PRICE_BELOW_MIN: 'Raise the price to at least $0.99 to see eBay fees',
  EBAY_BOOK_NO_ISBN: 'Add the ISBN to see eBay fees',
  CARD_CONDITION_UNRESOLVED: 'Fix the card grader, grade or condition to see eBay fees',
  EBAY_ALREADY_LISTED: 'This item is already listed on eBay. Fees are shown on your eBay listing.',
};

// Fixed client-facing texts. Raw eBay error text and internal error messages are logged server-side and
// never returned to the browser.
const FEE_CHECK_UNKNOWN_MESSAGE = 'eBay fees could not be confirmed right now';
const FEE_CHECK_SERVER_ERROR_MESSAGE = 'Could not check eBay fees right now';
const FEE_CHECK_BUSY_MESSAGE = 'eBay is busy right now. Try again in a few minutes.';

/**
 * POST /api/ebay/organizer/items/:itemId/ebay-fee-check
 *
 * Manual push panel pre-flight fee visibility (2026-09-15, PostSaleEbayPanel.tsx).
 * Organizers previously had zero visibility into whether pushing an item live
 * would cost a real eBay insertion fee until AFTER it was already published
 * (pushSaleToEbay / publishItemOffer both compute manualFeeCheck but only
 * surface it in the response of the push that already happened). This
 * endpoint lets the frontend ask BEFORE that click. It is strictly read-only
 * (B2): if the item already has a stored eBay offer (ebayOfferId) it calls
 * checkEbayListingFee against eBay's live get_listing_fees API and returns the
 * result; if there is no stored offer it answers ready:false
 * (EBAY_OFFER_NOT_CREATED) and never creates one. Items already listed live
 * answer ready:false (EBAY_ALREADY_LISTED) without calling eBay. It never
 * publishes, never writes an Item and never queues the item for
 * ebayListingQueueCron.ts's automatic fill. Raw eBay error text is logged
 * server-side only; the response carries fixed plain-language messages.
 */
export const checkItemEbayFee = async (req: AuthRequest, res: Response) => {
  try {
    const { itemId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Load the item for the ownership check. Sale items resolve through sale.organizer; inventory
    // items (no sale) resolve through item.organizerId + userId (B1 helper, default deny).
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        status: true,
        saleId: true,
        organizerId: true,
        sale: {
          select: {
            organizerId: true,
            organizer: { select: { id: true, userId: true, subscriptionTier: true, lat: true, lng: true } },
          },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }

    const owner = await resolveItemOwnerOrganizer(item, userId);
    if (!owner) {
      return res.status(403).json({ message: 'Not authorized to check this item' });
    }

    // Expected "not ready" outcomes answer HTTP 200 with { ready: false, reasons } so the page can
    // show a specific message. 4xx/5xx stay reserved for real auth, validation and server errors.
    const notReady = (code: string, message: string) =>
      res.json({ ready: false, reasons: [{ code, message }] });

    if (!item.sale || !item.saleId) {
      return notReady('ITEM_NOT_IN_SALE', 'Add this item to a sale to see eBay fees');
    }
    if (item.status !== 'AVAILABLE') {
      return notReady('ITEM_NOT_AVAILABLE', 'Only items that are still available can be checked for eBay fees');
    }

    // Tier gate, eBay-connection check, quota check and rate-limit check live inside pushSaleToEbay
    // itself (reused here rather than duplicated). With feeCheckOnly it is read-only: it writes no
    // Item and creates no eBay inventory item, offer, policy or location.
    const { statusCode, body } = await pushItemsToEbayFeeCheckOnly(userId, item.saleId, itemId);

    if (statusCode !== 200 || !body) {
      // A fee check consumes no push quota, so a quota or daily rate-limit refusal from the shared
      // pipeline is reported as "not ready, try later" (200) instead of a 429.
      if (statusCode === 429) {
        console.warn(`[eBay FeeCheck] itemId=${itemId} temporarily unavailable code=${String(body?.code || '')}`);
        return notReady('EBAY_TEMPORARILY_UNAVAILABLE', FEE_CHECK_BUSY_MESSAGE);
      }
      const message = body && typeof body.message === 'string' ? body.message : 'Failed to check eBay listing fee';
      if (statusCode === 400 && body) {
        if (body.error === 'EBAY_NOT_CONNECTED' || message === 'eBay account not connected') {
          return notReady('EBAY_NOT_CONNECTED', 'Connect your eBay account to see eBay fees');
        }
        if (message === 'No available items to push') {
          return notReady('ITEM_NOT_AVAILABLE', 'Only items that are still available can be checked for eBay fees');
        }
      }
      return res.status(statusCode !== 200 ? statusCode : 502).json({ message, code: body?.code });
    }

    const result = Array.isArray(body.results) ? body.results[0] : null;
    if (!result) {
      return res.status(502).json({ message: 'eBay fee check returned no result' });
    }
    if (result.status === 'error') {
      const reasonCode = String(result.code || result.error || 'FEE_CHECK_FAILED');
      if (result.error === 'INTERNAL_ERROR') {
        console.warn(
          `[eBay FeeCheck] itemId=${itemId} internal error: ${String(result.message || '').slice(0, 200)}`
        );
        return res.status(500).json({
          code: reasonCode,
          message: FEE_CHECK_SERVER_ERROR_MESSAGE,
        });
      }
      return notReady(
        reasonCode,
        FEE_CHECK_NOT_READY_MESSAGES[reasonCode] || result.message || 'eBay fees are not available for this item yet'
      );
    }

    // Success shape is unchanged ({ itemId, feeCheck }); ready:true is additive. The reason on an unknown
    // quote can carry raw eBay error text, so it is logged here and replaced with a fixed message.
    let feeCheck = result.feeCheck;
    if (feeCheck && feeCheck.status === 'unknown') {
      console.warn(`[eBay FeeCheck] itemId=${itemId} fee unknown: ${String(feeCheck.reason || '').slice(0, 200)}`);
      feeCheck = { status: 'unknown', reason: FEE_CHECK_UNKNOWN_MESSAGE };
    }
    return res.json({ ready: true, itemId, feeCheck });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[eBay FeeCheck Failed] itemId=${req.params.itemId} reason=${msg}`);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to check eBay listing fee' });
    }
  }
};

/**
 * Ask eBay's Trading API GetItem call what shipping configuration a LIVE
 * listing actually has RIGHT NOW — distinguishes "already has a real, working
 * setup" (local-pickup-only, or a flat/free rate someone set by hand) from
 * "genuinely has nothing configured" (relying on FindA.Sale's own weight-based
 * CALCULATED shipping). Mirrors the GetItem calling pattern used by
 * syncEndedListingsForOrganizer (Trading API via the Vercel proxy, XML
 * request/response, trackEbayCall() per call) for consistency.
 *
 * Background (audit 2026-07-26): 32 items in one sale were found live on eBay
 * with no packageWeightOz recorded in FindA.Sale's DB. Every one of them
 * already had a working shipping setup configured directly on eBay (pickup,
 * free flat rate, or a real dollar rate) — FindA.Sale's own data had simply
 * drifted out of sync. This helper lets a republish/resync path check eBay's
 * live reality before letting an auto-guessed weight recompute shipping.
 *
 * Does NOT attempt to classify every possible eBay shipping configuration —
 * only enough to answer "does this listing already have working shipping on
 * eBay's side that FindA.Sale must not clobber." Never throws; returns
 * { ok: false } on any HTTP/XML/parse failure so callers can fall back to
 * existing behavior unchanged.
 */
type EbayLiveShippingCheck =
  | { ok: true; isPickupOnly: boolean; hasFlatOrFreeRate: boolean; isCalculated: boolean }
  | { ok: false; reason: string };

async function fetchEbayLiveShippingConfig(
  ebayListingId: string,
  accessToken: string
): Promise<EbayLiveShippingCheck> {
  try {
    const requestXml = `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${ebayListingId}</ItemID>
  <DetailLevel>ReturnAll</DetailLevel>
</GetItemRequest>`;

    const ebayResponse = await fetch(ebayProxyUrl('/ws/api.dll'), {
      method: 'POST',
      headers: {
        'X-EBAY-API-CALL-NAME': 'GetItem',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml',
        ...ebayProxyHeaders(),
      },
      body: requestXml,
    });

    trackEbayCall(); // Track this GetItem call against the daily eBay limit

    if (!ebayResponse.ok) {
      return { ok: false, reason: `HTTP ${ebayResponse.status}` };
    }

    const ebayText = await ebayResponse.text();

    // eBay returns XML errors even on HTTP 200 — check Ack first.
    const ack = xmlVal(ebayText, 'Ack');
    if (ack && ack !== 'Success' && ack !== 'Warning') {
      const errMsg = xmlVal(ebayText, 'LongMessage') || xmlVal(ebayText, 'ShortMessage') || 'Unknown error';
      return { ok: false, reason: `${ack}: ${errMsg}` };
    }

    const shippingBlockMatch = ebayText.match(/<ShippingDetails(?:\s[^>]*)?>([\s\S]*?)<\/ShippingDetails>/);
    const shippingBlock = shippingBlockMatch ? shippingBlockMatch[1] : '';

    const shippingType = xmlVal(shippingBlock, 'ShippingType');
    const serviceOptionBlocks = xmlAll(shippingBlock, 'ShippingServiceOptions');

    // A real, already-resolved rate — a concrete cost (even $0.00) or an
    // explicit FreeShipping flag on any service option — means this listing
    // does NOT need FindA.Sale's weight-based calculation.
    let hasFlatOrFreeRate = false;
    for (const opt of serviceOptionBlocks) {
      const cost = xmlVal(opt, 'ShippingServiceCost');
      const freeShipping = xmlVal(opt, 'FreeShipping');
      if (freeShipping === 'true' || cost != null) {
        hasFlatOrFreeRate = true;
      }
    }

    // "Local pickup only" listings carry no paid ShippingServiceOptions and
    // either explicitly flag LocalPickup or simply have no ShippingType set.
    const localPickupFlag = xmlVal(shippingBlock, 'LocalPickup') === 'true';
    const isPickupOnly = serviceOptionBlocks.length === 0 && (localPickupFlag || !shippingType);

    const isCalculated = shippingType === 'Calculated' || shippingType === 'CalculatedDomesticFlatInternational';

    return { ok: true, isPickupOnly, hasFlatOrFreeRate, isCalculated };
  } catch (err: any) {
    return { ok: false, reason: err?.message || 'EXCEPTION' };
  }
}

/**
 * POST /api/ebay/items/:itemId/publish
 *
 * S725: "Publish to eBay now" — publishes an existing UNPUBLISHED Inventory API
 * offer that was created by an earlier push (e.g. when DRAFT mode was on, or
 * when the publish step failed but the offer was created). Replaces the dead
 * "Push as Draft" flow — DRAFT offers in eBay's Inventory API cannot be viewed
 * or published from the Seller Hub UI, so we surface a publish button in-app.
 *
 * Behavior:
 *   - Requires authentication + organizer ownership of the item
 *   - Reads item.ebayOfferId — 400 if null
 *   - Calls eBay POST /sell/inventory/v1/offer/{offerId}/publish
 *   - On 25021 (condition rejected): walks accepted-conditions list
 *   - On success: stores item.ebayListingId, returns { ebayListingId, ebayItemUrl }
 */
export const publishItemOffer = async (req: AuthRequest, res: Response) => {
  try {
    const { itemId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // 2026-10-23: publishing to eBay needs a verified email (lib/publishGate.ts).
    if (!(await userCanPublish(userId))) {
      return res.status(403).json(emailNotVerifiedBody());
    }

    // Bulk lots (ADR-136, #659). Off (default): never published to eBay. On (ADR-136 Addendum C): a lot is listed in
    // bundles with List on eBay on the lot, which owns its price, quantity and package, so this generic "publish the
    // stored offer" button must not publish a stale offer for it.
    if (isBulkEbayEnabled()) {
      let publishIsLot = false;
      try {
        publishIsLot = (await findBulkLotItemIds(prisma as unknown as BulkLotDb, [itemId], true)).has(itemId);
      } catch (lotErr) {
        if (isBulkLotError(lotErr)) return res.status(lotErr.status).json({ message: lotErr.message, code: lotErr.code });
        throw lotErr;
      }
      if (publishIsLot) {
        return res.status(409).json({ message: 'This is a bulk lot. List it on eBay in bundles with List on eBay on the lot.', code: 'BULK_USE_BUNDLE_CONTROLS' });
      }
    } else {
      const bulkRefusal = await bulkChannelRefusal(prisma as unknown as BulkLotDb, [itemId], isBulkLotsEnabled());
      if (bulkRefusal) return res.status(bulkRefusal.status).json({ message: bulkRefusal.code === 'BULK_CHANNEL_UNSUPPORTED' ? 'Bulk lots cannot be listed on eBay yet. They are sold at your counter and on your storefront.' : bulkRefusal.message, code: bulkRefusal.code });
    }

    // Load the item + its sale's organizerId for ownership check
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        status: true,
        ebayOfferId: true,
        ebayListingId: true,
        ebayListedAt: true,
        ebayCategoryId: true,
        ebayCategoryName: true,
        isbn: true,
        draftStatus: true,
        title: true,
        description: true,
        category: true,
        brand: true,
        mpn: true,
        createdAt: true,
        costBasis: true,
        roomTag: true,
        condition: true,
        organizerId: true, // 2026-10-13: a saleless kit is owned through Item.organizerId
        listingType: true,
        // Pre-publish validation guard inputs (2026-07-16): price + weight fields
        // so publishItemOffer can reject sub-$0.99 / no-weight items with a clear
        // message instead of letting eBay fail publish with 25016 / 25101.
        price: true,
        aiSuggestedPrice: true,
        estimatedValue: true,
        packageWeightOz: true,
        aiPackageWeightOz: true,
        packageLengthIn: true,
        packageWidthIn: true,
        packageHeightIn: true,
        packageType: true,
        packageConfirmedByOrganizer: true,
        aiPackageDimsJson: true,
        aiPackageConfidence: true,
        ebayShippingOverride: true,
        ebayFulfillmentPolicyOverrideId: true,
        tags: true,
        card: { select: EBAY_CARD_SELECT },
        sale: { select: { organizerId: true, address: true, city: true, state: true, zip: true } },
      },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }

    // Inventory items without a sale can't be published this way (a kit is allowed: it is owned through Item.organizerId).
    if (!item.sale && item.listingType !== 'KIT') {
      return res.status(400).json({ message: 'Item is not attached to a sale' });
    }
    const publishOwnerId = item.sale?.organizerId ?? item.organizerId ?? null;

    // Organizer ownership check
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      include: { ebayConnection: true },
    });
    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }
    if (publishOwnerId !== organizer.id) {
      return res.status(403).json({ message: 'Not authorized to publish this item' });
    }
    if (['SOLD', 'DONATED', 'AUCTION_ENDED'].includes(item.status)) {
      return res.status(409).json({ code: 'ITEM_NOT_AVAILABLE', message: 'This item is no longer for sale, so it cannot be listed on eBay.' });
    }

    // Already live? Idempotent — but re-pin shipping first (Part B).
    // Re-pushing a live item is a signal the organizer may have re-rated it
    // (re-weighed/measured), so re-resolve and re-apply the shipping policy to
    // the live offer before returning. Never let resync failure break the
    // idempotent response — the listing URL must always come back.
    if (item.ebayListingId) {
      // Safety check (2026-07-27, shipping-drift audit): before trusting
      // FindA.Sale's own (possibly stale) shipping fields, ask eBay directly
      // what's actually configured on this LIVE listing. Some listings were
      // hand-configured or revised directly on eBay after FindA.Sale's
      // original push (pickup-only, a manual flat/free rate) and FindA.Sale's
      // DB was never updated to match. Skipping this check risks a later
      // weight-based auto-guess clobbering a manually-set, currently-working
      // arrangement. Never blocks the publish response — any failure or
      // inconclusive result falls back to the existing resync behavior below.
      if (organizer.ebayConnection && !isEbayRateLimited()) {
        try {
          const liveCheckToken = await refreshEbayAccessToken(organizer.id);
          if (liveCheckToken) {
            const liveShipping = await fetchEbayLiveShippingConfig(item.ebayListingId, liveCheckToken);
            if (liveShipping.ok) {
              if (liveShipping.isPickupOnly && item.ebayShippingOverride !== 'LOCAL_PICKUP_ONLY') {
                await prisma.item.update({
                  where: { id: item.id },
                  data: { ebayShippingOverride: 'LOCAL_PICKUP_ONLY' },
                });
                console.log(
                  `[eBay PublishNow] item=${item.id} eBay listing ${item.ebayListingId} is pickup-only on eBay but FindA.Sale had ebayShippingOverride=${item.ebayShippingOverride ?? 'null'} — backfilled to LOCAL_PICKUP_ONLY so no future push recomputes a weight for it`
                );
              } else if (liveShipping.hasFlatOrFreeRate) {
                console.log(
                  `[eBay PublishNow] item=${item.id} eBay listing ${item.ebayListingId} already has a real flat/free shipping rate configured on eBay — leaving it alone this republish`
                );
              } else if (liveShipping.isCalculated) {
                console.log(
                  `[eBay PublishNow] item=${item.id} eBay listing ${item.ebayListingId} is on CALCULATED shipping on eBay's side — normal resync path applies`
                );
              }
            } else {
              console.warn(
                `[eBay PublishNow] item=${item.id} live-shipping GetItem check inconclusive (${liveShipping.reason}) — proceeding with existing resync behavior`
              );
            }
          }
        } catch (liveCheckErr) {
          console.warn(
            `[eBay PublishNow] item=${item.id} live-shipping GetItem check threw (non-fatal):`,
            (liveCheckErr as Error).message
          );
        }
      }

      let shippingResynced = false;
      try {
        const resync = await resyncItemShippingPolicy(item.id);
        shippingResynced = resync.changed;
      } catch (resyncErr) {
        console.warn(
          `[eBay PublishNow] shipping resync failed for item ${item.id} (non-fatal):`,
          (resyncErr as Error).message
        );
      }
      return res.json({
        ebayListingId: item.ebayListingId,
        ebayItemUrl: `https://www.ebay.com/itm/${item.ebayListingId}`,
        alreadyPublished: true,
        shippingResynced,
      });
    }

    // Pre-publish validation guards (2026-07-16): reject sub-$0.99 price (eBay 25016)
    // and shippable-with-no-weight (eBay 25101) up front with a clear message. Runs
    // AFTER the already-live idempotent return (never blocks a live item) and uses the
    // same price-resolution as pushSaleToEbay so a null price still defaults to 0.99.
    let effectivePrice = 0.99;
    if (item.price && Number(item.price) > 0) {
      effectivePrice = Number(item.price);
    } else if (item.aiSuggestedPrice) {
      effectivePrice = Number(item.aiSuggestedPrice);
    } else if (item.estimatedValue) {
      effectivePrice = Number(item.estimatedValue);
    }
    // ADR-089: JIT ISBN resolve for legacy Books items with no ISBN.
    const isBookCategory =
      item.ebayCategoryId === '261186' ||
      (typeof item.ebayCategoryName === 'string' && /book/i.test(item.ebayCategoryName));
    if (isBookCategory && (item.isbn == null || String(item.isbn).trim() === '')) {
      try {
        const resolved = await resolveBookIsbn({ title: item.title, brand: item.brand, isbn: item.isbn });
        if (resolved?.isbn) {
          const catalogSuggestions = { source: 'openLibrarySearch', sources: ['openLibrarySearch'], fields: { isbn: { value: resolved.isbn, source: 'openLibrarySearch', confidence: resolved.confidence } }, suggestedAt: new Date().toISOString() };
          await prisma.item.update({ where: { id: item.id }, data: { isbn: resolved.isbn, catalogSuggestions } });
          item.isbn = resolved.isbn;
          console.log('[auto-isbn] item=%s isbn=%s source=%s confidence=%s', item.id, resolved.isbn, 'openLibrarySearch', resolved.confidence);
        }
      } catch (e: any) {
        console.warn('[auto-isbn] JIT resolve failed for item', item.id, e?.message || e);
      }
    }
    // Drift-recovery guard (2026-07-27, shipping-drift audit): item.ebayListingId
    // is FindA.Sale's own record of "this is published" — but that field can go
    // stale (a lost DB write after a real eBay publish, or a listing revised
    // directly on eBay after an earlier push). If an offer already exists, ask
    // eBay directly whether it's ALREADY live before falling through to a blind
    // resolvePublishPackageWeight() call that would auto-guess a weight and push
    // a fresh shipping config on top of a manually-configured, currently-working
    // listing. Never throws; any failure/inconclusive result falls through to
    // the normal first-publish path unchanged.
    if (item.ebayOfferId && organizer.ebayConnection && !isEbayRateLimited()) {
      try {
        const driftCheckToken = await refreshEbayAccessToken(organizer.id);
        if (driftCheckToken) {
          const offerPath = `/sell/inventory/v1/offer/${item.ebayOfferId}`;
          const offerGet = await fetch(ebayProxyUrl(encodeURIComponent(offerPath)), {
            headers: { ...ebayUserHeaders(driftCheckToken), ...ebayProxyHeaders() },
          });
          if (offerGet.ok) {
            const offerBody = (await offerGet.json()) as any;
            const liveListingId: string | null = offerBody?.listing?.listingId ?? null;
            if (liveListingId) {
              console.warn(
                `[eBay PublishNow] item=${item.id} DB showed ebayListingId=null but offer ${item.ebayOfferId} is ALREADY live on eBay as ${liveListingId} — DB was out of sync. Backfilling ebayListingId and treating as already-published instead of auto-resolving a new weight/shipping config.`
              );
              await prisma.item.update({
                where: { id: item.id },
                data: {
                  ebayListingId: liveListingId,
                  ...(item.ebayListedAt == null ? { ebayListedAt: new Date() } : {}),
                },
              });
              let shippingResynced = false;
              try {
                const resync = await resyncItemShippingPolicy(item.id);
                shippingResynced = resync.changed;
              } catch (resyncErr) {
                console.warn(
                  `[eBay PublishNow] shipping resync failed for item ${item.id} (non-fatal):`,
                  (resyncErr as Error).message
                );
              }
              return res.json({
                ebayListingId: liveListingId,
                ebayItemUrl: `https://www.ebay.com/itm/${liveListingId}`,
                alreadyPublished: true,
                shippingResynced,
                recoveredFromDrift: true,
              });
            }
          } else {
            console.warn(
              `[eBay PublishNow] item=${item.id} drift-check offer GET failed HTTP ${offerGet.status} — proceeding with normal publish path`
            );
          }
        }
      } catch (driftCheckErr) {
        console.warn(
          `[eBay PublishNow] item=${item.id} drift-check threw (non-fatal):`,
          (driftCheckErr as Error).message
        );
      }
    }

    // Never-shippable structural classification (mirror of pushSaleToEbay). Split out
    // of the old combined resolvePublishPackageWeight() (package-estimation isolation
    // ADR, 2026-08-05) -- only the persisted LOCAL_PICKUP_ONLY classification runs here
    // now. The weight/dims ESTIMATE half is no longer called: validateItemForEbayPublish
    // Guard 2 unconditionally blocks any item where packageConfirmedByOrganizer !== true,
    // and this call only ever ran for items with no weight yet (always unconfirmed by
    // construction), so the old auto-fill-then-persist never changed whether this publish
    // succeeded -- it only left a phantom, unmeasured weight in the Item row.
    const overrideResult = await applyNeverShippableOverride({
      id: item.id,
      title: item.title,
      description: item.description,
      category: item.category,
      ebayShippingOverride: item.ebayShippingOverride,
      packageConfirmedByOrganizer: (item as any).packageConfirmedByOrganizer,
    });
    if (overrideResult?.pickupOnlyForced) {
      // applyNeverShippableOverride already persisted ebayShippingOverride to the DB;
      // mirror it in-memory so validateItemForEbayPublish below sees pickup-only on this
      // same request instead of a stale null override.
      (item as any).ebayShippingOverride = 'LOCAL_PICKUP_ONLY';
    }
    const prePublishError = validateItemForEbayPublish({
      price: effectivePrice,
      packageWeightOz: item.packageWeightOz,
      aiPackageWeightOz: item.aiPackageWeightOz,
      packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
      packageLengthIn: (item as any).packageLengthIn != null ? Number((item as any).packageLengthIn) : null,
      packageWidthIn: (item as any).packageWidthIn != null ? Number((item as any).packageWidthIn) : null,
      packageHeightIn: (item as any).packageHeightIn != null ? Number((item as any).packageHeightIn) : null,
      ebayShippingOverride: item.ebayShippingOverride,
      isbn: item.isbn,
      isBookCategory,
    });
    if (prePublishError) {
      return res.status(400).json({
        code: prePublishError.code,
        message: prePublishError.message,
      });
    }

    if (!item.ebayOfferId) {
      return res.status(400).json({
        code: 'NO_OFFER',
        message: 'Item has not been pushed to eBay yet',
      });
    }

    if (!organizer.ebayConnection) {
      return res.status(400).json({ message: 'eBay account not connected' });
    }

    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) {
      return res.status(500).json({ message: 'Failed to refresh eBay access token' });
    }

    if (isEbayRateLimited()) {
      return res.status(429).json({
        code: 'EBAY_RATE_LIMITED',
        message: 'Daily eBay API limit reached. Try again tomorrow.',
      });
    }

    const frontendUrl = process.env.FRONTEND_URL ?? 'https://finda.sale';
    const proxySecret = process.env.EBAY_PROXY_SECRET;
    // Canonical SKU — must match the eBay Custom Label originally pushed to eBay.
    // The repair paths below GET/PUT the inventory item by SKU; using a bare
    // `FAS-${item.id}` 404s when the organizer has skuAppendDate/Cost/Location toggles
    // enabled. buildCustomLabel applies those toggles so the SKU matches eBay.
    const sku = buildCustomLabel(item.id, organizer, item);
    // CI fix (2026-08-05, post package-estimation-isolation ADR): this block used to
    // backfill the live eBay inventory item's weight from `autoPkg`, the old auto-resolved
    // ESTIMATE that resolvePublishPackageWeight() used to compute here. That call was
    // removed from this function entirely (see the never-shippable-override comment above)
    // because validateItemForEbayPublish's Guard 2/2b — which already ran above and
    // returned before reaching this point — now GUARANTEES item.packageWeightOz and all
    // three dimensions are real, organizer-confirmed, non-null values by the time execution
    // gets here. So the self-heal purpose of this block (an eBay inventory item created
    // before a weight existed still has no weight on eBay's side, even though FindA.Sale's
    // Item row now does) is still real and still worth doing — it just now uses the item's
    // actual confirmed weight/dims instead of a since-removed estimate. Non-fatal either way.
    try {
      const invPath = encodeURIComponent(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`);
      const invGet = await fetch(ebayProxyUrl(invPath), {
        headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() },
      });
      if (invGet.ok) {
        const invBody = (await invGet.json()) as any;
        const hasWeight =
          invBody?.packageWeightAndSize?.weight?.value != null &&
          Number(invBody.packageWeightAndSize.weight.value) > 0;
        if (!hasWeight) {
          const weightOz = item.packageWeightOz as number;
          const lengthIn = (item as any).packageLengthIn != null ? Number((item as any).packageLengthIn) : null;
          const widthIn = (item as any).packageWidthIn != null ? Number((item as any).packageWidthIn) : null;
          const heightIn = (item as any).packageHeightIn != null ? Number((item as any).packageHeightIn) : null;
          invBody.packageWeightAndSize = {
            weight: { unit: 'OUNCE', value: weightOz },
            ...(lengthIn && widthIn && heightIn
              ? {
                  dimensions: {
                    unit: 'INCH',
                    length: lengthIn,
                    width: widthIn,
                    height: heightIn,
                  },
                }
              : {}),
          };
          const invPut = await fetch(ebayProxyUrl(invPath), {
            method: 'PUT',
            headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() },
            body: JSON.stringify(invBody),
          });
          if (invPut.ok || invPut.status === 204) {
            console.log(`[eBay AutoWeight] sku=${sku} live inventory weight backfilled (${weightOz}oz)`);
          } else {
            console.warn(`[eBay AutoWeight] sku=${sku} inventory weight PUT failed HTTP ${invPut.status}`);
          }
        }
      }
    } catch (e: any) {
      console.warn('[eBay AutoWeight] live inventory weight backfill threw:', e?.message || e);
    }
    // ADR-115: check whether this publish would incur a real eBay insertion fee.
    // Per Patrick's decision (2026-09-11): manual "Publish now" pushes are NOT
    // blocked on this — it's an explicit, deliberate organizer action, unlike
    // Queue Mode's automatic fill — but the fee must be clearly surfaced in the
    // response so the organizer is never silently charged. 'unknown' is reported
    // to the organizer as a real possibility, not swallowed.
    const manualFeeCheck = await checkEbayListingFee(item.ebayOfferId, accessToken);

    // Publish LIVE via the consolidated self-heal loop (Phase 3, ADR 2026-06-30).
    // Replaces the inline 25021/25002/25101/25005 self-heal blocks. The loop parses
    // eBay's errorId and dispatches to the matching healer (shared mutable ctx),
    // re-attempting up to 5 times. isUsedFamily is derived from DB item.condition inside
    // the loop; a 25005 heal may recreate the offer and persists the new offer/category.
    const healResult = await ebayPublishWithSelfHeal({
      item: {
        id: item.id,
        title: item.title,
        condition: item.condition,
        brand: item.brand,
        mpn: item.mpn,
        ebayCategoryId: item.ebayCategoryId,
        ebayCategoryName: item.ebayCategoryName,
        ebayOfferId: item.ebayOfferId,
        category: item.category,
        isbn: item.isbn,
        tags: item.tags,
        description: item.description,
        card: item.card,
      },
      accessToken,
      sku,
    });

    const ebayListingId: string | null = healResult.listingId;

    if (!healResult.published || !ebayListingId) {
      // S1215 fix: this offer already existed (this whole function is the
      // manual "Publish now" retry path — it only ever calls publish on an
      // existing item.ebayOfferId, never recreates it) and this attempt just
      // failed again. Flag it so the stuck-offer retry cron
      // (ebayStuckOfferRetryCron.ts) doesn't immediately re-hammer the same
      // broken offer on its next run. Never let this block the error response
      // the organizer is waiting on.
      try {
        await prisma.item.update({ where: { id: item.id }, data: { ebayNeedsReview: true } });
      } catch (flagErr) {
        console.warn(`[eBay PublishNow] item=${item.id} failed to set ebayNeedsReview after publish failure (non-fatal):`, (flagErr as Error).message);
      }
      // Root-cause fix (S1184): same swallow bug as pushSaleToEbay — surface the real
      // eBay error text instead of a generic message so the organizer's toast is
      // actionable (e.g. an invalid/stale fulfillmentPolicyId now names itself).
      return res.status(400).json({
        code: 'PUBLISH_FAILED',
        message: healResult.lastErrorMessage
          ? withFccIdHint(`eBay rejected this listing: ${healResult.lastErrorMessage}`)
          : healResult.lastErrorId
          ? `eBay rejected publish (error ${healResult.lastErrorId})`
          : 'eBay rejected publish',
        ebayErrorId: healResult.lastErrorId ?? null,
      });
    }
    trackEbayCall();

        // Success — persist listing ID and auto-publish on FindA.Sale
    await prisma.item.update({
      where: { id: item.id },
      data: {
        ebayListingId,
        listedOnEbayAt: new Date(),
        // ebayListedAt: first listing timestamp — only set once, never overwritten on relist
        ...(item.ebayListedAt == null ? { ebayListedAt: new Date() } : {}),
        // ADR ebay-renewal-forecasting (2026-09-15): same reasoning as the bulk
        // push write site above — a successful publish here (direct or via a
        // 25005 self-heal recreate) is a fresh live listing, so the GTC anchor
        // moves alongside listedOnEbayAt.
        ebayRenewalAnchorAt: new Date(),
        ebayNeedsReview: false,
        // Auto-publish on FindA.Sale — pushing to eBay should remove the item
        // from the "review & publish" queue automatically.
        ...(item.draftStatus !== 'PUBLISHED' ? { draftStatus: 'PUBLISHED' } : {}),
      },
    });

    // The offer keeps the quantity it was created with, so units sold since then are taken off now.
    import('../services/inventoryStockSync')
      .then((m) => m.syncItemStock(item.id, 'ebay publish'))
      .catch((err: unknown) => console.warn(`[eBay PublishNow] item=${item.id} quantity check after publish failed (non-fatal):`, (err as Error)?.message));

    // ADR-115: record the free-insertion count for the dashboard, and build the
    // organizer-facing fee warning from the check made before publish above.
    if (manualFeeCheck.status === 'free') {
      try {
        await recordFreeEbayInsertion(publishOwnerId ?? organizer.id);
      } catch (e: any) {
        console.warn(`[eBay PublishNow] item=${item.id} failed to record free-insertion count (non-fatal):`, e?.message || e);
      }
    }
    const feeWarning =
      manualFeeCheck.status === 'fee'
        ? {
            amount: manualFeeCheck.amount,
            currency: manualFeeCheck.currency,
            message: `This listing incurred a $${manualFeeCheck.amount.toFixed(2)} eBay insertion fee. You're outside your free monthly eBay listing allotment.`,
          }
        : manualFeeCheck.status === 'unknown'
        ? {
            amount: null,
            currency: null,
            message: `Could not confirm whether this listing was within your free eBay allotment (${manualFeeCheck.reason}). It may have incurred a fee.`,
          }
        : null;

    return res.json({
      ebayListingId,
      ebayItemUrl: `https://www.ebay.com/itm/${ebayListingId}`,
      feeWarning,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[eBay PublishNow Failed] itemId=${req.params.itemId} reason=${msg}`);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to publish item', error: msg.slice(0, 200) });
    }
  }
};

/**
 * Helper: extract the first user-friendly error message from an eBay error response body.
 */
function parseEbayErrorMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body);
    if (parsed?.errors?.[0]?.message) return String(parsed.errors[0].message);
    if (parsed?.errors?.[0]?.longMessage) return String(parsed.errors[0].longMessage);
    if (parsed?.message) return String(parsed.message);
  } catch {
    // not JSON
  }
  return null;
}

/**
 * Helper: Build aspects object from tags
 */
/**
 * Fetch the first existing merchant location key, or create a default US one.
 * Required by eBay Inventory API to satisfy Item.Country on offer publishing.
 * eBay requires city + stateOrProvince + postalCode + country for US locations.
 * Status cannot be set at creation — must call /enable separately.
 */
async function getOrCreateMerchantLocation(
  accessToken: string,
  saleAddressHint?: { address: string; city: string; state: string; zip: string } | null
): Promise<{ merchantLocationKey: string } | { error: string }> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'Content-Language': 'en-US',
  };

  // --- Path 1: saleAddressHint provided — use deterministic zip-based location key ---
  if (saleAddressHint) {
    const locationKey = `findasale-${saleAddressHint.zip}`;
    console.log(`[eBay] saleAddressHint provided — using deterministic location key: ${locationKey}`);

    // Try to GET the specific location first
    try {
      const getRes = await fetch(ebayProxyUrl(`/sell/inventory/v1/location/${locationKey}`), {
        headers: {
          ...headers,
          ...ebayProxyHeaders(),
        },
      });
      if (getRes.ok) {
        console.log(`[eBay] Existing location found for key ${locationKey} — reusing`);
        return { merchantLocationKey: locationKey };
      }
      // If 404 or any non-OK response, fall through to create
      const statusText = getRes.status;
      console.log(`[eBay] Location ${locationKey} not found (HTTP ${statusText}) — will create`);
    } catch (err) {
      console.error(`[eBay] Exception fetching location ${locationKey}:`, err);
      // Fall through to create attempt
    }

    // Location doesn't exist — create it with the sale address
    console.log(`[eBay] Creating merchant location ${locationKey} for ${saleAddressHint.city}, ${saleAddressHint.state} ${saleAddressHint.zip}`);
    try {
      const createRes = await fetch(
        ebayProxyUrl(`/sell/inventory/v1/location/${locationKey}`),
        {
          method: 'POST',
          headers: {
            ...headers,
            ...ebayProxyHeaders(),
          },
          body: JSON.stringify({
            location: {
              address: {
                addressLine1: saleAddressHint.address,
                city: saleAddressHint.city,
                stateOrProvince: saleAddressHint.state,
                postalCode: saleAddressHint.zip,
                country: 'US',
              },
            },
            locationInstructions: 'Items ship from this location',
            name: `FindA.Sale ${saleAddressHint.city}`,
            locationTypes: ['WAREHOUSE'],
          }),
        }
      );
      if (!createRes.ok) {
        const errText = await createRes.text();
        console.warn(`[eBay] Failed to create merchant location ${locationKey} with full address — retrying with city/state/zip only:`, errText);

        // Retry without addressLine1 — eBay sometimes rejects specific street addresses
        // but accepts city + state + zip (same "nearest match" fallback used in geocoding)
        const retryRes = await fetch(
          ebayProxyUrl(`/sell/inventory/v1/location/${locationKey}`),
          {
            method: 'POST',
            headers: {
              ...headers,
              ...ebayProxyHeaders(),
            },
            body: JSON.stringify({
              location: {
                address: {
                  city: saleAddressHint.city,
                  stateOrProvince: saleAddressHint.state,
                  postalCode: saleAddressHint.zip,
                  country: 'US',
                },
              },
              locationInstructions: 'Items ship from this location',
              name: `FindA.Sale ${saleAddressHint.city}`,
              locationTypes: ['WAREHOUSE'],
            }),
          }
        );
        if (!retryRes.ok) {
          const retryErr = await retryRes.text();
          console.error(`[eBay] Retry (city/zip only) also failed for ${locationKey}:`, retryErr);
          return { error: 'MERCHANT_LOCATION_CREATION_FAILED' };
        }
        console.log(`[eBay] Retry succeeded — created ${locationKey} with city/zip only`);
      }

      // Enable the newly created location
      const enableRes = await fetch(
        ebayProxyUrl(`/sell/inventory/v1/location/${locationKey}/enable`),
        {
          method: 'POST',
          headers: {
            ...headers,
            ...ebayProxyHeaders(),
          },
        }
      );
      if (!enableRes.ok) {
        const errText = await enableRes.text();
        console.warn(`[eBay] Failed to enable location ${locationKey} (may already be enabled):`, errText);
      }

      console.log(`[eBay] Created and enabled merchant location: ${locationKey}`);
      return { merchantLocationKey: locationKey };
    } catch (err) {
      console.error(`[eBay] Exception creating merchant location ${locationKey}:`, err);
      return { error: 'MERCHANT_LOCATION_CREATION_FAILED' };
    }
  }

  // --- Path 2: No saleAddressHint — fall back to listing all locations ---
  console.log('[eBay] No saleAddressHint — falling back to listing all merchant locations');
  try {
    const listRes = await fetch(ebayProxyUrl('/sell/inventory/v1/location'), {
      headers: {
        ...headers,
        ...ebayProxyHeaders(),
      },
    });
    if (listRes.ok) {
      const data = (await listRes.json()) as any;
      const locations: any[] = data.locations || [];
      // Prefer ENABLED locations; fall back to first available
      const enabled = locations.find((l: any) => l.merchantLocationStatus === 'ENABLED');
      const chosen = enabled || locations[0];
      if (chosen) {
        console.log(`[eBay] Using existing merchant location (fallback): ${chosen.merchantLocationKey}`);
        return { merchantLocationKey: chosen.merchantLocationKey };
      }
    }
  } catch (err) {
    console.error('[eBay] Failed to list merchant locations:', err);
  }

  // No address hint and no existing locations — fail
  return { error: 'MERCHANT_LOCATION_UNAVAILABLE' };
}

/**
 * Non-blocking hint appended to an eBay rejection message when the rejection mentions the FCC ID
 * item specific (eBay requirement effective 2026-10-13). Leaves every other message untouched.
 */
function withFccIdHint(message: string): string {
  if (!/\bfcc\b/i.test(message)) return message;
  return `${message} Tip: add the FCC ID (printed on the device label or in its battery compartment) in the item's Product IDs section, then push again.`;
}

function buildAspects(tags: string[]): Record<string, string[]> | undefined {
  const aspects: Record<string, string[]> = {};
  (tags || []).forEach(tag => {
    const colonIdx = tag.indexOf(':');
    if (colonIdx > 0) {
      const key = tag.substring(0, colonIdx).trim();
      const value = tag.substring(colonIdx + 1).trim();
      if (key && value) {
        if (aspects[key]) {
          aspects[key].push(value);
        } else {
          aspects[key] = [value];
        }
      }
    }
  });
  return Object.keys(aspects).length > 0 ? aspects : undefined;
}

/**
 * Smart-pick a fulfillment policy from the organizer's eBay policies when no explicit override matches.
 * Priority:
 *   1. policy with shippingOptions[].costType === 'CALCULATED' (weight-based — accurate per shopper ZIP)
 *   2. policy with shippingOptions[].costType === 'FLAT_RATE' (predictable, organizer-controlled)
 *   3. free shipping (FLAT_RATE with cost 0, or name contains "free") as last resort
 * Returns null if no policies are available.
 * Logs the choice + reason for diagnostics.
 *
 * (2026-08-16) `preferFreeShipping` INVERTS that order for the one caller that needs
 * it -- the free-shipping opt-in path. Without it that caller went through the normal
 * priority above, which prefers a NON-ZERO flat-rate policy, i.e. it charged the buyer
 * for shipping on an organizer who had explicitly opted to absorb the cost.
 */
async function pickFulfillmentPolicySmart(
  fetchPolicies?: () => Promise<any[]>,
  itemHasWeight: boolean = false,
  preferFreeShipping: boolean = false
): Promise<{ policyId: string; reason: 'weight-based' | 'flat-rate' | 'free-fallback' | 'free-preferred' } | null> {
  if (!fetchPolicies) return null;
  const policies = await fetchPolicies();
  if (!policies || policies.length === 0) return null;

  const hasCostType = (p: any, type: 'CALCULATED' | 'FLAT_RATE'): boolean =>
    Array.isArray(p.shippingOptions) &&
    p.shippingOptions.some((opt: any) => opt && opt.costType === type);

  // 0. Free-shipping opt-in: find a genuinely $0 policy first.
  if (preferFreeShipping) {
    const zeroCost = policies.find((p) => {
      if (!hasCostType(p, 'FLAT_RATE')) return false;
      const opt = (p.shippingOptions as any[]).find((o) => o.costType === 'FLAT_RATE');
      const svc = opt?.shippingServices?.[0];
      const cost = Number(svc?.shippingCost?.value ?? svc?.additionalShippingCost?.value ?? 0);
      return cost === 0;
    }) || policies.find((p) => /free/i.test(p.name || ''));
    if (zeroCost) {
      console.log(`[eBay ShippingPick] policy="${zeroCost.name}" reason="free-preferred"`);
      return { policyId: zeroCost.fulfillmentPolicyId, reason: 'free-preferred' };
    }
    console.warn('[eBay ShippingPick] WARN free-shipping opt-in but no $0 policy found on the account — falling back to normal smart-pick priority.');
  }

  // 1. Calculated (weight-based) — only if item has a valid weight, else eBay rejects publish with error 25020
  const calc = policies.find((p) => hasCostType(p, 'CALCULATED'));
  if (calc && itemHasWeight) {
    console.log(`[eBay ShippingPick] policy="${calc.name}" reason="weight-based"`);
    return { policyId: calc.fulfillmentPolicyId, reason: 'weight-based' };
  }
  if (calc && !itemHasWeight) {
    console.warn(`[eBay ShippingPick] WARN skipping CALCULATED policy "${calc.name}" — item has no packageWeightOz (would cause eBay error 25020). Falling back to flat-rate/free.`);
  }

  // 2. Flat-rate (non-zero cost). Use shippingServices[0].shippingCost.value if present to distinguish "free".
  const flat = policies.find((p) => {
    if (!hasCostType(p, 'FLAT_RATE')) return false;
    const opt = (p.shippingOptions as any[]).find((o) => o.costType === 'FLAT_RATE');
    const svc = opt?.shippingServices?.[0];
    const cost = Number(svc?.shippingCost?.value ?? svc?.additionalShippingCost?.value ?? 0);
    return cost > 0;
  });
  if (flat) {
    console.log(`[eBay ShippingPick] policy="${flat.name}" reason="flat-rate"`);
    return { policyId: flat.fulfillmentPolicyId, reason: 'flat-rate' };
  }

  // 3. Free shipping fallback (any remaining policy, prefer those with FLAT_RATE costType or name containing "free")
  const free = policies.find((p) =>
    hasCostType(p, 'FLAT_RATE') || /free/i.test(p.name || '')
  ) || policies[0];
  if (free) {
    console.log(`[eBay ShippingPick] policy="${free.name}" reason="free-fallback"`);
    return { policyId: free.fulfillmentPolicyId, reason: 'free-fallback' };
  }

  return null;
}

/**
 * Resolve policies for a single item based on organizer's policy mapping.
 * Priority: category override → shipping classification → weight tier → default.
 * Falls back to EbayConnection defaults if no mapping exists.
 *
 * Returns policy IDs, draft mode flag, merchant location source, and routing reason for logging.
 */
interface PolicyRoutingResult {
  fulfillmentPolicyId: string;
  returnPolicyId: string;
  paymentPolicyId: string;
  descriptionHtml: string | null;
  pushAsDraft: boolean;
  merchantLocationSource: string;
  routingReason: string;
}

// Exported (2026-08-14) so ebayPublishService.ts's 25007 self-healer can lazily import
// and reuse this SAME routing cascade rather than re-deriving it -- mirrors the existing
// lazy-import pattern that file already uses for suggestEbayCategoryForTitle (heal25005),
// which avoids a static circular dependency (ebayPublishService is itself imported here).
export async function resolvePoliciesForItem(
  organizerId: string,
  item: {
    id: string;
    packageWeightOz?: number | null;
    packageLengthIn?: number | null;
    packageWidthIn?: number | null;
    packageHeightIn?: number | null;
    packageType?: string | null;
    ebayShippingClassification?: string | null;
    ebayCategoryId?: string | null;
    category?: string | null;
    ebayShippingOverride?: string | null;
    ebayFulfillmentPolicyOverrideId?: string | null;
    /** Item's current listing price -- gates eBay Standard Envelope flat-rate eligibility. */
    price?: number | null;
    /** (2026-08-14) Organizer-confirmed weight/dims vs. an unconfirmed AI estimate --
     *  gates the UNKNOWN-classification fallback below (see that comment). Optional,
     *  permissive-by-default: undefined behaves as before. */
    packageConfirmedByOrganizer?: boolean | null;
    /** ADR-136 Addendum C: true for a bulk lot bundle. The eBay Standard Envelope is never picked for it. */
    neverStandardEnvelope?: boolean;
  },
  smartPickContext?: {
    fetchFulfillmentPolicies?: () => Promise<any[]>;
    fromZip?: string | null;
  }
): Promise<PolicyRoutingResult | { error: string; code: string; message: string }> {
  const organizer = await prisma.organizer.findUnique({
    where: { id: organizerId },
    include: { ebayConnection: true, ebayPolicyMapping: true },
  });

  if (!organizer?.ebayConnection) {
    return {
      error: 'EBAY_NOT_CONNECTED',
      code: 'EBAY_NOT_CONNECTED',
      message: 'eBay account not connected',
    };
  }

  const mapping = organizer.ebayPolicyMapping;
  const conn = organizer.ebayConnection;

  // Item-level LOCAL_PICKUP_ONLY override — highest priority, beats all other routing rules.
  // Looks for a synced fulfillment policy with pickupDropOff=true or name containing "local pickup".
  if (item.ebayShippingOverride === 'LOCAL_PICKUP_ONLY') {
    const returnPolicyId = mapping?.defaultReturnPolicyId || conn.returnPolicyId;
    const paymentPolicyId = mapping?.defaultPaymentPolicyId || conn.paymentPolicyId;
    // FIX 2026-07-16: previously read (conn as any).fulfillmentPolicies -- a field that does NOT
    // exist on EbayConnection (schema has only the singular fulfillmentPolicyId), so allPolicies was
    // ALWAYS [] and the "Local Pickup ONLY" policy was never found. LOCAL_PICKUP_ONLY therefore fell
    // through to a shipping policy on EVERY item (then failed to publish with eBay 25101 for items
    // with no package dims). Use the same lazy fetcher the rest of routing uses so the real synced
    // eBay policies are actually searched.
    const allPolicies: any[] = smartPickContext?.fetchFulfillmentPolicies
      ? await smartPickContext.fetchFulfillmentPolicies()
      : [];
    const localPickupPolicy = allPolicies.find(
      (p: any) => p.pickupDropOff === true || /local\s*pickup/i.test(p.name || '')
    );
    if (localPickupPolicy) {
      console.log(`[eBay ShippingPick] item=${item.id} LOCAL_PICKUP_ONLY → policy="${localPickupPolicy.fulfillmentPolicyId}"`);
      return {
        fulfillmentPolicyId: localPickupPolicy.fulfillmentPolicyId,
        returnPolicyId: returnPolicyId || '',
        paymentPolicyId: paymentPolicyId || '',
        descriptionHtml: mapping?.defaultDescriptionHtml ?? null,
        pushAsDraft: false,
        merchantLocationSource: mapping?.merchantLocationSource || conn.merchantLocationSource || 'SALE_ADDRESS',
        routingReason: 'local-pickup-override',
      };
    }
    console.warn(`[eBay ShippingPick] item=${item.id} LOCAL_PICKUP_ONLY requested but no local pickup policy found — falling through to normal routing`);
  }

  // Item-level fulfillment-policy override — organizer picked a specific eBay shipping
  // policy for THIS item; it beats the org-default and the weight/category cascade below.
  if (item.ebayFulfillmentPolicyOverrideId) {
    const returnPolicyId = mapping?.defaultReturnPolicyId || conn.returnPolicyId;
    const paymentPolicyId = mapping?.defaultPaymentPolicyId || conn.paymentPolicyId;
    if (!returnPolicyId || !paymentPolicyId) {
      return {
        error: 'POLICIES_NOT_CONFIGURED',
        code: 'POLICIES_NOT_CONFIGURED',
        message: 'Please set default return and payment policies in eBay Settings.',
      };
    }
    console.log(`[eBay ShippingPick] item=${item.id} policy="${item.ebayFulfillmentPolicyOverrideId}" reason="item-fulfillment-override"`);
    return {
      fulfillmentPolicyId: item.ebayFulfillmentPolicyOverrideId,
      returnPolicyId,
      paymentPolicyId,
      descriptionHtml: mapping?.defaultDescriptionHtml ?? null,
      pushAsDraft: mapping?.pushAsDraft ?? false,
      merchantLocationSource: mapping?.merchantLocationSource || conn.merchantLocationSource || 'SALE_ADDRESS',
      routingReason: 'item-fulfillment-override',
    };
  }

  // Organizer-level explicit override beats every other rule.
  // When ebayDefaultShippingPolicyId is set, smart-pick and weight/category mappings are skipped.
  if (organizer.ebayDefaultShippingPolicyId) {
    const returnPolicyId = mapping?.defaultReturnPolicyId || conn.returnPolicyId;
    const paymentPolicyId = mapping?.defaultPaymentPolicyId || conn.paymentPolicyId;
    if (!returnPolicyId || !paymentPolicyId) {
      return {
        error: 'POLICIES_NOT_CONFIGURED',
        code: 'POLICIES_NOT_CONFIGURED',
        message: 'Please set default return and payment policies in eBay Settings.',
      };
    }
    console.log(`[eBay ShippingPick] policy="${organizer.ebayDefaultShippingPolicyId}" reason="organizer-default-shipping-policy"`);
    return {
      fulfillmentPolicyId: organizer.ebayDefaultShippingPolicyId,
      returnPolicyId,
      paymentPolicyId,
      descriptionHtml: mapping?.defaultDescriptionHtml ?? null,
      pushAsDraft: mapping?.pushAsDraft ?? false,
      merchantLocationSource: mapping?.merchantLocationSource || conn.merchantLocationSource || 'SALE_ADDRESS',
      routingReason: 'organizer-default-shipping-policy',
    };
  }

  // ── Shared resolution helpers (2026-08-16) ────────────────────────────────
  // Return/payment policies, the result shape, the package dims and the organizer's
  // chosen last-resort fallback are identical in every branch below, so they are
  // derived ONCE here instead of being re-derived (and drifting) per branch.
  const sharedReturnPolicyId = mapping?.defaultReturnPolicyId || conn.returnPolicyId;
  const sharedPaymentPolicyId = mapping?.defaultPaymentPolicyId || conn.paymentPolicyId;
  const policiesNotConfigured = {
    error: 'POLICIES_NOT_CONFIGURED',
    code: 'POLICIES_NOT_CONFIGURED',
    message: 'Please set default return and payment policies in eBay Settings.',
  };
  const buildResult = (policyId: string, reason: string): PolicyRoutingResult => ({
    fulfillmentPolicyId: policyId,
    returnPolicyId: sharedReturnPolicyId || '',
    paymentPolicyId: sharedPaymentPolicyId || '',
    descriptionHtml: mapping?.defaultDescriptionHtml ?? null,
    pushAsDraft: mapping?.pushAsDraft ?? false,
    merchantLocationSource: mapping?.merchantLocationSource || conn.merchantLocationSource || 'SALE_ADDRESS',
    routingReason: reason,
  });
  const packageDims =
    item.packageLengthIn != null && item.packageWidthIn != null && item.packageHeightIn != null
      ? { length: Number(item.packageLengthIn), width: Number(item.packageWidthIn), height: Number(item.packageHeightIn) }
      : null;

  // ── Organizer-chosen routing fallback (2026-08-16, Patrick decision) ──────
  // What happens when NOTHING in the cascade matched. This used to end at
  // EbayConnection.fulfillmentPolicyId -- which on a real connected account is
  // whatever policy happened to be picked at setup time, frequently a $0 "Free
  // Domestic Shipping" policy, so a full fall-through silently made the ORGANIZER
  // eat the label. It is now an explicit organizer setting
  // (EbayPolicyMapping.fallbackStrategy) that defaults to CALCULATED: eBay computes
  // the real rate at checkout from the buyer's ZIP. When the chosen strategy cannot
  // be satisfied we soft-block and say so rather than guessing a policy -- an
  // actionable error beats an invisible loss.
  const fallbackStrategy = (mapping?.fallbackStrategy || 'CALCULATED').toUpperCase();
  const applyFallbackStrategy = async (
    context: string
  ): Promise<PolicyRoutingResult | { error: string; code: string; message: string }> => {
    const hasWeightForCompute = item.packageWeightOz != null && item.packageWeightOz > 0;
    const fromZipForFallback = smartPickContext?.fromZip ?? null;

    if (sharedReturnPolicyId && sharedPaymentPolicyId) {
      // (a) CALCULATED — the recommended default. Buyer pays eBay's real computed rate
      //     plus handling sized to offset eBay's FVF on shipping.
      if (fallbackStrategy === 'CALCULATED' && hasWeightForCompute) {
        const calc = await ensureCalculatedPolicyWithHandling(
          organizerId, item.packageWeightOz!, packageDims, fromZipForFallback,
          item.packageType, item.ebayCategoryId ?? null, item.price ?? null
        );
        if (calc) {
          console.log(`[eBay ShippingPick] item=${item.id} fallback=CALCULATED (from ${context}) policy=${calc.policyId}`);
          return buildResult(calc.policyId, `fallback-calculated:${calc.handlingCost}`);
        }
      }

      // (b) FLAT_RATE — one predictable buyer price, computed fresh from real carrier
      //     rates. Also the degradation path for CALCULATED when eBay policy
      //     provisioning fails, preserving the pre-existing calc→flat behaviour.
      if ((fallbackStrategy === 'FLAT_RATE' || fallbackStrategy === 'CALCULATED') && hasWeightForCompute) {
        const flat = await ensureFvfFlatRatePolicy(
          organizerId, item.packageWeightOz!, packageDims, fromZipForFallback,
          item.packageType, item.ebayCategoryId ?? null, item.price ?? null
        );
        if (flat) {
          console.log(`[eBay ShippingPick] item=${item.id} fallback=FLAT_RATE (from ${context}) policy=${flat.policyId}`);
          return buildResult(flat.policyId, `fallback-flat:${flat.flatRate}`);
        }
      }

      // (c) POLICY — the organizer named one of their own eBay policies.
      if (fallbackStrategy === 'POLICY' && mapping?.defaultFulfillmentPolicyId) {
        console.log(`[eBay ShippingPick] item=${item.id} fallback=POLICY (from ${context}) policy=${mapping.defaultFulfillmentPolicyId}`);
        return buildResult(mapping.defaultFulfillmentPolicyId, 'fallback-organizer-policy');
      }

      // (d) LOCAL_PICKUP — same finder the item-level LOCAL_PICKUP_ONLY override uses.
      if (fallbackStrategy === 'LOCAL_PICKUP') {
        const allPolicies: any[] = smartPickContext?.fetchFulfillmentPolicies
          ? await smartPickContext.fetchFulfillmentPolicies()
          : [];
        const localPickupPolicy = allPolicies.find(
          (pol: any) => pol.pickupDropOff === true || /local\s*pickup/i.test(pol.name || '')
        );
        if (localPickupPolicy) {
          console.log(`[eBay ShippingPick] item=${item.id} fallback=LOCAL_PICKUP (from ${context}) policy=${localPickupPolicy.fulfillmentPolicyId}`);
          return buildResult(localPickupPolicy.fulfillmentPolicyId, 'fallback-local-pickup');
        }
        console.warn(`[eBay ShippingPick] item=${item.id} fallback=LOCAL_PICKUP but no local-pickup policy exists on the account`);
      }
    }

    // (e) BLOCK, or the chosen strategy could not be satisfied. Soft-block and flag
    //     for review. Deliberately does NOT fall back to conn.fulfillmentPolicyId --
    //     that silent path is exactly the loss-maker this setting replaces.
    await prisma.item.update({
      where: { id: item.id },
      data: { ebayNeedsReview: true },
    }).catch(() => undefined);
    if (!sharedReturnPolicyId || !sharedPaymentPolicyId) return policiesNotConfigured;
    if (!hasWeightForCompute && (fallbackStrategy === 'CALCULATED' || fallbackStrategy === 'FLAT_RATE')) {
      console.warn(`[eBay ShippingPick] item=${item.id} fallback=${fallbackStrategy} needs a package weight — soft-blocked (from ${context})`);
      return {
        error: 'NEEDS_PACKAGE_DETAILS',
        code: 'NEEDS_PACKAGE_DETAILS',
        message: 'Add the package weight and box dimensions so eBay can work out the buyer\'s shipping, or choose a different shipping fallback in eBay Settings.',
      };
    }
    console.warn(`[eBay ShippingPick] item=${item.id} fallback=${fallbackStrategy} could not be satisfied — soft-blocked (from ${context})`);
    return {
      error: 'SHIPPING_POLICY_UNAVAILABLE',
      code: 'SHIPPING_POLICY_UNAVAILABLE',
      message: 'We couldn\'t work out shipping for this item. Check your shipping fallback in eBay Settings, confirm your return and payment policies are set, then try again.',
    };
  };

  // ── Shipping-mode routing (calculated vs flat-tiers) ───────────────────────
  // Default mode = CALCULATED: the buyer pays the real rate eBay computes at
  // checkout from their ZIP. Requires the item to have a weight AND all 3 dims so
  // eBay does not reject the publish. New organizers default here; existing
  // organizers with configured weight tiers are migrated to FLAT_TIERS (backfill).
  const shippingMode = mapping?.shippingMode || 'CALCULATED';

  // ── eBay Standard Envelope pick (roadmap #624) ──────────────────────────────
  // Return the organizer's OWN configured envelope policy (e.g. "3oz under $20 Ebay Std
  // Env $1.65") instead of routing an item eBay itself prices through that program onto a
  // FindA.Sale-provisioned policy. Defined once here and called from BOTH shipping-mode
  // branches below (2026-08-11 parity fix): it was previously inlined as FLAT_TIERS step
  // 3b only, and because the CALCULATED branch RETURNS at calculated-with-handling it
  // could never reach that step -- an envelope-eligible item on a CALCULATED organizer was
  // quoted eBay's real parcel rate plus handling instead of the ~$1.03-$1.65 envelope rate
  // the organizer had already set up.
  //
  // Cheap weight/price pre-gate first (no I/O) so the vast majority of items never pay for
  // the extra rate computation. resolveItemShipping then runs the AUTHORITATIVE check
  // (eligible-category allowlist, envelope dimensions, thickness) inside
  // evaluateStandardEnvelope. Reusing resolveItemShipping here rather than re-deriving the
  // match is deliberate: it is this project's single source of truth for buyer shipping, so
  // the push path and the preview cannot drift apart. Wrapped in try/catch -- an envelope
  // lookup must never be able to fail a push; on any error the caller simply falls through
  // to its pre-existing computed-rate path.
  const pickStandardEnvelopePolicy = async (): Promise<
    { policyId: string; policyName: string | null; buyerAmountCents: number } | null
  > => {
    const envelopePolicyFetcher = smartPickContext?.fetchFulfillmentPolicies;
    if (!envelopePolicyFetcher) return null;
    if (item.neverStandardEnvelope === true) return null; // bulk lot bundle (ADR-136 Addendum C)
    if (item.packageWeightOz == null || item.packageWeightOz <= 0) return null;
    if (item.packageWeightOz > EBAY_STANDARD_ENVELOPE_MAX_WEIGHT_OZ) return null;
    if (item.price == null || !(item.price < EBAY_STANDARD_ENVELOPE_MAX_PRICE_USD)) return null;
    try {
      const envelopeResolved = await resolveItemShipping({
        organizer: { lat: organizer.lat, lng: organizer.lng },
        mapping,
        item: {
          packageWeightOz: item.packageWeightOz,
          packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
          packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
          packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
          ebayShippingOverride: item.ebayShippingOverride ?? null,
          ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId ?? null,
          ebayShippingClassification: item.ebayShippingClassification ?? null,
          ebayCategoryId: item.ebayCategoryId ?? null,
          packageType: item.packageType ?? null,
          price: item.price ?? null,
        },
        fromZip: smartPickContext?.fromZip ?? null,
        fetchFulfillmentPolicies: envelopePolicyFetcher,
      });
      if (envelopeResolved.source === 'standard-envelope' && envelopeResolved.fulfillmentPolicyId) {
        return {
          policyId: envelopeResolved.fulfillmentPolicyId,
          policyName: envelopeResolved.policyName,
          buyerAmountCents: envelopeResolved.buyerAmountCents,
        };
      }
    } catch (envelopeErr: any) {
      console.warn(
        `[eBay ShippingPick] item=${item.id} standard-envelope lookup failed (non-fatal, falling through to the computed rate): ${envelopeErr?.message || envelopeErr}`
      );
    }
    return null;
  };

  // ── MODE-AGNOSTIC ROUTING (2026-08-16) ────────────────────────────────────
  // BUG FIXED HERE: every rule in this block used to live inside the FLAT_TIERS
  // cascade further down. The CALCULATED branch below RETURNS on every path, so for
  // a CALCULATED organizer -- which is the schema default for every new organizer --
  // categoryOverrides, heavyOversizedPolicyId, fragilePolicyId and unknownPolicyId
  // were dead configuration: the settings page let them be set and nothing ever read
  // them. They are explicit, hand-made organizer routing decisions and now bind in
  // BOTH modes, before any automatic rate computation. ebayShippingResolver.ts (the
  // preview twin) carries the identical reorder.
  {
    let overridePolicyId: string | null = null;
    let overrideReason = '';

    // 1. Shipping-classification override (oddball items).
    if (item.ebayShippingClassification === 'HEAVY_OVERSIZED' && mapping?.heavyOversizedPolicyId) {
      overridePolicyId = mapping.heavyOversizedPolicyId;
      overrideReason = 'classification:HEAVY_OVERSIZED';
    } else if (item.ebayShippingClassification === 'FRAGILE' && mapping?.fragilePolicyId) {
      overridePolicyId = mapping.fragilePolicyId;
      overrideReason = 'classification:FRAGILE';
    }

    // 2. Category override (exact ebayCategoryId match).
    if (!overridePolicyId && item.ebayCategoryId) {
      const categoryOverrides = (mapping?.categoryOverrides as any[]) || [];
      const match = categoryOverrides.find((c: any) => c.categoryId === item.ebayCategoryId);
      if (match?.policyId) {
        overridePolicyId = match.policyId;
        overrideReason = `category-override:${item.ebayCategoryId}`;
      }
    }

    // 3. UNKNOWN-classification safety policy -- ONLY when we genuinely have nothing to
    // compute a rate from. classifyEbayShipping() reads item.category/item.tags against a
    // small hardcoded keyword list -- categories like "Musical Instruments & Gear" or
    // "Business & Industrial:...:Pipe Fittings" don't match ANY of it and fall through to
    // UNKNOWN, but that says nothing about whether the item is actually shippable. An item
    // with a real, organizer-entered weight + full dimensions isn't unknown -- it's just a
    // category the classifier doesn't recognize. Confirmed 2026-08-14: a fully-measured
    // ukulele (24oz, 19x8x3in, packageConfirmedByOrganizer=true) was silently landing on
    // this organizer's unknownPolicyId, which turned out to be eBay's real "Local Pickup
    // ONLY" policy (verified live via GET /sell/account/v1/fulfillment_policy) -- giving
    // real buyers zero shipping option on an obviously shippable item. Gate this branch to
    // only fire when weight or dims are actually missing; a measured item falls through to
    // the computed rate instead, which itself hard-blocks anything too big/heavy for every
    // modeled carrier (ensureFvfFlatRatePolicy -> ShippingHardBlockError) rather than
    // silently defaulting a large/expensive item to local-pickup-only.
    const hasMeasuredPackage =
      item.packageWeightOz != null &&
      item.packageWeightOz > 0 &&
      packageDims != null &&
      item.packageConfirmedByOrganizer !== false;
    if (
      !overridePolicyId &&
      (item.ebayShippingClassification === 'UNKNOWN' || !item.ebayShippingClassification) &&
      mapping?.unknownPolicyId &&
      !hasMeasuredPackage
    ) {
      overridePolicyId = mapping.unknownPolicyId;
      overrideReason = 'classification:UNKNOWN';
    }

    if (overridePolicyId) {
      if (!sharedReturnPolicyId || !sharedPaymentPolicyId) return policiesNotConfigured;
      console.log(`[eBay ShippingPick] cascade-step=override reason=${overrideReason} mode=${shippingMode} item=${item.id}`);
      return buildResult(overridePolicyId, overrideReason);
    }
  }

  // 4. Free-shipping opt-in — the organizer absorbs the label, buyer pays $0. Sits
  // BELOW the override rules above (a blanket opt-in must not promise free shipping on
  // an item explicitly routed to a heavy/oversized or local-pickup policy) and ABOVE
  // both computed-rate paths. Previously this was checked only inside the CALCULATED
  // branch, and only for items with NO weight -- so a FLAT_TIERS organizer's opt-in was
  // ignored outright and a CALCULATED organizer's was ignored on every measured item,
  // while the preview (ebayShippingResolver.ts) said "free" for both. They now agree.
  if (mapping?.freeShippingOptIn) {
    const freePick = await pickFulfillmentPolicySmart(
      smartPickContext?.fetchFulfillmentPolicies,
      false,
      true
    );
    const chosenFree = freePick?.policyId || conn.fulfillmentPolicyId;
    if (chosenFree && sharedReturnPolicyId && sharedPaymentPolicyId) {
      console.log(`[eBay ShippingPick] cascade-step=free-shipping-opt-in mode=${shippingMode} item=${item.id} policy=${chosenFree}`);
      return buildResult(chosenFree, 'free-shipping-opt-in');
    }
    console.warn(`[eBay ShippingPick] item=${item.id} free-shipping opt-in set but no usable policy — continuing down the cascade`);
  }

  // 5. eBay Standard Envelope — the organizer's OWN configured envelope policy, shared
  // by both modes (roadmap #624). Hoisted here from the two per-branch call sites so
  // there is exactly one, at one precedence.
  {
    const envelopePick = await pickStandardEnvelopePolicy();
    if (envelopePick) {
      if (!sharedReturnPolicyId || !sharedPaymentPolicyId) return policiesNotConfigured;
      console.log(
        `[eBay ShippingPick] cascade-step=standard-envelope mode=${shippingMode} item=${item.id} policy="${envelopePick.policyName}" id=${envelopePick.policyId} buyerAmount=$${(envelopePick.buyerAmountCents / 100).toFixed(2)}`
      );
      return buildResult(envelopePick.policyId, `standard-envelope:${(envelopePick.buyerAmountCents / 100).toFixed(2)}`);
    }
  }

  if (shippingMode === 'CALCULATED') {
    if (!sharedReturnPolicyId || !sharedPaymentPolicyId) return policiesNotConfigured;

    const hasWeight = item.packageWeightOz != null && item.packageWeightOz > 0;
    if (hasWeight) {
      // Real-calculated-shipping-plus-handling path (Patrick decision, replaces
      // FVF-flat as PRIMARY): buyer pays eBay's real CALCULATED rate at checkout,
      // plus a packageHandlingCost sized to offset eBay's 13.6% FVF on shipping, so
      // the organizer still nets at least the estimated USPS label cost.
      const calcHandlingResult = await ensureCalculatedPolicyWithHandling(
        organizerId,
        item.packageWeightOz!,
        packageDims,
        smartPickContext?.fromZip ?? null,
        item.packageType, // ADR-103 Phase 4: AHS packaging-attribute trigger input
        item.ebayCategoryId ?? null,
        item.price ?? null
      );
      if (calcHandlingResult) {
        console.log(
          `[eBay ShippingPick] cascade-step=calculated-with-handling item=${item.id} handlingCost=${calcHandlingResult.handlingCost} bucketedRate=${calcHandlingResult.bucketedRate} policy=${calcHandlingResult.policyId}`
        );
        return buildResult(calcHandlingResult.policyId, `calculated-with-handling:${calcHandlingResult.handlingCost}`);
      }
      console.warn(`[eBay ShippingPick] item=${item.id} calculated-with-handling provisioning failed — deferring to the organizer's chosen fallback`);
    }

    // No weight, or provisioning failed. Hand off to the organizer's chosen fallback
    // (default CALCULATED, which degrades to a computed flat rate) rather than
    // "falling through to the flat-tier cascade below as a safety net" -- the comment
    // that used to sit here was wrong. The cascade below dereferences `mapping`
    // non-optionally and was only ever reachable from the free-shipping-opt-in miss,
    // which is now handled above the mode fork. This branch always terminates.
    return applyFallbackStrategy(hasWeight ? 'calculated-provisioning-failed' : 'calculated-no-weight');
  }

  // No mapping row at all. HONEST STATUS (2026-08-16): this block is currently
  // UNREACHABLE and was already unreachable before this session. shippingMode falls back
  // to 'CALCULATED' when mapping is null, and the CALCULATED branch above returns on
  // every path, so control never arrives here with mapping === null. It is retained
  // rather than deleted because it encodes a real product decision (an organizer who has
  // never opened eBay Settings gets smart-pick against their own live eBay policies, not
  // a FindA.Sale-provisioned policy) and deleting a reachable-looking fallback is a
  // Removal-Gate decision, not a cleanup. If it is ever to be removed, that is Patrick's
  // call, not an agent's.
  if (!mapping) {
    if (!conn.returnPolicyId || !conn.paymentPolicyId) {
      return {
        error: 'POLICIES_NOT_CONFIGURED',
        code: 'POLICIES_NOT_CONFIGURED',
        message: 'Please complete eBay setup in Settings: pick your default policies before pushing.',
      };
    }
    // Prefer smart-pick over the stale connection-default fulfillment policy when we have policies to choose from.
    const smartPicked = await pickFulfillmentPolicySmart(
      smartPickContext?.fetchFulfillmentPolicies,
      Boolean(item.packageWeightOz && item.packageWeightOz > 0)
    );
    const chosenFulfillmentId = smartPicked?.policyId || conn.fulfillmentPolicyId;
    if (!chosenFulfillmentId) {
      return {
        error: 'POLICIES_NOT_CONFIGURED',
        code: 'POLICIES_NOT_CONFIGURED',
        message: 'Please complete eBay setup in Settings: pick your default policies before pushing.',
      };
    }
    return {
      fulfillmentPolicyId: chosenFulfillmentId,
      returnPolicyId: conn.returnPolicyId,
      paymentPolicyId: conn.paymentPolicyId,
      descriptionHtml: null,
      pushAsDraft: false,
      merchantLocationSource: conn.merchantLocationSource || 'SALE_ADDRESS',
      routingReason: smartPicked ? `smart-pick:${smartPicked.reason}` : 'fallback-to-connection-defaults',
    };
  }

  // ── FLAT_TIERS cascade (ADR-102, roadmap #622) ────────────────────────────
  // What used to be a 6-step cascade is now 2 steps. Steps 1-3b (classification
  // override, category override, UNKNOWN safety policy, Standard Envelope) were lifted
  // into the mode-agnostic block ABOVE the shipping-mode fork on 2026-08-16, because
  // the CALCULATED branch returns on every path and so never reached them -- they were
  // dead for every CALCULATED organizer, which is the default for every new organizer.
  // Steps 5-6 (mapping.defaultFulfillmentPolicyId, then smart-pick, then
  // conn.fulfillmentPolicyId) are replaced by the organizer's explicit
  // fallbackStrategy: the old chain ended at a policy nobody chose for this purpose,
  // frequently a $0 free-shipping policy, and quietly made the organizer eat the label.
  //
  // What remains here:
  //   1. Computed flat rate (ensureFvfFlatRatePolicy) — the real cheapest USPS/UPS/FedEx
  //      rate for this item's weight+dims+origin, grossed up for eBay's FVF, bucketed.
  //      This replaced weight-tier-ladder matching as PRIMARY in ADR-102 because the old
  //      hand-maintained ladder went stale (0-1lb, 7-45lb coverage gaps); a computed rate
  //      can't develop a gap. weightTierMappings/cubicTierMappings are no longer read by
  //      ANY routing path in this file — the columns are retained (no data loss, trivial
  //      revert) and the Google Merchant feed no longer prices from them either.
  //   2. The organizer's chosen fallback (applyFallbackStrategy).
  if (item.packageWeightOz != null && item.packageWeightOz > 0) {
    const computedFvf = await ensureFvfFlatRatePolicy(
      organizerId,
      item.packageWeightOz,
      packageDims,
      smartPickContext?.fromZip ?? null,
      item.packageType, // ADR-103 Phase 4
      item.ebayCategoryId ?? null,
      item.price ?? null
    );
    if (computedFvf) {
      if (!sharedReturnPolicyId || !sharedPaymentPolicyId) return policiesNotConfigured;
      console.log(
        `[eBay ShippingPick] cascade-step=computed-flat item=${item.id} flatRate=${computedFvf.flatRate} policy=${computedFvf.policyId} weightOz=${item.packageWeightOz} packageType=${item.packageType ?? 'null'}`
      );
      return buildResult(computedFvf.policyId, `flat-tiers-computed:${computedFvf.flatRate}`);
    }
    console.warn(`[eBay ShippingPick] item=${item.id} FLAT_TIERS computed-rate provisioning failed — deferring to the organizer's chosen fallback`);
  }

  return applyFallbackStrategy(
    item.packageWeightOz != null && item.packageWeightOz > 0
      ? 'flat-tiers-computed-rate-failed'
      : 'flat-tiers-no-weight'
  );
}



// ─────────────────────────────────────────────────────────────────────────────
// Phase 2 (Part B): Shipping-policy re-sync for LIVE listings.
// ADR: claude_docs/feature-notes/adr-shipping-policy-resync.md
//
// When a live eBay listing's shipping-determining inputs change (organizer
// weighs/measures the item, or re-pushes), re-resolve the authoritative
// fulfillment policy and re-apply it to the live offer. publishItemOffer used
// to no-op on already-live items, so the policy never updated. These helpers
// fix that. Conservative by design: only re-pin when the policy id actually
// differs, always respect the rate limiter, never throw.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Concatenated carrier rate-table effective-date version string, e.g.
 * `USPS:2026-04-26|UPS:2026-06-14|FEDEX:2026-06-14`. Stored on the item when a
 * shipping policy is (re)applied so Phase 3 drift detection can tell whether the
 * applied amount reflects the current rate tables.
 */
export function currentEbayRateVersion(): string {
  return `USPS:${USPS_RATE_EFFECTIVE_DATE}|UPS:${UPS_RATE_EFFECTIVE_DATE}|FEDEX:${FEDEX_RATE_EFFECTIVE_DATE}`;
}

/**
 * Apply a new fulfillmentPolicyId to an EXISTING live eBay offer.
 *
 * eBay offer PUT is a full REPLACE (not partial-merge), so we GET the current
 * offer, merge in the new listingPolicies.fulfillmentPolicyId, strip read-only
 * fields eBay rejects on PUT (offerId/offerState/listing/status), and PUT the
 * complete object back. Mirrors the GET-merge-PUT + read-only-strip pattern used
 * in the 25005 retry path of pushSaleToEbay.
 *
 * On a published offer, success means the LIVE listing shows the policy (services/ebayLiveShippingPolicy).
 *
 * Returns { success } — never throws.
 */
export async function applyFulfillmentPolicyToOffer(
  offerId: string,
  fulfillmentPolicyId: string,
  accessToken: string
): Promise<{ success: boolean; status?: number; error?: string; detail?: string }> {
  try {
    const headers = { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() };
    const offerPath = `/sell/inventory/v1/offer/${offerId}`;

    // GET current offer (full object).
    const getRes = await fetch(ebayProxyUrl(encodeURIComponent(offerPath)), { headers });
    if (!getRes.ok) {
      const t = await getRes.text();
      console.warn(`[eBay ResyncShipping] offer GET failed: ${getRes.status} ${t.slice(0, 200)}`);
      return { success: false, status: getRes.status, error: 'OFFER_GET_FAILED' };
    }
    const offer = (await getRes.json()) as any;

    // Merge in the new fulfillment policy id, preserving the other listing policies.
    const existingPolicies = (offer.listingPolicies as Record<string, unknown> | undefined) ?? {};
    const liveListingId: string | null =
      offer.status === 'PUBLISHED' && offer.listing?.listingStatus !== 'ENDED' ? offer.listing?.listingId ?? null : null;
    if (existingPolicies.fulfillmentPolicyId === fulfillmentPolicyId) {
      // Nothing to change on an unpublished offer — caller decides what to persist.
      if (!liveListingId) return { success: true, status: getRes.status };
      const current = await checkLiveShippingPolicy(accessToken, liveListingId, fulfillmentPolicyId);
      if (current.state === 'match') return { success: true, status: getRes.status };
      if (current.state === 'unverified') return { success: false, error: 'SHIPPING_UNCONFIRMED' };
      // The offer holds the policy but the listing does not (an earlier rejected update): send it again.
    }
    offer.listingPolicies = { ...existingPolicies, fulfillmentPolicyId };

    // Strip read-only fields eBay rejects on PUT.
    delete offer.offerId;
    delete offer.offerState;
    delete offer.listing;
    delete offer.status;

    const putRes = await fetch(ebayProxyUrl(encodeURIComponent(offerPath)), {
      method: 'PUT',
      headers,
      body: JSON.stringify(offer),
    });
    if (!putRes.ok && putRes.status !== 204) {
      const t = await putRes.text();
      console.warn(`[eBay ResyncShipping] offer PUT failed: ${putRes.status} ${t.slice(0, 300)}`);
      return { success: false, status: putRes.status, error: 'OFFER_PUT_FAILED', detail: parseEbayErrorMessage(t) ?? `HTTP ${putRes.status}` };
    }
    trackEbayCall();
    if (liveListingId) {
      const problem = liveShippingProblem(await checkLiveShippingPolicy(accessToken, liveListingId, fulfillmentPolicyId));
      if (problem) return { success: false, status: putRes.status, error: problem.code };
    }
    return { success: true, status: putRes.status };
  } catch (err) {
    console.warn('[eBay ResyncShipping] applyFulfillmentPolicyToOffer threw:', (err as Error).message);
    return { success: false, error: 'EXCEPTION' };
  }
}

/**
 * Organizer for a live eBay listing when the item has NO sale (2026-10-08).
 *
 * Item.saleId is nullable ("Feature #300: inventory items have no sale"); for those rows the
 * owner is Item.organizerId. resyncItemShippingPolicy / reviseNativeListingShippingPolicy used
 * to read ONLY item.sale?.organizer, so every inventory-only (saleId NULL) listing returned
 * 'no-organizer' -- silently, with no log line -- and was never re-pinned by the backfill
 * (the two Cyberforce #1 / Spawn #4 comic listings). Sale items whose organizer failed to load
 * still return null here (we never guess an owner other than the sale's organizer). This is a
 * server-side job with no caller identity, so ownership is item.organizerId itself.
 */
async function loadInventoryItemOrganizer(item: { saleId?: string | null; organizerId?: string | null }) {
  if (item.saleId || !item.organizerId) return null;
  return prisma.organizer.findUnique({
    where: { id: item.organizerId },
    select: {
      id: true,
      lat: true,
      lng: true,
      ebayPolicyMapping: {
        select: {
          shippingMode: true,
          freeShippingOptIn: true,
          categoryOverrides: true,
          heavyOversizedPolicyId: true,
          fragilePolicyId: true,
          unknownPolicyId: true,
        },
      },
    },
  });
}

/**
 * Re-resolve and (if changed) re-apply the shipping policy for a LIVE item.
 *
 * Used by (a) the edit-save path when package dims/weight/type change, and
 * (b) publishItemOffer when re-pushing an already-live item. Conservative:
 * only re-pins when the resolved policy id actually differs from the stored
 * applied id, always respects the rate limiter, and never throws.
 *
 * Returns { changed, reason }. `changed` is true only when the live offer's
 * fulfillment policy was actually updated on eBay.
 */
export async function resyncItemShippingPolicy(
  itemId: string
): Promise<{ changed: boolean; reason: string; detail?: string }> {
  try {
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        ebayListingId: true,
        ebayOfferId: true,
        ebayFulfillmentPolicyId: true,
        ebayShippingAmountCents: true,
        packageWeightOz: true,
        packageLengthIn: true,
        packageWidthIn: true,
        packageHeightIn: true,
        packageType: true,
        packageConfirmedByOrganizer: true,
        ebayShippingClassification: true,
        ebayCategoryId: true,
        category: true,
        ebayShippingOverride: true,
        ebayFulfillmentPolicyOverrideId: true,
        price: true,
        saleId: true,
        organizerId: true,
        sale: {
          select: {
            zip: true,
            organizer: {
              select: {
                id: true,
                lat: true,
                lng: true,
                ebayPolicyMapping: {
                  // ADR-102 (roadmap #622): categoryOverrides/heavyOversizedPolicyId/
                  // fragilePolicyId/unknownPolicyId are required so resolveItemShipping
                  // can check oddball-item overrides before falling through to the
                  // computed rate -- without these the recorded ebayShippingAmountCents
                  // would silently use the computed rate even for an item routed to a
                  // manual override policy. (2026-08-16: those overrides now apply in
                  // BOTH shipping modes, not just FLAT_TIERS.)
                  select: {
                    shippingMode: true,
                    freeShippingOptIn: true,
                    // weightTierMappings deliberately NOT selected (2026-08-16):
                    // resolveItemShipping ignores it since the ADR-102 ladder retirement.
                    categoryOverrides: true,
                    heavyOversizedPolicyId: true,
                    fragilePolicyId: true,
                    unknownPolicyId: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!item) return { changed: false, reason: 'not-found' };
    if (!item.ebayListingId || !item.ebayOfferId) return { changed: false, reason: 'not-live' };

    const organizer = item.sale?.organizer ?? (await loadInventoryItemOrganizer(item));
    if (!organizer) return { changed: false, reason: 'no-organizer' };

    // Safety: never auto-price an item with no weight, and never convert a
    // local-pickup-only listing onto a shipping policy. These need the organizer
    // to add a weight / clear the pickup override — they must not be guessed.
    if (item.packageWeightOz == null || item.packageWeightOz <= 0) return { changed: false, reason: 'no-weight' };
    if (item.ebayShippingOverride === 'LOCAL_PICKUP_ONLY') return { changed: false, reason: 'local-pickup' };

    // Don't spend eBay calls when rate-limited.
    if (isEbayRateLimited()) return { changed: false, reason: 'rate-limited' };

    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) return { changed: false, reason: 'no-token' };

    const fromZip = item.sale?.zip || null;

    // Authoritative new policy id (provisions FVF-flat via ensureFvfFlatRatePolicy
    // when needed). Pass a fetcher so resolvePoliciesForItem can look up real ids.
    const fetchFulfillmentPolicies = async (): Promise<any[]> => {
      try {
        const res = await fetch(
          ebayProxyUrl('/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US&limit=100'),
          { headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() } }
        );
        if (res.ok) {
          trackEbayCall();
          const data = (await res.json()) as any;
          return data.fulfillmentPolicies || [];
        }
      } catch (err) {
        console.warn('[eBay ResyncShipping] fulfillment policy fetch failed:', (err as Error).message);
      }
      return [];
    };

    const routing = await resolvePoliciesForItem(
      organizer.id,
      {
        id: item.id,
        packageWeightOz: item.packageWeightOz,
        packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
        packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
        packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
        packageType: item.packageType,
        ebayShippingClassification: item.ebayShippingClassification,
        ebayCategoryId: item.ebayCategoryId,
        category: item.category,
        ebayShippingOverride: item.ebayShippingOverride,
        ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId,
        price: item.price ?? null,
        packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
      },
      { fetchFulfillmentPolicies, fromZip }
    );

    if ('error' in routing) {
      return { changed: false, reason: routing.code };
    }

    // New buyer-facing shipping amount (for drift detection / persistence).
    const shipping = await resolveItemShipping({
      organizer: { lat: organizer.lat, lng: organizer.lng },
      mapping: organizer.ebayPolicyMapping,
      item: {
        packageWeightOz: item.packageWeightOz,
        packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
        packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
        packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
        ebayShippingOverride: item.ebayShippingOverride,
        ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId,
        ebayShippingClassification: item.ebayShippingClassification,
        ebayCategoryId: item.ebayCategoryId,
        packageType: item.packageType, // ADR-103 Phase 4
        price: item.price ?? null,
        packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
      },
      fromZip,
      // (roadmap #624) Same fetcher resolvePoliciesForItem just used above. Without it the
      // STORED ebayShippingAmountCents would be the FindA.Sale flat fallback while the
      // live offer sits on the organizer's real Standard Envelope policy at a different
      // price -- permanent phantom drift on every subsequent run.
      fetchFulfillmentPolicies,
    });
    const buyerAmountCents = shipping.buyerAmountCents;

    // Only re-pin the live offer when the resolved policy id actually differs.
    if (routing.fulfillmentPolicyId !== item.ebayFulfillmentPolicyId) {
      const applied = await applyFulfillmentPolicyToOffer(
        item.ebayOfferId,
        routing.fulfillmentPolicyId,
        accessToken
      );
      if (!applied.success) {
        return { changed: false, reason: applied.error || 'apply-failed', ...(applied.detail ? { detail: applied.detail } : {}) };
      }
      await prisma.item.update({
        where: { id: item.id },
        data: {
          ebayFulfillmentPolicyId: routing.fulfillmentPolicyId,
          ebayShippingAmountCents: buyerAmountCents,
          ebayShippingRatedAt: new Date(),
          ebayRateVersion: currentEbayRateVersion(),
        },
      });
      console.log(
        `[eBay ResyncShipping] item=${item.id} re-pinned policy ${item.ebayFulfillmentPolicyId ?? '(none)'} -> ${routing.fulfillmentPolicyId} ($${(buyerAmountCents / 100).toFixed(2)})`
      );
      return { changed: true, reason: 'repinned' };
    }

    // Policy unchanged — still refresh the rated amount/version so drift
    // detection has current data on file.
    await prisma.item.update({
      where: { id: item.id },
      data: {
        ebayShippingAmountCents: buyerAmountCents,
        ebayShippingRatedAt: new Date(),
        ebayRateVersion: currentEbayRateVersion(),
      },
    });
    return { changed: false, reason: 'already-current' };
  } catch (err) {
    console.warn(`[eBay ResyncShipping] resyncItemShippingPolicy threw for item ${itemId}:`, (err as Error).message);
    return { changed: false, reason: 'exception' };
  }
}


/**
 * Re-resolve and (if changed) re-apply the shipping policy for a NATIVE eBay
 * listing -- one that has ebayListingId but NO ebayOfferId, meaning it was
 * imported/synced into FindA.Sale (via GetItem/GetMyeBaySelling sync) but was
 * never pushed through FindA.Sale's own Inventory-API publish flow, so no
 * Offer object exists for it. resyncItemShippingPolicy() (above) requires
 * ebayOfferId and cannot touch these -- it applies policy changes via the
 * Inventory API PUT /sell/inventory/v1/offer/{offerId}, which only works on
 * offers FindA.Sale itself created.
 *
 * This function instead uses the older eBay Trading API's ReviseItem call,
 * which can attach a Business Policy shipping profile directly to a listing
 * by ItemID -- no Offer object required. Per eBay's SellerProfilesType
 * reference (developer.ebay.com/devzone/xml/docs/reference/ebay/types/
 * SellerProfilesType.html, confirmed live 2026-08-13), ReviseItem accepts:
 *   <SellerProfiles><SellerShippingProfile><ShippingProfileID>{id}
 *   </ShippingProfileID></SellerShippingProfile></SellerProfiles>
 * -- eBay's documented, current mechanism for updating just the shipping
 * policy on an existing listing by ItemID.
 *
 * Same conservative contract as resyncItemShippingPolicy: only re-pins when
 * the resolved policy id actually differs from the stored applied id, never
 * auto-prices a no-weight or LOCAL_PICKUP_ONLY item, respects the rate
 * limiter, and never throws. Returns { changed, reason }.
 *
 * NOTE (2026-08-13): only the Trading API GetItem (a read) was verified live
 * against this organizer's account this session -- a real ReviseItem write
 * was NOT live-tested. Callers driving this at scale should start with a
 * small limit and spot-check eBay's actual listing page before running
 * against a full backlog. See backfillStaleWeightTierPolicies.ts's dry-run
 * guidance.
 */
export async function reviseNativeListingShippingPolicy(
  itemId: string
): Promise<{ changed: boolean; reason: string }> {
  try {
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        ebayListingId: true,
        ebayOfferId: true,
        ebayFulfillmentPolicyId: true,
        ebayShippingAmountCents: true,
        packageWeightOz: true,
        packageLengthIn: true,
        packageWidthIn: true,
        packageHeightIn: true,
        packageType: true,
        packageConfirmedByOrganizer: true,
        ebayShippingClassification: true,
        ebayCategoryId: true,
        category: true,
        ebayShippingOverride: true,
        ebayFulfillmentPolicyOverrideId: true,
        price: true,
        saleId: true,
        organizerId: true,
        sale: {
          select: {
            zip: true,
            organizer: {
              select: {
                id: true,
                lat: true,
                lng: true,
                ebayPolicyMapping: {
                  select: {
                    shippingMode: true,
                    freeShippingOptIn: true,
                    // weightTierMappings deliberately NOT selected (2026-08-16):
                    // resolveItemShipping ignores it since the ADR-102 ladder retirement.
                    categoryOverrides: true,
                    heavyOversizedPolicyId: true,
                    fragilePolicyId: true,
                    unknownPolicyId: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!item) return { changed: false, reason: 'not-found' };
    // This function exists specifically for the no-offer case -- ebayOfferId
    // is deliberately NOT required here (that's resyncItemShippingPolicy's job).
    if (!item.ebayListingId) return { changed: false, reason: 'no-listing-id' };

    const organizer = item.sale?.organizer ?? (await loadInventoryItemOrganizer(item));
    if (!organizer) return { changed: false, reason: 'no-organizer' };

    // Same safety gates as resyncItemShippingPolicy: never auto-price an item
    // with no weight, and never convert a local-pickup-only listing onto a
    // shipping policy -- these need the organizer to add a weight / clear the
    // pickup override, they must not be guessed.
    if (item.packageWeightOz == null || item.packageWeightOz <= 0) return { changed: false, reason: 'no-weight' };
    if (item.ebayShippingOverride === 'LOCAL_PICKUP_ONLY') return { changed: false, reason: 'local-pickup' };

    // Don't spend eBay calls when rate-limited.
    if (isEbayRateLimited()) return { changed: false, reason: 'rate-limited' };

    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) return { changed: false, reason: 'no-token' };

    const fromZip = item.sale?.zip || null;

    // Authoritative new policy id (provisions FVF-flat via ensureFvfFlatRatePolicy
    // when needed). Pass a fetcher so resolvePoliciesForItem can look up real ids.
    const fetchFulfillmentPolicies = async (): Promise<any[]> => {
      try {
        const res = await fetch(
          ebayProxyUrl('/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US&limit=100'),
          { headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() } }
        );
        if (res.ok) {
          trackEbayCall();
          const data = (await res.json()) as any;
          return data.fulfillmentPolicies || [];
        }
      } catch (err) {
        console.warn('[eBay ReviseNativeShipping] fulfillment policy fetch failed:', (err as Error).message);
      }
      return [];
    };

    const routing = await resolvePoliciesForItem(
      organizer.id,
      {
        id: item.id,
        packageWeightOz: item.packageWeightOz,
        packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
        packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
        packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
        packageType: item.packageType,
        ebayShippingClassification: item.ebayShippingClassification,
        ebayCategoryId: item.ebayCategoryId,
        category: item.category,
        ebayShippingOverride: item.ebayShippingOverride,
        ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId,
        price: item.price ?? null,
        packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
      },
      { fetchFulfillmentPolicies, fromZip }
    );

    if ('error' in routing) {
      return { changed: false, reason: routing.code };
    }

    // Only re-pin the live listing when the resolved policy id actually differs.
    if (routing.fulfillmentPolicyId === item.ebayFulfillmentPolicyId) {
      // Still refresh the rated amount/version so drift detection has current
      // data on file, matching resyncItemShippingPolicy's own no-change branch.
      const unchangedShipping = await resolveItemShipping({
        organizer: { lat: organizer.lat, lng: organizer.lng },
        mapping: organizer.ebayPolicyMapping,
        item: {
          packageWeightOz: item.packageWeightOz,
          packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
          packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
          packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
          ebayShippingOverride: item.ebayShippingOverride,
          ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId,
          ebayShippingClassification: item.ebayShippingClassification,
          ebayCategoryId: item.ebayCategoryId,
          packageType: item.packageType,
          price: item.price ?? null,
          packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
        },
        fromZip,
        fetchFulfillmentPolicies,
      });
      await prisma.item.update({
        where: { id: item.id },
        data: {
          ebayShippingAmountCents: unchangedShipping.buyerAmountCents,
          ebayShippingRatedAt: new Date(),
          ebayRateVersion: currentEbayRateVersion(),
        },
      });
      return { changed: false, reason: 'already-current' };
    }

    // Trading API ReviseItem -- attaches the resolved Business Policy shipping
    // profile directly to the listing by ItemID. No Offer object involved.
    const reviseXml = `<?xml version="1.0" encoding="utf-8"?>
<ReviseItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <Item>
    <ItemID>${item.ebayListingId}</ItemID>
    <SellerProfiles>
      <SellerShippingProfile>
        <ShippingProfileID>${routing.fulfillmentPolicyId}</ShippingProfileID>
      </SellerShippingProfile>
    </SellerProfiles>
  </Item>
</ReviseItemRequest>`;

    const reviseRes = await fetch(ebayProxyUrl('/ws/api.dll'), {
      method: 'POST',
      headers: {
        'X-EBAY-API-CALL-NAME': 'ReviseItem',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml',
        ...ebayProxyHeaders(),
      },
      body: reviseXml,
    });

    if (!reviseRes.ok) {
      const t = await reviseRes.text().catch(() => '');
      console.warn(`[eBay ReviseNativeShipping] ReviseItem HTTP failed for item ${item.id}: ${reviseRes.status} ${t.slice(0, 300)}`);
      return { changed: false, reason: `HTTP_${reviseRes.status}` };
    }
    trackEbayCall();

    const reviseText = await reviseRes.text();
    const ack = xmlVal(reviseText, 'Ack');
    if (ack && ack !== 'Success' && ack !== 'Warning') {
      const errMsg = xmlVal(reviseText, 'LongMessage') || xmlVal(reviseText, 'ShortMessage') || 'Unknown error';
      console.warn(`[eBay ReviseNativeShipping] ReviseItem rejected for item ${item.id}: ${ack} ${errMsg}`);
      return { changed: false, reason: `${ack}:${errMsg}`.slice(0, 120) };
    }

    // New buyer-facing shipping amount (for drift detection / persistence) --
    // same computation resyncItemShippingPolicy uses.
    const shipping = await resolveItemShipping({
      organizer: { lat: organizer.lat, lng: organizer.lng },
      mapping: organizer.ebayPolicyMapping,
      item: {
        packageWeightOz: item.packageWeightOz,
        packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
        packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
        packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
        ebayShippingOverride: item.ebayShippingOverride,
        ebayFulfillmentPolicyOverrideId: item.ebayFulfillmentPolicyOverrideId,
        ebayShippingClassification: item.ebayShippingClassification,
        ebayCategoryId: item.ebayCategoryId,
        packageType: item.packageType,
        price: item.price ?? null,
        packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
      },
      fromZip,
      fetchFulfillmentPolicies,
    });
    const buyerAmountCents = shipping.buyerAmountCents;

    await prisma.item.update({
      where: { id: item.id },
      data: {
        ebayFulfillmentPolicyId: routing.fulfillmentPolicyId,
        ebayShippingAmountCents: buyerAmountCents,
        ebayShippingRatedAt: new Date(),
        ebayRateVersion: currentEbayRateVersion(),
      },
    });
    console.log(
      `[eBay ReviseNativeShipping] item=${item.id} (native listing ${item.ebayListingId}) re-pinned policy ${item.ebayFulfillmentPolicyId ?? '(none)'} -> ${routing.fulfillmentPolicyId} ($${(buyerAmountCents / 100).toFixed(2)})`
    );
    return { changed: true, reason: 'repinned' };
  } catch (err) {
    console.warn(`[eBay ReviseNativeShipping] reviseNativeListingShippingPolicy threw for item ${itemId}:`, (err as Error).message);
    return { changed: false, reason: 'exception' };
  }
}

/**
 * Helper: Map condition ID to eBay Inventory API condition enum.
 * Trading API IDs → Inventory API string enums (NOT the same scale).
 */
function mapConditionIdToEbayCondition(conditionId: string): string {
  const conditionMap: Record<string, string> = {
    '1000': 'NEW',
    '1500': 'NEW_OTHER',
    '1750': 'NEW_WITH_DEFECTS',
    '2500': 'SELLER_REFURBISHED',
    '3000': 'USED_EXCELLENT',   // eBay conditionId 3000 "Used" → Inventory API USED_EXCELLENT (confirmed 2026-05-13)
    '4000': 'USED_VERY_GOOD',   // Trading API 4000 = "Very Good"
    '5000': 'USED_GOOD',        // Trading API 5000 = "Good"
    '6000': 'USED_ACCEPTABLE',  // Trading API 6000 = "Acceptable"
    '7000': 'FOR_PARTS_OR_NOT_WORKING',
  };
  return conditionMap[conditionId] || 'USED_GOOD';
}

/**
 * Helper: Map FindA.Sale condition grade directly to eBay Inventory API enum.
 * Bypasses the two-step Trading API conversion for the push flow.
 *
 * IMPORTANT — condition enums are category-restricted:
 *   - LIKE_NEW       → media only (Books, DVDs, CDs, Video Games)
 *   - USED_EXCELLENT → Vehicles + select Collectibles only
 *   - NEW_OTHER      → some new-goods categories only
 * We therefore default to the most universal enum values. Any category that
 * doesn't accept the default gets remapped by ensureConditionValidForCategory()
 * via eBay's getItemConditionPolicies.
 *
 * U4 (one condition vocabulary): this is now a thin wrapper over desiredEbayCondition(condition, grade) in
 * utils/conditionMapping.ts, the same table the edit-sync path uses. Signature and callers are unchanged.
 * The enum is computed BEFORE ensureConditionValidForCategory, which still remaps category-restricted values.
 */
export function mapGradeToInventoryCondition(grade: string | null | undefined, condition?: string | null): string {
  return desiredEbayCondition(condition, grade);
}

// ── Category/condition/aspect helpers moved to services/ebayPublishService.ts ──
// (Phase 2 of the eBay publish self-heal consolidation, ADR 2026-06-30.)
// getAcceptedConditionsForCategory / ensureConditionValidForCategory /
// getRequiredAspectsForCategory + their caches + the RequiredAspect interface now
// live in the publish service. They are imported below for this controller's
// internal callers, and ensureConditionValidForCategory + RequiredAspect are
// re-exported so existing external importers of them keep resolving.

/**
 * Merge item.tags-derived aspects with auto-filled defaults for any REQUIRED
 * aspect the user didn't provide. Strategy:
 *   1. Keep all aspects the user supplied via tags.
 *   2. For each required aspect not yet present:
 *      a. For Brand: check item.brand directly (organizer-set) → keyword match
 *         → "Unbranded" from enum → do NOT fall to enumValues[0].
 *      b. For MPN/Model/Manufacturer: check item.mpn directly → "Does Not Apply".
 *      c. For Type/Style/Material (enum): check item.tags[] against enum values
 *         → keyword match in title/description → enumValues[0] last resort.
 *      d. If FREE_TEXT — use "Does Not Apply" for identifier-like aspects,
 *         "Unspecified" otherwise.
 * Prevents errorId 25002 "The item specific X is missing".
 */
// Word-boundary substring match — plain .includes() false-positives on
// short brand/identifier tokens embedded in unrelated words (e.g. enum value
// "GE" matching inside the word "age"). Escapes regex metacharacters in the
// needle since brand/MPN enum values can contain them (e.g. "AT&T").
function matchesWholeWord(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'i').test(haystack);
}

async function fillRequiredAspects(
  existing: Record<string, string[]> | undefined,
  categoryId: string,
  item: { title: string; tags: string[]; description?: string | null; brand?: string | null; mpn?: string | null }
): Promise<Record<string, string[]> | undefined> {
  const spec = await getRequiredAspectsForCategory(categoryId);
  if (!spec || spec.length === 0) return existing;

  const result: Record<string, string[]> = { ...(existing || {}) };
  const titleLower = item.title.toLowerCase();
  const descLower = (item.description || '').toLowerCase();

  // Handedness is optional in eBay's eyes, so without this a title that says LH still lists as "Unspecified".
  const hand = handednessFromTitle(item.title);
  const handAspect = hand ? spec.find((a) => /^handedness$/i.test(a.name)) : undefined;
  if (hand && handAspect && !result[handAspect.name]?.length) result[handAspect.name] = [hand];

  for (const aspect of spec) {
    if (!aspect.required) continue;
    // User already provided this aspect via tags — keep their value.
    if (result[aspect.name] && result[aspect.name].length > 0) continue;

    let picked: string | null = null;
    let source: string = 'enum-fallback';

    // Special handling for Brand: check organizer-set value first
    if (/^brand$/i.test(aspect.name)) {
      if (item.brand && item.brand.trim()) {
        picked = item.brand;
        source = 'item.brand';
      } else if (aspect.enumValues.length > 0) {
        // Keyword match in title/description
        for (const val of aspect.enumValues) {
          const vLower = val.toLowerCase();
          if (vLower && (matchesWholeWord(titleLower, vLower) || matchesWholeWord(descLower, vLower))) {
            picked = val;
            source = 'keyword-match';
            break;
          }
        }
        // Prefer "Unbranded" when available — do NOT fall to enumValues[0] for Brand
        if (!picked) {
          const unbranded = aspect.enumValues.find((v) => /unbranded/i.test(v));
          if (unbranded) {
            picked = unbranded;
            source = 'unbranded-default';
          }
        }
      }
      // Final fallback: never leave the Brand aspect unset. eBay rejects with
      // errorId 25002 "The item specific Brand is missing" when a required Brand
      // aspect has no value. This fires when the organizer set no brand AND the
      // category's Brand aspect is free-text (no enumValues) or its enum lacks an
      // "Unbranded" option — previously picked stayed null and Brand was dropped.
      // "Unbranded" is a universally accepted Brand value (valid enum member in
      // virtually all Brand picklists and acceptable as free text).
      if (!picked) {
        picked = 'Unbranded';
        source = 'brand-unbranded-fallback';
      }
    }
    // Special handling for MPN/Model/Manufacturer identifiers: check item.mpn first
    else if (/^(mpn|model|manufacturer)$/i.test(aspect.name)) {
      if (item.mpn && item.mpn.trim()) {
        picked = item.mpn;
        source = 'item.mpn';
      } else if (aspect.enumValues.length > 0) {
        // Try keyword match
        for (const val of aspect.enumValues) {
          const vLower = val.toLowerCase();
          if (vLower && (matchesWholeWord(titleLower, vLower) || matchesWholeWord(descLower, vLower))) {
            picked = val;
            source = 'keyword-match';
            break;
          }
        }
        // Prefer "Does Not Apply" / "Unbranded" / "Not Specified" over arbitrary enum[0]
        if (!picked) {
          const safeDefault = aspect.enumValues.find((v) =>
            /^(does\s*not\s*apply|unbranded|not\s*specified|n\/?a|unspecified)$/i.test(v)
          );
          if (safeDefault) {
            picked = safeDefault;
            source = 'identifier-default';
          }
        }
        // For Model specifically: derive from item title when no enum match found.
        // MPN and Manufacturer must NOT be derived from title (risk of wrong part number),
        // but Model is the product name — title is the safest available source.
        if (!picked && /^model$/i.test(aspect.name) && item.title) {
          const brandStr = (item.brand || '').toLowerCase().trim();
          const escapedBrand = brandStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const titleClean = brandStr
            ? item.title.replace(new RegExp('\\b' + escapedBrand + '\\b', 'i'), '').trim().replace(/\s+/g, ' ')
            : item.title.trim();
          picked = titleClean.slice(0, 65);
          source = 'title-derived-model';
        }
        // Skip rather than fabricate an MPN/Manufacturer — Model already handled above
        if (!picked) {
          console.warn(
            `[eBay AspectFill] category ${categoryId}: SKIPPED ${aspect.name} (no item.mpn, no safe enum default) — listing may fail with missing-aspect`
          );
          continue;
        }
      } else {
        // Free-text aspect
        picked = 'Does Not Apply';
        source = 'identifier-default';
      }
    }
    // Artist: never substring-match item.tags against the enum. A format tag ("LP") matched an
    // artist literally named "LP", so a Tonio K. record was about to list as Artist="LP" (2026-09-30).
    else if (/^artist$/i.test(aspect.name)) {
      const hit = aspect.enumValues
        .filter((v) => v.length >= 3 && matchesWholeWord(titleLower, v.toLowerCase()))
        .sort((a, b) => b.length - a.length)[0];
      if (hit) { picked = hit; source = 'title-whole-word-match'; }
      else if (aspect.mode === 'FREE_TEXT') {
        const lead = item.title.split(/\b(?:vinyl|lp|cd|cassette|record|\d{4})\b/i)[0].trim();
        if (lead.length >= 2) { picked = lead.slice(0, 65); source = 'title-derived-artist'; }
      }
      if (!picked) {
        console.warn(`[eBay AspectFill] category ${categoryId}: SKIPPED Artist (no whole-word enum match in title, not FREE_TEXT) -- organizer must add an "Artist:<name>" tag`);
        continue;
      }
    }
    // Standard handling for other aspects (Type, Style, Material, etc.)
    else if (aspect.enumValues.length > 0) {
      // Check item.tags[] for direct enum value matches
      for (const tag of item.tags) {
        const tagLower = tag.toLowerCase();
        for (const val of aspect.enumValues) {
          const vLower = val.toLowerCase();
          if (tagLower === vLower || vLower.includes(tagLower) || tagLower.includes(vLower)) {
            picked = val;
            source = 'tag-match';
            break;
          }
        }
        if (picked) break;
      }
      // Try keyword match in title/description
      if (!picked) {
        for (const val of aspect.enumValues) {
          const vLower = val.toLowerCase();
          if (vLower && (matchesWholeWord(titleLower, vLower) || matchesWholeWord(descLower, vLower))) {
            picked = val;
            source = 'keyword-match';
            break;
          }
        }
      }
      // Neutral-value preference: instead of picking enumValues[0] (which has
      // fabricated wrong listings — see "For Instrument"="Accordion" for a
      // MIDI cable, S-eBay-Crash), prefer values that mean "not category-
      // specific": Universal, Other, Not Specified, Multiple, N/A,
      // Unspecified, Various, Any. These are safe defaults for required
      // aspects that don't actually describe the item.
      if (!picked) {
        const neutralPatterns = [
          /^universal$/i,
          /^other$/i,
          /^not\s*specified$/i,
          /^unspecified$/i,
          /^n\/?a$/i,
          /^multiple$/i,
          /^various$/i,
          /^any$/i,
          /^does\s*not\s*apply$/i,
          /universal/i,
          /not\s*specified/i,
        ];
        for (const pattern of neutralPatterns) {
          const match = aspect.enumValues.find((v) => pattern.test(v));
          if (match) {
            picked = match;
            source = 'neutral-default';
            break;
          }
        }
      }
      // Last resort: SKIP the required aspect rather than fabricate.
      // Picking enumValues[0] for a SELECTION_ONLY enum produces wrong
      // listings (e.g. "Accordion" for a MIDI cable). Better to let eBay
      // reject with a clear "missing required aspect" error than to ship
      // a mislabeled listing the organizer would have to refund.
      // For FREE_TEXT aspects, "Unspecified" is acceptable since it's
      // descriptive, not a category claim.
      if (!picked) {
        if (aspect.mode === 'FREE_TEXT') {
          picked = 'Unspecified';
          source = 'freetext-default';
        } else {
          // SELECTION_ONLY with no safe match — skip + log so the push
          // fails with a diagnosable reason rather than a fabricated value.
          console.warn(
            `[eBay AspectFill] category ${categoryId}: SKIPPED ${aspect.name} (SELECTION_ONLY, no neutral value, ${aspect.enumValues.length} enums: ${aspect.enumValues.slice(0, 5).join('|')}${aspect.enumValues.length > 5 ? '...' : ''}) — listing will likely fail with missing-aspect, organizer must set manually`
          );
          continue;
        }
      }
    } else {
      // Free-text aspect
      if (/^(brand|manufacturer|mpn|upc|ean|model|gtin|isbn)$/i.test(aspect.name)) {
        picked = 'Does Not Apply';
        source = 'identifier-default';
      } else {
        picked = 'Unspecified';
        source = 'generic-default';
      }
    }

    if (picked) {
      result[aspect.name] = [picked];
      console.log(
        `[eBay AspectFill] category ${categoryId}: ${aspect.name}="${picked}" (${source})`
      );
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Helper: Get condition label from ID. Labels match eBay's own display names for each conditionId
 * (developer.ebay.com condition-id-values). Exported for tests.
 */
export function getConditionLabel(conditionId: string): string {
  const labelMap: Record<string, string> = {
    '1000': 'New',
    '1500': 'New other (see details)',
    '1750': 'New with defects',
    '2000': 'Certified Refurbished',
    '2010': 'Excellent - Refurbished',
    '2020': 'Very Good - Refurbished',
    '2030': 'Good - Refurbished',
    '2500': 'Seller refurbished',
    '2750': 'Like New',
    '3000': 'Used',
    '4000': 'Very Good',
    '5000': 'Good',
    '6000': 'Acceptable',
    '7000': 'For parts or not working',
  };
  return labelMap[conditionId] || 'Unknown';
}

/**
 * Helper: Get category label from ID
 */
function getCategoryLabel(categoryId: string): string {
  // This would normally look up from eBay's category taxonomy
  // For now, return a generic label
  return `eBay Category ${categoryId}`;
}

/**
 * End a live eBay listing through the legacy Trading API (EndFixedPriceItem). Used when there is no
 * Inventory API offer to withdraw (legacy / unmanaged listing) or when the offer withdraw failed
 * (e.g. the offer is UNPUBLISHED while the relisted eBay listing is still live). Returns true when
 * the listing is ended (or eBay says it was already closed), false otherwise. Never throws.
 */
async function endListingViaTradingApi(accessToken: string, ebayListingId: string, itemId: string): Promise<boolean> {
  try {
    const requestXml = `<?xml version="1.0" encoding="utf-8"?>
<EndFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${ebayListingId}</ItemID>
  <EndingReason>NotAvailable</EndingReason>
</EndFixedPriceItemRequest>`;

    const tradingResponse = await fetch(ebayProxyUrl('/ws/api.dll'), {
      method: 'POST',
      headers: {
        'X-EBAY-API-CALL-NAME': 'EndFixedPriceItem',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml',
        ...ebayProxyHeaders(),
      },
      body: requestXml,
    });
    trackEbayCall();

    const tradingText = await tradingResponse.text();
    const ack = xmlVal(tradingText, 'Ack');
    if (ack === 'Success' || ack === 'Warning') {
      console.log(`[eBay] Successfully ended Trading-API listing ${ebayListingId} for item ${itemId}`);
      return true;
    }
    const errMsg = xmlVal(tradingText, 'LongMessage') || xmlVal(tradingText, 'ShortMessage') || 'Unknown error';
    const errCode = xmlVal(tradingText, 'ErrorCode');
    // 1047 = "auction closed / listing already ended": the listing is not live, which is the goal.
    if (errCode === '1047' || /already (been )?(ended|closed)/i.test(errMsg)) {
      console.log(`[eBay] Listing ${ebayListingId} for item ${itemId} was already ended on eBay (${errMsg})`);
      return true;
    }
    console.warn(
      `[eBay] Trading API EndFixedPriceItem failed for item ${itemId} (eBay ItemID ${ebayListingId}): ${ack} — ${errMsg}`
    );
    return false;
  } catch (tradingErr) {
    console.warn(`[eBay] Trading API end-listing error for item ${itemId}:`, tradingErr);
    return false;
  }
}

/**
 * Withdraw an eBay offer when the item sells on FindA.Sale, or when it's deleted
 * (P3 cleanup 2026-09-28: added the `reason` param so the success log and the
 * renewal-forecast-clear race below can tell the two apart -- see that comment).
 * Fire-and-forget: logs errors but does not throw
 * Prevents double-sell risk (item stays active on eBay after FindA.Sale sale)
 *
 * eBay sync hardening (2026-10-01): now resolves the organizer from the sale OR the item's own
 * organizerId (imported inventory items have saleId null and were silently skipped before), falls
 * back to the Trading API end call when the Inventory offer withdraw fails, and RETURNS an outcome so
 * callers can log it: true = listing ended/withdrawn, false = an attempt was made and failed,
 * null = nothing to end (never listed on eBay). Existing callers ignore the value.
 */
export async function endEbayListingIfExists(itemId: string, reason: 'sold' | 'delete' = 'sold'): Promise<boolean | null> {
  const outcome = await endEbayListingIfExistsCore(itemId, reason);
  // Refused: the 15 minute sold sync tries again (services/ebayEndRetry.ts).
  if (outcome === false && reason === 'sold') await noteFailedListingEnd(itemId);
  // ADR-136 Addendum C: when the listing of a bulk lot bundle is withdrawn (sold out at the register or on eBay), record
  // that this app ended it, so bundles relist when cards return. Flag-gated and fail-open: with the flag off nothing here
  // touches the database, and a missing table (migration not applied) only logs.
  if (outcome === true && reason === 'sold' && isBulkEbayEnabled()) {
    try {
      await (prisma as any).itemBulkLotEbayBundle.updateMany({
        where: { itemId, endedForStock: false },
        data: { endedForStock: true, listedQty: 0, lastSyncAt: new Date(), lastSyncStatus: 'ENDED', lastSyncError: null },
      });
    } catch (bundleErr) {
      console.warn(`[eBay] could not record bundle end for item ${itemId} (non-fatal):`, (bundleErr as Error).message);
    }
  }
  return outcome;
}

async function endEbayListingIfExistsCore(itemId: string, reason: 'sold' | 'delete'): Promise<boolean | null> {
  try {
    // Query the item for offer and listing IDs
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        ebayOfferId: true,
        ebayListingId: true,
        saleId: true,
        organizerId: true,
        createdAt: true,
        costBasis: true,
        roomTag: true,
      },
    });

    if (!item) {
      console.warn(`[eBay] Item ${itemId} not found`);
      return null;
    }

    // Resolve the owning organizer: via the sale when there is one, else the item's own
    // (denormalized) organizerId -- inventory items imported from eBay have saleId = null.
    let resolvedOrganizerId: string | null = null;
    if (item.saleId) {
      const saleForOrganizer = await prisma.sale.findUnique({
        where: { id: item.saleId },
        select: { organizerId: true },
      });
      resolvedOrganizerId = saleForOrganizer?.organizerId ?? null;
    }
    if (!resolvedOrganizerId) resolvedOrganizerId = item.organizerId ?? null;

    // S1157 fix: ebayOfferId can go stale (cleared by the stale-category
    // delete+recreate path above without a follow-up republish landing) while
    // ebayListingId stays live -- the item is genuinely still live on eBay but
    // this function previously had no way to withdraw it. Fall back to
    // resolving the current offerId by SKU (same GET /offer?sku= lookup
    // ebayPublishService already uses when creating/updating an offer) before
    // giving up. Self-heals the DB so future calls don't need to re-resolve it.
    let offerId: string | null = item.ebayOfferId;

    if (!offerId && item.ebayListingId && resolvedOrganizerId) {
      const organizerForSku = await prisma.organizer.findUnique({
        where: { id: resolvedOrganizerId },
        select: { skuAppendDate: true, skuAppendCost: true, skuAppendLocation: true },
      });

      if (organizerForSku) {
        const accessTokenForLookup = await refreshEbayAccessToken(resolvedOrganizerId);
        if (accessTokenForLookup) {
          const sku = buildCustomLabel(itemId, organizerForSku, item);
          try {
            const getOfferRes = await fetch(
              ebayProxyUrl(encodeURIComponent(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`)),
              { headers: { ...ebayUserHeaders(accessTokenForLookup), ...ebayProxyHeaders() } }
            );
            if (getOfferRes.ok) {
              const getOfferData = (await getOfferRes.json()) as any;
              const existing = getOfferData.offers?.[0];
              if (existing?.offerId) {
                offerId = existing.offerId;
                await prisma.item.update({ where: { id: itemId }, data: { ebayOfferId: offerId } });
                console.log(
                  `[eBay] Recovered stale-missing ebayOfferId for item ${itemId} via SKU lookup (sku=${sku}) -> ${offerId}`
                );
              }
            } else {
              console.warn(`[eBay] SKU lookup failed for item ${itemId} (sku=${sku}): ${getOfferRes.status}`);
            }
          } catch (lookupErr) {
            console.warn(`[eBay] SKU lookup error for item ${itemId}:`, lookupErr);
          }
        }
      }
    }

    // If still no offer ID after the SKU fallback, this item may be a legacy
    // listing that predates the eBay Inventory API entirely -- Trading-API-only
    // listings have no /offer object at all, confirmed via two real 404
    // errorId-25713 failures on a genuinely correct SKU during the 2026-07-23
    // incident (S1157). item.ebayListingId holds the real numeric eBay ItemID
    // regardless of which API created the listing (same value GetItem/EndedSync
    // already use elsewhere in this file) -- fall back to ending it directly via
    // the legacy Trading API's EndFixedPriceItem call before giving up entirely.
    // (2026-10-01: no longer requires item.saleId -- imported inventory items qualify.)
    if (!offerId && item.ebayListingId) {
      if (!resolvedOrganizerId) {
        console.warn(`[eBay] Cannot end listing ${item.ebayListingId} for item ${itemId}: no organizer resolvable (no sale, no organizerId)`);
        return false;
      }
      const accessTokenForTradingApi = await refreshEbayAccessToken(resolvedOrganizerId);
      if (!accessTokenForTradingApi) {
        console.warn(`[eBay] Could not get access token for Trading API fallback on item ${itemId}`);
        return false;
      }
      // Whether the Trading API call succeeds or fails, there is no Inventory API offerId to withdraw.
      return await endListingViaTradingApi(accessTokenForTradingApi, item.ebayListingId, itemId);
    }

    // If still no offer ID and no ebayListingId either, item was never pushed to
    // eBay (or is genuinely unresolvable) -- nothing to withdraw.
    if (!offerId) {
      return null;
    }

    if (!resolvedOrganizerId) {
      console.warn(`[eBay] No organizer resolvable for item ${itemId} (no sale, no organizerId) -- cannot withdraw offer ${offerId}`);
      return false;
    }

    const organizer = await prisma.organizer.findUnique({
      where: { id: resolvedOrganizerId },
      select: { ebayConnection: true },
    });

    if (!organizer?.ebayConnection) {
      console.warn(`[eBay] No eBay connection for organizer of item ${itemId}`);
      return false;
    }

    // Refresh access token if needed
    const accessToken = await refreshEbayAccessToken(organizer.ebayConnection.organizerId);
    if (!accessToken) {
      console.error(`[eBay] Could not refresh token to withdraw offer for item ${itemId}`);
      return false;
    }

    // Call eBay API to withdraw the offer
    const response = await fetch(
      ebayProxyUrl(encodeURIComponent(`/sell/inventory/v1/offer/${offerId}/withdraw`)),
      {
        method: 'POST',
        headers: {
          ...ebayUserHeaders(accessToken),
          ...ebayProxyHeaders(),
        },
        body: '{}',
      }
    );

    if (!response.ok) {
      const errorData = await response.text();
      console.error(
        `[eBay] Failed to withdraw offer ${offerId} for item ${itemId}: ${response.status} ${errorData}`
      );
      // The offer can be UNPUBLISHED while the (relisted) eBay listing is still live and unmanaged;
      // withdraw then fails but the listing keeps selling. End the live listing directly instead.
      if (item.ebayListingId) {
        console.warn(`[eBay] Falling back to Trading API end for item ${itemId} (eBay ItemID ${item.ebayListingId})`);
        return await endListingViaTradingApi(accessToken, item.ebayListingId, itemId);
      }
      return false;
    }

    console.log(
      `[eBay] Successfully withdrew offer ${offerId} for item ${itemId}` +
        (reason === 'delete' ? ' — item deleted from FindA.Sale' : ' — item sold on FindA.Sale')
    );

    // ADR ebay-renewal-forecasting (2026-09-15): item is no longer eBay-live —
    // no future GTC renewal is coming. ebayListingId/ebayOfferId are deliberately
    // left set above (per this function's existing S1157 comment: preserved so
    // ebaySoldSyncCron can still match the eBay order by ebayListingId) — only the
    // forecast fields clear here.
    try {
      await prisma.item.update({
        where: { id: itemId },
        data: { ebayRenewalAnchorAt: null, ebayNextRenewalAt: null },
      });
    } catch (clearErr) {
      // P3 fix (2026-09-28, live-caught during the delete-removal fix's own QA): this update
      // always loses the race against a delete-triggered withdraw -- deleteItem calls this
      // function fire-and-forget, then immediately runs its own prisma.item.delete, so by the
      // time this update lands the Item row is already gone. Prisma's P2025 ("record to update
      // not found") is the ONLY error this specific update can throw for that reason, and it's
      // harmless: the row being gone means there are no stale forecast fields left to matter.
      // Stay silent for that one known-expected code; still warn on anything genuinely
      // unexpected (a real DB error, a schema drift, etc).
      if ((clearErr as { code?: string })?.code !== 'P2025') {
        console.warn(`[eBay] Failed to clear renewal-forecast fields for item ${itemId} after withdraw (non-fatal):`, (clearErr as Error).message);
      }
    }
    return true;
  } catch (error) {
    console.error(`[eBay] Error withdrawing eBay listing for item ${itemId}:`, error);
    // Fire-and-forget: don't throw
    return false;
  }
}

/**
 * POST /api/ebay/import-inventory
 * Import organizer's eBay inventory into FindA.Sale.
 * Creates or finds inventory container sale, fetches items from eBay Inventory API, deduplicates by SKU.
 */
export const importInventoryFromEbay = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    // Get organizer
    const organizer = await prisma.organizer.findUnique({ where: { userId } });
    if (!organizer) return res.status(403).json({ error: 'Not an organizer' });

    // 2026-10-23: an import publishes on FindA.Sale only when this account may publish (verified email or admin,
    // lib/publishGate.ts). Otherwise new and linked items stay drafts until the organizer verifies and publishes them.
    const importCanPublish = await userCanPublish(userId);

    // Get eBay connection
    const ebayConn = await prisma.ebayConnection.findUnique({
      where: { organizerId: organizer.id }
    });
    if (!ebayConn) return res.status(400).json({ error: 'No eBay account connected' });

    // Refresh token if needed
    const accessToken = await refreshEbayAccessToken(organizer.id);
    if (!accessToken) return res.status(400).json({ error: 'Unable to get eBay access token. Please reconnect your eBay account.' });

    // Find or create inventory container sale
    let containerSale = await prisma.sale.findFirst({
      where: { organizerId: organizer.id, isInventoryContainer: true }
    });
    if (!containerSale) {
      containerSale = await prisma.sale.create({
        data: {
          title: 'eBay Inventory',
          description: 'Auto-generated container for eBay inventory items',
          status: 'DRAFT',
          isInventoryContainer: true,
          photoUrls: [],
          organizerId: organizer.id,
          // Required fields with placeholder values for container sale
          address: '',
          city: '',
          state: '',
          zip: '',
          startDate: new Date('2099-01-01'),
          endDate: new Date('2099-12-31'),
        }
      });
    }

    // --- Title reconciliation helper (links classic / non-FAS eBay listings to existing items) ---
    const normTitleForMatch = (v: string | null | undefined): string =>
      (v || '').trim().toLowerCase().replace(/\s+/g, ' ');
    // eBay sync hardening (2026-10-01): listings this run could NOT tie to an existing FindA item with
    // confidence. Returned in the response and logged so duplicates / orphans are visible, not silent.
    const unreconciled: Array<{ ebayListingId: string; sku: string | null; title: string; reason: string }> = [];

    // 2026-11-05 (schema review #8): Item.ebayListingId / Item.ebayOfferId are unique when set (partial unique indexes).
    // The dedup reads below are check-then-write and organizer-scoped, so a listing already linked to ANOTHER item (a sale
    // item whose denormalized organizerId is null, another organizer on the same eBay account, a concurrent import) now
    // fails the write with P2002. Record it as unreconciled and skip it instead of failing the whole import.
    const writeEbayLinkOrSkip = async (listingId: string, sku: string | null, title: string, write: () => Promise<unknown>): Promise<boolean> => {
      try {
        await write();
        return true;
      } catch (err) {
        if (!isUniqueViolation(err, ['ebayListingId', 'ebayOfferId'])) throw err;
        unreconciled.push({ ebayListingId: listingId, sku, title, reason: 'listing_already_linked_to_another_item' });
        console.warn(`[eBay Import] listing ${listingId} (sku="${sku ?? ''}") is already linked to another item; skipped.`);
        return false;
      }
    };

    // Lazily-fetched set of ItemIDs live right now (null = fetch incomplete, so staleness is unprovable).
    let liveIdsPromise: Promise<Set<string> | null> | null = null;
    const getLiveIds = (): Promise<Set<string> | null> =>
      (liveIdsPromise ??= fetchLiveEbayListings(accessToken).then((r) =>
        r.complete ? new Set(r.listings.map((l) => l.itemId)) : null
      ));

    // Adopt an existing item by SKU prefix "FAS-<itemId>[ date...]" (relisted listings carry a new ItemID
    // and a date-suffixed SKU, so exact-id matching never found them). Only touches an item of THIS
    // organizer whose link is null or provably stale (points at a listing that is not live). Returns true
    // when the listing is accounted for (adopted, already linked, or deliberately left alone), so the
    // caller must not create a duplicate inventory item.
    const tryAdoptBySkuPrefix = async (sku: string | null, listingId: string, title: string): Promise<boolean> => {
      const fasId = itemIdFromFasSku(sku);
      if (!fasId || !listingId) return false;
      const candidate = await prisma.item.findFirst({
        where: { id: fasId, OR: [{ organizerId: organizer.id }, { sale: { organizerId: organizer.id } }] },
        select: { id: true, ebayListingId: true, draftStatus: true, listedOnEbayAt: true },
      });
      if (!candidate) return false;
      if (candidate.ebayListingId === listingId) return true;
      const linkedElsewhere = await prisma.item.findFirst({
        where: { ebayListingId: listingId, id: { not: candidate.id } },
        select: { id: true },
      });
      if (linkedElsewhere) return false; // listing already owned by another item; let the normal dedupe path handle it
      if (candidate.ebayListingId) {
        const liveIds = await getLiveIds();
        if (liveIds === null || liveIds.has(candidate.ebayListingId)) {
          unreconciled.push({ ebayListingId: listingId, sku, title, reason: `fas_sku_item_${candidate.id}_linked_to_other_live_listing_${candidate.ebayListingId}` });
          console.warn(`[eBay Import] SKU ${sku} -> item ${candidate.id} already linked to listing ${candidate.ebayListingId} (live or unverifiable); NOT adopting ${listingId}`);
          return true;
        }
      }
      // Single inventory number (2026-10-13): adopting links the listing only. Stock (stockTotal / stockSold / ebayQuantityAvailable) is
      // deliberately NOT written here: the platform owns the number and the stock sync pushes it to eBay.
      const adopted = await writeEbayLinkOrSkip(listingId, sku, title, () => prisma.item.update({
        where: { id: candidate.id },
        data: {
          ebayListingId: listingId,
          listedOnEbayAt: candidate.listedOnEbayAt ?? new Date(),
          ...(importCanPublish && candidate.draftStatus !== 'PUBLISHED' ? { draftStatus: 'PUBLISHED' } : {}),
        },
      }));
      if (!adopted) return true; // accounted for (linked elsewhere): the caller must not create a duplicate item
      console.log(`[eBay Import] ADOPTED by SKU prefix: listing ${listingId} (sku="${sku}") -> item ${candidate.id} (was ${candidate.ebayListingId ?? 'unlinked'})`);
      return true;
    };

    // Returns true if an existing organizer item was backfilled with this listing —
    // caller must then skip creating a duplicate inventory item.
    const tryReconcileByTitle = async (
      rawTitle: string,
      listingId: string,
      categoryId: string | null,
      categoryName: string | null,
    ): Promise<boolean> => {
      const target = normTitleForMatch(rawTitle);
      if (!target || !listingId) return false;
      // NOTE: Item.organizerId is a denormalized convenience field for library
      // queries and is NOT reliably populated for non-library items -- real
      // ownership traces through Item.saleId -> Sale.organizerId. Items with no
      // sale at all (pure inventory-container items) only have the denormalized
      // organizerId, so this must OR both paths rather than replace one with the
      // other. Missing the sale-join half of this let this reconciliation silently
      // skip candidates that should have been title-matched. (Fix: eBay sync gap,
      // 2026-07-28.)
      const candidates = await prisma.item.findMany({
        where: {
          ebayListingId: null,
          listingType: { not: 'CONSIGNOR_TAG' },
          OR: [
            { organizerId: organizer.id },
            { sale: { organizerId: organizer.id } },
          ],
        },
        select: { id: true, title: true, listedOnEbayAt: true, ebayCategoryId: true, category: true, tags: true, draftStatus: true },
      });
      const hits = candidates.filter((c) => normTitleForMatch(c.title) === target);
      if (hits.length === 0) return false;
      if (hits.length > 1) {
        console.warn(`[eBay Import] Title tie — ${hits.length} existing items match "${target}" for organizer ${organizer.id}; skipping reconciliation, creating inventory item.`);
        unreconciled.push({ ebayListingId: listingId, sku: null, title: rawTitle, reason: `title_tie_${hits.length}_candidates` });
        return false;
      }
      const hit = hits[0];
      // P0 fix: keep ebayShippingClassification in sync only when this reconciliation
      // actually changes category (mirrors the same conditional-set pattern as category itself).
      const willSetCategoryOnReconcile = !hit.category && !!categoryName;
      // Single inventory number (2026-10-13): reconcile links the listing and fills blanks only. Stock is NOT written (the platform
      // owns the number; the stock sync pushes it to eBay).
      const reconciled = await writeEbayLinkOrSkip(listingId, null, rawTitle, () => prisma.item.update({
        where: { id: hit.id },
        data: {
          ebayListingId: listingId,
          listedOnEbayAt: hit.listedOnEbayAt ?? new Date(),
          ...(hit.ebayCategoryId || !categoryId ? {} : { ebayCategoryId: categoryId }),
          ...(hit.category || !categoryName ? {} : { category: categoryName }),
          ...(willSetCategoryOnReconcile ? { ebayShippingClassification: classifyEbayShipping(categoryName, hit.tags) } : {}),
          // Auto-publish on FindA.Sale: this item is confirmed live on eBay, so it
          // should not sit on the "review & publish" queue.
          ...(importCanPublish && hit.draftStatus !== 'PUBLISHED' ? { draftStatus: 'PUBLISHED' } : {}),
        },
      }));
      if (!reconciled) return true; // accounted for (linked elsewhere): the caller must not create a duplicate item
      console.log(`[eBay Import] Reconciled eBay listing ${listingId} to existing item ${hit.id} by title match ("${target}")`);
      return true;
    };

    // Paginate eBay Inventory API (covers items created via eBay Inventory API)
    // Note: items created via eBay's regular Sell/Seller Hub interface do NOT appear here.
    // They appear in the Offers endpoint instead — we check both below.
    let offset = 0;
    const limit = 200;
    let totalFetched = 0;
    let imported = 0;
    let skipped = 0;
    let hasMore = true;
    let ebayApiError: string | null = null;

    while (hasMore) {
      const response = await fetch(
        ebayProxyUrl(encodeURIComponent(`/sell/inventory/v1/inventory_item?limit=${limit}&offset=${offset}`)),
        {
          headers: {
            ...ebayUserHeaders(accessToken),
            ...ebayProxyHeaders(),
          },
        }
      );

      if (!response.ok) {
        const errText = await response.text();
        console.error('[eBay Import] Inventory API error:', response.status, errText);
        ebayApiError = `eBay Inventory API returned ${response.status}. ${errText.slice(0, 300)}`;
        break;
      }

      const data = (await response.json()) as any;
      const items: any[] = data.inventoryItems || [];
      totalFetched += items.length;

      for (const ebayItem of items) {
        const sku = ebayItem.sku as string;
        if (!sku) { skipped++; continue; }

        // Dedup: handle FAS-* (FindA.Sale-pushed) items specially
        let existing: any = null;
        let shouldBackfillEbayListingId = false;
        // For non-FAS items, will be overwritten with the numeric eBay listingId
        // fetched from the offer API. Defaults to SKU as fallback.
        let ebayListingIdToStore: string = sku;

        if (sku.startsWith('FAS-')) {
          // Extract FindA.Sale itemId from SKU
          // 2026-10-01: relisted items carry a date-suffixed SKU ("FAS-<id> 2026-07-16"); take the id only.
          const itemId = itemIdFromFasSku(sku) || sku.slice(4);
          existing = await prisma.item.findUnique({
            where: { id: itemId }
          });

          if (existing) {
            // Item exists — check if it needs backfill
            if (!existing.organizerId || existing.organizerId !== organizer.id) {
              // Wrong organizer — treat as orphaned, skip
              skipped++;
              continue;
            }

            if (existing.ebayListingId === null) {
              // Item needs backfill — try to fetch the numeric listing ID from eBay offer
              shouldBackfillEbayListingId = true;
            } else {
              // ebayListingId already set — just skip
              skipped++;
              continue;
            }
          } else {
            // Item not found by itemId — orphaned SKU, skip
            skipped++;
            continue;
          }
        } else {
          // Non-FAS SKU: fetch the numeric listingId from the offer API.
          // The Inventory API only exposes the SKU; the Fulfillment API (used by the sold-sync
          // cron) identifies line items by legacyItemId (numeric), NOT by inventory SKU.
          // Storing the SKU as ebayListingId breaks sold-sync matching — always use numeric ID.
          try {
            const offerRes = await fetch(
              ebayProxyUrl(encodeURIComponent(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`)),
              { headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() } }
            );
            if (offerRes.ok) {
              const offerData = (await offerRes.json()) as any;
              const listingId = offerData?.offers?.[0]?.listing?.listingId;
              if (listingId) ebayListingIdToStore = listingId;
            }
          } catch (err: any) {
            console.warn(`[eBay Import] Could not fetch offer for SKU ${sku}, using SKU as fallback:`, err.message);
          }

          // Dedup: check by both numeric listingId AND sku to catch items stored either way
          existing = await prisma.item.findFirst({
            where: {
              organizerId: organizer.id,
              OR: [
                { ebayListingId: ebayListingIdToStore },
                { ebayListingId: sku },
              ],
            }
          });
          if (existing) {
            // Backfill: migrate SKU-stored ebayListingId to numeric ID so sold-sync can match
            if (ebayListingIdToStore !== sku && existing.ebayListingId !== ebayListingIdToStore) {
              const backfilled = await writeEbayLinkOrSkip(ebayListingIdToStore, sku, existing.title, () => prisma.item.update({
                where: { id: existing!.id },
                data: {
                  ebayListingId: ebayListingIdToStore,
                  // Auto-publish on FindA.Sale — item is live on eBay.
                  ...(importCanPublish && existing!.draftStatus !== 'PUBLISHED' ? { draftStatus: 'PUBLISHED' } : {}),
                },
              }));
              if (backfilled) console.log(`[eBay Import] Backfilled numeric listingId ${ebayListingIdToStore} on item ${existing.id} (was SKU: ${sku})`);
            }
            skipped++;
            continue;
          }
        }

        // If backfill needed, fetch the numeric listing ID from eBay offer
        if (shouldBackfillEbayListingId) {
          try {
            const offerRes = await fetch(
              ebayProxyUrl(encodeURIComponent(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`)),
              {
                headers: {
                  ...ebayUserHeaders(accessToken),
                  ...ebayProxyHeaders(),
                },
              }
            );

            if (offerRes.ok) {
              const offerData = (await offerRes.json()) as any;
              const listingId = offerData?.offers?.[0]?.listing?.listingId;

              if (listingId && existing) {
                // Update item with the numeric listing ID and mark as listed
                await writeEbayLinkOrSkip(listingId, sku, existing.title, () => prisma.item.update({
                  where: { id: existing!.id },
                  data: {
                    ebayListingId: listingId,
                    listedOnEbayAt: new Date(),
                    // Auto-publish on FindA.Sale — item is live on eBay.
                    ...(importCanPublish && existing!.draftStatus !== 'PUBLISHED' ? { draftStatus: 'PUBLISHED' } : {}),
                  },
                }));
                skipped++;
                continue;
              }
            }
          } catch (err: any) {
            console.warn(`[eBay Import] Failed to fetch offer for SKU ${sku}:`, err.message);
          }

          // If backfill failed, just skip without creating a duplicate
          skipped++;
          continue;
        }

        // eBay keeps an inventory item after its last unit sells, with quantity 0. That is not stock to put up for sale here.
        const availableQty = ebayItem.availability?.shipToLocationAvailability?.quantity;
        if (typeof availableQty === 'number' && availableQty <= 0) { skipped++; continue; }

        // Map eBay fields → Item
        const product = ebayItem.product || {};
        const title: string = product.title || sku;
        const description: string = product.description || '';
        const imageUrls: string[] = product.imageUrls || [];

        // Map the eBay condition (Inventory API enum) to condition + grade. A grade is stored only when eBay
        // supplies a quality level (utils/ebayConditionImport.ts); "Used" (USED_EXCELLENT, id 3000) carries none.
        const importedCondition = canonicalFromEbayCondition(ebayItem.condition);
        const conditionGrade = importedCondition.grade;
        const condition = importedCondition.condition;

        // Reconcile this classic/non-FAS listing with an existing item by normalized title before creating a duplicate
        if (await tryReconcileByTitle(title, ebayListingIdToStore, null, null)) { skipped++; continue; }

        // Multi-quantity listing (2026-10-01): carry the unit count so the sold sync's stock pool is right.
        const invQtyRaw = Number(ebayItem.availability?.shipToLocationAvailability?.quantity);
        const invQty = Number.isFinite(invQtyRaw) && invQtyRaw > 1 ? Math.floor(invQtyRaw) : null;
        unreconciled.push({ ebayListingId: ebayListingIdToStore, sku, title, reason: 'created_new_inventory_item_no_match' });

        const createdInventoryItem = await writeEbayLinkOrSkip(ebayListingIdToStore, sku, title, () => prisma.item.create({
          data: {
            title: title.slice(0, 255),
            description: description.slice(0, 2000),
            photoUrls: imageUrls.slice(0, 5),
            price: null,           // Price is on eBay offer, not inventory item — organizer sets manually
            status: 'AVAILABLE',
            inInventory: true,
            organizerId: organizer.id,
            saleId: null,          // Feature #300: inventory items need no sale container
            ebayListingId: ebayListingIdToStore, // numeric listingId if offer fetch succeeded; sku as fallback
            // Single inventory number (2026-10-13): an IMPORT is the one place eBay's count becomes ours. A new item starts with
            // stockTotal = eBay's net quantity and stockSold 0 (the default), so inStock equals what eBay shows; the mirror is the
            // same number. From then on the platform owns the number: adopt / reconcile-by-title / SKU-prefix paths below never touch stock.
            ...(invQty ? { stockTotal: invQty, ebayQuantityAvailable: invQty } : {}),
            // Imported item is live on eBay — publish it on FindA.Sale immediately
            // rather than landing it on the "review & publish" queue.
            draftStatus: importCanPublish ? 'PUBLISHED' : 'DRAFT', // 2026-10-23: verify email to publish
            conditionGrade,
            condition,
            embedding: [],  // populated later when item is indexed for search
          }
        }));
        if (!createdInventoryItem) { skipped++; continue; } // linked to another item already (2026-11-05 unique index)
        imported++;
      }

      // Check pagination
      hasMore = items.length === limit;
      offset += limit;
    }

    // If Inventory API returned an error, surface it instead of silently returning 0
    if (ebayApiError) {
      return res.status(502).json({
        error: `eBay API error: ${ebayApiError}. If your listings were created through eBay's regular Sell interface (not Inventory API), they won't appear here. Try reconnecting your eBay account.`
      });
    }

    // Always run Trading API GetMyeBaySelling to capture classic listings (created directly on eBay,
    // not via the Inventory API). ArtifactMI and similar sellers use BOTH: some items pushed via
    // FindA.Sale (appear in Inventory API) and some listed manually on eBay (classic listings).
    // Dedup logic below handles items already imported — running both paths is always safe.
    {
      console.log('[eBay Import] Running Trading API GetMyeBaySelling to capture classic listings...');


      let tradingPage = 1;
      let tradingTotalPages = 1;

      while (tradingPage <= tradingTotalPages) {
        // OAuth tokens use X-EBAY-API-IAF-TOKEN header — NOT <eBayAuthToken> (that's legacy Auth'n'Auth only)
        // OutputSelector replaces GranularityLevel (mutually exclusive); use OutputSelector to get specific fields
        const tradingXml = `<?xml version="1.0" encoding="utf-8"?><GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents"><RequesterCredentials></RequesterCredentials><OutputSelector>ActiveList.ItemArray.Item.ItemID</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.SKU</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.Title</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.SellingStatus</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.Quantity</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.QuantityAvailable</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.BuyItNowPrice</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.PictureDetails</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.ConditionID</OutputSelector><OutputSelector>ActiveList.ItemArray.Item.PrimaryCategory</OutputSelector><OutputSelector>ActiveList.PaginationResult</OutputSelector><ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${tradingPage}</PageNumber></Pagination></ActiveList></GetMyeBaySellingRequest>`;

        const tradingResp = await fetch(ebayProxyUrl('/ws/api.dll'), {
          method: 'POST',
          headers: {
            'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
            'X-EBAY-API-SITEID': '0',
            'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
            'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
            'X-EBAY-API-IAF-TOKEN': accessToken,
            'Content-Type': 'text/xml',
            ...ebayProxyHeaders(),
          },
          body: tradingXml,
        });

        const tradingText = await tradingResp.text();

        if (!tradingResp.ok) {
          console.error('[eBay Import] Trading API error:', tradingResp.status, tradingText.slice(0, 500));
          break;
        }

        const ack = xmlVal(tradingText, 'Ack');
        if (ack !== 'Success' && ack !== 'Warning') {
          const errMsg = xmlVal(tradingText, 'LongMessage') || xmlVal(tradingText, 'ShortMessage') || 'Unknown error';
          console.error('[eBay Import] Trading API failure:', errMsg);
          console.error('[eBay Import] Trading API raw response (first 800 chars):', tradingText.slice(0, 800));
          break;
        }

        // Parse pagination
        const totalPages = xmlVal(tradingText, 'TotalNumberOfPages');
        if (totalPages) tradingTotalPages = parseInt(totalPages, 10);

        // Parse each Item block
        const activeListBlock = tradingText.match(/<ActiveList>([\s\S]*?)<\/ActiveList>/)?.[1] || '';
        const itemBlocks = xmlAll(activeListBlock, 'Item');
        console.log(`[eBay Import] Trading API page ${tradingPage}/${tradingTotalPages}: ${itemBlocks.length} items`);

        for (const itemBlock of itemBlocks) {
          const ebayItemId = xmlVal(itemBlock, 'ItemID');
          if (!ebayItemId) { skipped++; continue; }

          const sku = xmlVal(itemBlock, 'SKU');
          const storedId = sku || ebayItemId;  // matches how we stored it

          // Check by both stored ID and raw ItemID to catch items saved either way
          const existing = await prisma.item.findFirst({
            where: {
              organizerId: organizer.id,
              OR: [
                { ebayListingId: storedId },
                { ebayListingId: ebayItemId },
              ],
            }
          });

          const titleRaw = xmlVal(itemBlock, 'Title') || ebayItemId;
          // Units still for sale: QuantityAvailable. Quantity is the listing's original total and counts units already sold,
          // so without QuantityAvailable the sold units are taken off it.
          const qtyNum = (t: string): number | null => { const n = parseInt(xmlVal(itemBlock, t) || '', 10); return Number.isFinite(n) ? n : null; };
          const listingQty = qtyNum('QuantityAvailable') ?? Math.max((qtyNum('Quantity') ?? 0) - (qtyNum('QuantitySold') ?? 0), 0);
          const priceRaw = xmlVal(itemBlock, 'CurrentPrice') || xmlVal(itemBlock, 'BuyItNowPrice');
          const price = priceRaw ? parseFloat(priceRaw) : null;
          // OutputSelector includes PictureDetails with multiple PictureURL tags; GalleryURL is fallback
          const pictureUrls = xmlAll(itemBlock, 'PictureURL');
          const photoUrls = pictureUrls.length > 0 ? pictureUrls : (xmlVal(itemBlock, 'GalleryURL') ? [xmlVal(itemBlock, 'GalleryURL')!] : []);
          // Extract description — strip HTML tags from eBay's CDATA description
          // Many eBay sellers use HTML templates; strip <style>/<script> blocks first
          // so CSS/JS doesn't become part of the visible text output
          const descriptionRaw = xmlVal(itemBlock, 'Description') || '';
          const descriptionWithoutBlocks = descriptionRaw
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ');
          const description = decodeHtmlEntities(descriptionWithoutBlocks)
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 2000);
          const conditionId = xmlVal(itemBlock, 'ConditionID') || '';
          // Extract PrimaryCategory name AND numeric CategoryID.
          // Storing both — name drives human-readable UI + shipping classifier;
          // ID is used directly on push-back to avoid 25021 category errors.
          const categoryBlock = itemBlock.match(/<PrimaryCategory>([\s\S]*?)<\/PrimaryCategory>/)?.[1] || '';
          const ebayCategory = categoryBlock ? xmlVal(categoryBlock, 'CategoryName') : null;
          const ebayCategoryIdFromImport = categoryBlock ? xmlVal(categoryBlock, 'CategoryID') : null;
          // Grade only when eBay supplies a level; cards and coins keep their own scale (category hint).
          const importedCondition = canonicalFromEbayCondition(conditionId, { categoryId: ebayCategoryIdFromImport, categoryName: ebayCategory });
          const conditionGrade = importedCondition.grade;
          const condition = importedCondition.condition;
          // Extract ItemSpecifics values as tags (Brand, Type, Color, Material, etc.)
          const specificsBlock = itemBlock.match(/<ItemSpecifics>([\s\S]*?)<\/ItemSpecifics>/)?.[1] || '';
          const nameValueBlocks = xmlAll(specificsBlock, 'NameValueList');
          const ebayCategoryTags: string[] = nameValueBlocks
            .map(nvBlock => xmlVal(nvBlock, 'Value'))
            .filter((v): v is string => !!v && v.length > 0)
            .slice(0, 10);
          console.log(`[eBay Import] Item ${ebayItemId}: photos=${photoUrls.length}, condition=${condition || 'none'}, grade=${conditionGrade || 'none'}, category=${ebayCategory || 'none'}, tags=${ebayCategoryTags.length}`);

          // If item already exists, backfill any empty fields on re-sync
          if (existing) {
            const backfill: Record<string, any> = {};
            // Organizer intent wins: an item FindA.Sale published (non-blank ebayOfferId), held (ebaySyncHeldAt) or with a
            // pending local edit (ebayContentDirtyAt) only ever has BLANK photos / eBay category id filled here; it is
            // never replaced by eBay's value. Imported-only items keep the grow-only photo and category-id refresh.
            const ownedOrProtected =
              (typeof existing.ebayOfferId === 'string' && existing.ebayOfferId.trim() !== '') ||
              !!existing.ebaySyncHeldAt ||
              !!existing.ebayContentDirtyAt;
            if (ownedOrProtected ? (photoUrls.length > 0 && existing.photoUrls.length === 0) : photoUrls.length > existing.photoUrls.length) backfill.photoUrls = photoUrls;
            if (description && !existing.description) backfill.description = description;
            // Fill blanks only: never overwrite a condition or grade that is already set.
            Object.assign(backfill, fillBlankCondition(existing, importedCondition));
            if (ebayCategory && !existing.category) backfill.category = ebayCategory;
            if (ebayCategoryTags.length > 0 && (!existing.tags || existing.tags.length === 0)) backfill.tags = ebayCategoryTags;
            // P0 fix: keep ebayShippingClassification in sync whenever this backfill
            // actually changes category and/or tags.
            if (backfill.category !== undefined || backfill.tags !== undefined) {
              backfill.ebayShippingClassification = classifyEbayShipping(
                backfill.category !== undefined ? backfill.category : existing.category,
                backfill.tags !== undefined ? backfill.tags : existing.tags,
              );
            }
            // Backfill eBay numeric CategoryID for push-back. Imported-only items: eBay is the source of truth, so refresh
            // when it differs. Owned / held / dirty items: fill a blank only (the stored id is what a push-back uses).
            if (ebayCategoryIdFromImport && (ownedOrProtected ? !existing.ebayCategoryId : existing.ebayCategoryId !== ebayCategoryIdFromImport)) backfill.ebayCategoryId = ebayCategoryIdFromImport;
            // Migrate SKU-stored ebayListingId to numeric eBay ItemID so GetItem enrichment works
            if (existing.ebayListingId !== ebayItemId) backfill.ebayListingId = ebayItemId;
            // Auto-publish on FindA.Sale — this item is live on eBay (returned by the
            // active-listings call), so it should not sit on the review queue.
            if (importCanPublish && existing.draftStatus !== 'PUBLISHED') backfill.draftStatus = 'PUBLISHED'; // 2026-10-23: verify email to publish
            if (Object.keys(backfill).length > 0) {
              // backfill may carry ebayListingId (SKU -> numeric ItemID); a listing linked to another item is skipped, not fatal.
              await writeEbayLinkOrSkip(ebayItemId, sku, titleRaw, () => prisma.item.update({ where: { id: existing.id }, data: backfill }));
            }
            skipped++;
            continue;
          }

          // 2026-10-01: adopt by SKU prefix FAS-<itemId> (relisted / date-suffixed SKU) BEFORE falling back to title.
          if (await tryAdoptBySkuPrefix(sku, ebayItemId, titleRaw)) { skipped++; continue; }

          // Reconcile this classic listing with an existing item by normalized title before creating a duplicate
          if (await tryReconcileByTitle(titleRaw, ebayItemId, ebayCategoryIdFromImport ?? null, ebayCategory ?? null)) { skipped++; continue; }
          unreconciled.push({
            ebayListingId: ebayItemId,
            sku,
            title: titleRaw,
            reason: itemIdFromFasSku(sku) ? 'fas_sku_no_matching_item_for_organizer_created_new_inventory_item' : 'created_new_inventory_item_no_match',
          });

          const createdTradingItem = await writeEbayLinkOrSkip(ebayItemId, sku, titleRaw, () => prisma.item.create({
            data: {
              title: titleRaw.slice(0, 255),
              description,
              photoUrls,
              price,
              // ADR cashier-discretionary-discount (2026-09-25): anchor set once at creation.
              originalPrice: price,
              status: 'AVAILABLE',
              inInventory: true,
              organizerId: organizer.id,
              saleId: null,          // Feature #300: inventory items need no sale container
              ebayListingId: ebayItemId,  // always store numeric eBay ItemID, not SKU
              // Single inventory number (2026-10-13): creation only. stockTotal = eBay's net quantity, stockSold stays 0, mirror = same
              // number. Adopt / reconcile-by-title / SKU-prefix never overwrite stock on an existing item.
              ...(listingQty > 1 ? { stockTotal: listingQty, ebayQuantityAvailable: listingQty } : {}),
              // Imported item is live on eBay — publish it on FindA.Sale immediately.
              draftStatus: importCanPublish ? 'PUBLISHED' : 'DRAFT', // 2026-10-23: verify email to publish
              conditionGrade,
              condition,
              category: ebayCategory || undefined,
              ebayCategoryId: ebayCategoryIdFromImport || undefined,
              tags: ebayCategoryTags,
              // P0 fix: ebayShippingClassification was never written by any backend write path.
              ebayShippingClassification: classifyEbayShipping(ebayCategory || null, ebayCategoryTags),
              embedding: [],  // populated later when item is indexed for search
            }
          }));
          if (!createdTradingItem) { skipped++; continue; } // linked to another item already (2026-11-05 unique index)
          imported++;
          totalFetched++;
        }

        tradingPage++;
      }

    }

    // Update sync timestamp
    await prisma.ebayConnection.update({
      where: { organizerId: organizer.id },
      data: { lastEbayInventorySyncAt: new Date() }
    });

    // eBay sync hardening (2026-10-01): surface listings that could not be tied to an existing item.
    console.log(
      `[eBay Import] SUMMARY organizer=${organizer.id} imported=${imported} skipped=${skipped} unreconciled=${unreconciled.length} ` +
        JSON.stringify(unreconciled.slice(0, 200).map((u) => ({ id: u.ebayListingId, sku: u.sku, reason: u.reason })))
    );
    const unreconciledPayload = { unreconciledCount: unreconciled.length, unreconciled: unreconciled.slice(0, 200) };

    // If truly found no eBay listings at all (imported 0, skipped 0)
    if (imported === 0 && skipped === 0) {
      const username = ebayConn.ebayUserId && ebayConn.ebayUserId !== 'unknown' ? ebayConn.ebayUserId : null;
      return res.json({
        success: true,
        imported: 0,
        skipped: 0,
        total: 0,
        ...unreconciledPayload,
        message: username
          ? `No active listings found for eBay seller "${username}". If you have listings, they may be in a different seller account or all items are already imported.`
          : 'No items found. eBay account username could not be resolved: try disconnecting and reconnecting your eBay account, then sync again.'
      });
    }

    // Respond immediately — enrichment runs in background to avoid HTTP timeout on large catalogs
    res.json({
      success: true,
      imported,
      skipped,
      total: imported + skipped,
      ...unreconciledPayload,
      message: `Imported ${imported} item${imported !== 1 ? 's' : ''} from eBay${skipped > 0 ? ` (${skipped} already existed)` : ''}. Syncing photos and details in the background…`
    });

    // Fire-and-forget: GetItem enrichment for photos, categories, descriptions, tags
    ;(async () => {
      const allEbayItems = await prisma.item.findMany({
        where: {
          organizerId: organizer.id,
          ebayListingId: { not: null },
        },
        select: { id: true, ebayListingId: true, description: true, category: true, ebayCategoryId: true, tags: true, condition: true, conditionGrade: true, ebayOfferId: true, photoUrls: true, ebaySyncHeldAt: true, ebayContentDirtyAt: true },
      });

      // Organizer intent wins (utils/ebayEnrichPlan.ts): held or content-dirty items are never fetched or written; items
      // FindA.Sale published (ebayOfferId) are only fetched while something is still blank; imported-only items refresh.
      const itemsToEnrich = allEbayItems.filter((i) => needsEnrichFetch(i));

      if (itemsToEnrich.length === 0) return;
      console.log(`[eBay Enrich] Starting GetItem enrichment for ${itemsToEnrich.length} items...`);
      let enrichedCount = 0;
      const ENRICH_CONCURRENCY = 20;

      const enrichSingleItem = async (item: typeof itemsToEnrich[0]): Promise<void> => {
        const itemId = item.ebayListingId!;
        // Skip items where ebayListingId is not a real eBay numeric ItemID (e.g. FAS-* internal IDs)
        if (!/^\d+$/.test(itemId)) {
          console.warn(`[eBay Enrich] Skipping ${itemId} — not a numeric eBay ItemID`);
          return;
        }
        const getItemXml = `<?xml version="1.0" encoding="utf-8"?><GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents"><ItemID>${itemId}</ItemID><OutputSelector>Description</OutputSelector><OutputSelector>ConditionDescription</OutputSelector><OutputSelector>ItemSpecifics</OutputSelector><OutputSelector>PictureDetails</OutputSelector><OutputSelector>ConditionID</OutputSelector><OutputSelector>PrimaryCategory</OutputSelector></GetItemRequest>`;
        try {
          const getItemHeaders: Record<string, string> = {
            'X-EBAY-API-CALL-NAME': 'GetItem',
            'X-EBAY-API-SITEID': '0',
            'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
            'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
            'Content-Type': 'text/xml',
            ...ebayProxyHeaders(),
          };
          if (accessToken) getItemHeaders['X-EBAY-API-IAF-TOKEN'] = accessToken;
          const resp = await fetch(ebayProxyUrl('/ws/api.dll'), { method: 'POST', headers: getItemHeaders, body: getItemXml });
          const text = await resp.text();
          const ack = xmlVal(text, 'Ack');
          if (ack !== 'Success' && ack !== 'Warning') {
            console.warn(`[eBay Enrich] GetItem ${itemId}: ${ack} — ${xmlVal(text, 'ShortMessage') || 'Unknown'}`);
            return;
          }
          const itemBlock = text.match(/<Item>([\s\S]*?)<\/Item>/)?.[1] || '';
          const descRaw = xmlVal(itemBlock, 'Description') || '';
          const descWithoutBlocks = descRaw
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ');
          const descClean = decodeHtmlEntities(descWithoutBlocks)
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 2000);
          // Fall back to ConditionDescription if main description is template-only (strips to empty)
          const conditionDesc = (xmlVal(itemBlock, 'ConditionDescription') || '').trim().slice(0, 2000);
          const finalDesc = descClean || conditionDesc;
          const pictureUrls = xmlAll(itemBlock, 'PictureURL');
          const categoryBlock = itemBlock.match(/<PrimaryCategory>([\s\S]*?)<\/PrimaryCategory>/)?.[1] || '';
          const categoryName = categoryBlock ? xmlVal(categoryBlock, 'CategoryName') : null;
          const categoryIdFromEnrich = categoryBlock ? xmlVal(categoryBlock, 'CategoryID') : null;
          // A grade is filled only when eBay supplies a quality level; "Used" (3000) leaves it empty. planEnrichWrites
          // applies it blank-only (fillBlankCondition), so an organizer's or earlier code's value is never rewritten.
          const enrichCondition = canonicalFromEbayCondition(xmlVal(itemBlock, 'ConditionID') || '', {
            categoryId: categoryIdFromEnrich,
            categoryName,
          });
          const specificsBlock = itemBlock.match(/<ItemSpecifics>([\s\S]*?)<\/ItemSpecifics>/)?.[1] || '';
          const nameValueBlocks = xmlAll(specificsBlock, 'NameValueList');
          const tags: string[] = nameValueBlocks.map(b => xmlVal(b, 'Value')).filter((v): v is string => !!v && v.length > 0).slice(0, 10);
          // Decision logic lives in utils/ebayEnrichPlan.ts (pure, unit-tested): held/dirty items are skipped, items
          // FindA.Sale published (ebayOfferId) get blanks filled only, imported-only items refresh from eBay, and
          // ebayShippingClassification is recomputed only when category and/or tags are actually written.
          // (2026-08-11 history: ebayCategoryId was never captured here, leaving it NULL on 74 imported items; the plan
          // still fills it, and refreshes it on imported-only items where eBay owns the value.)
          const backfill = planEnrichWrites(item, {
            description: finalDesc,
            photoUrls: pictureUrls,
            categoryName,
            categoryId: categoryIdFromEnrich,
            tags,
            ebayCondition: enrichCondition,
          });
          if (backfill) {
            await prisma.item.update({ where: { id: item.id }, data: backfill });
            enrichedCount++;
          }
        } catch (err: any) {
          console.warn(`[eBay Enrich] GetItem ${itemId} exception: ${err.message}`);
        }
      };

      for (let i = 0; i < itemsToEnrich.length; i += ENRICH_CONCURRENCY) {
        await Promise.allSettled(itemsToEnrich.slice(i, i + ENRICH_CONCURRENCY).map(enrichSingleItem));
      }
      console.log(`[eBay Enrich] Complete. Updated ${enrichedCount}/${itemsToEnrich.length} items.`);

      // Notify organizer via Socket.io
      try {
        const io = getIO();
        io.to(`user:${userId}`).emit('EBAY_ENRICH_COMPLETE', {
          enriched: enrichedCount,
          total: itemsToEnrich.length,
          message: enrichedCount > 0
            ? `Photos and details synced for ${enrichedCount} eBay item${enrichedCount !== 1 ? 's' : ''}`
            : 'eBay item details already up to date',
        });
      } catch (socketErr: any) {
        console.warn('[eBay Enrich] Socket notification failed:', socketErr.message);
      }
    })().catch((err: any) => console.error('[eBay Enrich] Background enrichment failed:', err.message));

  } catch (err: any) {
    console.error('[eBay Import] Error:', err);
    return res.status(500).json({ error: 'Failed to import eBay inventory' });
  }
};

/**
 * GET /api/ebay/account-deletion
 * eBay marketplace account deletion verification handshake
 * Required for eBay production keyset GDPR compliance
 */
export const handleEbayAccountDeletionVerification = (req: express.Request, res: Response): void => {
  const challengeCode = req.query.challenge_code as string;
  if (!challengeCode) {
    res.status(400).json({ error: 'challenge_code required' });
    return;
  }

  const verificationToken = process.env.EBAY_VERIFICATION_TOKEN;
  const endpointUrl = process.env.EBAY_DELETION_ENDPOINT_URL;

  if (!verificationToken || !endpointUrl) {
    console.error('[eBay] EBAY_VERIFICATION_TOKEN or EBAY_DELETION_ENDPOINT_URL not configured');
    res.status(500).json({ error: 'Endpoint not configured' });
    return;
  }

  const hash = crypto
    .createHash('sha256')
    .update(challengeCode + verificationToken + endpointUrl)
    .digest('hex');

  res.json({ challengeResponse: hash });
};

/**
 * POST /api/ebay/account-deletion
 * eBay marketplace account deletion notification
 * FindA.Sale does not store eBay member data — acknowledge and discard
 */
export const handleEbayAccountDeletion = (_req: express.Request, res: Response): void => {
  res.status(200).json({});
};

/**
 * GET /api/ebay/notifications
 * eBay Commerce Notification API — endpoint challenge verification
 * Same SHA256(challengeCode + verificationToken + endpointUrl) scheme as account-deletion
 */
export const handleEbayNotificationVerification = (req: express.Request, res: Response): void => {
  const challengeCode = req.query.challenge_code as string;
  if (!challengeCode) {
    res.status(400).json({ error: 'challenge_code required' });
    return;
  }

  const verificationToken = process.env.EBAY_NOTIFICATION_VERIFICATION_TOKEN;
  const endpointUrl = process.env.EBAY_NOTIFICATION_ENDPOINT_URL;

  // Debug: log env var state and exact values used in hash (token masked)
  console.log('[eBay Notify] Challenge received:', {
    challengeCode,
    endpointUrl: endpointUrl || 'NOT SET',
    tokenSet: !!verificationToken,
    tokenLength: verificationToken?.length ?? 0,
  });

  if (!verificationToken || !endpointUrl) {
    console.error('[eBay Notify] EBAY_NOTIFICATION_VERIFICATION_TOKEN or EBAY_NOTIFICATION_ENDPOINT_URL not configured');
    res.status(500).json({ error: 'Notification endpoint not configured' });
    return;
  }

  const hash = crypto
    .createHash('sha256')
    .update(challengeCode + verificationToken + endpointUrl)
    .digest('hex');

  console.log('[eBay Notify] Challenge response hash:', hash);
  res.json({ challengeResponse: hash });
};

/**
 * POST /api/ebay/notifications
 * eBay Commerce Notification API — receive ORDER_CONFIRMATION events.
 * ACKNOWLEDGE-ONLY (ADR-087 D3): payload shape (orderId/lineItemId presence) is
 * unconfirmed against a real eBay delivery, so this handler never mutates an item
 * or decrements the stock pool. It logs the raw payload for future schema
 * confirmation. Actual sale reconciliation is owned by ebaySoldSyncCron.ts.
 */
/** The shape of a payload without its values: field names, nested, with one entry per array. */
export function payloadFieldNames(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.length > 0 ? [payloadFieldNames(value[0], depth + 1)] : [];
  if (value === null || typeof value !== 'object') return typeof value;
  if (depth >= 8) return '...';
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 60).map(([k, v]) => [k.slice(0, 60), payloadFieldNames(v, depth + 1)]));
}

export const handleEbayNotification = async (req: express.Request, res: Response): Promise<void> => {
  // ── Signature gate (synchronous, BEFORE ACK) ──────────────────────────────
  // The route is public; eBay signs each payload with SHA1withECDSA. Verify the
  // signature over the RAW request bytes before acknowledging or processing.
  // express.raw() makes req.body a Buffer — parse from that same buffer below.
  const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from((req.body as any) ?? '');

  const sigHeader = req.header('x-ebay-signature');
  if (!sigHeader) {
    res.status(412).json({ error: 'missing signature' });
    return;
  }

  let kid: string | undefined;
  let signature: string | undefined;
  try {
    const decoded = JSON.parse(Buffer.from(sigHeader, 'base64').toString('utf8'));
    kid = decoded?.kid;
    signature = decoded?.signature;
  } catch {
    res.status(412).json({ error: 'malformed signature' });
    return;
  }
  if (typeof kid !== 'string' || typeof signature !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(kid)) {
    res.status(412).json({ error: 'incomplete signature' });
    return;
  }

  const pem = await getEbayNotificationPublicKey(kid);
  if (!pem) {
    res.status(412).json({ error: 'verification unavailable' });
    return;
  }

  let verified = false;
  try {
    verified = crypto.verify(
      'sha1',
      rawBody,
      { key: pem, dsaEncoding: 'der' },
      Buffer.from(signature, 'base64')
    );
  } catch (e: any) {
    console.error('[eBay Notify] Signature verify threw:', e?.message);
    verified = false;
  }
  if (!verified) {
    res.status(412).json({ error: 'signature verification failed' });
    return;
  }

  // Verified — acknowledge immediately (eBay retries if we don't respond within 3s)
  res.status(200).json({});

  try {
    const body = JSON.parse(rawBody.toString('utf8'));
    const topic = body?.metadata?.topic;

    if (topic !== 'ORDER_CONFIRMATION') {
      // We only handle ORDER_CONFIRMATION — silently accept other events
      return;
    }

    // --- ADR-087 D3 preflight (MANDATORY, see ADR-087 Architect Decisions S1126) ---
    // We have never received a real ORDER_CONFIRMATION notification in production
    // (STATE.md Blocked Queue #14 — still PENDING/CODE-ONLY as of S1126) and static
    // analysis of eBay's Commerce Notification API docs could not confirm whether
    // body.data carries an orderId or whether each lineItem carries a lineItemId.
    // Per ADR-087 D3's mandatory preflight: if the payload shape cannot be confirmed,
    // this handler MUST be acknowledge-only and MUST NOT decrement the stock pool or
    // flip item status (an unguarded decrement here could double-count against the
    // cron, or fire on an unconfirmed field mapping). Reconciliation is owned
    // exclusively by ebaySoldSyncCron.ts, which polls the well-documented eBay
    // Fulfillment API (confirmed orderId + lineItems[].lineItemId fields, live in
    // production) every 15 minutes and safely decrements via sellItemUnits() behind
    // the EbaySoldEvent(ebayOrderId, ebayLineItemId) idempotency ledger.
    // DO NOT reintroduce a direct item mutation / pool decrement in this handler
    // without first capturing and confirming a real payload's field names — the log
    // line below exists specifically to capture that evidence the next time eBay
    // actually delivers this notification.
    const lineItems: unknown[] = Array.isArray(body?.data?.lineItems) ? body.data.lineItems : [];
    console.log(
      `[eBay Notify] Received ORDER_CONFIRMATION — ${lineItems.length} line item(s). ` +
      'Acknowledge-only (ADR-087 D3 payload shape unconfirmed) — no item mutated, no stock decremented. ' +
      'Sale reconciliation happens via ebaySoldSyncCron.ts (15-min poll).'
    );
    // Field names only: the payload carries the buyer's name and address.
    console.log(`[eBay Notify] ORDER_CONFIRMATION fields: ${JSON.stringify(payloadFieldNames(body))}`);
  } catch (err: any) {
    console.error('[eBay Notify] Error processing notification:', err.message);
    // Response already sent — just log
  }
};

/**
 * GET /api/organizer/sales/:saleId/unsold-items
 * Feature #244 Phase 3: Post-sale eBay push — fetch unsold items with shipping classification
 * Returns items with status AVAILABLE (ready for donation or eBay listing)
 */
export const getUnsoldItems = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Get sale and verify organizer ownership
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: {
        id: true,
        organizerId: true,
        items: {
          where: {
            status: 'AVAILABLE',
          },
          select: {
            id: true,
            title: true,
            description: true,
            price: true,
            photoUrls: true,
            category: true,
            tags: true,
            ebayListingId: true,
            ebayShippingClassification: true,
            ebayShippingOverride: true,
            ebayFulfillmentPolicyOverrideId: true,
            ebayCategoryId: true,
            // Phase B parity fields surfaced by the panel
            brand: true,
            mpn: true,
            upc: true,
            isbn: true,
            ean: true,
            ebaySubtitle: true,
            conditionNotes: true,
            allowBestOffer: true,
            bestOfferAutoAcceptAmt: true,
            bestOfferMinimumAmt: true,
            // Calculated-shipping package fields + estimate provenance
            packageWeightOz: true,
            packageLengthIn: true,
            packageWidthIn: true,
            packageHeightIn: true,
            packageType: true,
            packageEstimateSource: true,
            packageEstimateConfidence: true,
            packageConfirmedByOrganizer: true,
            // AI package estimate — feeds estimatePackageProfile step-4 AI path
            aiPackageWeightOz: true,
            aiPackageDimsJson: true,
            aiPackageConfidence: true,
          },
        },
      },
    });

    if (!sale) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    // Verify organizer
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer || sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Not authorized to access this sale' });
    }

    // Compute effective shipping + pre-fill package estimates for each item.
    // Organizer-confirmed values are never overwritten (estimatePackageProfile guards this).
    const items = await Promise.all(
      sale.items.map(async (item: any) => {
        const effectiveShipping = item.ebayShippingOverride || classifyEbayShipping(item.category, item.tags);

        // Pre-fill from PackageProfile / AI estimate only when the organizer has
        // not confirmed and the item is missing weight or dimensions.
        const missingPackage =
          !item.packageConfirmedByOrganizer &&
          (item.packageWeightOz == null ||
            item.packageLengthIn == null ||
            item.packageWidthIn == null ||
            item.packageHeightIn == null);

        let packageEstimate: any = null;
        if (missingPackage) {
          try {
            const est = await estimatePackageProfile({
              id: item.id,
              title: item.title,
              description: item.description,
              category: item.category,
              ebayCategoryId: item.ebayCategoryId,
              packageConfirmedByOrganizer: item.packageConfirmedByOrganizer,
              packageWeightOz: item.packageWeightOz,
              packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
              packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
              packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
              packageType: item.packageType,
              // AI package estimate from cloudAI tagging pass
              aiEstimatedWeightOz: item.aiPackageWeightOz ?? null,
              aiEstimatedDimensions: item.aiPackageDimsJson as { length: number; width: number; height: number } | null ?? null,
              aiPackageConfidence: item.aiPackageConfidence != null ? Number(item.aiPackageConfidence) : null,
            });
            packageEstimate = {
              weightOz: est.weightOz,
              lengthIn: est.dims.length,
              widthIn: est.dims.width,
              heightIn: est.dims.height,
              packageType: est.packageType,
              confidence: est.confidence,
              source: est.source,
            };
          } catch {
            packageEstimate = null;
          }
        }

        return {
          ...item,
          packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
          packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
          packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
          packageEstimateConfidence:
            item.packageEstimateConfidence != null ? Number(item.packageEstimateConfidence) : null,
          bestOfferAutoAcceptAmt:
            item.bestOfferAutoAcceptAmt != null ? Number(item.bestOfferAutoAcceptAmt) : null,
          bestOfferMinimumAmt:
            item.bestOfferMinimumAmt != null ? Number(item.bestOfferMinimumAmt) : null,
          price: item.price != null ? Number(item.price) : null,
          effectiveShipping,
          packageEstimate,
        };
      })
    );

    res.json({ items });
  } catch (err: any) {
    console.error('[eBay] getUnsoldItems error:', err.message);
    res.status(500).json({ message: 'Failed to fetch unsold items' });
  }
};

/**
 * PATCH /api/organizer/items/:itemId/ebay-shipping
 * Feature #244 Phase 3: Set organizer's shipping override for an item
 * Body: { override: 'SHIPPABLE' | 'LOCAL_PICKUP_ONLY' | 'DONT_LIST' | null }
 */
export const setEbayShippingOverride = async (req: AuthRequest, res: Response) => {
  try {
    const { itemId } = req.params;
    const { override } = req.body as { override?: string | null };
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Validate override value
    const validOverrides = ['SHIPPABLE', 'LOCAL_PICKUP_ONLY', 'DONT_LIST', null];
    if (override !== undefined && override !== null && !validOverrides.includes(override)) {
      return res.status(400).json({
        message: 'Invalid override value. Must be SHIPPABLE, LOCAL_PICKUP_ONLY, DONT_LIST, or null',
      });
    }

    // Get organizer
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    // Get item and verify it belongs to organizer's sale
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        title: true,
        saleId: true,
        organizerId: true,
        sale: {
          select: {
            organizerId: true,
            organizer: { select: { id: true, userId: true, subscriptionTier: true, lat: true, lng: true } },
          },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }

    // B1: sale items resolve through sale.organizer, inventory items through item.organizerId + userId.
    // Default deny. The override itself needs no sale, so an inventory owner can set it.
    const overrideOwner = await resolveItemOwnerOrganizer(item, userId);
    if (!overrideOwner || overrideOwner.id !== organizer.id) {
      return res.status(403).json({ message: 'Not authorized to modify this item' });
    }

    // Update the override
    const updated = await prisma.item.update({
      where: { id: itemId },
      data: {
        ebayShippingOverride: override,
      },
      select: {
        id: true,
        title: true,
        ebayShippingClassification: true,
        ebayShippingOverride: true,
        ebayFulfillmentPolicyOverrideId: true,
        category: true,
        tags: true,
      },
    });

    // Compute effective shipping
    const effectiveShipping = updated.ebayShippingOverride || classifyEbayShipping(updated.category, updated.tags);

    res.json({
      id: updated.id,
      title: updated.title,
      ebayShippingClassification: updated.ebayShippingClassification,
      ebayShippingOverride: updated.ebayShippingOverride,
      effectiveShipping,
    });
  } catch (err: any) {
    console.error('[eBay] setEbayShippingOverride error:', err.message);
    res.status(500).json({ message: 'Failed to update shipping override' });
  }
};

/**
 * GET /api/ebay/organizer/unconfirmed-weight-listings
 *
 * Review queue for live eBay listings whose shipping weight was never confirmed
 * by the organizer.
 *
 * Background: publishing now hard-blocks on packageConfirmedByOrganizer (see
 * validateItemForEbayPublish Guard 2 above), so no NEW listing can go out on a
 * guessed weight. Listings that went live BEFORE that guard are still out there
 * carrying an estimated (or missing) weight. This endpoint surfaces them so the
 * organizer can check each one. It is read-only: it makes no eBay API calls and
 * changes nothing. The organizer confirms each item through the existing
 * per-item save (PUT /api/items/:id with packageConfirmedByOrganizer), which is
 * what drives any downstream shipping re-sync.
 *
 * Scope: the authenticated organizer's own items only. Ownership pattern copied
 * from setEbayShippingOverride above (organizer.findUnique by req.user.id, then
 * match against the item's sale.organizerId) — here the organizer match is done
 * inside the query via `sale: { organizerId }` so a foreign item can never be
 * returned in the first place.
 *
 * Excluded: LOCAL_PICKUP_ONLY and DONT_LIST items. Neither one ships, so neither
 * one needs a weight.
 *
 * Two severities, both returned, distinguished by `weightStatus`:
 *   MISSING     — packageWeightOz is NULL. eBay has nothing to rate against.
 *   UNCONFIRMED — a weight exists but it came from an estimate, not a scale.
 *
 * Query params (same limit/offset/hasMore shape the import path in this
 * controller already uses): ?limit=50&offset=0. Response:
 *   { items, total, counts: { missing, unconfirmed }, limit, offset, hasMore }
 */
export const getUnconfirmedWeightListings = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Ownership: same organizer lookup setEbayShippingOverride uses.
    const organizer = await prisma.organizer.findUnique({
      where: { userId },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    const rawLimit = parseInt(String(req.query.limit ?? '50'), 10);
    const rawOffset = parseInt(String(req.query.offset ?? '0'), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;

    // Live on eBay + never confirmed + actually needs a weight.
    // The ebayShippingOverride OR is deliberate: `notIn` alone drops NULL rows in
    // SQL, and NULL (no override set) is the common case that DOES need a weight.
    const where = {
      sale: { organizerId: organizer.id },
      ebayListingId: { not: null },
      packageConfirmedByOrganizer: false,
      OR: [
        { ebayShippingOverride: null },
        { ebayShippingOverride: { notIn: ['LOCAL_PICKUP_ONLY', 'DONT_LIST'] } },
      ],
    };

    const [total, missingCount, rows] = await Promise.all([
      prisma.item.count({ where }),
      prisma.item.count({ where: { ...where, packageWeightOz: null } }),
      prisma.item.findMany({
        where,
        // NULL weights first (the worse severity), then oldest listings first.
        orderBy: [{ packageWeightOz: { sort: 'asc', nulls: 'first' } }, { listedOnEbayAt: 'asc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          title: true,
          price: true,
          photoUrls: true,
          category: true,
          tags: true,
          ebayListingId: true,
          listedOnEbayAt: true,
          ebayShippingClassification: true,
          ebayShippingOverride: true,
          ebayCategoryId: true,
          // Parity fields the existing per-item edit form reads back.
          brand: true,
          mpn: true,
          upc: true,
          isbn: true,
          ean: true,
          ebaySubtitle: true,
          conditionNotes: true,
          allowBestOffer: true,
          bestOfferAutoAcceptAmt: true,
          bestOfferMinimumAmt: true,
          // Package + provenance
          packageWeightOz: true,
          packageLengthIn: true,
          packageWidthIn: true,
          packageHeightIn: true,
          packageType: true,
          packageEstimateSource: true,
          packageEstimateConfidence: true,
          packageConfirmedByOrganizer: true,
        },
      }),
    ]);

    const items = rows.map((item: any) => ({
      ...item,
      packageLengthIn: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
      packageWidthIn: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
      packageHeightIn: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
      packageEstimateConfidence:
        item.packageEstimateConfidence != null ? Number(item.packageEstimateConfidence) : null,
      bestOfferAutoAcceptAmt:
        item.bestOfferAutoAcceptAmt != null ? Number(item.bestOfferAutoAcceptAmt) : null,
      bestOfferMinimumAmt:
        item.bestOfferMinimumAmt != null ? Number(item.bestOfferMinimumAmt) : null,
      price: item.price != null ? Number(item.price) : null,
      effectiveShipping: item.ebayShippingOverride || classifyEbayShipping(item.category, item.tags),
      // Two severities. MISSING is the worse one: eBay has no weight at all.
      weightStatus: item.packageWeightOz == null ? 'MISSING' : 'UNCONFIRMED',
      // Never pre-fill a guessed weight here. An estimate is what put these
      // listings in this queue; the organizer types the real number.
      packageEstimate: null,
    }));

    return res.json({
      items,
      total,
      counts: {
        missing: missingCount,
        unconfirmed: total - missingCount,
      },
      limit,
      offset,
      hasMore: offset + items.length < total,
    });
  } catch (err: any) {
    console.error('[eBay] getUnconfirmedWeightListings error:', err.message);
    return res.status(500).json({ message: 'Failed to load listings that need a weight check' });
  }
};

/**
 * Checks all active eBay listings for a given organizer and clears
 * ebayListingId/listedOnEbayAt/ebayOfferId for any listings that have ENDED on eBay.
 * Uses Trading API GetItem (individual calls, still supported, no OAuth required).
 * Maintains batch structure of 20 for rate limiting.
 *
 * Returns: { checked, ended, itemsEnded, adopted, itemsAdopted } -- adopted = relisted ItemIDs adopted (2026-10-01).
 */
export async function syncEndedListingsForOrganizer(organizerId: string): Promise<{
  checked: number;
  ended: number;
  itemsEnded: Array<{ id: string; title: string; ebayListingId: string }>;
  adopted: number;
  itemsAdopted: Array<{ id: string; title: string; oldListingId: string; newListingId: string }>;
}> {
  const result = {
    checked: 0,
    ended: 0,
    itemsEnded: [] as Array<{ id: string; title: string; ebayListingId: string }>,
    adopted: 0,
    itemsAdopted: [] as Array<{ id: string; title: string; oldListingId: string; newListingId: string }>,
  };
  // eBay sync hardening (2026-10-01): per-run diagnostics, logged as one structured line at the end.
  const diag = {
    adopted: [] as string[],
    cleared: [] as string[],
    completedKeptSold: [] as string[],
    skippedLiveFetchIncomplete: [] as string[],
    adoptConflicts: [] as string[],
  };

  try {
    // Get organizer's eBay connection
    const connection = await prisma.ebayConnection.findUnique({
      where: { organizerId },
    });

    if (!connection) {
      console.log(`[eBay EndedSync] Organizer ${organizerId}: no eBay connection found`);
      return result;
    }

    // Get organizer's userId for notifications
    const organizer = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { userId: true },
    });

    if (!organizer) {
      console.log(`[eBay EndedSync] Organizer ${organizerId}: not found`);
      return result;
    }

    // Fetch all AVAILABLE items with ebayListingId for this organizer.
    // 2026-10-01: includes saleId-null inventory items (imported from eBay) via the item's own
    // organizerId -- same OR pattern as tryReconcileByTitle / ebaySoldSyncCron. Ownership through
    // the sale alone silently skipped every imported item.
    const activeListings = await prisma.item.findMany({
      where: {
        ebayListingId: { not: null },
        status: 'AVAILABLE',
        OR: [{ sale: { organizerId } }, { organizerId }],
      },
      select: {
        id: true,
        title: true,
        ebayListingId: true,
        saleId: true,
      },
    });

    if (!activeListings.length) {
      console.log(`[eBay EndedSync] Organizer ${organizerId}: no AVAILABLE items with ebayListingId`);
      return result;
    }

    console.log(
      `[eBay EndedSync] Organizer ${organizerId}: checking ${activeListings.length} active listings`
    );

    // Get organizer's OAuth access token for Trading API (refresh when expired, fall back to the stored one)
    const accessToken = (await refreshEbayAccessToken(organizerId)) || storedEbayAccessToken(connection, organizerId);
    if (!accessToken) {
      console.error(`[eBay EndedSync] Organizer ${organizerId}: no OAuth access token found`);
      return result;
    }

    // Live listings (ActiveList), fetched lazily at most once per run and only when some stored
    // listing turns out Ended/Completed -- used to adopt a relisted ItemID (SKU prefix FAS-<itemId>).
    let liveFetch: Promise<Awaited<ReturnType<typeof fetchLiveEbayListings>>> | null = null;
    const getLive = () => (liveFetch ??= fetchLiveEbayListings(accessToken));

    // Phase 3 optimization: Batch GetItem calls in concurrent requests (groups of 20)
    // Instead of sequential API calls, fire all GetItem requests in parallel per batch
    const batchSize = 20;
    for (let i = 0; i < activeListings.length; i += batchSize) {
      const batch = activeListings.slice(i, i + batchSize);

      // Build Promise array for concurrent API calls
      const getItemPromises = batch.map(async (item) => {
        try {
          // Build Trading API XML request for single item
          const requestXml = `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${item.ebayListingId}</ItemID>
</GetItemRequest>`;

          // Route through Vercel proxy to avoid Railway DNS block on api.ebay.com
          const ebayResponse = await fetch(ebayProxyUrl('/ws/api.dll'), {
            method: 'POST',
            headers: {
              'X-EBAY-API-CALL-NAME': 'GetItem',
              'X-EBAY-API-SITEID': '0',
              'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
              'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
              'X-EBAY-API-IAF-TOKEN': accessToken,
              'Content-Type': 'text/xml',
              ...ebayProxyHeaders(),
            },
            body: requestXml,
          });

          trackEbayCall(); // Track each GetItem call against daily limit

          if (!ebayResponse.ok) {
            console.warn(
              `[eBay EndedSync] Trading API HTTP error ${ebayResponse.status} for item ${item.ebayListingId}`
            );
            return { item, status: null, quantitySold: null as number | null, error: `HTTP ${ebayResponse.status}` };
          }

          const ebayText = await ebayResponse.text();

          // Check for XML error response (eBay returns XML errors even on HTTP 200)
          const ack = xmlVal(ebayText, 'Ack');
          if (ack && ack !== 'Success' && ack !== 'Warning') {
            const errMsg = xmlVal(ebayText, 'LongMessage') || xmlVal(ebayText, 'ShortMessage') || 'Unknown error';
            console.warn(`[eBay EndedSync] GetItem ${item.ebayListingId}: ${ack} — ${errMsg}`);
            return { item, status: null, quantitySold: null as number | null, error: `${ack}: ${errMsg}` };
          }

          // Extract ListingStatus from XML response (eBay Trading API returns XML)
          const status = xmlVal(ebayText, 'ListingStatus') || '';
          if (!status) {
            console.warn(`[eBay EndedSync] No ListingStatus in response for ${item.ebayListingId}`);
            return { item, status: null, quantitySold: null as number | null, error: 'No ListingStatus in response' };
          }

          // SellingStatus.QuantitySold: how many units sold on this listing (null when absent/unparseable)
          const qsRaw = xmlVal(ebayText, 'QuantitySold');
          const qsParsed = qsRaw !== null ? parseInt(qsRaw, 10) : NaN;
          const quantitySold = Number.isFinite(qsParsed) ? qsParsed : null;

          return { item, status, quantitySold, error: null };
        } catch (error) {
          console.error(`[eBay EndedSync] Error checking item ${item.ebayListingId}:`, error);
          return { item, status: null, quantitySold: null as number | null, error: String(error) };
        }
      });

      // Execute all GetItem calls in parallel (concurrent batch)
      const batchResults = await Promise.all(getItemPromises);

      // Process results and update DB for ended listings
      for (const { item, status, quantitySold, error } of batchResults) {
        if (error) {
          continue; // Skip items with errors
        }

        if (!status) {
          continue; // Status should never be null here if error is null, but safe guard
        }

        result.checked++;

        if (status !== 'Ended' && status !== 'Completed') {
          continue; // Active (or any other live-ish state): nothing to do
        }

        // --- Relist adoption (2026-10-01) ---
        // After an eBay cancel / seller relist, the same FindA item is live under a NEW ItemID with
        // a (possibly date-suffixed) SKU "FAS-<itemId> ...". Clearing the link here made the item
        // look unlisted while the listing kept selling. Look for a live listing carrying this
        // item's SKU prefix and adopt its ItemID instead of clearing.
        const live = await getLive();
        const relisted = live.listings.find(
          (l) => itemIdFromFasSku(l.sku) === item.id && l.itemId !== item.ebayListingId
        );
        if (relisted) {
          const conflict = await prisma.item.findFirst({
            where: { ebayListingId: relisted.itemId, id: { not: item.id } },
            select: { id: true },
          });
          if (conflict) {
            diag.adoptConflicts.push(`${item.id}->${relisted.itemId} (already linked to ${conflict.id})`);
            console.warn(
              `[eBay EndedSync] Item ${item.id}: relisted ItemID ${relisted.itemId} already linked to item ${conflict.id} — not adopting`
            );
            continue;
          }
          const newOfferId = relisted.sku
            ? await lookupOfferIdForSku(accessToken, relisted.sku, relisted.itemId)
            : null;
          const adopted = await prisma.item.updateMany({
            where: { id: item.id, ebayListingId: item.ebayListingId },
            data: {
              ebayListingId: relisted.itemId,
              // The old offer belongs to the old listing; keep only an offer verified for the new one.
              ebayOfferId: newOfferId,
              ebayRenewalAnchorAt: new Date(), // a NEW ebayListingId starts a new GTC renewal cycle
              ebayNextRenewalAt: null, // recomputed by ebayRenewalForecastCron
            },
          });
          if (adopted.count === 0) continue; // the item was linked to another listing while this run was going
          console.log(
            `[eBay EndedSync] ADOPTED relist: item ${item.id} ("${item.title}") ${item.ebayListingId} (${status}) -> ${relisted.itemId} (sku="${relisted.sku}", offer=${newOfferId ?? 'none readable'})`
          );
          diag.adopted.push(item.id);
          result.adopted++;
          result.itemsAdopted.push({
            id: item.id,
            title: item.title,
            oldListingId: item.ebayListingId || '',
            newListingId: relisted.itemId,
          });
          continue;
        }

        // 'Completed' vs 'Ended' (corrected 2026-10-01). eBay's Trading API uses both:
        //   Ended     = the seller (or eBay) ended the listing before it closed.
        //   Completed = the listing closed on its own: it sold out (QuantitySold > 0) OR its duration
        //               ran out / it closed with nothing sold (QuantitySold = 0).
        // Completed with units sold: leave the item fully linked so ebaySoldSyncCron can match the
        // eBay order by ebayListingId and mark it SOLD with the correct alert; clearing would destroy
        // the match key and flip a sold item back to "Push to eBay".
        // Completed with ZERO sold: nothing will ever sell on that listing and no order is coming, so
        // it is the unsold case exactly like 'Ended' -- clear the link and notify so the organizer
        // can relist. Previously these stayed linked forever (stale "live" listing id on an AVAILABLE
        // item that is not actually for sale). When QuantitySold could not be read (null) we keep the
        // old conservative behavior and leave the link.
        if (status === 'Completed' && (quantitySold === null || quantitySold > 0)) {
          console.log(
            `[eBay EndedSync] Item ${item.id} ("${item.title}"): listing Completed (quantitySold=${quantitySold ?? 'unknown'}) — leaving linked for sold-sync to reconcile`
          );
          diag.completedKeptSold.push(item.id);
          continue;
        }

        // No relist found. If the live-listing fetch itself failed we cannot tell "relisted" from
        // "gone"; retry next cycle rather than clearing a link that may be about to be adopted.
        if (!live.complete) {
          console.warn(
            `[eBay EndedSync] Item ${item.id} ("${item.title}"): listing ${status} but live-listing fetch was incomplete — skipping this cycle`
          );
          diag.skippedLiveFetchIncomplete.push(item.id);
          continue;
        }

        // UNSOLD (Ended, or Completed with 0 sold): clear the eBay link and invite a re-push.
        console.log(
          `[eBay EndedSync] Item ${item.id} ("${item.title}"): listing ${status} (unsold) — clearing eBay link`
        );

        // Clear eBay fields, unless the item was listed again (a new listing id) while this run was going
        const cleared = await prisma.item.updateMany({
          where: { id: item.id, ebayListingId: item.ebayListingId },
          data: {
            ebayListingId: null,
            listedOnEbayAt: null,
            ebayOfferId: null,
            // ADR ebay-renewal-forecasting (2026-09-15): item's eBay presence has
            // ended (unsold, seller-pulled) — no future GTC renewal is coming.
            ebayRenewalAnchorAt: null,
            ebayNextRenewalAt: null,
          },
        });
        if (cleared.count === 0) continue;

        // Create notification
        await prisma.notification.create({
          data: {
            userId: organizer.userId,
            type: 'SALE_UPDATE',
            title: 'eBay listing ended',
            body:
              status === 'Completed'
                ? `"${item.title}" listing closed on eBay without selling. You can re-push this item.`
                : `"${item.title}" listing ended on eBay. You can re-push this item.`,
            link: item.saleId ? `/organizer/sales/${item.saleId}` : '/organizer/inventory',
            notificationChannel: 'IN_APP',
          },
        });

        diag.cleared.push(item.id);
        result.ended++;
        result.itemsEnded.push({
          id: item.id,
          title: item.title,
          ebayListingId: item.ebayListingId || '',
        });
      }

      console.log(`[eBay EndedSync] Batch of ${batch.length} items processed, ${batchResults.filter(r => r.status).length} API calls succeeded`);

      // Small delay between batches to respect rate limits and give eBay some breathing room
      if (i + batchSize < activeListings.length) {
        await new Promise(resolve => setTimeout(resolve, 500)); // 500ms between batches
      }
    }

    console.log(
      `[eBay EndedSync] Organizer ${organizerId}: checked ${result.checked} listings, found ${result.ended} ended, adopted ${result.adopted} relists`
    );
    console.log(
      `[eBay EndedSync] SUMMARY ${JSON.stringify({
        organizerId,
        checked: result.checked,
        adopted: diag.adopted,
        cleared: diag.cleared,
        completedKeptForSoldSync: diag.completedKeptSold,
        skippedLiveFetchIncomplete: diag.skippedLiveFetchIncomplete,
        adoptConflicts: diag.adoptConflicts,
      })}`
    );
  } catch (error) {
    console.error(`[eBay EndedSync ERROR] organizerId ${organizerId}:`, error);
  }

  return result;
}
/**
 * (roadmap #624) Build a LAZY, once-per-request fetcher for an organizer's live eBay
 * fulfillment policies, for use as resolveItemShipping's `fetchFulfillmentPolicies`.
 *
 * resolveItemShipping only calls it when an item is a genuine eBay Standard Envelope
 * match, so the preview endpoints pay for zero extra eBay calls on ordinary items. Fails
 * SOFT in every failure mode (rate-limited, no token, non-200, network throw): returns an
 * empty list, which makes the envelope lookup miss and the caller fall back to the
 * pre-existing FindA.Sale flat-rate answer. A shipping preview must never 500 because a
 * policy list could not be read.
 */
function makeFulfillmentPolicyFetcher(organizerId: string): () => Promise<EbayFulfillmentPolicySummary[]> {
  let cached: EbayFulfillmentPolicySummary[] | null = null;
  return async (): Promise<EbayFulfillmentPolicySummary[]> => {
    if (cached) return cached;
    if (isEbayRateLimited()) {
      console.warn(`[eBay StdEnv] skipping fulfillment policy fetch for organizer=${organizerId} — eBay rate-limited`);
      cached = [];
      return cached;
    }
    try {
      const accessToken = await refreshEbayAccessToken(organizerId);
      if (!accessToken) {
        cached = [];
        return cached;
      }
      const res = await fetch(
        ebayProxyUrl('/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US&limit=100'),
        { headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() } }
      );
      if (res.ok) {
        trackEbayCall();
        const data = (await res.json()) as any;
        cached = (data.fulfillmentPolicies || []) as EbayFulfillmentPolicySummary[];
        return cached;
      }
      console.warn(`[eBay StdEnv] fulfillment policy fetch failed for organizer=${organizerId} status=${res.status}`);
    } catch (err: any) {
      console.warn(`[eBay StdEnv] fulfillment policy fetch threw for organizer=${organizerId}: ${err?.message || err}`);
    }
    cached = [];
    return cached;
  };
}

/** Hard cap on the best-effort custom-policy name lookup in the shipping preview. */
const CUSTOM_POLICY_LOOKUP_TIMEOUT_MS = 3000;

/**
 * Best-effort name/description lookup for the custom eBay fulfillment policy an item is routed
 * to, for the shipping preview's custom-override response. Reads ONLY from the organizer's own
 * live policy list (the caller builds the fetcher from the owner-resolved organizer id), so a
 * policy id that does not belong to that organizer's eBay account simply is not found.
 * Never throws and never retries: a short timeout, any rejection, an empty list or an unknown
 * id all yield nulls. Returns only the policy name and description -- never tokens or the
 * raw eBay payload.
 */
async function lookupCustomPolicyDetails(
  fetchPolicies: () => Promise<EbayFulfillmentPolicySummary[]>,
  policyId: string
): Promise<{ name: string | null; description: string | null }> {
  const none = { name: null, description: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const policies = await Promise.race([
      fetchPolicies(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CUSTOM_POLICY_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    if (!Array.isArray(policies)) return none;
    const match = policies.find((p) => p && String(p.fulfillmentPolicyId) === policyId);
    if (!match) return none;
    return {
      name: typeof match.name === 'string' && match.name ? match.name : null,
      description: typeof match.description === 'string' && match.description ? match.description : null,
    };
  } catch (err: any) {
    console.warn(`[eBay] custom policy name lookup failed: ${err?.message || err}`);
    return none;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type PreviewShippingResult = {
  buyerShipping: number;
  labelCost: number;
  carrier: 'USPS' | 'UPS' | 'FEDEX';
  basis: 'actual' | 'dimensional' | 'cubic' | 'oversized' | 'standard_envelope';
  cheapestRate: number;
  /** ADR-103 Phase 4 surcharge already folded into cheapestRate -- surfaced separately
   *  here (ADR-103 Phase 5) so the preview can show organizers WHY a rate is what it is. */
  surcharge: number;
  surchargeType: 'AHS' | 'LARGE_PACKAGE' | 'USPS_NONSTANDARD' | 'DESTINATION' | null;
  flatPolicy: { name: string; amount: number } | null;
  shippingMode: 'FLAT_TIERS' | 'CALCULATED';
  /** ADR-103 Phase 4: set (non-null) when the item exceeds the absolute carrier max
   *  for every modeled carrier -- labelCost/cheapestRate are 0 and MUST NOT be shown
   *  to the organizer as a real number when this is set. */
  hardBlockReason?: string | null;
};

/**
 * Resolve the organizer's own label-cost infra for the preview (cheapest carrier rate,
 * basis, carrier, shippingMode). The buyer-paid amount + flat policy are NOT computed
 * here -- resolveItemShipping (ebayShippingResolver.ts) is the single source of truth
 * for those, shared with the listing-push path so preview and listing can never disagree.
 * labelCost is the organizer's own outlay -- a DIFFERENT number from buyerShipping under
 * FLAT_TIERS. Async since ADR-103 Phase 2's computeCheapestForOrigin can check the
 * UspsZoneChartEntry cache (a DB read); can also throw ShippingHardBlockError (ADR-103
 * Phase 4) for an item that exceeds every carrier's absolute max -- caught here and
 * surfaced via hardBlockReason rather than propagating.
 */
async function resolvePreviewShipping(opts: {
  shippingMode: string;
  weightOz: number;
  dims?: { length?: number; width?: number; height?: number };
  origin: { zip?: string | null; lat?: number | null; lng?: number | null };
  labelCostOverride?: number;
  packageType?: string | null;
  categoryId?: string | null;
  priceUsd?: number | null;
}): Promise<PreviewShippingResult> {
  const mode: 'FLAT_TIERS' | 'CALCULATED' =
    opts.shippingMode === 'FLAT_TIERS' ? 'FLAT_TIERS' : 'CALCULATED';

  let cheapest;
  try {
    cheapest = await computeCheapestForOrigin({
      weightOz: opts.weightOz,
      dims: opts.dims
        ? { length: opts.dims.length, width: opts.dims.width, height: opts.dims.height }
        : null,
      origin: opts.origin,
      packageType: opts.packageType ?? null,
      categoryId: opts.categoryId ?? null,
      priceUsd: opts.priceUsd ?? null,
    });
  } catch (err) {
    if (err instanceof ShippingHardBlockError) {
      return {
        buyerShipping: 0,
        labelCost: 0,
        carrier: 'USPS',
        basis: 'actual',
        cheapestRate: 0,
        surcharge: 0,
        surchargeType: null,
        flatPolicy: null,
        shippingMode: mode,
        hardBlockReason: err.message,
      };
    }
    throw err;
  }
  const labelCost = opts.labelCostOverride != null ? opts.labelCostOverride : cheapest.rate;

  // buyerShipping + flatPolicy are NOT computed here. resolveItemShipping is the single
  // source of truth for the buyer-paid amount (ADR Part A) — the caller fills those in.
  // This helper only computes the organizer's own label cost + carrier infra, which is a
  // DIFFERENT number from buyerShipping under FLAT_TIERS.
  return {
    buyerShipping: 0,
    labelCost,
    carrier: cheapest.carrier,
    basis: cheapest.basis,
    cheapestRate: cheapest.rate,
    surcharge: cheapest.surcharge ?? 0,
    surchargeType: cheapest.surchargeType ?? null,
    flatPolicy: null,
    shippingMode: mode,
    hardBlockReason: null,
  };
}

/**
 * POST /api/ebay/shipping-preview
 * Returns an estimated buyer-shipping rate + net proceeds for a prospective listing.
 * Body accepts either { itemId } (loads the item) OR explicit
 * { weightOz, dims:{length,width,height}, itemPrice, ebayCategoryId, fromZip }.
 * Requires authenticate + requireOrganizer.
 */
export const getShippingNetPreview = async (req: AuthRequest, res: Response): Promise<Response> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      include: { ebayPolicyMapping: true },
    });
    if (!organizer) {
      return res.status(403).json({ message: 'Organizer profile required' });
    }

    const body = (req.body || {}) as {
      itemId?: string;
      weightOz?: number;
      dims?: { length?: number; width?: number; height?: number };
      itemPrice?: number;
      ebayCategoryId?: string | null;
      // ADR-102 (roadmap #622): without this, resolveItemShipping's FLAT_TIERS
      // branch treats a missing classification as UNKNOWN and can divert into
      // the organizer's unknownPolicyId override instead of the computed rate
      // -- correct for a real never-classified item, but wrong for a caller
      // (like the settings-page sample-rate panel) that wants the plain
      // computed-rate path. Pass 'SHIPPABLE' explicitly to opt out of overrides.
      ebayShippingClassification?: string | null;
      fromZip?: string | null;
      toZip?: string | null;
      labelCost?: number;
      promotedPercent?: number;
      tax?: number;
      packageType?: string | null; // ADR-103 Phase 4
    };

    let weightOz = body.weightOz;
    let dims = body.dims;
    let itemPrice = body.itemPrice;
    let ebayCategoryId: string | null = body.ebayCategoryId ?? null;
    let ebayShippingClassification: string | null = body.ebayShippingClassification ?? null;
    let packageType: string | null = body.packageType ?? null;
    let saleZip: string | null = null;
    let fulfillmentOverrideId: string | null = null;

    // If an itemId was passed, load real values (organizer-scoped).
    if (body.itemId) {
      const item = await prisma.item.findFirst({
        where: { id: body.itemId, sale: { organizerId: organizer.id } },
        select: {
          price: true,
          ebayFulfillmentPolicyOverrideId: true,
          packageWeightOz: true,
          packageLengthIn: true,
          packageWidthIn: true,
          packageHeightIn: true,
          packageType: true,
          ebayCategoryId: true,
          ebayShippingClassification: true,
          sale: { select: { zip: true } },
        },
      });
      if (!item) {
        return res.status(404).json({ message: 'Item not found' });
      }
      saleZip = item.sale?.zip ?? null;
      if (weightOz == null && item.packageWeightOz != null) weightOz = item.packageWeightOz;
      if (!dims) {
        dims = {
          length: item.packageLengthIn != null ? Number(item.packageLengthIn) : undefined,
          width: item.packageWidthIn != null ? Number(item.packageWidthIn) : undefined,
          height: item.packageHeightIn != null ? Number(item.packageHeightIn) : undefined,
        };
      }
      if (itemPrice == null && item.price != null) itemPrice = Number(item.price);
      if (ebayCategoryId == null) ebayCategoryId = item.ebayCategoryId ?? null;
      if (ebayShippingClassification == null) ebayShippingClassification = item.ebayShippingClassification ?? null;
      fulfillmentOverrideId = item.ebayFulfillmentPolicyOverrideId ?? null;
      packageType = item.packageType ?? null;
    }

    if (weightOz == null || weightOz <= 0) {
      return res.status(400).json({
        code: 'NEEDS_PACKAGE_DETAILS',
        message: 'A package weight is required to estimate shipping.',
      });
    }

    const freeShippingOptIn = organizer.ebayPolicyMapping?.freeShippingOptIn ?? false;
    const shippingMode = organizer.ebayPolicyMapping?.shippingMode ?? 'CALCULATED';

    // labelCost / carrier / cheapestRate infra (organizer's own outlay).
    const ship = await resolvePreviewShipping({
      shippingMode,
      weightOz,
      dims,
      origin: { zip: body.fromZip ?? saleZip, lat: organizer.lat, lng: organizer.lng },
      labelCostOverride: body.labelCost,
      packageType,
      categoryId: ebayCategoryId,
      priceUsd: itemPrice ?? null,
    });
    // Single source of truth for what the buyer is charged (matches the live listing).
    const resolved = await resolveItemShipping({
      organizer: { lat: organizer.lat, lng: organizer.lng },
      mapping: organizer.ebayPolicyMapping,
      item: {
        packageWeightOz: weightOz,
        packageLengthIn: dims?.length ?? null,
        packageWidthIn: dims?.width ?? null,
        packageHeightIn: dims?.height ?? null,
        ebayFulfillmentPolicyOverrideId: fulfillmentOverrideId,
        ebayCategoryId: ebayCategoryId,
        ebayShippingClassification: ebayShippingClassification,
        packageType,
        price: itemPrice ?? null,
      },
      fromZip: body.fromZip ?? saleZip,
      // (roadmap #624) Lazy — only fires for a genuine Standard Envelope match, so the
      // preview shows the organizer's REAL envelope policy price, exactly what the
      // listing-push cascade will assign. Without it the preview and the live listing
      // would disagree for envelope-eligible items.
      fetchFulfillmentPolicies: makeFulfillmentPolicyFetcher(organizer.id),
    });
    // ADR-103 Phase 4: item exceeds the absolute carrier max for every modeled
    // carrier -- do not fabricate a buyer-shipping number or net-margin calc.
    if (resolved.source === 'hard-blocked') {
      return res.status(400).json({
        code: 'PACKAGE_EXCEEDS_CARRIER_LIMITS',
        message:
          resolved.hardBlockReason ||
          'This item\'s weight or dimensions exceed what USPS, UPS, and FedEx Ground will carry. Re-box it smaller/lighter, or contact the buyer for local pickup.',
      });
    }
    // Item uses a custom organizer-picked eBay fulfillment policy — the buyer's shipping
    // is set by that eBay policy, not our calculated/flat model. Be honest: do not
    // fabricate a buyer-shipping number or a net-margin dollar calc.
    if (resolved.source === 'custom-override') {
      // Best-effort friendly name for the policy (additive fields only; the message above stays
      // as-is for old clients). Only when the item carries an explicit override id, and only from
      // THIS organizer's own eBay policy list (organizer is owner-resolved from req.user above).
      const customPolicyId = fulfillmentOverrideId || null;
      const customPolicyDetails = customPolicyId
        ? await lookupCustomPolicyDetails(makeFulfillmentPolicyFetcher(organizer.id), customPolicyId)
        : { name: null, description: null };
      return res.json({
        buyerShipping: null,
        net: null,
        breakdown: null,
        shippingMode: ship.shippingMode,
        flatPolicy: null,
        customPolicy: true,
        customPolicyId,
        customPolicyName: customPolicyDetails.name,
        customPolicyDescription: customPolicyDetails.description,
        message: 'Custom eBay policy selected. Buyer shipping is set by your eBay policy.',
        shippingEstimate: {
          rate: ship.cheapestRate,
          basis: ship.basis,
          service: ship.carrier,
          carrier: ship.carrier,
          isEstimate: true,
          source: 'custom_policy',
          freeShippingOptIn,
          labelCost: ship.labelCost,
          netToSeller: null,
          fvfOnShipping: null,
          shippingCovered: null,
          surcharge: ship.surcharge,
          surchargeType: ship.surchargeType,
        },
      });
    }
    const buyerShipping = resolved.buyerAmountCents / 100;
    // (roadmap #624) 'standard-envelope' is included: the organizer IS charged/charging a
    // real flat amount here, it just comes from their own eBay envelope policy, so the
    // preview shows that policy's real name rather than a FindA.Sale-branded one.
    const flatPolicy =
      resolved.source === 'weight-tier' || resolved.source === 'fvf-flat' || resolved.source === 'standard-envelope'
        ? { name: resolved.policyName ?? `FindA.Sale Flat $${buyerShipping.toFixed(2)}`, amount: buyerShipping }
        : null;
    const labelCost = ship.labelCost;
    const fvfOnShipping = Math.round(buyerShipping * 0.136 * 100) / 100;
    const netToSeller = Math.round((buyerShipping - fvfOnShipping) * 100) / 100;

    const proceeds = await computeNetProceeds({
      itemPrice: itemPrice ?? 0,
      buyerShipping,
      tax: body.tax,
      ebayCategoryId,
      promotedPercent: body.promotedPercent,
      labelCost,
    });

    return res.json({
      buyerShipping,
      net: proceeds.net,
      breakdown: proceeds.breakdown,
      shippingMode: ship.shippingMode,
      flatPolicy,
      shippingEstimate: {
        rate: ship.cheapestRate,
        basis: ship.basis,
        service: ship.carrier,
        carrier: ship.carrier,
        isEstimate: true,
        // ADR-103 Phase 5: surfaced so the frontend can warn organizers BEFORE a surcharge
        // silently eats their margin, instead of only after the fact.
        surcharge: ship.surcharge,
        surchargeType: ship.surchargeType,
        // (roadmap #624 parity, 2026-08-11) A standard-envelope resolution is a FLAT policy
        // regardless of the organizer's shippingMode -- a CALCULATED organizer whose item
        // lands on their own eBay envelope policy must not be labelled 'calculated', or the
        // preview tells the organizer eBay will rate it at checkout when it will not.
        source:
          resolved.source === 'standard-envelope' || ship.shippingMode === 'FLAT_TIERS'
            ? 'flat_policy'
            : 'calculated',
        freeShippingOptIn,
        labelCost,
        netToSeller,
        fvfOnShipping,
        shippingCovered: netToSeller >= labelCost,
      },
    });
  } catch (error: any) {
    console.error('[eBay ShippingPreview ERROR]', error);
    return res.status(500).json({ message: 'Failed to compute shipping preview' });
  }
};

/**
 * POST /api/ebay/shipping-preview/suggest-price
 * Back-solves the item price needed to hit a target net margin after eBay fees +
 * the organizer's label cost. NEVER auto-applies — returns a suggestion only.
 * Body: { itemId? | weightOz, dims, ebayCategoryId, fromZip, targetMarginPct, labelCost?, promotedPercent? }
 */
export const getSuggestedPriceForMargin = async (req: AuthRequest, res: Response): Promise<Response> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      include: { ebayPolicyMapping: true },
    });
    if (!organizer) {
      return res.status(403).json({ message: 'Organizer profile required' });
    }

    const body = (req.body || {}) as {
      itemId?: string;
      weightOz?: number;
      dims?: { length?: number; width?: number; height?: number };
      ebayCategoryId?: string | null;
      // ADR-102 (roadmap #622): see matching comment in getShippingNetPreview above.
      ebayShippingClassification?: string | null;
      fromZip?: string | null;
      toZip?: string | null;
      targetMarginPct?: number;
      labelCost?: number;
      promotedPercent?: number;
      tax?: number;
      packageType?: string | null; // ADR-103 Phase 4
    };

    const targetMarginPct = typeof body.targetMarginPct === 'number' ? body.targetMarginPct : 0.3;
    let weightOz = body.weightOz;
    let dims = body.dims;
    let ebayCategoryId: string | null = body.ebayCategoryId ?? null;
    let ebayShippingClassification: string | null = body.ebayShippingClassification ?? null;
    let packageType: string | null = body.packageType ?? null;
    let saleZip: string | null = null;
    let fulfillmentOverrideId: string | null = null;

    if (body.itemId) {
      const item = await prisma.item.findFirst({
        where: { id: body.itemId, sale: { organizerId: organizer.id } },
        select: {
          packageWeightOz: true,
          ebayFulfillmentPolicyOverrideId: true,
          packageLengthIn: true,
          packageWidthIn: true,
          packageHeightIn: true,
          packageType: true,
          ebayCategoryId: true,
          ebayShippingClassification: true,
          sale: { select: { zip: true } },
        },
      });
      if (!item) {
        return res.status(404).json({ message: 'Item not found' });
      }
      saleZip = item.sale?.zip ?? null;
      if (weightOz == null && item.packageWeightOz != null) weightOz = item.packageWeightOz;
      if (!dims) {
        dims = {
          length: item.packageLengthIn != null ? Number(item.packageLengthIn) : undefined,
          width: item.packageWidthIn != null ? Number(item.packageWidthIn) : undefined,
          height: item.packageHeightIn != null ? Number(item.packageHeightIn) : undefined,
        };
      }
      if (ebayCategoryId == null) ebayCategoryId = item.ebayCategoryId ?? null;
      if (ebayShippingClassification == null) ebayShippingClassification = item.ebayShippingClassification ?? null;
      fulfillmentOverrideId = item.ebayFulfillmentPolicyOverrideId ?? null;
      packageType = item.packageType ?? null;
    }

    if (weightOz == null || weightOz <= 0) {
      return res.status(400).json({
        code: 'NEEDS_PACKAGE_DETAILS',
        message: 'A package weight is required to suggest a price.',
      });
    }

    const freeShippingOptIn = organizer.ebayPolicyMapping?.freeShippingOptIn ?? false;
    const shippingMode = organizer.ebayPolicyMapping?.shippingMode ?? 'CALCULATED';
    const ship = await resolvePreviewShipping({
      shippingMode,
      weightOz,
      dims,
      origin: { zip: body.fromZip ?? saleZip, lat: organizer.lat, lng: organizer.lng },
      labelCostOverride: body.labelCost,
      packageType,
      categoryId: ebayCategoryId,
      // getSuggestedPriceForMargin back-solves the item's price from a target margin --
      // there is no current price to pass here (see matching note on the item literal below).
      priceUsd: null,
    });
    // Single source of truth for what the buyer is charged (matches the live listing).
    const resolved = await resolveItemShipping({
      organizer: { lat: organizer.lat, lng: organizer.lng },
      mapping: organizer.ebayPolicyMapping,
      item: {
        packageWeightOz: weightOz,
        packageLengthIn: dims?.length ?? null,
        packageWidthIn: dims?.width ?? null,
        packageHeightIn: dims?.height ?? null,
        ebayFulfillmentPolicyOverrideId: fulfillmentOverrideId,
        ebayCategoryId: ebayCategoryId,
        ebayShippingClassification: ebayShippingClassification,
        packageType,
        // No item price in scope -- this endpoint solves FOR price, it isn't given one.
        price: null,
      },
      fromZip: body.fromZip ?? saleZip,
      // (roadmap #624) See the matching note in getShippingNetPreview above. NOTE: this
      // endpoint solves FOR price, so it passes price: null -- evaluateStandardEnvelope
      // requires a known price, so an envelope match can never fire here today. The
      // fetcher is wired anyway so the two preview endpoints stay identical in shape if
      // this one ever gains a price input.
      fetchFulfillmentPolicies: makeFulfillmentPolicyFetcher(organizer.id),
    });
    // ADR-103 Phase 4: item exceeds the absolute carrier max for every modeled
    // carrier -- do not fabricate a suggested price off a $0 shipping number.
    if (resolved.source === 'hard-blocked') {
      return res.status(400).json({
        code: 'PACKAGE_EXCEEDS_CARRIER_LIMITS',
        message:
          resolved.hardBlockReason ||
          'This item\'s weight or dimensions exceed what USPS, UPS, and FedEx Ground will carry. Re-box it smaller/lighter, or contact the buyer for local pickup.',
      });
    }
    const buyerShipping = resolved.buyerAmountCents / 100;
    // (roadmap #624) 'standard-envelope' is included: the organizer IS charged/charging a
    // real flat amount here, it just comes from their own eBay envelope policy, so the
    // preview shows that policy's real name rather than a FindA.Sale-branded one.
    const flatPolicy =
      resolved.source === 'weight-tier' || resolved.source === 'fvf-flat' || resolved.source === 'standard-envelope'
        ? { name: resolved.policyName ?? `FindA.Sale Flat $${buyerShipping.toFixed(2)}`, amount: buyerShipping }
        : null;
    const labelCost = ship.labelCost;
    const fvfOnShipping = Math.round(buyerShipping * 0.136 * 100) / 100;
    const netToSeller = Math.round((buyerShipping - fvfOnShipping) * 100) / 100;

    const result = await suggestPriceForMargin({
      targetMarginPct,
      buyerShipping,
      tax: body.tax,
      ebayCategoryId,
      promotedPercent: body.promotedPercent,
      labelCost,
    });

    return res.json({
      suggestedItemPrice: result.suggestedItemPrice,
      projectedNet: result.projectedNet,
      targetMarginPct: result.targetMarginPct,
      breakdown: result.breakdown,
      shippingMode: ship.shippingMode,
      flatPolicy,
      shippingEstimate: {
        rate: ship.cheapestRate,
        basis: ship.basis,
        service: ship.carrier,
        carrier: ship.carrier,
        isEstimate: true,
        // ADR-103 Phase 5: surfaced so the frontend can warn organizers BEFORE a surcharge
        // silently eats their margin, instead of only after the fact.
        surcharge: ship.surcharge,
        surchargeType: ship.surchargeType,
        // (roadmap #624 parity, 2026-08-11) A standard-envelope resolution is a FLAT policy
        // regardless of the organizer's shippingMode -- a CALCULATED organizer whose item
        // lands on their own eBay envelope policy must not be labelled 'calculated', or the
        // preview tells the organizer eBay will rate it at checkout when it will not.
        source:
          resolved.source === 'standard-envelope' || ship.shippingMode === 'FLAT_TIERS'
            ? 'flat_policy'
            : 'calculated',
        freeShippingOptIn,
        labelCost,
        netToSeller,
        fvfOnShipping,
        shippingCovered: netToSeller >= labelCost,
      },
    });
  } catch (error: any) {
    console.error('[eBay SuggestPrice ERROR]', error);
    return res.status(500).json({ message: 'Failed to suggest price' });
  }
};
