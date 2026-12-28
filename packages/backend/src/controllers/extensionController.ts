import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { getWatermarkedUrlWithQR, ensureQrCodeAsset } from '../utils/cloudinaryWatermark';
import { canRemoveWatermark } from '../utils/watermarkPolicy';
import { applyNeverShippableOverride, computeEffectivePackageWeight } from './ebayController';
import { commitFacebookNativeSale } from '../services/facebookNativeSaleService';
import { facebookSoldReportVerdict, parseFacebookSoldDetails, parseReportedSaleFacts } from '../services/facebookSoldReport';
import { runWithSaleFacts } from '../services/saleFacts';
import { recordVintedLive, sanitizeVintedListings, vintedKitOverlaps } from '../services/vintedLiveListings';
import { processVintedSoldReport, sanitizeVintedSoldEntries, VINTED_SOLD_MAX_ENTRIES, normalizeListingTitle } from '../services/vintedSoldDetectionService';
import { hasPendingVintedBundleSale, acknowledgeLegacyVintedBundleSales, listOpenVintedBundleOrders } from '../services/vintedBundleSaleService';
import { reportVintedBundleOrder } from '../services/vintedBundleOrderService';
import { decideMessageAutosend } from '../services/messageAutosendService';
import { checkEligibility, buildListingEligibilityItem } from '../services/marketplaceEligibilityRules';
import { resolveVintedCategory } from '../services/vintedCategoryResolver';
import { resolvePoshmarkCategory } from '../services/poshmarkCategoryResolver';
import { resolveMercariCategory, explainMercariCategory } from '../services/mercariCategoryResolver';
import { resolveGrailedCategory } from '../services/grailedCategoryResolver';
import { resolveCraigslistCategory } from '../services/craigslistCategoryResolver';
import { suggestNativeShippingPrice, ShippingHardBlockError } from '../services/nativeShippingSuggestionService'; // S-VINTED-SHIPPING-FALLBACK-PRICE: same buyer-facing shipping number FindA.Sale itself suggests (ShippingHardBlockError is the same class re-exported from ebayRateEstimateService)
import { loadListingExtras, listingExtraFields, organizerListableScope, stockRemainingOf, isOneOffKit, withoutUnaskedOneOffKits } from '../services/itemKitListing'; // 2026-10-13: kits listable everywhere + the one stock number on every queue entry
import { actorCanPublish } from '../lib/publishGate'; // 2026-10-23: an account that cannot publish gets empty listing queues
import { pickStoredRemoteRef, extractRemoteId, resolveListingRef, listingRefFields, postingTitleOf } from '../services/marketplaceListingRef'; // 2026-10-18: best remote id + URL on every sync queue entry
import { planRevivals, SEEN_LIVE_MARKER, SeenPosting } from '../services/craigslistLivePostings';
import { AUTO_QUEUE_FLAG_SELECT, toAutoQueueSettings, parseAutoQueuePatch, isPickupOnlyBlockedForAutoQueue, toAutoQueueLimits, parseAutoQueueLimitsPatch, applyAutoQueueLimits, isMissingTableError, NO_AUTO_QUEUE_LIMITS, AutoQueueLimits } from '../services/autoQueueSettings';
import { loadExtensionHeartbeat, parseHeldParam, parseVersionParam, heartbeatStatus, heldStillUnlisted, parseIdListParam, staleFlagHoldIds, loadHeldItemState, addHeldReleases, recordExtensionPoll, parseReleaseHoldsBody } from '../services/extensionHeartbeat'; // 2026-10-26: extension heartbeat + held-back items (+ 1.0.67 release / stale-hold drop)
import { PAUSABLE_PLATFORMS, sanitizePausedPlatforms, isPlatformPaused, filterPausedPlatforms, applyPauseToRemovalEntries } from '../services/pausedMarketplaces';
import { postCapRetryEligible } from '../utils/removalRetryGate'; // 2026-10-25: past the hard stop, re-probe daily instead of never
import { removalSkipStatsByItemPlatform } from '../utils/removalSkipStats'; // 2026-10-30: skips count only since the newest POST/POSTED (a repost resets them)
import { facebookMarketplaceCondition as toFacebookCondition } from '../utils/marketplaceCondition'; // U4: one condition vocabulary (same strings as exportController mapConditionForFacebook)
import { poshmarkLabelInfo } from '../services/poshmarkLabelSurcharge'; // 2026-10-27: Poshmark label deduction (never blocks)
import { closedByOurExtension } from '../services/facebookOwnClosures';
import { matchFacebookPrices, sanitizeFacebookPrices } from '../services/facebookPriceRead';
import { DEFAULT_PUBLISH_BATCH_SIZE } from '../services/facebookPublishBatch';
import { requestPermit, paceStatus, noteRemovalsPending, renewalRows, renewalFailureState, recordRenewalFailure, recordRenewalSuccess, clearRenewalFailures, claimReplySlot, loadPacing, permitsToday, savePacingSettings, parsePacingPatch, actionCapOf, replyCapOf, validTimezone, RENEW_MAX_FAILURES, RENEW_RETRY_MS, DEFAULT_DAILY_ACTION_CAP, DEFAULT_DAILY_REPLY_CAP, DEFAULT_DAILY_PUBLISH_CAP, takePublishSlot, recordPublish, publishCapOf, publishesToday, publishBatchSizeOf } from '../services/facebookPacing';
import { redis } from '../lib/redis';
import { listingStateForAutoQueue, blocksAutoQueue, unitsLeftOnQuantityListing, isSoldOnPlatformRow, QUANTITY_LISTING_PLATFORMS, type ListingJobRow, RELIST_ALLOWED } from '../services/singleUnitRepost'; // 2026-10-27: repost after a sale on one-unit marketplaces
import { liveListingsByItemPlatform, livePlatformsByItem, liveListingAfterUnitSale, loadListingRows, unitSalesSinceNewestPost, syncedQuantityToStore, isQuantityListingPlatform } from '../services/liveListingState'; // 2026-10-27: one live-listing rule (a Poshmark Multi Item listing stays live after a unit sale)
import { loadMercariCapacity, applyMercariCap, type MercariCapacity } from '../services/mercariListingCap'; // 2026-10-27: Mercari active-listing cap

// 2026-10-27 (Patrick): what the extension shows about Poshmark's label cost for one item. Computed from the raw
// package fields (organizer data first, then the photo estimates), the same inputs as the eligibility note; it is
// informational, so it is not gated by hasTrustedPackage the way the label-buying weight fields are.
function poshmarkLabelPayload(it: { packageWeightOz?: number | null; aiPackageWeightOz?: number | null; packageLengthIn?: unknown; packageWidthIn?: unknown; packageHeightIn?: unknown; aiPackageDimsJson?: unknown }, originZip: string | null) {
  const r = poshmarkLabelInfo(it, originZip);
  return { surchargeUsd: r.surchargeUsd, fullLabelCost: r.fullLabelCost, weightLb: r.weightLb, source: r.source, lengthPlusGirthIn: r.lengthPlusGirthIn, note: r.note };
}

// Facebook Marketplace condition values: toFacebookCondition is now the shared facebookMarketplaceCondition
// helper (utils/marketplaceCondition.ts), imported above, so the extension and the XLSX export cannot drift.

// 2026-10-01 (Patrick: "drop the backlink if against each site's TOS"): the finda.sale backlink (ADR-084)
// is NO LONGER part of `description`. Vinted (Catalogue Rules / T&Cs s.6), eBay (Links Policy), Depop
// (ToS s.7.2), Gumtree AU, and by interpretation Poshmark, Mercari and Grailed prohibit external
// links / off-platform solicitation in listings. `description` is now the clean organizer text for every
// platform; `descriptionWithBacklink` carries the old text for the platforms where a plain link is not
// confirmed prohibited (Facebook Marketplace, Craigslist) -- only those content scripts read it.
function buildDescription(description: string | null | undefined, _saleId?: string | null | undefined): string {
  return (description || '').trim();
}
function buildDescriptionWithBacklink(description: string | null | undefined, saleId: string | null | undefined): string {
  const base = (description || '').trim();
  if (!saleId) return base;
  const link = `View full listing: https://finda.sale/sales/${saleId}`;
  return base ? `${base}\n\n${link}` : link;
}

// S-VINTED-PICKUP-ONLY (2026-10-05): true only when the ORGANIZER (or applyNeverShippableOverride) marked the item
// local pickup only, i.e. the raw DB field ebayShippingOverride === 'LOCAL_PICKUP_ONLY'. Deliberately NOT derived from
// the payload's `shippingOverride`, which is also forced to 'LOCAL_PICKUP_ONLY' whenever packageWeightOz is null (a
// Facebook-only convenience) -- an item that merely has no weight yet must still be offered to Vinted. The extension
// uses this flag to keep pickup-only items out of platforms with no local-pickup option (Vinted: the buyer always pays
// for shipping). Exported so the unit test can call it directly.
export function isLocalPickupOnlyItem(it: { ebayShippingOverride?: string | null }): boolean {
  return it.ebayShippingOverride === 'LOCAL_PICKUP_ONLY';
}

// S-VINTED-SHIPPING-FALLBACK-PRICE (2026-10-05, Patrick live report: Road Runner guitar/bass hardshell case): when an item has
// no organizer-set shippingPrice, the Vinted "Domestic shipping" fill used the RAW carrier rate (53.38) -- before FindA.Sale's
// platform fee -- while FindA.Sale's own shipping price for the same item is the fee-grossed-up, bucket-rounded, charm-priced
// suggestNativeShippingPrice() number (59.99; this is also what itemController writes to Item.shippingPrice as an AUTO
// suggestion). The organizer was short the fee and the two numbers disagreed. The fallback now uses that same suggested price
// for BOTH vintedDomesticShippingUsd and the $100-cap bump test.
export interface VintedShippingPricing {
  vintedPrice: number;
  vintedShippingNote: string | null;
  vintedDomesticShippingUsd: number | null;
}

// Pure: given the buyer-facing shipping price, the Vinted price + domestic-shipping fill (and, when it exceeds Vinted's cap,
// the bump + note). `label` names the number in the note ("FindA.Sale shipping price" for the fallback).
export function buildVintedShippingPricing(basePrice: number, shippingPrice: number, cap: number, label: string): VintedShippingPricing {
  const rate = Math.round(shippingPrice * 100) / 100;
  if (rate > cap) {
    const overage = Math.round((rate - cap) * 100) / 100;
    return {
      vintedPrice: Math.round((basePrice + overage) * 100) / 100,
      vintedShippingNote: `Price includes $${overage.toFixed(2)} to cover shipping over Vinted's $100 cap (${label}: $${rate.toFixed(2)}).`,
      vintedDomesticShippingUsd: rate,
    };
  }
  return { vintedPrice: basePrice, vintedShippingNote: null, vintedDomesticShippingUsd: rate };
}

// Fallback for an item with no organizer shippingPrice but a trusted package and a weight. Inputs mirror
// itemController.computeAutoShippingPatch / getSuggestedShippingPriceHandler exactly (weight, dims, packageType, sale zip +
// organizer lat/lng origin, Item.category, ebayCategoryId, price, organizer subscriptionTier) so the number matches
// Item.shippingPrice AUTO. Never throws: a hard block yields the manual-review note, any other error yields null (no bump).
export async function computeVintedFallbackShipping(
  it: {
    id: string;
    packageWeightOz: unknown;
    packageLengthIn: unknown;
    packageWidthIn: unknown;
    packageHeightIn: unknown;
    packageType?: string | null;
    category?: string | null;
    ebayCategoryId?: string | null;
  },
  ctx: {
    basePrice: number;
    zip: string | null;
    organizer: { lat?: number | null; lng?: number | null; subscriptionTier?: string | null };
    cap: number;
  },
  suggest: (input: any) => Promise<{ suggestedPrice: number }> = suggestNativeShippingPrice
): Promise<VintedShippingPricing> {
  try {
    const suggestion = await suggest({
      weightOz: Number(it.packageWeightOz),
      dims: {
        length: it.packageLengthIn != null ? Number(it.packageLengthIn) : null,
        width: it.packageWidthIn != null ? Number(it.packageWidthIn) : null,
        height: it.packageHeightIn != null ? Number(it.packageHeightIn) : null,
      },
      packageType: it.packageType ?? null,
      origin: { zip: ctx.zip, lat: ctx.organizer.lat ?? null, lng: ctx.organizer.lng ?? null },
      subscriptionTier: (ctx.organizer.subscriptionTier ?? null) as any,
      categoryId: it.ebayCategoryId ?? null,
      category: it.category ?? null,
      priceUsd: ctx.basePrice,
    });
    return buildVintedShippingPricing(ctx.basePrice, suggestion.suggestedPrice, ctx.cap, 'FindA.Sale shipping price');
  } catch (e: any) {
    if (e instanceof ShippingHardBlockError) {
      return {
        vintedPrice: ctx.basePrice,
        vintedShippingNote:
          'Shipping cost for this item could not be estimated for Vinted (it exceeds standard carrier limits) -- please review shipping and pricing manually before publishing.',
        vintedDomesticShippingUsd: null,
      };
    }
    console.warn('[Vinted pricing] suggestNativeShippingPrice failed for item', it.id, e?.message || e);
    return { vintedPrice: ctx.basePrice, vintedShippingNote: null, vintedDomesticShippingUsd: null };
  }
}

// S-EXT-VINTED-CATEGORY-MAP (2026-10-04): the exact Vinted leaf category for an item, resolved on the
// backend (services/vintedCategoryResolver.ts) so fas-vinted.js opens that leaf instead of fuzzy-searching
// the picker with generic words from `category` (root cause of a youth baseball glove landing in a generic
// "Gloves" leaf instead of Sports > Team sports > Baseball & softball > Baseball & softball gloves).
// ADDITIVE: three new payload fields, all null when no safe mapping exists (the extension then runs its
// existing search unchanged), so an older extension build that ignores them keeps working. Never throws:
// a resolver failure must not break the whole items payload.
function vintedCategoryFields(it: {
  title?: string | null;
  description?: string | null;
  brand?: string | null;
  category?: string | null;
  ebayCategoryId?: string | null;
  ebayCategoryName?: string | null;
}): { vintedCategoryId: number | null; vintedCategoryPath: string | null; vintedCategorySource: string | null } {
  try {
    const r = resolveVintedCategory({
      ebayCategoryId: it.ebayCategoryId,
      ebayCategoryName: it.ebayCategoryName,
      categoryBreadcrumb: it.category,
      title: it.title,
      description: it.description,
      brand: it.brand,
    });
    if (!r) return { vintedCategoryId: null, vintedCategoryPath: null, vintedCategorySource: null };
    return { vintedCategoryId: r.leafId, vintedCategoryPath: r.pathText, vintedCategorySource: r.source };
  } catch (e: any) {
    console.warn('[Vinted category] resolve failed for item', e?.message || e);
    return { vintedCategoryId: null, vintedCategoryPath: null, vintedCategorySource: null };
  }
}

// S-EXT-CATEGORY-MAPS (2026-10-05): the same exact-leaf mapping as vintedCategoryFields above, for
// Poshmark, Mercari, Grailed and Craigslist (services/<platform>CategoryResolver.ts). Twelve ADDITIVE
// payload fields, null when no safe mapping exists (the content script then runs its existing
// category search unchanged), so an older extension build that ignores them keeps working.
// Never throws, and each platform is isolated: one resolver failure nulls only that platform's three
// fields and never breaks the items payload or the other platforms. Needs no new Prisma fields: it
// reads the same title/description/brand/category/ebayCategoryId/ebayCategoryName that
// vintedCategoryFields reads. Exported so the unit test can call it directly.
export interface MarketplaceCategoryFields {
  poshmarkCategoryId: string | null;
  poshmarkCategoryPath: string | null;
  poshmarkCategorySource: string | null;
  mercariCategoryId: number | null;
  mercariCategoryPath: string | null;
  mercariCategorySource: string | null;
  grailedCategoryId: string | null;
  grailedCategoryPath: string | null;
  grailedCategorySource: string | null;
  craigslistCategoryId: string | null;
  craigslistCategoryPath: string | null;
  craigslistCategorySource: string | null;
}
export function marketplaceCategoryFields(it: {
  title?: string | null;
  description?: string | null;
  brand?: string | null;
  category?: string | null;
  ebayCategoryId?: string | null;
  ebayCategoryName?: string | null;
}): MarketplaceCategoryFields {
  const input = {
    ebayCategoryId: it.ebayCategoryId,
    ebayCategoryName: it.ebayCategoryName,
    categoryBreadcrumb: it.category,
    title: it.title,
    description: it.description,
    brand: it.brand,
  };
  const out: MarketplaceCategoryFields = {
    poshmarkCategoryId: null, poshmarkCategoryPath: null, poshmarkCategorySource: null,
    mercariCategoryId: null, mercariCategoryPath: null, mercariCategorySource: null,
    grailedCategoryId: null, grailedCategoryPath: null, grailedCategorySource: null,
    craigslistCategoryId: null, craigslistCategoryPath: null, craigslistCategorySource: null,
  };
  try {
    const r = resolvePoshmarkCategory(input);
    if (r) { out.poshmarkCategoryId = r.id; out.poshmarkCategoryPath = r.pathText; out.poshmarkCategorySource = r.source; }
  } catch (e: any) {
    console.warn('[Poshmark category] resolve failed for item', e?.message || e);
  }
  try {
    const r = resolveMercariCategory(input);
    if (r) { out.mercariCategoryId = r.id; out.mercariCategoryPath = r.pathText; out.mercariCategorySource = r.source; }
    else if (typeof explainMercariCategory === 'function') {
      // Only items Mercari cannot take at all (weapons, QA test rows) tell the extension NOT to run its own category
      // search. Every other miss (including "tree group not harvested yet") keeps the extension's guarded search.
      const ex = explainMercariCategory(input);
      if (ex && ex.stage === 'blank' && (ex.detail === 'weapons' || ex.detail === 'test-rows')) out.mercariCategorySource = 'BLANK';
    }
  } catch (e: any) {
    console.warn('[Mercari category] resolve failed for item', e?.message || e);
  }
  try {
    const r = resolveGrailedCategory(input);
    if (r) { out.grailedCategoryId = r.id; out.grailedCategoryPath = r.pathText; out.grailedCategorySource = r.source; }
  } catch (e: any) {
    console.warn('[Grailed category] resolve failed for item', e?.message || e);
  }
  try {
    const r = resolveCraigslistCategory(input);
    if (r) { out.craigslistCategoryId = r.id == null ? null : String(r.id); out.craigslistCategoryPath = r.pathText; out.craigslistCategorySource = r.source; }
  } catch (e: any) {
    console.warn('[Craigslist category] resolve failed for item', e?.message || e);
  }
  return out;
}

// Facebook Commerce Policy (coins/currency, and as of S-FB-WEAPON-COIN-FIX-2026-09-03, weapons/
// ammunition/explosives too) + the other 4 platforms' category eligibility now live in a single
// shared registry (marketplaceEligibilityRules.ts, S-EXT-BATCH-2026-08-19). Renamed from the old
// coin/currency-only function name 2026-09-03 -- it stopped being coin/currency-only the moment
// the weapons rule was added to the registry; every call site below updated to match.
// FACEBOOK-SPECIFIC ONLY -- must never affect eBay, native checkout, Craigslist, or Gumtree AU's
// pushability (those platforms have no rule in the registry -- checkEligibility returns
// eligible:true for any platform with no rule defined). `title` added 2026-09-03 (see
// EligibilityCheckItem.title comment, marketplaceEligibilityRules.ts) -- required for the
// exclude-keyword carve-out to see accessory words that only appear in the title, not category.
function isFacebookRestrictedItem(
  category: string | null | undefined,
  ebayCategoryId: string | null | undefined,
  title: string | null | undefined
): boolean {
  return !checkEligibility('FACEBOOK', { category, ebayCategoryId, title }).eligible;
}

// Returns the actual blocking reason (weapons vs coin/currency vs none) instead of a boolean --
// used wherever the caller needs to surface WHY an item is blocked, not just that it is.
function facebookRestrictionReason(
  category: string | null | undefined,
  ebayCategoryId: string | null | undefined,
  title: string | null | undefined
): string | null {
  return checkEligibility('FACEBOOK', { category, ebayCategoryId, title }).reason;
}

// The price on a new Facebook listing, so a later price change can be told apart from "never recorded".
async function recordFacebookListedPrice(itemId: string): Promise<void> {
  try {
    const item = await prisma.item.findUnique({ where: { id: itemId }, select: { price: true } });
    if (item?.price != null) await prisma.item.update({ where: { id: itemId }, data: { marketplaceListedPrice: Math.round(item.price) } });
  } catch { /* getPendingUpdates records it on a later check */ }
}

// POST /api/extension/items/:id/publish-claim — one browser at a time may press Publish for an item (24 hours, released
// when the listing is reported removed).
const FB_PUBLISH_CLAIM_SECONDS = 24 * 60 * 60;
export const claimFacebookPublish = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  const browserId = typeof req.body?.browserId === 'string' ? req.body.browserId.slice(0, 64) : '';
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!browserId) { res.status(400).json({ message: 'browserId required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true, timezone: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  // The daily number and the batches for new listings are enforced here, across all browsers.
  const slot = await takePublishSlot(organizer.id, organizer.timezone, itemId);
  if (!slot.ok) { res.json({ claimed: false, reason: slot.reason, waitUntil: slot.waitUntil?.toISOString() }); return; }
  const owner = `fbpublish:owner:${itemId}`;
  // Held for a day: a "listed" report that is slow to arrive must not let a second browser publish the same item again.
  if ((await redis.incrBy(`fbpublish:claim:${itemId}`, 1, FB_PUBLISH_CLAIM_SECONDS)) === 1) await redis.setex(owner, FB_PUBLISH_CLAIM_SECONDS, browserId);
  const claimed = (await redis.get(owner)) === browserId;
  if (claimed) await recordPublish(organizer.id, itemId, browserId);
  res.json({ claimed, breakUntil: claimed ? slot.breakUntil?.toISOString() : undefined });
};

// POST /api/extension/items/:id/listing-rejected — the extension saw Facebook's rejected/removed label on this listing.
export const markFacebookListingRejected = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }
  const latest = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform: 'FACEBOOK' }, orderBy: { createdAt: 'desc' }, select: { action: true, status: true, lastErrorMessage: true },
  });
  // A rejection seen right after Publish arrives before anything is recorded as listed; it is recorded too, so the item is
  // not offered again.
  if (!latest || (latest.action === 'POST' && latest.status === 'POSTED') || latest.lastErrorMessage === 'sold_on_facebook' || latest.lastErrorMessage === RELIST_ALLOWED) {
    await prisma.marketplaceListingJob.create({ data: { itemId, action: 'REMOVE', status: 'REMOVED', platform: 'FACEBOOK', lastErrorMessage: 'rejected_by_facebook' } });
  }
  res.json({ ok: true });
};

// GET /api/extension/items — the organizer's listable items + Marketplace status.
export const getExtensionItems = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({
    where: { userId },
    // 2026-08-06: include the account email so Craigslist's own required "email" reply-option
    // field can be pre-filled from data we already have -- same principle as the saleCity/saleZip
    // fix above, no reason to leave a field blank that the organizer already gave us at signup.
    include: { user: { select: { email: true } } },
  });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  // Apply the finda.sale watermark to photos unless this organizer is allowed to remove it
  // (TEAMS + toggle on). Mirrors export/social/eBay channels so Facebook is not the one
  // channel leaking un-watermarked images. Adds the FindA.Sale text watermark + a QR code that
  // links back to the finda.sale listing. getWatermarkedUrlWithQR passes non-Cloudinary URLs through.
  const applyWatermark = !canRemoveWatermark(organizer);

  const sales = await prisma.sale.findMany({
    // 2026-07-26 (S1169): exclude soft-deleted sales -- deleteSale only sets Sale.deletedAt
    // and deliberately leaves Item rows untouched, so without this filter items belonging to
    // a deleted sale kept surfacing here forever (organizer report: "deleted test sale" items
    // still showing after refresh).
    where: { organizerId: organizer.id, deletedAt: null },
    // city/zip added 2026-08-06: fas-craigslist.js already had the field-fill logic for
    // geographicArea/postal (item.saleCity/item.saleZip) but this endpoint never actually
    // supplied them, so Craigslist's own required ZIP field was always left blank -- live-QA'd
    // by Patrick, confirmed via screenshot (title/price/description filled correctly, ZIP
    // rejected as missing). Never invents a value if a sale is missing city/zip (isOnlineOnly
    // sales, for instance) -- fas-craigslist.js already only fills when the value is present.
    // address added 2026-08-06: geoverify-step fix -- Craigslist's "add map" screen
    // (?s=geoverify, a step BEFORE the title/price/description form, live-confirmed via a
    // real guest-posting walkthrough) asks for a street address that our script never filled
    // because the step wasn't even detected. Sale.address already exists and is exactly the
    // right data -- same never-invent-a-value rule as city/zip below.
    // GAP FIX 2026-09-26 (S-EXT-MERCARI-MARKDOWN-FLOOR-SYNC, today's Mercari deep-dive research):
    // markdownEnabled/markdownFloor added -- Sale-level Auto-Markdown config (Feature #91,
    // markdownCron.ts) existed on this row all along but was never selected here, so the
    // extension had no way to know an item's sale even has Auto-Markdown on, let alone its floor.
    // Same straight-passthrough, never-invent pattern as city/zip/address above -- no schema
    // change, both fields already exist on Sale.
    select: { id: true, title: true, city: true, zip: true, address: true, markdownEnabled: true, markdownFloor: true },
  });
  const saleTitleById = new Map(sales.map((s) => [s.id, s.title]));
  const saleLocationById = new Map(sales.map((s) => [s.id, {
    city: s.city, zip: s.zip, address: s.address,
    markdownEnabled: s.markdownEnabled, markdownFloor: s.markdownFloor,
  }]));

  // 2026-10-23 defense in depth (lib/publishGate.ts): the organizer is the signed-in account (looked up by userId), so
  // when that account cannot publish (unverified email, not admin) nothing of theirs is listed on any marketplace.
  const ownerCanPublish = await actorCanPublish(req.user);
  const items = await prisma.item.findMany({
    // ADR-084 amendment 2026-07-15: exclude DONT_LIST items -- mirrors PostSaleEbayPanel's
    // auto-unselect on the eBay side, applied here at the query level instead of frontend-only.
    // 2026-07-16 fix: Prisma `NOT: { field: value }` compiles to `field <> value`, which SQL
    // evaluates as NULL (row dropped) for the ~99% of items whose ebayShippingOverride IS NULL.
    // That silently hid all but the rare non-null rows (extension showed only 1 of 126 items).
    // The OR keeps NULL-override items while still excluding explicit DONT_LIST.
    where: {
      // 2026-07-26 (S1169): sale.deletedAt filter -- see matching comment on the sales query above.
      AND: [{ OR: organizerListableScope(organizer.id) }, ...(ownerCanPublish ? [] : [{ id: { in: [] as string[] } }])], // sale items + the organizer's saleless kits
      status: 'AVAILABLE',
      draftStatus: 'PUBLISHED', // 2026-10-11: a Draft / Pending Review item is never listed, price-synced or renewed on a marketplace
      OR: [
        { ebayShippingOverride: null },
        { ebayShippingOverride: { not: 'DONT_LIST' } },
        { listingType: 'KIT' }, // one-off kits (DONT_LIST) stay in the read; withoutUnaskedOneOffKits below decides who sees them
      ],
    },
    take: 2000,
    select: {
      id: true, saleId: true, title: true, description: true, price: true,
      category: true, condition: true, conditionGrade: true, photoUrls: true, qrEmbedEnabled: true, qrAssetReady: true, createdAt: true,
      // S-EXT-BATCH-12 (2026-08-20): ebayCategoryName -- see the `category` field build below for why.
      ebayCategoryName: true,
      tags: true, // 2026-10-17: Poshmark electronics factory-reset review hint reads tags
      // 2026-08-18 (S-CROSSLISTER-ESTATE-VERTICAL-RESEARCH batch 5): brand/size/color/material --
      // fas-poshmark.js/fas-mercari.js/fas-vinted.js/fas-grailed.js already reference
      // item.brand/item.size/item.color/item.material(s), but NONE of the four were ever in
      // this select, so those autofill lines were silent no-ops even for brand (which the
      // organizer-facing edit-item page has captured all along via a separate, unrelated select).
      brand: true, size: true, color: true, material: true,
      // BUG FIX 2026-09-03 (ADR-090 follow-up, Patrick-reported the Vinted ISBN fill "didn't
      // work" after reloading the extension): same silent-no-op class as the brand/size/color/
      // material bug fixed 2026-08-18 above -- fas-vinted.js's ISBN tryFill call always saw
      // item.isbn === undefined because isbn was never in this select either, regardless of
      // what's actually stored on the item.
      isbn: true,
      packageWeightOz: true, aiPackageWeightOz: true, ebayShippingOverride: true, shippingAvailable: true,
      // FIX 2026-09-28 (S-VINTED-SHIPPING-PRICE-SOURCE): needed so the Vinted pricing block
      // below can use the organizer's own confirmed/set shipping price instead of a second,
      // independent computeCheapestForOrigin estimate -- see that block's comment for why.
      shippingPrice: true, shippingPriceConfirmedByOrganizer: true,
      // 2026-08-27: organizer's per-item crosslister free-shipping toggle -- see the `shaped`
      // payload build below (crosslisterFreeShipping field) for why this exists.
      crosslisterFreeShipping: true,
      // BUG FIX 2026-08-23 (S-EXT-MERCARI-BATCH-4, Patrick-directed): bestOfferAutoAcceptAmt
      // added -- Patrick's explicit direction is that the eBay auto-accept threshold should be
      // the DEFAULT Smart Pricing floor source (ahead of the old 25%-of-price fallback), but it
      // was never selected here so it could never reach the extension at all.
      allowBestOffer: true, bestOfferMinimumAmt: true, bestOfferAutoAcceptAmt: true,
      // ADR fb-package-weight-estimator (2026-07-22): needed to call
      // computeEffectivePackageWeight below, the same package-weight resolver eBay's
      // publish flow uses (package-estimation isolation ADR, 2026-08-05: the resolver
      // is now split into a persisting never-shippable-override helper and a pure,
      // non-persisting weight/dims compute function).
      ebayCategoryId: true, packageConfirmedByOrganizer: true,
      packageLengthIn: true, packageWidthIn: true, packageHeightIn: true, packageType: true,
      aiPackageDimsJson: true, aiPackageConfidence: true, packageEstimateSource: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  // Resolve missing package weights the same way eBay's publish flow does (ADR
  // fb-package-weight-estimator, 2026-07-22). Previously this endpoint read only the raw
  // packageWeightOz/aiPackageWeightOz columns -- any item whose upload-time AI photo pass
  // wasn't confident (aiPackageConfidence < 0.5) got NO weight at all and was force-switched
  // to LOCAL_PICKUP_ONLY on Facebook, even when a PackageProfile category/keyword default
  // existed (e.g. the seeded 'lamp' keyword profile). Package-estimation isolation ADR
  // (2026-08-05): computeEffectivePackageWeight is now a PURE function -- it is called
  // fresh on every request and its result is used ONLY to build this response's in-memory
  // payload below, never persisted to the Item (packageWeightOz/dims on the Item row are
  // now organizer-confirmed-only). Cheap to recompute -- small PackageProfile table lookups
  // + already-stored AI columns, no external API calls. No-ops (single early return, no
  // extra queries) for any item that already has a confirmed/measured weight or is pickup-only.

  // Shared trust gate for package weight/dims provenance (2026-09-14) -- used by BOTH the
  // FB-specific weight-resolution loop immediately below and the `shaped` response object
  // further down (aiPackageWeightOz/packageWeightOz/packageLengthIn/WidthIn/HeightIn gating).
  // Previously each had its OWN local copy (this loop's UNTRUSTED_SOURCES, `shaped`'s
  // UNTRUSTED_PACKAGE_SOURCES) and both shared the identical bug:
  // `!UNTRUSTED_SOURCES.includes(it.packageEstimateSource || '')` coerces a NULL
  // packageEstimateSource (unknown provenance -- exactly what the frontend save-flow bug
  // fixed the same day, S-PKG-WEIGHT-LEAK-2026-09-14, was writing) to '', which is not in
  // ['SEED','AI'], so it registered as "trusted" -- backwards for data whose provenance is
  // simply unrecorded. Fixed: only a KNOWN, non-untrusted source (or organizer confirmation)
  // counts as trusted now. One shared definition so the two checks can't drift apart again.
  const UNTRUSTED_PACKAGE_SOURCES = ['SEED', 'AI'];
  const hasTrustedPackage = (it: { packageEstimateSource: string | null; packageConfirmedByOrganizer: boolean | null }) =>
    it.packageConfirmedByOrganizer === true ||
    (it.packageEstimateSource != null && !UNTRUSTED_PACKAGE_SOURCES.includes(it.packageEstimateSource));

  for (const it of items) {
    if (it.ebayShippingOverride === 'LOCAL_PICKUP_ONLY') continue;
    // 2026-07-22 follow-up: don't treat a persisted 'SEED' (generic fallback) or 'AI'
    // (unmeasured single-photo vision guess) weight as already-resolved -- items with
    // either source need to keep re-running through resolvePublishPackageWeight so they
    // self-heal on next fetch, instead of being silently skipped forever because *a*
    // weight is already set. Patrick's call (2026-07-23): FB should not ship on a raw AI
    // guess any more than it should ship on the generic fallback -- neither is a real
    // measurement. Only a PackageProfile CATEGORY/KEYWORD match or an organizer-confirmed
    // value counts as "already resolved" now.
    if (
      it.packageWeightOz != null &&
      Number(it.packageWeightOz) > 0 &&
      hasTrustedPackage(it)
    ) continue;
    try {
      // Package-estimation isolation ADR (2026-08-05): the old combined
      // resolvePublishPackageWeight() persisted its resolved estimate straight into
      // the Item's organizer-facing fields as a side effect. It is now split into
      // applyNeverShippableOverride() (still persists -- a structural classification,
      // not a weight guess) and computeEffectivePackageWeight() (pure -- recomputes the
      // cascade on every call, writes nothing). Facebook has no organizer-confirmation
      // gate the way eBay's publish path does, so this endpoint genuinely needs a
      // resolved number; computeEffectivePackageWeight's return value is used ONLY to
      // build this response's in-memory payload below, never persisted back to the Item.
      //
      // computeEffectivePackageWeight unconditionally short-circuits and returns null
      // whenever packageWeightOz is already set -- it has no idea *why* a weight is
      // set, only that one is. That's correct for a real organizer-confirmed or
      // category-matched value, but wrong for a persisted 'SEED' or 'AI' value we've
      // explicitly decided not to trust on FB: we need the shared resolver to actually
      // recompute, not treat the untrusted guess as already-resolved. Pass null here
      // (FB-side only, not touching the shared function's own semantics used by eBay)
      // so it falls through to a fresh estimate.
      const isUntrustedSource = !hasTrustedPackage(it);

      const overrideResult = await applyNeverShippableOverride({
        id: it.id,
        title: it.title,
        description: it.description,
        category: it.category,
        ebayShippingOverride: it.ebayShippingOverride,
        packageConfirmedByOrganizer: it.packageConfirmedByOrganizer,
      });

      const resolved = overrideResult?.pickupOnlyForced
        ? null
        : await computeEffectivePackageWeight({
            id: it.id,
            title: it.title,
            description: it.description,
            category: it.category,
            ebayCategoryId: it.ebayCategoryId,
            ebayShippingOverride: it.ebayShippingOverride,
            packageConfirmedByOrganizer: it.packageConfirmedByOrganizer,
            packageWeightOz: isUntrustedSource ? null : it.packageWeightOz,
            packageLengthIn: it.packageLengthIn != null ? Number(it.packageLengthIn) : null,
            packageWidthIn: it.packageWidthIn != null ? Number(it.packageWidthIn) : null,
            packageHeightIn: it.packageHeightIn != null ? Number(it.packageHeightIn) : null,
            packageType: it.packageType,
            aiPackageWeightOz: it.aiPackageWeightOz,
            aiPackageDimsJson: it.aiPackageDimsJson,
            aiPackageConfidence: it.aiPackageConfidence != null ? Number(it.aiPackageConfidence) : null,
          });

      if (overrideResult?.pickupOnlyForced) {
        // Never-shippable keyword match (e.g. tankless water heater, RO system) --
        // applyNeverShippableOverride already persisted ebayShippingOverride to the DB;
        // mirror it in-memory so the shippingOverride computed below reflects pickup-only
        // on THIS response instead of a stale null override from the initial query.
        (it as { ebayShippingOverride: string | null }).ebayShippingOverride = 'LOCAL_PICKUP_ONLY';
      } else if (resolved && !UNTRUSTED_PACKAGE_SOURCES.includes(resolved.source)) {
        // 'SEED' (generic 24oz/0.25-confidence last-resort guess) and 'AI' (unmeasured
        // single-photo vision guess) are NOT curated PackageProfile rows (those come back
        // as 'CATEGORY'/'KEYWORD') and are not organizer-confirmed either. Per the ADR and
        // Patrick's 2026-07-23 follow-up decision, FB should never ship a weight built on
        // either -- pickup-only is the safer default. resolvePublishPackageWeight already
        // persisted it to the Item as a side effect (shared with eBay's publish path), so
        // explicitly revert that persistence for this item rather than silently using a
        // value we've decided not to trust.
        (it as { packageWeightOz: number | null }).packageWeightOz = resolved.weightOz;
      } else if (resolved && UNTRUSTED_PACKAGE_SOURCES.includes(resolved.source)) {
        try {
          await prisma.item.update({
            where: { id: it.id },
            data: { packageWeightOz: null, packageEstimateSource: null },
          });
          // Also reflect the revert in-memory -- this same request's response payload
          // (built from `it` further down) must NOT keep showing the stale weight just
          // because the DB write happened after `it` was already loaded from the initial
          // query. Without this, this endpoint would silently serve the untrusted 24oz
          // value for one more request even though the DB was already corrected.
          (it as { packageWeightOz: number | null }).packageWeightOz = null;
        } catch (revertErr: any) {
          console.warn('[FB AutoWeight] failed to revert untrusted-source weight for item', it.id, revertErr?.message || revertErr);
        }
      }
    } catch (e: any) {
      console.warn('[FB AutoWeight] applyNeverShippableOverride/computeEffectivePackageWeight failed for item', it.id, e?.message || e);
    }
  }

  const itemIds = items.map((i) => i.id);
  const jobs = itemIds.length
    ? await prisma.marketplaceListingJob.findMany({
        where: { itemId: { in: itemIds } },
        select: { itemId: true, action: true, status: true, platform: true, createdAt: true, lastErrorMessage: true, syncedQuantity: true, remoteListingId: true },
      })
    : [];
  const postedByItem = new Set<string>();
  const removedByItem = new Set<string>();
  // Duplicate-listing suppression fix (2026-08-08): the two any-platform sets above conflate
  // every channel into one flag, so an item posted on Facebook only was showing as
  // "already listed" (hidden) when browsing the Craigslist channel too, and vice versa --
  // neither over- nor under-hiding is correct; the organizer needs to know per-CHANNEL whether
  // they already posted there. Kept the any-platform sets for backward compatibility
  // (marketplaceListed field below, no longer read by popup.js but left intact in case anything
  // else does) and added per-platform sets for the new marketplaceListedFacebook /
  // marketplaceListedCraigslist fields popup.js now actually filters/badges on.
  const postedByItemPlatform = new Set<string>(); // key: `${itemId}:${platform}`
  const removedByItemPlatform = new Set<string>();
  // BUG FIX (2026-08-15, "Silent Service" NES cartridge cmrqprbs80063l0susxwmzv5b -- Patrick
  // live FB crosslisting report): the loop below used to add to postedBy*/removedBy* for
  // EVERY POST/POSTED or REMOVE/REMOVED row seen, with no time-ordering. Real job history:
  // POST/POSTED (7/19) -> REMOVE/REMOVED (7/20) -> POST/POSTED again (7/23, 7/24, 8/14 with
  // renewDueAt set, proving the repost genuinely succeeded). Because a REMOVE/REMOVED row
  // existed ANYWHERE in history, the item was permanently flagged removed/available-to-push
  // even after later successful reposts. Status must reflect only the MOST RECENT job row per
  // item+platform. Find the latest row per key by createdAt first, then derive posted/removed
  // from that single latest row alone.
  const latestByItemPlatform = new Map<string, { itemId: string; action: string; status: string; createdAt: Date; remoteListingId: string | null }>();
  for (const j of jobs) {
    // 2026-09-22 (S-EXT-REMOVAL-SKIP-ENDS-LISTING): a REMOVE/SKIPPED row is a failed removal
    // ATTEMPT, not the end of the listing -- letting it win "newest row" made a still-live
    // listing read as not-listed here, so the popup offered it for posting again (duplicate
    // listing). Same exclusion as getPendingRemovals/getSyncHealth -- change all together.
    if (j.action === 'REMOVE' && j.status === 'SKIPPED') continue;
    const key = `${j.itemId}:${j.platform}`;
    const existing = latestByItemPlatform.get(key);
    if (!existing || j.createdAt > existing.createdAt) {
      latestByItemPlatform.set(key, { itemId: j.itemId, action: j.action, status: j.status, createdAt: j.createdAt, remoteListingId: (j as any).remoteListingId ?? null });
    }
  }
  // 2026-10-27 (services/singleUnitRepost.ts): a Poshmark Multi Item listing that sold some units still shows the rest on
  // Poshmark. Its latest row is the unit sale's sold_on_poshmark REMOVE row, but it is still listed (the content script's
  // duplicate guard reads marketplaceListedPoshmark, and the auto queue must not post a second copy).
  const quantityRowsByKey = new Map<string, ListingJobRow[]>();
  for (const j of jobs) {
    if (!QUANTITY_LISTING_PLATFORMS.includes(String(j.platform))) continue;
    const key = `${j.itemId}:${j.platform}`;
    const row: ListingJobRow = { action: j.action, status: j.status, createdAt: j.createdAt, lastErrorMessage: (j as any).lastErrorMessage ?? null, syncedQuantity: (j as any).syncedQuantity ?? null };
    const list = quantityRowsByKey.get(key);
    if (list) list.push(row); else quantityRowsByKey.set(key, [row]);
  }
  const multiUnitListingLive = (key: string, latest: { action: string; status: string; createdAt: Date }): boolean => {
    const platform = key.slice(key.lastIndexOf(':') + 1);
    const rows = quantityRowsByKey.get(key);
    if (!rows) return false;
    const latestRow = rows.find((r) => r.action === latest.action && r.status === latest.status && new Date(r.createdAt).getTime() === latest.createdAt.getTime());
    return isSoldOnPlatformRow(latestRow, platform) && unitsLeftOnQuantityListing(rows, platform) > 0;
  };
  for (const [key, latest] of latestByItemPlatform) {
    if ((latest.action === 'POST' && latest.status === 'POSTED') || multiUnitListingLive(key, latest)) {
      postedByItem.add(latest.itemId);
      postedByItemPlatform.add(key);
    } else if (latest.action === 'REMOVE' && latest.status === 'REMOVED') {
      removedByItem.add(latest.itemId);
      removedByItemPlatform.add(key);
    }
  }
  // Only a mark in the popup: the item list never fails over it.
  const vintedOverlaps = await vintedKitOverlaps(itemIds, new Set(itemIds.filter((id) => postedByItemPlatform.has(`${id}:VINTED`))))
    .catch((err: any) => { console.warn('[extension items] kit overlap check failed:', err?.message || err); return new Map<string, string>(); });

  // BUG FIX 2026-09-14 (Patrick-directed, Q12E Chromatic Guitar Tuner Mercari $30-shipping
  // incident, live-verified this session): an unconfirmed AI/SEED-sourced package weight or
  // dimension estimate must never reach ANY content-script marketplace as if it were real data.
  // Previously only packageWeightOz got this treatment (the FB-specific resolve loop above) --
  // packageLengthIn/WidthIn/HeightIn and the raw aiPackageWeightOz column were selected and
  // returned to every platform (Mercari, Vinted, Poshmark, Craigslist, Grailed, Gumtree AU)
  // completely ungated regardless of packageConfirmedByOrganizer or packageEstimateSource. Live
  // case: this item's AI vision pass estimated a guitar-case-sized package (40x14x5in, 12lb) for
  // a small tuner accessory, which fas-mercari.js filled straight into Mercari's real shipping
  // wizard producing an actual $30 buyer-facing delivery fee (vs. the correct ~$5.66-15.99
  // range once corrected). Mirrors the UNTRUSTED_SOURCES list used above for weight; a curated
  // PackageProfile CATEGORY/KEYWORD default (Patrick's "media mail"-style strict-known case) or
  // an organizer-confirmed value is still trusted and passes through unchanged.
  // (hasTrustedPackage/UNTRUSTED_PACKAGE_SOURCES are now defined once, shared with the
  // FB weight-resolution loop above -- see that shared block's own comment, 2026-09-14.)

  // ADR eBay-freight-and-Vinted-shipping-cap-pricing (2026-09-17): Vinted hard-caps shipping at
  // $100 (Patrick, confirmed live from his own real listing) with no working freight/custom-
  // shipping alternative today (Vinted's own help docs are self-contradictory on whether "Custom
  // shipping" still exists for new listings, and separately document a live bug where selecting
  // it disables the Buy Now button -- treated as unavailable, not built around). When an item's
  // real shipping cost exceeds that cap, bump the Vinted-specific price by the difference so the
  // organizer isn't shorted, instead of a silent shortfall -- and always surface this visibly via
  // vintedShippingNote (fas-vinted.js pushes it onto the same on-screen warnings list Category
  // misses already use), never silently. Reuses the SAME cheapest-carrier rate engine eBay flat-
  // rate/native-checkout pricing already uses (computeCheapestForOrigin) -- no second cost-
  // estimation system, see nativeShippingSuggestionService.ts for the identical reuse pattern.
  //
  // Gated on hasTrustedPackage(it) for the SAME reason packageWeightOz/dims are gated in `shaped`
  // below (2026-09-14 fix, the Q12E tuner incident): an unconfirmed AI/SEED package guess must
  // never drive a real dollar decision on any content-script marketplace. When the package isn't
  // trusted or a weight isn't set, this does NOT guess a bump -- it surfaces a warning asking the
  // organizer to confirm package weight/dimensions first, same posture as every other
  // UNVERIFIED-guess field in this payload.
  // FIX 2026-09-27 (S-VINTED-CUSTOM-SHIPPING-PRICE): live-caught via Patrick's shared tab (TCL
  // cooler) that Vinted's real "Sell an item" form DOES have a "Set the shipping price" / "Domestic
  // shipping" required custom-price input for items whose parcel measurements exceed its standard
  // flat-rate size tiers -- contradicting the 2026-09-17 ADR comment above, which treated "Custom
  // shipping" as unavailable based on Vinted's help docs being self-contradictory. That assumption
  // was never re-verified against the live form; it was wrong, same failure class as the weight-
  // ceiling and musical-instruments corrections shipped earlier the same session (see project doc).
  // vintedDomesticShippingUsd carries the SAME FindA.Sale shipping price (organizer's own, else the
  // suggestNativeShippingPrice fallback -- 2026-10-05, no longer the raw carrier rate) this block uses for
  // the $100-cap bump logic, so fas-vinted.js can fill Vinted's real "Domestic shipping" field with
  // an actual computed number instead of leaving it blank -- never a guess: null whenever
  // the rate wasn't confirmed (untrusted package, hard-block, or compute error), same posture as
  // vintedShippingNote below.
  const VINTED_SHIPPING_CAP = 100;
  const vintedPricingByItemId = new Map<string, { vintedPrice: number; vintedShippingNote: string | null; vintedDomesticShippingUsd: number | null }>();
  for (const it of items) {
    if (it.price == null) continue;
    const basePrice = Number(it.price.toFixed(2));
    // FIX 2026-09-28 (S-VINTED-SHIPPING-PRICE-SOURCE, Patrick-directed): the item's own
    // `shippingPrice` is FindA.Sale's real, organizer-set shipping cost -- Patrick confirmed
    // it's intentionally cushioned above the raw carrier rate to cover rate fluctuation and
    // marketplace final-value fees charged on shipping revenue (same reasoning applies to the
    // $100-cap check below, not just the Domestic-shipping fill -- Patrick's explicit
    // correction: "the price bump uses our shipping costs too"). Same
    // feedback_organizer_intent_wins principle as every other organizer-set field in this
    // file: it wins over a fresh AI/system-computed alternative. When shippingPrice is set,
    // use it directly for both the $100-cap decision and vintedDomesticShippingUsd, skipping
    // computeCheapestForOrigin entirely -- no more second, unreconciled shipping number for
    // the same item. Falls through to the suggestNativeShippingPrice fallback below only for
    // items with no shippingPrice set at all.
    if (it.shippingPrice != null && Number(it.shippingPrice) > 0) {
      const ownRate = Math.round(Number(it.shippingPrice) * 100) / 100;
      if (ownRate > VINTED_SHIPPING_CAP) {
        const overage = Math.round((ownRate - VINTED_SHIPPING_CAP) * 100) / 100;
        vintedPricingByItemId.set(it.id, {
          vintedPrice: Math.round((basePrice + overage) * 100) / 100,
          vintedShippingNote: `Price includes $${overage.toFixed(2)} to cover shipping over Vinted's $100 cap (your confirmed shipping cost: $${ownRate.toFixed(2)}).`,
          vintedDomesticShippingUsd: ownRate,
        });
      } else {
        vintedPricingByItemId.set(it.id, { vintedPrice: basePrice, vintedShippingNote: null, vintedDomesticShippingUsd: ownRate });
      }
      continue;
    }
    if (!hasTrustedPackage(it) || it.packageWeightOz == null || Number(it.packageWeightOz) <= 0) {
      vintedPricingByItemId.set(it.id, {
        vintedPrice: basePrice,
        vintedShippingNote:
          "This item's shipping cost hasn't been confirmed, so FindA.Sale could not check it against Vinted's $100 shipping cap -- confirm the item's package weight/dimensions, then re-check before publishing to Vinted.",
        vintedDomesticShippingUsd: null,
      });
      continue;
    }
    // FIX 2026-10-05 (S-VINTED-SHIPPING-FALLBACK-PRICE): no organizer shippingPrice -> use the SAME buyer-facing number
    // FindA.Sale itself suggests (suggestNativeShippingPrice: platform fee grossed up, bucket-rounded, charm-priced) for both
    // vintedDomesticShippingUsd and the $100-cap test. This used to be the RAW cheapest.rate (53.38 for the Road Runner
    // case vs FindA.Sale's own 59.99), which short-changed the organizer by the platform fee and disagreed with the price
    // FindA.Sale shows for the same item. See computeVintedFallbackShipping.
    const zip = saleLocationById.get(it.saleId || '')?.zip || null;
    vintedPricingByItemId.set(it.id, await computeVintedFallbackShipping(it, { basePrice, zip, organizer, cap: VINTED_SHIPPING_CAP }));
  }

  // 2026-10-13 (kits listable everywhere): the one stock number on every entry, and for a kit the component list plus a description with
  // the "Includes:" list appended. Built here at response time from the current rows; the stored description is never changed.
  const listingExtras = await loadListingExtras(items.map((i) => i.id));
  const descriptionOf = (it: { id: string; description: string | null }) => {
    const x = listingExtras.get(it.id);
    return x?.isKit && x.description !== undefined ? x.description : it.description;
  };

  const shaped = items.map((it) => ({
    id: it.id,
    saleId: it.saleId,
    saleTitle: saleTitleById.get(it.saleId || '') || 'Sale',
    title: it.title,
    price: it.price != null ? Number(it.price.toFixed(2)) : null,
    vintedPrice: vintedPricingByItemId.get(it.id)?.vintedPrice ?? (it.price != null ? Number(it.price.toFixed(2)) : null),
    vintedShippingNote: vintedPricingByItemId.get(it.id)?.vintedShippingNote ?? null,
    vintedDomesticShippingUsd: vintedPricingByItemId.get(it.id)?.vintedDomesticShippingUsd ?? null,
    condition: toFacebookCondition(it.condition),
    // Canonical condition and grade as stored, for the extension's fas-condition.js (read-only additions).
    conditionRaw: it.condition ?? null,
    conditionGrade: it.conditionGrade ?? null,
    description: buildDescription(descriptionOf(it), it.saleId),
    descriptionWithBacklink: buildDescriptionWithBacklink(descriptionOf(it), it.saleId),
    // S-EXT-BATCH-12 (2026-08-20, Patrick + live-Chrome-confirmed root cause): `category` on Item
    // is documented as "eBay L1 category name" (schema.prisma) but in practice holds whatever the
    // AI-tagging pipeline wrote, which for this item was a full colon-delimited eBay-taxonomy
    // breadcrumb ("Clothing, Shoes & Accessories:men:men's Clothing:activewear:tracksuits & Sets") --
    // none of Poshmark/Mercari/Vinted/Grailed's own category pickers are colon-delimited-breadcrumb
    // trees, so every content script's segment-matching logic was fighting a format mismatch on top
    // of each platform's own real UI quirks. `ebayCategoryName` (separate field, set when an organizer
    // confirms a category via EbayCategoryPicker.tsx, e.g. "Tracksuits & Sets") is a single clean leaf
    // name -- much closer to what a real marketplace category list actually contains. Prefer it when
    // present; fall back to the legacy `category` value for items with no confirmed eBay category yet
    // (better than sending nothing). `category` itself is left untouched everywhere else in this file
    // (eligibility/facebookRestricted checks below still read it directly) -- this only changes what's
    // sent to the crosslister extension as the `category` field in ITS payload.
    category: it.ebayCategoryName || it.category || null,
    tags: Array.isArray((it as any).tags) ? (it as any).tags : [],
    // Full original breadcrumb, kept as a SEPARATE field so content scripts that benefit from
    // department/gender-level signal (e.g. Grailed's Menswear/Womenswear picker) can still use it --
    // never a straight replacement, since ebayCategoryName alone drops that signal entirely.
    categoryBreadcrumb: it.category || null,
    // S-EXT-VINTED-CATEGORY-MAP: exact Vinted leaf (id + full path + which layer decided) -- see vintedCategoryFields.
    ...vintedCategoryFields(it),
    // S-EXT-CATEGORY-MAPS: Poshmark/Mercari/Grailed/Craigslist exact leaves -- see marketplaceCategoryFields.
    ...marketplaceCategoryFields(it),
    // Facebook Commerce Policy gate (coins/currency AND weapons/ammunition/explosives as of
    // S-FB-WEAPON-COIN-FIX-2026-09-03) -- see isFacebookRestrictedItem above. FB-specific only;
    // does not affect eBay/craigslist/gumtree/native-checkout fields elsewhere in this same
    // payload. Surfaced so popup.js can disable/badge the item on the Facebook channel
    // specifically while leaving it selectable for every other channel. Reason now comes directly
    // from the registry's own per-rule reason string instead of a hardcoded coin/currency-only
    // message, so a blocked weapon shows the correct weapons reason, not a misleading coins one.
    facebookRestricted: isFacebookRestrictedItem(it.ebayCategoryName || it.category, it.ebayCategoryId, it.title),
    facebookRestrictedReason: facebookRestrictionReason(it.ebayCategoryName || it.category, it.ebayCategoryId, it.title),
    // Per-marketplace category eligibility (S-EXT-BATCH-2026-08-19, marketplaceEligibilityRules.ts)
    // -- Grailed/Poshmark/Mercari/Vinted only; Craigslist/Gumtree AU/Facebook have no entry here
    // (Facebook keeps its own dedicated facebookRestricted/-Reason fields above for backward
    // compatibility with existing popup.js code). popup.js hides an ineligible item on that
    // platform's tab BY DEFAULT, with a "Show all items" override toggle -- this is UI guidance,
    // same defense-in-depth posture as facebookRestricted: markItemListed below is the real,
    // authoritative reject.
    // BUG FIX 2026-08-24 (Patrick-reported live: a real tracksuit -- brand Adidas, ebayCategoryName
    // "Tracksuits & Sets" -- was flagged "may not fit this marketplace" for Grailed). Root-caused via
    // direct DB query (packages/database/.env, Railway prod): this item's raw `category` column is a
    // stale generic value ("Everything Else"), while `ebayCategoryName` (the organizer-confirmed,
    // specific leaf name) is the correct "Tracksuits & Sets" -- and the `category` field built above
    // (see its own S-EXT-BATCH-12 comment) ALREADY prefers `ebayCategoryName` for what the extension
    // actually displays/fills, but this eligibility block was reading the raw `it.category` directly,
    // a genuine field-consistency bug, not a keyword-list gap (that part was already fixed separately
    // this session). Confirmed NOT a one-off: a live COUNT query found 203 items in production where
    // `ebayCategoryName` differs from `category`, so this affected real eligibility decisions at
    // scale, not just this one item. Fixed by using the exact same `ebayCategoryName || category`
    // fallback the extension-facing `category` field above already uses, so the eligibility check
    // reasons about the SAME resolved category value the organizer will actually see filled in.
    // `title: it.title` added S-FB-WEAPON-COIN-FIX-2026-09-03 -- same category+title combined
    // haystack fix as the FACEBOOK checks above, applied here too since these platforms share
    // the exact same excludeKeywords carve-out mechanism (e.g. Mercari's kitchen/cutlery carve-out
    // has the identical category-vs-title gap the coin-accessory bug had).
    // CRAIGSLIST/GUMTREE_AU added S-CROSS-MARKETPLACE-AUDIT-2026-09-03 -- both previously had NO
    // entry here at all (not even a comment explaining why, unlike Facebook's deliberate omission
    // for backward-compat reasons) despite fas-craigslist.js supporting full auto-publish CHECKED
    // BY DEFAULT. This is what lets popup.js's PLATFORM_ELIGIBILITY_KEY map (see popup.js, updated
    // same session) hide/badge ineligible items on those two tabs the same way it already does for
    // Grailed/Poshmark/Mercari/Vinted.
    // S-SIZE-WEIGHT-CEILING-2026-09-27: weight/dimension fields passed through raw (untrusted-source
    // AI/SEED guesses included) for the SIZE_WEIGHT_CEILING rule shape (Vinted/Poshmark/Mercari) --
    // deliberately NOT gated through hasTrustedPackage() the way the exposed packageWeightOz/dims
    // fields further down are: those exist to protect FB's real label-purchase flow from an
    // unconfirmed guess costing Patrick money, whereas this is a permissive UX filter where an
    // unconfirmed estimate is still useful "don't even suggest this platform" signal (see
    // marketplaceEligibilityRules.ts's own comment on EligibilityCheckItem for the full rationale).
    // 2026-10-17: every platform now builds its check object via buildListingEligibilityItem, the same
    // helper the auto-list queue and the takedown (compliance) gate use, so they cannot disagree.
    // Poshmark and Mercari opt into the new-listing-only gates (Poshmark size/no-data + $5; Mercari $3 minimum); the others are unchanged.
    eligibility: {
      CRAIGSLIST: checkEligibility('CRAIGSLIST', buildListingEligibilityItem(it, { forNewListing: false })),
      GUMTREE_AU: checkEligibility('GUMTREE_AU', buildListingEligibilityItem(it, { forNewListing: false })),
      GRAILED: checkEligibility('GRAILED', buildListingEligibilityItem(it, { forNewListing: false })),
      POSHMARK: checkEligibility('POSHMARK', { ...buildListingEligibilityItem(it, { forNewListing: true }), originZip: saleLocationById.get(it.saleId || '')?.zip || null }),
      MERCARI: checkEligibility('MERCARI', buildListingEligibilityItem(it, { forNewListing: true })),
      // 2026-11-05: Vinted now opts into new-listing-only gates too (only COLLECTIBLE_ROUTING uses it for Vinted; no Vinted rule has
      // other newListingOnly limits), so records/cards/comics/video games are not suggested for Vinted. Live listings are never pulled.
      VINTED: checkEligibility('VINTED', buildListingEligibilityItem(it, { forNewListing: true })),
    },
    photoUrls: applyWatermark ? (it.photoUrls || []).map((u) => getWatermarkedUrlWithQR(u, it.id, it.qrEmbedEnabled !== false, it.qrAssetReady)) : (it.photoUrls || []),
    // Gated 2026-09-14 (see hasTrustedPackage above) -- previously exposed the raw,
    // untrusted packageWeightOz value unconditionally; the FB-specific loop above already
    // reverts THIS field to null in-memory for FB when untrusted, but that in-memory revert
    // only happens inside that loop's own try/catch -- gate here too as defense-in-depth for
    // every platform this response is shaped for (Mercari, Vinted, Poshmark, etc), not just FB.
    packageWeightOz: hasTrustedPackage(it) ? it.packageWeightOz : null,
    // Gated 2026-09-14 (see hasTrustedPackage above) -- previously exposed the raw, untrusted AI
    // guess unconditionally, which fas-mercari.js's/fas-vinted.js's own
    // `packageWeightOz ?? aiPackageWeightOz` fallback then used directly, fully defeating the
    // FB-specific packageWeightOz revert-to-null loop above for every OTHER platform.
    aiPackageWeightOz: hasTrustedPackage(it) ? it.aiPackageWeightOz : null,
    // BUG FIX 2026-08-23 (S-EXT-MERCARI-BATCH-8, live-confirmed via Patrick's screenshots): these
    // three were already selected from Prisma (see the `select` block above) but never actually
    // included in this response object -- same silent-drop pattern as bestOfferAutoAcceptAmt
    // earlier this session. Needed so fas-mercari.js can answer Mercari's real "will your item fit
    // in a shoebox?" shipping-label question from real item dimensions instead of guessing.
    // Gated 2026-09-14 (see hasTrustedPackage above) -- these were previously passed through
    // completely ungated regardless of confirmation status or estimate source.
    packageLengthIn: hasTrustedPackage(it) && it.packageLengthIn != null ? Number(it.packageLengthIn) : null,
    packageWidthIn: hasTrustedPackage(it) && it.packageWidthIn != null ? Number(it.packageWidthIn) : null,
    packageHeightIn: hasTrustedPackage(it) && it.packageHeightIn != null ? Number(it.packageHeightIn) : null,
    // BUG FIX 2026-08-20 (S-EXT-BATCH-12, Patrick-reported + confirmed by direct code read): brand/
    // size/color/material were already added to the Prisma `select` above (2026-08-18) and popup.js's
    // queue-building map already passes them through (its own comment there even claims "getExtensionItems
    // now returns them") -- but this `shaped` object, built field-by-field rather than spread from `it`,
    // never actually included them. So every one of these four values was silently dropped here, at the
    // one hop between the database and the extension, regardless of what the organizer edited on the
    // item -- explains Patrick's report that editing brand/size/color/material on a FindA.Sale listing
    // "didn't seem to take" on Vinted (or any of the other three platforms). Never invents a value: an
    // unset field stays `null`/`undefined` exactly like every other never-invent field in this payload
    // (saleCity/saleZip/saleAddress above), the content scripts already skip cleanly on that.
    brand: it.brand,
    size: it.size,
    color: it.color,
    material: it.material,
    // BUG FIX 2026-09-03 (ADR-090 follow-up): same field-by-field-drop bug documented in the
    // comment above for brand/size/color/material -- isbn was in the Prisma select (now) but
    // never listed in this hand-built `shaped` object, so fas-vinted.js's ISBN tryFill always
    // received undefined regardless of what's actually stored on the item.
    isbn: it.isbn,
    // FB shipping eligibility. Force LOCAL_PICKUP_ONLY when the item is not actually shippable:
    // an explicit LOCAL_PICKUP_ONLY override, OR no usable package weight (FB cannot issue a
    // prepaid label without a weight, so the extension would otherwise stall on the Delivery
    // step). Otherwise pass the eBay override through (null = FB default ship+pickup).
    // BUG FIX (2026-07-18, Patrick live report -- "Hofnar tin" cmrqpqatn005ul0sum3ij77kx):
    // this used to ALSO force pickup-only whenever `shippingAvailable===false`, but
    // `shippingAvailable` is a SEPARATE legacy field for FindA.Sale's own flat-rate native
    // checkout shipping (organizer-toggled, defaults false, paired with `shippingPrice` --
    // see stripeController.ts's shippingRequested gate) and has nothing to do with eBay/FB's
    // real weight-based computed shipping. The Hofnar tin has packageWeightOz=4 and ships fine
    // on eBay (ebayShippingOverride=null) but `shippingAvailable` was never toggled (still its
    // default false) -- so the extension was wrongly force-picking pickup-only on FB for any
    // item where the organizer simply never touched that unrelated legacy checkbox. Removed the
    // `shippingAvailable` condition; shippability is now determined the same way eBay does:
    // explicit override or missing weight only.
    // 2026-07-23 fix: this used to also require aiPackageWeightOz == null before forcing
    // pickup-only, on the assumption that packageWeightOz null implied no AI weight either.
    // That broke the moment SEED/AI-sourced weights started being deliberately reverted to
    // null above (raw aiPackageWeightOz column is untouched by that revert) -- items like
    // the 3 lamps ended up with packageWeightOz=null AND aiPackageWeightOz still populated,
    // so this condition silently failed to trigger and FB was left with no weight and no
    // pickup-only fallback (worse than either state alone). packageWeightOz is now the
    // single source of truth for "does FB have a usable weight" -- check it alone.
    shippingOverride:
      it.ebayShippingOverride === 'LOCAL_PICKUP_ONLY' || it.packageWeightOz == null
        ? 'LOCAL_PICKUP_ONLY'
        : it.ebayShippingOverride,
    // S-VINTED-PICKUP-ONLY (2026-10-05): raw organizer/never-shippable pickup-only flag (NOT the weight-forced
    // shippingOverride above) -- see isLocalPickupOnlyItem.
    localPickupOnly: isLocalPickupOnlyItem(it),
    // Crosslister shipping-payer preference (2026-08-27) -- organizer's per-item opt-in to offer
    // free shipping (they absorb the cost) when this item is cross-listed to an external
    // marketplace (Mercari today via fas-mercari.js's fillMercariShippingPayer(); other
    // marketplaces can read the same field once they implement their own equivalent control).
    // Straight passthrough, default false (see Item.crosslisterFreeShipping's own schema
    // comment for why it must never default true) -- SEPARATE from shippingAvailable/
    // shippingPrice above, which are FindA.Sale's own native-checkout shipping, not this.
    crosslisterFreeShipping: it.crosslisterFreeShipping === true,
    // Mirror the item's existing eBay Best Offer settings onto Facebook's Offer step.
    // bestOfferMinimumAmt is a Prisma Decimal (stored in DOLLARS, same unit as price) --
    // coerce to a plain number so it serializes as JSON number, not a Decimal string.
    allowBestOffer: it.allowBestOffer,
    bestOfferMinimumAmt: it.bestOfferMinimumAmt != null ? Number(it.bestOfferMinimumAmt) : null,
    // BUG FIX 2026-08-23 (S-EXT-MERCARI-BATCH-4, Patrick-directed): same Decimal->Number
    // coercion as bestOfferMinimumAmt above -- needed so fas-mercari.js/fas-grailed.js can prefer
    // this as the Smart Pricing floor default ahead of the 25%-of-price fallback.
    bestOfferAutoAcceptAmt: it.bestOfferAutoAcceptAmt != null ? Number(it.bestOfferAutoAcceptAmt) : null,
    marketplaceListed: postedByItem.has(it.id) && !removedByItem.has(it.id),
    // Per-platform listed flags (2026-08-08 fix) -- see the postedByItemPlatform /
    // removedByItemPlatform comment above. popup.js uses these instead of the any-platform
    // marketplaceListed field so switching the "Post to" channel shows the correct LISTED
    // badge / hide-filter for THAT channel, not whichever channel the item happened to be
    // posted to first.
    marketplaceListedFacebook: postedByItemPlatform.has(`${it.id}:FACEBOOK`) && !removedByItemPlatform.has(`${it.id}:FACEBOOK`),
    marketplaceListedCraigslist: postedByItemPlatform.has(`${it.id}:CRAIGSLIST`) && !removedByItemPlatform.has(`${it.id}:CRAIGSLIST`),
    // 2026-11-01: the posting id saved on the live CRAIGSLIST POST/POSTED row (parsed out of a stored posting URL), or null when that row
    // has none. Always present (null, never omitted) so the extension can tell "no id saved" from an older backend; the Craigslist reconcile
    // matches by it and backfills the missing ones through POST /items/:id/remote-listing-id (set-once, latest POSTED row only).
    craigslistRemoteListingId: craigslistSavedPostingId(latestByItemPlatform.get(`${it.id}:CRAIGSLIST`)),
    // ADR-102 (2026-08-09): Gumtree Australia -- same per-platform pattern as the two above,
    // read by popup.js's currentListedFlag() when the 'gumtree_au' channel is selected.
    marketplaceListedGumtreeAu: postedByItemPlatform.has(`${it.id}:GUMTREE_AU`) && !removedByItemPlatform.has(`${it.id}:GUMTREE_AU`),
    // S-EXT-POSHMARK-LISTED-BADGE (2026-08-22, Patrick live report -- "tracksuit doesn't show as
    // already listed on poshmark"): markItemListed (below) has created a real MarketplaceListingJob
    // row with platform POSHMARK/MERCARI/VINTED/GRAILED since the 2026-08-19 platform-coercion fix
    // (see MarketplaceListingPlatform's own comment), and postedByItemPlatform/removedByItemPlatform
    // above are already generic/platform-agnostic (keyed by `${itemId}:${platform}` for ANY
    // platform) -- so the data has been correct all along. The bug was narrower than it looked:
    // this `shaped` object -- built field-by-field, not spread from a generic map -- simply never
    // read these 4 platforms' keys out into the response, exactly the same class of gap as the
    // brand/size/color/material bug fixed 2026-08-20 just above. popup.js's currentListedFlag()
    // already reads marketplaceListedPoshmark/-Mercari/-Vinted/-Grailed and has since 2026-08-18
    // (its own comment there documented this exact gap and is now stale/resolved) -- these were
    // simply always undefined -> false. Confirmed via direct source read this session; not the
    // guessed "maybe markListed never fires for these platforms" theory -- markItemListed's
    // job-creation call (`prisma.marketplaceListingJob.create`) is platform-agnostic and unconditional.
    marketplaceListedPoshmark: postedByItemPlatform.has(`${it.id}:POSHMARK`) && !removedByItemPlatform.has(`${it.id}:POSHMARK`),
    marketplaceListedMercari: postedByItemPlatform.has(`${it.id}:MERCARI`) && !removedByItemPlatform.has(`${it.id}:MERCARI`),
    marketplaceListedVinted: postedByItemPlatform.has(`${it.id}:VINTED`) && !removedByItemPlatform.has(`${it.id}:VINTED`),
    // Already covered on Vinted by a kit it is part of (or by one of its parts): Vinted removes the second listing as a duplicate.
    vintedDuplicateOf: vintedOverlaps.get(it.id) ?? null,
    marketplaceListedGrailed: postedByItemPlatform.has(`${it.id}:GRAILED`) && !removedByItemPlatform.has(`${it.id}:GRAILED`),
    // Craigslist ZIP/area autofill (2026-08-06) -- fas-craigslist.js reads these exact field
    // names (item.saleCity / item.saleZip) and only fills when present, never invents a value.
    saleCity: saleLocationById.get(it.saleId || '')?.city || null,
    saleZip: saleLocationById.get(it.saleId || '')?.zip || null,
    // Craigslist geoverify-step street address (2026-08-06) -- fills fas-craigslist.js's
    // #xstreet0 field on the ?s=geoverify "add map" screen. Same never-invent rule.
    saleAddress: saleLocationById.get(it.saleId || '')?.address || null,
    // 2026-10-27: Poshmark's label deduction for this item (services/poshmarkLabelSurcharge.ts); the popup lists the
    // items that will carry one. Same payload as getAutolistQueue's.
    poshmarkLabel: poshmarkLabelPayload(it, saleLocationById.get(it.saleId || '')?.zip || null),
    // GAP FIX 2026-09-26 (S-EXT-MERCARI-MARKDOWN-FLOOR-SYNC): fas-mercari.js's Smart Pricing
    // floor logic (fillMercariSmartPricingFloor / computeMercariAutoMarkdownFloor) needs to know
    // whether this item's sale has Auto-Markdown on, and at what floor, so Mercari's own Smart
    // Pricing floor can be kept at or below FindA.Sale's own planned final markdown price. Same
    // never-invent, straight-passthrough pattern as saleCity/saleZip/saleAddress above --
    // markdownFloor is a Prisma Float?/nullable column, passed through as-is (null means no
    // organizer-set floor, exactly as fas-mercari.js's own consumer treats it).
    saleMarkdownEnabled: saleLocationById.get(it.saleId || '')?.markdownEnabled === true,
    saleMarkdownFloor: saleLocationById.get(it.saleId || '')?.markdownFloor ?? null,
    // stockRemaining (every item) + isKit / kitComponents (kits only). description is NOT re-spread: it was built above from the kit text.
    ...listingExtraFields(listingExtras.get(it.id), { keepDescription: false }),
    ...(isOneOffKit(it, listingExtras.get(it.id)) ? { oneOffKit: true } : {}),
  }));

  // Generate + store each item's QR overlay asset on Cloudinary once (fire-and-forget, never
  // awaited/blocking) so subsequent calls can use the short public_id instead of re-deriving
  // the external QR-service URL on every photo. Outside the `shaped` .map() so it fires once
  // per item, not once per photo.
  for (const it of items) {
    if (it.qrAssetReady === false) {
      ensureQrCodeAsset(it.id).catch(() => {});
    }
  }

  res.json({
    // 2026-09-30 per-marketplace pause: read by the extension without an extra call.
    pausedMarketplaces: sanitizePausedPlatforms((organizer as any).pausedMarketplaces),
    organizer: {
      businessName: organizer.businessName,
      // Feature #602 (2026-08-05): client-side convenience gate for the content script --
      // it should not even attempt a message-autosend-decision call when this is false, but
      // the backend endpoint re-checks it authoritatively regardless (never trust the client).
      autosendPriceAvailabilityEnabled: (organizer as any).autosendPriceAvailabilityEnabled ?? false,
      // 2026-08-06: Craigslist reply-option email autofill -- the organizer's own account
      // email, data we already collect and store, not invented or guessed.
      email: organizer.user?.email || null,
      // S-EXT-BATCH (2026-08-20): Grailed's Smart Pricing floor price needs a real source of
      // truth instead of being left blank (Patrick-directed fix). `organizer` above is fetched
      // with `include` (not `select`), which Prisma returns with ALL scalar fields already
      // present -- defaultBestOfferDeclinePct (Int?, suggested default 25 per schema.prisma
      // comment) is already on this object with zero query changes needed. Surfaced here so
      // fas-grailed.js can compute floorPrice = item.bestOfferMinimumAmt ?? price * (1 - pct/100)
      // the same way fas-content.js already derives Facebook's Best Offer minimum.
      defaultBestOfferDeclinePct: organizer.defaultBestOfferDeclinePct,
      // FIX 2026-09-15: Smart Pricing floor fallback needs the ACCEPT pct (auto-accept up
      // to this discount, suggested default 10), not the DECLINE pct above (a different,
      // more permissive boundary, suggested default 25) -- same zero-query-change basis as
      // defaultBestOfferDeclinePct just above (organizer fetched with `include`).
      defaultBestOfferAcceptPct: organizer.defaultBestOfferAcceptPct,
    },
    items: withoutUnaskedOneOffKits(shaped, req.query?.oneOffKits === '1'),
  });
};

// 2026-10-13 (quantity drift): records the quantity now shown on the item's live listing for `platform` (its latest POST/POSTED row).
// Never throws into the caller's response: a failed stamp only means the entry is offered again.
async function stampSyncedQuantity(itemId: string, platform: string, quantity: number): Promise<void> {
  try {
    const latest = await prisma.marketplaceListingJob.findFirst({
      where: { itemId, platform: platform as any, action: 'POST', status: 'POSTED' },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (latest) {
      // 2026-10-27: on a quantity platform (Poshmark) the stored value is a baseline: shown units + unit sales there since the POST
      // (services/liveListingState.ts), so the units-left computation keeps reading the listing correctly after the stamp.
      const stored = isQuantityListingPlatform(platform) ? syncedQuantityToStore(await loadListingRows(itemId, platform), platform, quantity) : quantity;
      await prisma.marketplaceListingJob.update({ where: { id: latest.id }, data: { syncedQuantity: stored } });
    }
  } catch (err: any) {
    console.warn(`[extension] could not record the synced quantity for item ${itemId} on ${platform}:`, err?.message);
  }
}

// Verify an item belongs to the requesting organizer; returns the organizer id or null.
async function assertItemOwned(userId: string, itemId: string): Promise<boolean> {
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) return false;
  const item = await prisma.item.findFirst({
    where: { id: itemId, OR: [{ sale: { organizerId: organizer.id } }, { saleId: null, organizerId: organizer.id, listingType: 'KIT' }] },
    select: { id: true },
  });
  return !!item;
}

// ADR-100 §7 Q1 CONFIRMED 2026-08-09: Patrick confirmed Facebook leans toward 7 days
// before the platform surfaces its own renew/delete-relist options, matching Craigslist's
// published for-sale-category norm (craigslist.org/about/help/faqs/lifespan: free postings
// live 7-45 days depending on category; for-sale categories are typically the 7-day end).
// Marketplace Listing Auto-Renew. Which channel a POST row belongs to, and how many days
// after posting that channel's listing is treated as due for renewal.
type MarketplaceRenewalPlatform = 'FACEBOOK' | 'CRAIGSLIST' | 'GUMTREE_AU';
const VALID_RENEWAL_PLATFORMS: MarketplaceRenewalPlatform[] = ['FACEBOOK', 'CRAIGSLIST', 'GUMTREE_AU'];
const RENEWAL_LAPSE_WINDOW_DAYS: Record<MarketplaceRenewalPlatform, number> = {
  FACEBOOK: 7, // ADR-100 §7 Q1 confirmed 2026-08-09 (Patrick) -- was 30, corrected to 7
  CRAIGSLIST: 7, // ADR-100 §7 Q1 confirmed 2026-08-09 -- matches craigslist.org official for-sale-category norm
  // ADR-102 (2026-08-09): UNVERIFIED PLACEHOLDER, not a confirmed value -- Gumtree Australia's
  // own listing-lifespan/renewal cadence has never been checked live (no FindA.Sale Gumtree AU
  // account exists yet to check it against, see ADR-102 §9). Deliberately set more conservative
  // than FB/Craigslist's confirmed 7-day figure, following this same file's own precedent of
  // starting cautious and correcting down only after a real live check (FB started at 30, was
  // corrected to 7 -- see comment above). Revisit the moment a real Gumtree AU account exists;
  // do not treat this number as researched.
  GUMTREE_AU: 14,
};
// ADR-100 §7 Q2 CONFIRMED 2026-08-30 (Patrick): same-day (0) is correct.
const RENEWAL_NOTIFY_LEAD_TIME_DAYS = 0;

// Listing platforms accepted by markItemListed below -- a SUPERSET of the 3 renewal-eligible
// platforms above (Grailed/Poshmark/Mercari/Vinted are content-script crosslisting targets that
// are NOT wired into renewal at all -- Grailed/Poshmark/Mercari simply have no renewal automation
// built yet, and Vinted is deliberately, permanently excluded per its file header's anti-bump
// legal constraint). Kept as a separate type/list from MarketplaceRenewalPlatform rather than
// widening that one, so RENEWAL_LAPSE_WINDOW_DAYS's Record type still only needs to cover
// platforms that actually have a lapse window.
//
// BUG FOUND + FIXED 2026-08-19 (S-EXT-BATCH): markItemListed used to validate `platform` against
// VALID_RENEWAL_PLATFORMS ONLY (FACEBOOK/CRAIGSLIST/GUMTREE_AU) and silently coerced anything
// else -- including every real 'GRAILED'/'POSHMARK'/'MERCARI'/'VINTED' markListed call sent by
// those 4 content scripts (see fas-grailed.js/fas-poshmark.js/fas-mercari.js/fas-vinted.js's own
// showReviewOverlay handlers) -- down to 'FACEBOOK'. Every organizer confirmation ("I posted") on
// any of these 4 platforms was being written to the database as a FACEBOOK MarketplaceListingJob
// row instead of its real platform. Found by code inspection while wiring this same platform
// value through checkEligibility below -- the coercion would have silently defeated the new
// per-platform eligibility gate too (a Grailed post would have been checked against Facebook's
// coin/currency rule instead of Grailed's fashion-only rule). Never caught live because nothing
// previously read marketplaceListedGrailed/-Poshmark/-Mercari/-Vinted server-side (popup.js's
// own 2026-08-18 comment already flags those fields as not yet returned by this endpoint).
type MarketplaceListingPlatform = MarketplaceRenewalPlatform | 'GRAILED' | 'POSHMARK' | 'MERCARI' | 'VINTED';
const VALID_LISTING_PLATFORMS: MarketplaceListingPlatform[] = [
  ...VALID_RENEWAL_PLATFORMS, 'GRAILED', 'POSHMARK', 'MERCARI', 'VINTED',
];
function isRenewalEligiblePlatform(p: MarketplaceListingPlatform): p is MarketplaceRenewalPlatform {
  return (VALID_RENEWAL_PLATFORMS as string[]).includes(p);
}

async function noteRenewalSucceeded(userId: string, itemId: string): Promise<void> {
  try {
    const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
    if (organizer) await recordRenewalSuccess(organizer.id, itemId);
  } catch (err) {
    console.warn('[facebookPacing] could not record a renewal:', (err as Error)?.message || err);
  }
}

// POST /api/extension/items/:id/listed — record that the organizer listed this item to Marketplace.
// ADR-100: now accepts an optional `platform` (defaults 'FACEBOOK' -- the only caller that
// omitted it before this change was the existing FB flow, so default preserves today's
// behavior exactly) and computes renewDueAt = now() + that platform's lapse-window.
export const markItemListed = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }

  const platformRaw = typeof req.body?.platform === 'string' ? req.body.platform.toUpperCase() : 'FACEBOOK';
  // BUG FIX 2026-08-19 (see MarketplaceListingPlatform comment above): validate against the full
  // VALID_LISTING_PLATFORMS superset, not just the 3 renewal-eligible platforms -- a real
  // GRAILED/POSHMARK/MERCARI/VINTED value must no longer be silently coerced to FACEBOOK.
  const platform: MarketplaceListingPlatform = (VALID_LISTING_PLATFORMS as string[]).includes(platformRaw)
    ? (platformRaw as MarketplaceListingPlatform)
    : 'FACEBOOK';
  // 2026-10-18: the extension's edit engine finds a live listing by remote id first. Accept the id and/or the posted URL
  // (remoteListingUrl / listingUrl / url), parse the platform's own id out of it, and store the best reference.
  const remoteListingId = pickStoredRemoteRef(platform, {
    remoteListingId: req.body?.remoteListingId,
    remoteListingUrl: req.body?.remoteListingUrl ?? req.body?.listingUrl ?? req.body?.url,
  });

  // A Craigslist posting id already saved on another of this organizer's items means the extension read the wrong page: record nothing.
  const craigslistId = platform === 'CRAIGSLIST' && remoteListingId ? extractRemoteId('CRAIGSLIST', remoteListingId) || remoteListingId : '';
  if (/^\d{9,12}$/.test(craigslistId)) {
    const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
    if (!organizer) { res.status(404).json({ message: 'Item not found' }); return; }
    const clash = await prisma.marketplaceListingJob.findFirst({
      where: {
        platform, action: 'POST', status: 'POSTED', itemId: { not: itemId }, remoteListingId: { contains: craigslistId },
        item: { OR: [{ sale: { organizerId: organizer.id } }, { saleId: null, organizerId: organizer.id, listingType: 'KIT' }] },
      },
      select: { id: true },
    });
    if (clash) {
      res.status(409).json({ message: 'That listing id is already recorded on another item', reason: 'id_in_use' });
      return;
    }
  }

  // Facebook Commerce Policy gate (coins/currency) -- this is the AUTHORITATIVE reject, run
  // regardless of whatever the extension's own client-side checks (popup.js/background.js/
  // fas-content.js) already decided. Only blocks platform === 'FACEBOOK' -- eBay, native
  // checkout, and every other platform's markItemListed call is unaffected.
  //
  // DELIBERATELY NOT extended to GRAILED/POSHMARK/MERCARI/VINTED -- see the CORRECTED note below
  // for why "those 4 never auto-publish" (this paragraph's original justification) is itself stale.
  // A backend reject here would not prevent a bad listing (it already happened, on the real
  // platform) -- it would only corrupt FindA.Sale's own record of what the organizer just told us
  // they did, and would directly defeat popup.js's "Show all items" override (the whole point of
  // that toggle is letting the organizer list an item the category filter got wrong -- see
  // PLATFORM_ELIGIBILITY_KEY/checkResumeableQueue in popup.js). The category registry
  // (checkEligibility, marketplaceEligibilityRules.ts) stays a client-side UX filter (hide by
  // default + override) for these platforms, not a server-side hard gate here.
  // CORRECTED S-CROSS-MARKETPLACE-AUDIT-2026-09-03: this comment used to justify Facebook's special
  // treatment as "fully automated... Facebook is different in kind, not just degree" -- that premise
  // is now STALE. Craigslist ALSO auto-publishes by default (2026-07-17 locked decision, confirmed
  // this session), and Grailed/Poshmark/Mercari/Vinted support auto-publish as a PRO/TEAMS opt-in
  // too -- Facebook is no longer uniquely automated. The REAL reason this endpoint's hard reject
  // stays Facebook-only: mark()/markItemListed always fires AFTER a successful publish click (a
  // post-hoc "record what happened" call, confirmed by reading fas-content.js's own call site), so
  // it was never actually a pre-submit gate for ANY platform including Facebook -- the real pre-
  // submit protection lives in each platform's own content script.
  // CORRECTED AGAIN 2026-09-16: the line above used to end "...Gumtree AU/Grailed/Poshmark/Mercari/
  // Vinted do not yet have one, flagged as a follow-up." That was already false by the time it was
  // read this session -- confirmed via direct grep of every fas-*.js file, ALL SEVEN
  // (Facebook/Craigslist/Gumtree AU/Grailed/Poshmark/Mercari/Vinted) have their own
  // <platform>RestrictionReason(category, title) pre-submit gate today, most added in the SAME
  // 2026-09-03 S-CROSS-MARKETPLACE-AUDIT-2026-09-03 sweep that added Craigslist's and Facebook's
  // weapons coverage (see S-EXT-POSHMARK-PROHIBITED-GATE / S-EXT-MERCARI-PROHIBITED-GATE / Grailed's
  // and Gumtree AU's own dated comments in their respective files). A findasale-hacker deep dive
  // this session initially flagged this as a live CRITICAL/P0 gap based on THIS comment alone,
  // without re-checking the content scripts directly -- corrected before any code was written on
  // that mistaken premise. Lesson: this comment is exactly the kind of stale fact that costs a
  // session real time; if you're about to cite it, grep the actual fas-*.js files first.
  // Generalizing this endpoint's reject to every platform would only risk breaking the
  // "Show all items" override for a legitimate miscategorized item, for no real preventive gain --
  // left Facebook-only on purpose, not by oversight.
  if (platform === 'FACEBOOK') {
    const fbItem = await prisma.item.findUnique({
      where: { id: itemId },
      select: { category: true, ebayCategoryName: true, ebayCategoryId: true, title: true },
    });
    // S-FB-WEAPON-COIN-FIX-2026-09-03: message now comes from the registry's own reason string
    // (covers weapons/ammunition/explosives, not just coins/currency) instead of a hardcoded
    // coin-only message -- a blocked dagger used to get no server-side reject message at all
    // (no weapons rule existed), and would have shown a misleading "coins and currency" message
    // even after the rule existed, if the message string hadn't been generalized too.
    if (fbItem) {
      const reason = facebookRestrictionReason(fbItem.ebayCategoryName || fbItem.category, fbItem.ebayCategoryId, fbItem.title);
      if (reason) {
        res.status(400).json({ message: reason });
        return;
      }
    }
  }

  // renewDueAt only applies to the 3 renewal-eligible platforms (RENEWAL_LAPSE_WINDOW_DAYS has no
  // entries for Grailed/Poshmark/Mercari/Vinted -- none of the 4 are wired into auto-renewal, see
  // MarketplaceListingPlatform's comment above). getPendingRenewals already treats a null
  // renewDueAt as "never surfaces a renewal nudge" (same as any pre-ADR-100 row), so this is safe.
  const renewDueAt = isRenewalEligiblePlatform(platform)
    ? new Date(Date.now() + RENEWAL_LAPSE_WINDOW_DAYS[platform] * 24 * 60 * 60 * 1000)
    : null;

  // BUG FIX 2026-09-16 (S-EXT-LISTED-REPORT-NOT-IDEMPOTENT, found during a findasale-hacker deep
  // dive on a proposed auto-fan-out feature -- flagged as a prerequisite for that feature, but
  // fixed now since it's a real gap in today's shipped code too, same bug CLASS as
  // markItemRemoved's 2026-09-04 fix directly below (S-EXT-REMOVAL-REPORT-NOT-IDEMPOTENT, 695
  // duplicate-row incident) which this endpoint never got the equivalent of. Any retry of this
  // request (extension network hiccup, a double-fire, or a future queue-consumer re-processing
  // the same job after a crash) previously created a brand new MarketplaceListingJob row every
  // time, unconditionally. Scoped to (item, platform) and keyed off the LATEST row, same shape as
  // markItemRemoved's fix -- a genuine re-list after a REMOVE still creates a fresh POSTED row;
  // this only suppresses a duplicate report against an already-POSTED listing.
  const latestForPlatform = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform },
    orderBy: { createdAt: 'desc' },
    select: { id: true, action: true, status: true, remoteListingId: true, lastErrorMessage: true, renewDueAt: true },
  });
  if (latestForPlatform && latestForPlatform.action === 'POST' && latestForPlatform.status === 'POSTED') {
    // A "listed" report for a listing already due for renewal is the extension saying it renewed it: move the date forward,
    // or the same listing is clicked again every day.
    if (renewDueAt && latestForPlatform.id && latestForPlatform.renewDueAt
      && latestForPlatform.renewDueAt.getTime() <= Date.now() + RENEWAL_NOTIFY_LEAD_TIME_DAYS * 24 * 60 * 60 * 1000) {
      await prisma.marketplaceListingJob.updateMany({ where: { id: latestForPlatform.id }, data: { renewDueAt } });
      if (platform === 'FACEBOOK') await noteRenewalSucceeded(userId, itemId);
    }
    // 2026-10-18: a duplicate/replayed report that now carries the listing id fills a still-empty one (set-once, conditional write).
    if (remoteListingId && latestForPlatform.id && !latestForPlatform.remoteListingId) {
      try { await prisma.marketplaceListingJob.updateMany({ where: { id: latestForPlatform.id, remoteListingId: null }, data: { remoteListingId } }); } catch { /* best effort */ }
    }
    res.json({ ok: true, deduped: true });
    return;
  }
  // 2026-10-27: a Poshmark Multi Item listing that sold some units there is still live (latest row = the sold_on_poshmark unit sale):
  // a replayed report is the same listing, not a new one (a new POST row would reset its units-left baseline).
  const liveMultiListing = await liveListingAfterUnitSale(itemId, platform, latestForPlatform);
  if (liveMultiListing) {
    if (remoteListingId && liveMultiListing.postRow.id && !liveMultiListing.postRow.remoteListingId) {
      try { await prisma.marketplaceListingJob.updateMany({ where: { id: liveMultiListing.postRow.id, remoteListingId: null }, data: { remoteListingId } }); } catch { /* best effort */ }
    }
    res.json({ ok: true, deduped: true });
    return;
  }

  // 2026-10-13 (quantity drift): remember the quantity this listing was posted with (the one stock number, read fresh). A failed read
  // leaves it null, which getPendingUpdates / getPriceSyncQueue read as 1.
  let postedQuantity: number | null = null;
  try {
    const stockRow = await prisma.item.findUnique({ where: { id: itemId }, select: { stockTotal: true, stockSold: true } });
    if (stockRow && (typeof stockRow.stockSold === 'number' || stockRow.stockTotal != null)) postedQuantity = stockRemainingOf(stockRow);
  } catch { /* quantity stays unrecorded */ }
  await prisma.marketplaceListingJob.create({
    data: { itemId, action: 'POST', status: 'POSTED', remoteListingId, platform, renewDueAt, ...(postedQuantity !== null ? { syncedQuantity: postedQuantity } : {}) },
  });
  if (platform === 'FACEBOOK') await recordFacebookListedPrice(itemId);
  res.json({ ok: true });
};

// POST /api/extension/items/:id/removed — record that the organizer removed this item from Marketplace.
// BUG FIX 2026-08-22 (S-EXT-CROSS-PLATFORM-AUTOREMOVE, found while building cross-platform
// auto-remove-on-sale-elsewhere per Patrick's explicit directive -- "it must be built for all of
// them, that's part of the extension"): this used to create the REMOVE job with NO platform at
// all, which the schema defaults to FACEBOOK (MarketplaceListingJob.platform @default(FACEBOOK)).
// That was harmless while Facebook was the only caller (fas-remove.js), but the moment ANY other
// platform's removal flow calls this same endpoint, a Poshmark/Mercari/etc. removal would get
// silently recorded as a FACEBOOK REMOVE row instead -- getExtensionItems' per-platform
// postedByItemPlatform/removedByItemPlatform sets (keyed by `${itemId}:${platform}`) would then
// never see a REMOVE row under the real platform's key, so marketplaceListedPoshmark (etc.) would
// stay stuck "listed" forever even after a genuinely successful removal. Exact same bug class as
// markItemListed's pre-2026-08-19 silent-coercion-to-FACEBOOK bug (see MarketplaceListingPlatform's
// comment above) -- same fix shape: accept an optional `platform`, validate against the same
// VALID_LISTING_PLATFORMS superset, default 'FACEBOOK' only to preserve every existing caller's
// exact current behavior (fas-remove.js never sent one before this fix).
export const markItemRemoved = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) {
    // item-delete-cross-marketplace-removal (2026-09-28): `itemId` may not be a real Item at
    // all -- getPendingRemovals also hands out PendingListingRemoval row ids (reason:
    // 'ITEM_DELETED') through this exact same `id` field, and background.js/the content
    // scripts call this endpoint the same way for either kind since they only ever round-trip
    // whatever id the response gave them. Fall back to matching one of those rows, scoped to
    // this organizer, before giving up with a 404.
    const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
    const pending = organizer
      ? await prisma.pendingListingRemoval.findFirst({ where: { id: itemId, organizerId: organizer.id } })
      : null;
    if (pending) {
      await prisma.pendingListingRemoval.delete({ where: { id: pending.id } });
      res.json({ ok: true });
      return;
    }
    res.status(404).json({ message: 'Item not found' });
    return;
  }

  const platformRaw = typeof req.body?.platform === 'string' ? req.body.platform.toUpperCase() : 'FACEBOOK';
  const platform: MarketplaceListingPlatform = (VALID_LISTING_PLATFORMS as string[]).includes(platformRaw)
    ? (platformRaw as MarketplaceListingPlatform)
    : 'FACEBOOK';

  // BUG FIX 2026-09-04 (S-EXT-REMOVAL-REPORT-NOT-IDEMPOTENT): "removed" is a STATE, not an event
  // log, but this endpoint appended a row on every call with no dedupe at all. Live incident:
  // item cmp5iwn0g000f118erlt7mc3w accumulated 695 identical POSHMARK REMOVE/REMOVED rows in five
  // minutes (2026-09-04 20:10:39Z-20:15:35Z, ~0.4s apart) -- 54% of the entire table -- from a
  // client-side loop whose exact trigger was never identified. Whatever the client does, the
  // server must not let a repeated report multiply rows. Scoped to (item, platform) and keyed off
  // the LATEST row so a genuine relist (a later POST/POSTED) still allows a fresh REMOVE
  // afterwards -- this only suppresses a duplicate report against an already-removed listing.
  const latestForPlatform = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform },
    orderBy: { createdAt: 'desc' },
    select: { action: true, status: true, lastErrorMessage: true },
  });
  // 2026-10-27: a sold_on_poshmark unit-sale row is not "already removed" while the Multi Item listing still shows units
  // (services/liveListingState.ts): the removal the extension just did must be recorded, or the listing is served forever.
  if (latestForPlatform && latestForPlatform.action === 'REMOVE' && latestForPlatform.status === 'REMOVED' && !(await liveListingAfterUnitSale(itemId, platform, latestForPlatform))) {
    res.json({ ok: true, deduped: true });
    return;
  }

  await prisma.marketplaceListingJob.create({
    data: { itemId, action: 'REMOVE', status: 'REMOVED', platform },
  });
  if (platform === 'FACEBOOK') {
    try { await redis.del(`fbpublish:claim:${itemId}`); await redis.del(`fbpublish:owner:${itemId}`); } catch { /* the claim expires by itself */ }
  }
  res.json({ ok: true });
};

// POST /api/extension/items/:id/removal-skipped — (2026-07-26, dead-letter fix) record a
// genuine removal attempt that couldn't be resolved (zero/ambiguous title match on Facebook's
// "Your listings" page, or couldn't confirm the Sold flip in time) -- NOT the "already sold,
// nothing to do" case, which is reported as a normal /removed success instead (see
// fas-remove.js's alreadySoldCardByTitle fix, same date). Root cause this closes: before this,
// a skip was purely a client-side toast that vanished in 4s with no server-side record, so
// getPendingRemovals kept re-serving the exact same unresolvable item forever, once per poll,
// with zero visibility into "this has already failed N times". attemptCount here is a running
// count of REMOVE/SKIPPED rows for this item, read back by getPendingRemovals to give up after
// MAX_REMOVAL_SKIP_ATTEMPTS and surface it as needsManualReview instead of retrying it forever.
export const markItemRemovalSkipped = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) {
    // item-delete-cross-marketplace-removal (2026-09-28): same PendingListingRemoval fallback
    // as markItemRemoved above -- this row has no itemId of its own to attach REMOVE/SKIPPED
    // MarketplaceListingJob rows to, so skipCount/lastSkipReason/lastSkipAt live on the row
    // itself instead (mirrors what those job rows track for a real item).
    const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
    const pending = organizer
      ? await prisma.pendingListingRemoval.findFirst({ where: { id: itemId, organizerId: organizer.id } })
      : null;
    if (pending) {
      const skipReason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null;
      if (skipReason === 'listing_not_found' && req.body?.confirmedGone === true) {
        // Resync run confirmed the deleted item's listing is already gone: the snapshot row is done.
        await prisma.pendingListingRemoval.delete({ where: { id: pending.id } });
        res.json({ ok: true, resolved: true });
        return;
      }
      await prisma.pendingListingRemoval.update({
        where: { id: pending.id },
        data: { skipCount: { increment: 1 }, lastSkipReason: skipReason, lastSkipAt: new Date() },
      });
      res.json({ ok: true });
      return;
    }
    res.status(404).json({ message: 'Item not found' });
    return;
  }

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null;
  // BUG FIX 2026-09-04 (S-EXT-REMOVAL-SKIP-COUNTER-NOT-PLATFORM-SCOPED): this row was created
  // WITHOUT a `platform`, so every skip from every platform was filed under the schema default
  // (FACEBOOK) and `priorSkips` counted them all together as one pool. Combined with
  // getPendingRemovals' then item-level skip counter, one platform's failures dead-lettered every
  // OTHER platform's still-live listing. Confirmed live against production on items
  // cmtad5zdg001lqwgm7b21bfux ("Jimmy Buffett Coconut Telegraph Vinyl LP") and
  // cmtad6d53001sqwgm4t4eczs7 ("Time in a Bottle: Jim Croce's Greatest Love Songs Vinyl LP"):
  // three FACEBOOK REMOVE/SKIPPED rows written inside four minutes (against a Facebook listing
  // that had legitimately been REMOVED days earlier) pushed each ITEM to the cap and hid a
  // POSHMARK listing that was still live and had ZERO removal attempts of its own on record.
  // Same validate-against-VALID_LISTING_PLATFORMS, default-'FACEBOOK' pattern as markItemListed /
  // markItemRemoved above: fas-remove.js sends no platform, so the default preserves its exact
  // current behaviour, and an unvalidated string can never reach the Prisma enum field.
  const platformRaw = typeof req.body?.platform === 'string' ? req.body.platform.toUpperCase() : 'FACEBOOK';
  const platform: MarketplaceListingPlatform = (VALID_LISTING_PLATFORMS as string[]).includes(platformRaw)
    ? (platformRaw as MarketplaceListingPlatform)
    : 'FACEBOOK';
  // S-EXT-LISTING-GONE (2026-09-29): the extension now reports reason 'listing_not_found' when a
  // full search of the platform's own listings page found ZERO cards matching this item (as opposed
  // to 'no_confident_*_match', which also covers ambiguous multi-matches). Live evidence that
  // prompted this: 9 AVAILABLE items (5 Poshmark, 4 Mercari) were skipped ~90 times each over ~28h
  // against listings that a direct look at the seller's own Poshmark closet / Mercari active list
  // confirmed were already gone -- nothing ever told the backend, so the job row stayed POST/POSTED
  // forever. A single zero-match could be a page that hadn't rendered, so require
  // LISTING_GONE_CONFIRMATIONS consecutive independent zero-match reports (this one plus the
  // previous N-1 rows for this item+platform, all REMOVE/SKIPPED/'listing_not_found', no other row
  // in between) before treating the listing as gone and writing the REMOVED row.
  // confirmedGone (2026-09-30, S-EXT-RESYNC): sent only during an organizer-initiated "Resync
  // listings" run, where the extension has just done a full scan of the platform's own listings and
  // found zero cards for this item. That IS the confirmation, so no 3-strike streak is needed.
  const confirmedGone = req.body?.confirmedGone === true;
  // verifyOnly (2026-09-30, RESYNC_VERIFY items): the extension only LOOKED for the listing. "Still
  // live" / "ambiguous" are not failures of a removal, so they write no SKIPPED row at all; only a
  // confirmed zero-match closes the record, marked 'resync:' so the autolist queue leaves it alone
  // (organizer relists by hand from the Add Items page).
  const verifyOnly = req.body?.verifyOnly === true;
  if (verifyOnly && !(reason === 'listing_not_found' && confirmedGone)) {
    res.json({ ok: true, verified: reason === 'verify_still_live' });
    return;
  }
  if (reason === 'listing_not_found' && confirmedGone) {
    await prisma.marketplaceListingJob.create({
      data: {
        itemId,
        action: 'REMOVE',
        status: 'REMOVED',
        platform,
        lastAttemptAt: new Date(),
        lastErrorMessage: verifyOnly ? 'resync:verify_not_found' : 'resync:listing_not_found',
      },
    });
    res.json({ ok: true, resolved: true });
    return;
  }
  // S-EXT-REMOVAL-SKIP-AFTER-REMOVED (2026-10-12): a skip report against a listing that is already
  // closed is stale (e.g. an old queued poll landing after the REMOVE/REMOVED row). Writing it
  // anyway inflates skipCount (count of REMOVE/SKIPPED rows per item+platform, read by
  // getPendingRemovals and needsManualReview) and pushes an already-removed item into the
  // manual-review backlog (live 2026-09-04 history: FB POST/POSTED, FB REMOVE/REMOVED, then 3
  // REMOVE/SKIPPED rows). Same definition of "closed" as getPendingRemovals: ignore REMOVE/SKIPPED
  // rows, and if the newest remaining row is REMOVE/REMOVED the listing is gone (a later POST/POSTED
  // relist makes it live again, so a real skip still records). Placed AFTER the confirmedGone/verifyOnly
  // bypass above so the organizer's Resync run is untouched. Mirrors markItemRemoved's dedupe (ada50fc74).
  const latestNonSkip = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform, NOT: { action: 'REMOVE', status: 'SKIPPED' } },
    orderBy: { createdAt: 'desc' },
    select: { action: true, status: true, lastErrorMessage: true },
  });
  // 2026-10-27: a Poshmark Multi Item listing still showing units after a unit sale there is live, so its skip is real.
  if (latestNonSkip && latestNonSkip.action === 'REMOVE' && latestNonSkip.status === 'REMOVED' && !(await liveListingAfterUnitSale(itemId, platform, latestNonSkip))) {
    res.json({ ok: true, alreadyRemoved: true });
    return;
  }
  // 1.0.74 (2026-10-27, Poshmark id-first removal): extensions up to 1.0.73 searched the Poshmark closet by title only, so a
  // live listing whose Poshmark title differs from the FindA.Sale title (live: item cmnzf780a0009pf19ru5qppqn, Poshmark post
  // 6a982ae87789ea7d11785248, still published) was reported 'listing_not_found' -- and three such reports would auto-resolve it
  // as REMOVED while it is still for sale. When the live Poshmark listing id is on record, 1.0.74 checks that id directly and
  // reports a gone listing through /removed itself, so the title-search streak must not close a Poshmark listing with a known id.
  // 1.0.75 (2026-10-27): Mercari, Vinted and Grailed now check the stored listing id first the same way, so the same guard covers them.
  let skipGoneStreak = false;
  if (reason === 'listing_not_found' && (platform === 'POSHMARK' || platform === 'MERCARI' || platform === 'VINTED' || platform === 'GRAILED')) {
    const latestPost = await prisma.marketplaceListingJob.findFirst({
      where: { itemId, platform, action: 'POST', status: 'POSTED' },
      orderBy: { createdAt: 'desc' },
      select: { remoteListingId: true },
    });
    skipGoneStreak = !!latestPost?.remoteListingId;
  }
  if (reason === 'listing_not_found' && !skipGoneStreak) {
    const LISTING_GONE_CONFIRMATIONS = 3;
    const recent = await prisma.marketplaceListingJob.findMany({
      where: { itemId, platform },
      orderBy: { createdAt: 'desc' },
      take: LISTING_GONE_CONFIRMATIONS - 1,
      select: { action: true, status: true, lastErrorMessage: true },
    });
    const confirmed = recent.length === LISTING_GONE_CONFIRMATIONS - 1 &&
      recent.every((r) => r.action === 'REMOVE' && r.status === 'SKIPPED' && r.lastErrorMessage === 'listing_not_found');
    if (confirmed) {
      await prisma.marketplaceListingJob.create({
        data: {
          itemId,
          action: 'REMOVE',
          status: 'REMOVED',
          platform,
          lastAttemptAt: new Date(),
          lastErrorMessage: 'auto_resolved:listing_not_found_x' + LISTING_GONE_CONFIRMATIONS,
        },
      });
      res.json({ ok: true, resolved: true });
      return;
    }
  }
  const priorSkips = await prisma.marketplaceListingJob.count({
    where: { itemId, action: 'REMOVE', status: 'SKIPPED', platform },
  });
  await prisma.marketplaceListingJob.create({
    data: {
      itemId,
      action: 'REMOVE',
      status: 'SKIPPED',
      platform,
      attemptCount: priorSkips + 1,
      lastAttemptAt: new Date(),
      lastErrorMessage: reason,
    },
  });
  res.json({ ok: true });
};

// GET /api/extension/pending-removals — items that were listed to Marketplace by this
// extension and have since sold via ANY channel (POS, storefront, eBay, anything that
// flips Item.status to SOLD) but haven't been marked removed yet. ADR-084 amendment
// 2026-07-15: Facebook has no API, so there's no server-to-Facebook withdraw call the way
// endEbayListingIfExists() calls eBay directly -- this is a poll target for the extension's
// own background alarm instead. Pure read composed from data every existing sale path
// already updates (Item.status, MarketplaceListingJob) -- no new schema, no migration.
// (2026-07-26, then S1179 2026-07-30) An item stuck on a genuine skip (title can't be matched
// on Facebook at all -- never the "already sold" case, which now self-resolves as a normal
// /removed success) was, until S1179, EXCLUDED FOREVER once it crossed MAX_REMOVAL_SKIP_ATTEMPTS
// -- a permanent one-way dead-letter with no way back, even after later fixes to the client-side
// matching logic (e.g. alreadySoldCardByTitle, same date as the original dead-letter). Confirmed
// on the live Artifact account: 3 items burned their 3 attempts before that later fix shipped and
// were then dead-lettered forever, unrelated to whether they could now actually resolve.
// S1179 fix: past MAX_REMOVAL_SKIP_ATTEMPTS, stop hammering Facebook on every ~20min poll (still
// surface once as needsManualReview so the organizer knows), but give the item a genuine retry
// again after RETRY_COOLDOWN_MS has passed since its last recorded skip -- a decaying backoff,
// not a one-way ratchet. Each fresh failure after cooldown just resets the clock via a new
// SKIPPED row (markItemRemovalSkipped), so a permanently-unmatchable item still only gets
// hammered once per cooldown window, while one that becomes matchable again (client-side fix,
// title corrected, etc.) gets a real chance to succeed instead of being stuck forever.
// Exported (2026-08-06, admin backlog visibility gap): single source of truth for the
// dead-letter threshold, now also read by adminController.ts's platform-wide
// getMarketplaceReviewBacklog so the admin view and every organizer-facing computation
// (getPendingRemovals, getSyncHealth above) can never drift to a second divergent value.
export const MAX_REMOVAL_SKIP_ATTEMPTS = 3;
// COOLDOWN LOWERED 2026-09-22 (Patrick direct instruction: "we're actively working and it
// needs to be pulled from other sites" -- 24h was too slow for active removal-fix work in
// progress). 1h still meaningfully throttles a genuinely broken item (12x less hammering than
// the ~20min poll alone would do), while letting a same-day fix get a same-day retry instead
// of waiting until tomorrow.
const RETRY_COOLDOWN_MS = 60 * 60 * 1000; // 1h between retries once past the fast-fail cap

// HARD STOP (2026-09-24, Patrick live report -- item cmt3ak88q01lea4xvvj0zh0ax, "XLR Male to
// 3.5mm Mini Jack Right Angle Audio Cable": 33 MERCARI REMOVE/SKIPPED rows over ~33h, every one
// status=SKIPPED lastErrorMessage="no_confident_listing_match" remoteListingId=null, retried
// roughly hourly forever by the S1179 cooldown above with no cap). Root cause: Mercari (unlike
// Vinted, see POST /extension/items/:id/remote-listing-id below) has NO id-capture mechanism at
// all -- fas-mercari.js's removal flow is title-match-only (findMercariListingLinkByTitle), so
// once title matching can't confidently find the listing, remoteListingId stays null forever and
// no future automated attempt can do any better than the last one. S1179 deliberately rejected a
// permanent one-way dead-letter (its own items were later-fixable by a client-side matching fix),
// so that decaying-cooldown-forever behavior above is UNCHANGED here for the general case. This
// adds a SECOND, higher threshold -- same shape as ADR-128's TERMINAL_AFTER_ATTEMPTS
// (markdownPricePropagationService.ts) -- scoped narrowly to the one combination that structurally
// can never resolve on its own: no remoteListingId has EVER been captured for this item+platform's
// live listing (checked below via latestByItemPlatform) AND the skip count has passed this many
// attempts. A transient failure (network hiccup, slow page load) never reaches a SKIPPED row at
// all -- fas-*.js content scripts retry those in-page up to 3x as crossPlatformRemovalAttemptFailed
// before ever reporting crossPlatformRemovalSkipped (see fas-mercari.js's runMercariRemovalQueue
// comment: "crossPlatformRemovalSkipped -- PERMANENT failure" vs "crossPlatformRemovalAttemptFailed
// -- TRANSIENT failure") -- so this only ever stops jobs that were already permanent-per-attempt
// failures, never a job that could still succeed on its next try for a transient reason. A
// platform that DOES later capture a remoteListingId (Vinted today; Mercari if a future dispatch
// builds it the same way) is untouched by this cap -- remoteListingId being non-null routes it
// around this check entirely, back to the normal cooldown-retry path above. Below
// MAX_REMOVAL_SKIP_ATTEMPTS this never applies (existing fast-fail-then-cooldown owns 1..N-1).
// 2026-10-25: past this threshold the retry is no longer stopped outright; it drops to one re-probe per
// HARD_STOP_REPROBE_MS (24h) -- see utils/removalRetryGate.ts for the Vinted item that a permanent stop stranded.
const REMOVAL_HARD_STOP_AFTER_ATTEMPTS = 10; // ~10 hourly cooldown retries past the fast-fail cap before dropping to a daily re-probe

// S-EXT-REMOVAL-RETRY-BRAKES (2026-09-30): reasons that repeat identically forever because nothing
// about the marketplace changes between polls. Live: a Craigslist removal that kept reporting
// 'ambiguous_duplicate_title' was retried 11 times over ~23h. After DETERMINISTIC_SKIP_STOP_AFTER
// identical reports the automatic retry stops (the item stays in needsManualReview, and the
// popup's "Resync listings" still re-serves it on demand).
const DETERMINISTIC_SKIP_REASONS = ['ambiguous_duplicate_title', 'title_too_short_for_safe_match'];
const DETERMINISTIC_SKIP_STOP_AFTER = 2;
const isDeterministicSkipReason = (r: string | null | undefined): boolean =>
  !!r && DETERMINISTIC_SKIP_REASONS.includes(r);

export const getPendingRemovals = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({ where: { userId } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  // S-EXT-RESYNC (2026-09-30): the popup's "Resync listings" button passes ?resync=1. That is an
  // organizer-initiated repair run, so the automatic retry brakes (skip cap, hourly cooldown, hard
  // stop) are bypassed and every still-listed removal is served again; the extension then reports
  // confirmedGone for listings a full scan of the marketplace no longer shows (see
  // markItemRemovalSkipped). needsManualReview is still reported as before.
  const resync = req.query?.resync === '1' || req.query?.resync === 'true';

  const soldItems = await prisma.item.findMany({
    // 2026-07-26 (S1169): same sale.deletedAt gap as getExtensionItems -- a sold item under a
    // soft-deleted sale must not keep surfacing as a pending Facebook removal forever.
    where: { OR: organizerListableScope(organizer.id), status: 'SOLD', listingType: { not: 'CONSIGNOR_TAG' } }, // 2026-10-13: includes saleless kits
    select: { id: true, title: true },
  });
  // (2026-09-30) The old `if (!soldItems.length) return empty` early exit lived here. It also
  // skipped the POLICY_INELIGIBLE and ITEM_DELETED removal sections below, so an organizer with
  // no SOLD items never had those served. Every query below handles an empty id list.

  const itemIds = soldItems.map((i) => i.id);
  const jobs = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, action: true, status: true, lastErrorMessage: true, lastAttemptAt: true, platform: true, createdAt: true, remoteListingId: true, syncedQuantity: true },
  });
  const postedByItem = new Set<string>();
  const removedByItem = new Set<string>();
  // BUG FIX 2026-09-04 (S-EXT-GETPENDINGREMOVALS-CROSS-PLATFORM-MASKING, second half -- see the
  // full root-cause note above `stillPending` below): these three were keyed by itemId ALONE, so
  // one platform's skips gated retry eligibility for every other platform on the same item. Now
  // keyed `${itemId}:${platform}`, the same convention `latestByItemPlatform` just below already
  // uses (split back apart with lastIndexOf(':') -- item ids are cuids and contain no colon).
  const skipCountByItemPlatform = new Map<string, number>();
  const lastSkipReasonByItemPlatform = new Map<string, string | null>();
  const lastSkipAtByItemPlatform = new Map<string, Date>();
  // FEATURE 2026-08-22 (S-EXT-CROSS-PLATFORM-AUTOREMOVE, Patrick-directed: "it must be built for
  // all of them, that's part of the extension" -- extending Facebook's existing sold-elsewhere
  // auto-removal to every platform). This endpoint's `items` response has always been
  // platform-AGNOSTIC (any POST, not yet any REMOVE) -- correct for the "should we even consider
  // this item" gate, but not enough to tell the extension WHICH platform(s) still have a live
  // listing to actually remove. getExtensionItems already computes exactly this per-platform
  // breakdown (postedByItemPlatform/removedByItemPlatform, keyed by `${itemId}:${platform}`) for
  // AVAILABLE items -- but that endpoint filters to status:'AVAILABLE' only, so it never returns
  // SOLD items at all. Mirroring the same latest-row-per-item+platform-wins computation here
  // instead of a second divergent implementation of "is this platform's listing still live".
  // 2026-10-27 (services/liveListingState.ts): the live listing per item+platform. Same rule as before (newest non-SKIPPED row
  // POST/POSTED; S-EXT-REMOVAL-SKIP-ENDS-LISTING 2026-09-22: a REMOVE/SKIPPED row is a failed attempt and never ends a listing),
  // plus a Poshmark Multi Item listing whose newest row is a unit sale there while units still show: it is still live and must
  // come down when the item sells out elsewhere. Mirrored in getSyncHealth and adminController's getMarketplaceReviewBacklog.
  const liveByItemPlatform = liveListingsByItemPlatform(jobs);
  const stillListedPlatformsByItem = livePlatformsByItem(liveByItemPlatform);
  for (const j of jobs) {
    if (j.action === 'POST' && j.status === 'POSTED') postedByItem.add(j.itemId);
    if (j.action === 'REMOVE' && j.status === 'REMOVED') removedByItem.add(j.itemId);
  }
  // 2026-10-30 (utils/removalSkipStats.ts): only REMOVE/SKIPPED rows since the item+platform's newest POST/POSTED row count,
  // so a repost starts the skip counter over (it used to count every skip ever, and reposted live listings stayed flagged
  // for manual review forever). Reason = the NEWEST counted skip's (2026-10-25: the retry gate keys off a trailing
  // 'listing_not_found'); lastSkipAt = newest lastAttemptAt (S1179: the cooldown runs from the last actual failure).
  for (const [skipKey, st] of removalSkipStatsByItemPlatform(jobs)) {
    skipCountByItemPlatform.set(skipKey, st.count);
    lastSkipReasonByItemPlatform.set(skipKey, st.lastReason);
    if (st.lastAttemptAt) lastSkipAtByItemPlatform.set(skipKey, st.lastAttemptAt);
  }

  const now = Date.now();
  // 2026-09-04: now scoped to ONE platform's own skip history. The internal logic below is
  // unchanged from S1179 -- only the counters it reads are per-platform instead of per-item.
  const isRetryEligible = (itemId: string, platform: string): boolean => {
    if (resync) return true;
    const skipKey = itemId + ':' + platform;
    const skipCount = skipCountByItemPlatform.get(skipKey) || 0;
    if (isDeterministicSkipReason(lastSkipReasonByItemPlatform.get(skipKey)) && skipCount >= DETERMINISTIC_SKIP_STOP_AFTER) return false;
    if (skipCount < MAX_REMOVAL_SKIP_ATTEMPTS) return true;
    // HARD STOP (2026-09-24, see REMOVAL_HARD_STOP_AFTER_ATTEMPTS above): past this much higher
    // threshold, stop offering a retry AT ALL when no remoteListingId has ever been captured for
    // this item+platform's live listing -- blind title-matching has had every reasonable chance
    // and a platform with no id-capture mechanism cannot do any better on attempt 11 than it did
    // on attempt 10. Still surfaced forever in needsManualReview below (skipCount >=
    // MAX_REMOVAL_SKIP_ATTEMPTS keeps flagging it) -- this only stops the automated retry loop,
    // it does not hide the item from the organizer/admin.
    // 2026-10-25 (S-EXT-VINTED-HARD-STOP-REPROBE, utils/removalRetryGate.ts): past the hard stop
    // the item is re-probed once a day instead of never, and hourly again once a probe reports
    // 'listing_not_found' so the 3-report gone-listing confirmation can complete.
    // S1179: past the fast-fail cap, only retry again once the cooldown since the last
    // recorded skip has elapsed -- covers items that were dead-lettered before this fix
    // shipped (their lastAttemptAt is already well past the cooldown, so they're eligible
    // again on the very next poll) as well as future items that hit the cap going forward.
    return postCapRetryEligible({
      skipCount,
      hardStopAfter: REMOVAL_HARD_STOP_AFTER_ATTEMPTS,
      hasRemoteListingId: !!liveByItemPlatform.get(skipKey)?.remoteListingId,
      lastSkipReason: lastSkipReasonByItemPlatform.get(skipKey),
      lastSkipAt: lastSkipAtByItemPlatform.get(skipKey),
      now,
      cooldownMs: RETRY_COOLDOWN_MS,
    });
  };

  // BUG FIX 2026-09-04 (S-EXT-GETPENDINGREMOVALS-CROSS-PLATFORM-MASKING, Patrick-directed live
  // investigation -- Poshmark auto-removal "never fires" report). Root cause, confirmed live via
  // direct DB query against production (MarketplaceListingJob rows for item
  // cmtad5zdg001lqwgm7b21bfux, "Jimmy Buffett Coconut Telegraph Vinyl LP"): FACEBOOK POST/POSTED,
  // POSHMARK POST/POSTED, FACEBOOK REMOVE/REMOVED -- no Poshmark REMOVE row exists at all, the
  // Poshmark listing was never touched. `postedByItem`/`removedByItem` above are ITEM-level, not
  // platform-scoped: any single platform's successful REMOVE (here, Facebook's) added the item to
  // `removedByItem`, which excluded the WHOLE item from `stillPending` below -- silently hiding
  // Poshmark's still-live listing from this endpoint forever, with no error and no signal to the
  // organizer. `stillListedPlatformsByItem` above already computes the correct, per-platform
  // "is this platform's latest job still POST/POSTED" answer (used to build the `platforms` array
  // on each returned item) -- using it here too instead of the broken item-level sets.
  //
  // SECOND HALF OF THE SAME MASKING BUG (2026-09-04, same investigation): making `stillPending`
  // per-platform-correct was necessary but not sufficient -- the skip COUNTER was left item-level
  // in that same pass, so an item could pass this filter and still be withheld from the response
  // entirely by another platform's failures. Live evidence, same two items
  // (cmtad5zdg001lqwgm7b21bfux, cmtad6d53001sqwgm4t4eczs7): FACEBOOK POST/POSTED then FACEBOOK
  // REMOVE/REMOVED days earlier (Facebook genuinely done), then THREE FACEBOOK REMOVE/SKIPPED rows
  // created today inside four minutes -- 19:46, 19:48, 19:49 -- each "No confident match for this
  // listing on the page". Those three hit MAX_REMOVAL_SKIP_ATTEMPTS for the ITEM, so
  // isRetryEligible returned false and the whole item was dropped from `items` for a full
  // RETRY_COOLDOWN_MS, taking down POSHMARK POST/POSTED -- still live, and with no POSHMARK REMOVE
  // row of ANY kind on record, i.e. never attempted even once. Fixed on three fronts: the skip
  // maps above are keyed itemId:platform, isRetryEligible takes the platform, and each returned
  // item's `platforms` array is filtered to the still-listed platforms that are individually
  // retry-eligible (an item with no eligible platform left is omitted rather than returned with an
  // empty array, which would hand the extension an item with nothing to do). markItemRemovalSkipped
  // above now stamps `platform` on the SKIPPED row it writes -- without that, every skip still
  // lands on the FACEBOOK default and per-platform counting here is meaningless.
  const stillPending = soldItems.filter((i) => (stillListedPlatformsByItem.get(i.id) || []).length > 0);
  // `platforms` is additive -- fas-remove.js (Facebook's own consumer) only ever read
  // id/title and is unaffected. New per-platform consumers (background.js's generalized
  // multi-platform removal engine) use this to route each item to the right platform's own
  // removal tab instead of assuming Facebook.
  // 2026-09-04: retry eligibility is applied PER PLATFORM inside the `platforms` array, not to the
  // item as a whole. An item is returned only if at least one of its still-listed platforms is
  // itself eligible -- so Facebook burning its cap can no longer withhold Poshmark's live listing.
  // S-EXT-VINTED-REMOTE-LISTING-ID (2026-09-23): `listingRefs` is additive -- for each returned
  // platform whose LIVE (latest non-SKIPPED) POST/POSTED job carries a remoteListingId, that id
  // keyed by platform (e.g. { VINTED: '10025131218' }). Consumers that don't know the field ignore
  // it. fas-vinted.js uses it to open /items/<id> directly (still re-verifying URL id + exact title
  // before any delete) instead of the fragile exact-title wardrobe lookup.
  const listingRefsFor = (itemId: string, platforms: string[]): Record<string, string> => {
    const refs: Record<string, string> = {};
    for (const p of platforms) {
      const live = liveByItemPlatform.get(itemId + ':' + p);
      if (live && live.remoteListingId) {
        refs[p] = resolveListingRef(p, live.remoteListingId).remoteListingId || live.remoteListingId;
      }
    }
    return refs;
  };
  const items = stillPending
    .map((i) => {
      const platforms = (stillListedPlatformsByItem.get(i.id) || []).filter((p) => isRetryEligible(i.id, p));
      return { id: i.id, title: i.title, platforms, listingRefs: listingRefsFor(i.id, platforms) };
    })
    .filter((i) => i.platforms.length > 0);
  // S1179: still surfaced here for organizer visibility once an item crosses the cap, even
  // during the cooldown windows where it's also (periodically) back in `items` above -- this
  // is now a "heads up, this one's been stubborn" signal rather than "we've given up on this
  // forever". background.js's notifyManualReviewIfNew already dedupes notifications per id, so
  // an item cycling through cooldown retries doesn't re-spam the organizer.
  // 2026-09-04: an item needs manual review when ANY of its still-listed platforms has burned the
  // cap on its own. Response fields id/title/skipCount/lastErrorMessage are UNCHANGED -- they are
  // exactly what background.js's notifyManualReviewIfNew consumes -- and skipCount/lastErrorMessage
  // now report the worst-affected platform (highest skip count) for that item. `platforms` is
  // purely additive: the names of the platforms that are actually stuck.
  const needsManualReview: Array<{
    id: string;
    title: string;
    skipCount: number;
    lastErrorMessage: string | null;
    platforms: string[];
  }> = [];
  for (const i of stillPending) {
    const stuck = (stillListedPlatformsByItem.get(i.id) || [])
      .map((p) => ({ platform: p, skipCount: skipCountByItemPlatform.get(i.id + ':' + p) || 0 }))
      .filter((p) => p.skipCount >= MAX_REMOVAL_SKIP_ATTEMPTS)
      .sort((a, b) => b.skipCount - a.skipCount);
    if (!stuck.length) continue;
    needsManualReview.push({
      id: i.id,
      title: i.title,
      skipCount: stuck[0].skipCount,
      lastErrorMessage: lastSkipReasonByItemPlatform.get(i.id + ':' + stuck[0].platform) || null,
      platforms: stuck.map((p) => p.platform),
    });
  }

  // ---- COMPLIANCE-DRIVEN REMOVALS (added 2026-09-28, S-COMPLIANCE-STALE-PUBLISHED-DOT
  // companion fix) --------------------------------------------------------------------
  // Everything above only ever fires for items with status 'SOLD' -- this endpoint was built for
  // exactly one trigger, "this sold on another platform, take the rest down." There has never been
  // any mechanism that re-checks an already-PUBLISHED item against marketplaceEligibilityRules
  // after a new CATEGORY_BLOCKLIST rule ships. Real-world cost, live-caught by Patrick: a dagger
  // and a $50 Federal Reserve Note were pushed to Facebook before the FACEBOOK weapons/coin-
  // currency rules existed (S-FB-WEAPON-COIN-FIX-2026-09-03), got Patrick's Facebook account
  // flagged, and then sat showing a normal green "Published" dot on the Add Items page
  // indefinitely -- the rule that would have blocked them from ever being posted again had
  // nothing to say about listings that predated it (see itemChannelStatusService.ts's matching
  // fix for the dot itself). This section finds AVAILABLE items with a still-live extension-
  // platform listing that NOW fails checkEligibility for that platform, and feeds them into the
  // same `items` shape (an additive `reason` field distinguishes them from the sold-elsewhere
  // items above) so background.js's existing per-platform removal engine can take them down the
  // same way it already does for sold-elsewhere items -- no second removal pathway to build.
  const availableCandidateJobs = await prisma.marketplaceListingJob.findMany({
    where: {
      // 2026-10-11 (unpublish-withdraws-listings): also saleless inventory items (owned via Item.organizerId), because an
      // unpublished item of either kind must have its extension listings taken down (see the UNPUBLISHED branch below).
      item: { status: 'AVAILABLE', OR: [{ sale: { organizerId: organizer.id, deletedAt: null } }, { saleId: null, organizerId: organizer.id }] },
      platform: { in: VALID_LISTING_PLATFORMS },
    },
    select: { itemId: true, platform: true, action: true, status: true, createdAt: true, remoteListingId: true, lastAttemptAt: true, lastErrorMessage: true, syncedQuantity: true },
  });
  // 2026-10-27: live listings by the shared rule (services/liveListingState.ts), so a Poshmark Multi Item listing that sold some
  // units there is still pulled when the item becomes pickup-only, policy-ineligible or unpublished.
  const liveAvailableByItemPlatform = liveListingsByItemPlatform(availableCandidateJobs);
  // S-EXT-COMPLIANCE-REMOVAL-RETRY-CAP (2026-09-29): this path had NO skip cap or cooldown at all
  // (the SOLD path above has both). Live: 9 AVAILABLE items got ~90 REMOVE/SKIPPED rows each in ~28h
  // (~every 20min poll). Counters below feed complianceRetryEligible, same semantics as the SOLD
  // path's isRetryEligible: fast retries under MAX_REMOVAL_SKIP_ATTEMPTS, then 1h cooldown, then a
  // hard stop past REMOVAL_HARD_STOP_AFTER_ATTEMPTS when no remoteListingId was ever captured.
  const complianceSkipCount = new Map<string, number>();
  const complianceLastSkipAt = new Map<string, Date>();
  const complianceLastReason = new Map<string, string | null>();
  // Same rule as the sold-item computation above: a REMOVE/SKIPPED row is a failed removal attempt, not a state change
  // (the listing is still live), and 2026-10-30 only skips since the newest POST/POSTED count (utils/removalSkipStats.ts).
  for (const [sk, st] of removalSkipStatsByItemPlatform(availableCandidateJobs)) {
    complianceSkipCount.set(sk, st.count);
    complianceLastSkipAt.set(sk, st.lastActivityAt);
    complianceLastReason.set(sk, st.lastReason);
  }
  const stillLiveAvailablePlatformsByItem = livePlatformsByItem(liveAvailableByItemPlatform);

  const complianceItems: Array<{ id: string; title: string; platforms: string[]; listingRefs: Record<string, string>; reason: 'POLICY_INELIGIBLE' | 'UNPUBLISHED'; policyReasons?: Record<string, string>; deleteAllMatches?: boolean }> = [];
  // S-EXT-RESYNC-VERIFY (2026-09-30): AVAILABLE items whose Poshmark/Mercari listing FindA.Sale still
  // thinks is live. Only ever served on an organizer-initiated resync, and tagged RESYNC_VERIFY so the
  // content scripts LOOK for the listing but never delete it (see markItemRemovalSkipped's verifyOnly).
  const resyncVerifyCandidates = new Map<string, { title: string; platforms: string[] }>();
  if (stillLiveAvailablePlatformsByItem.size > 0) {
    const candidateItemIds = [...stillLiveAvailablePlatformsByItem.keys()];
    const candidateItems = await prisma.item.findMany({
      where: { id: { in: candidateItemIds } },
      select: {
        id: true, title: true, category: true, ebayCategoryName: true, ebayCategoryId: true, draftStatus: true,
        packageWeightOz: true, aiPackageWeightOz: true,
        packageLengthIn: true, packageWidthIn: true, packageHeightIn: true,
        ebayShippingOverride: true, // 2026-10-27: pickup-only is ineligible on shipping-only marketplaces, so live ones are pulled
      },
    });
    for (const it of candidateItems) {
      if (resync) {
        const vp = (stillLiveAvailablePlatformsByItem.get(it.id) || []).filter((p) => p === 'POSHMARK' || p === 'MERCARI');
        if (vp.length) resyncVerifyCandidates.set(it.id, { title: it.title, platforms: vp });
      }
      // packageLengthIn/WidthIn/HeightIn are Prisma Decimal on the Item model, not number --
      // EligibilityCheckItem wants plain numbers (same conversion ebayShippingResolver.ts already
      // does for the identical fields). aiPackageWeightOz/packageWeightOz are already plain Float
      // columns, no conversion needed.
      // 2026-10-17: same builder as the publish gates (ebayCategoryName || category), takedown-side (no new-listing-only gates).
      const eligibilityItem = { id: it.id, ...buildListingEligibilityItem(it, { forNewListing: false }) };
      const livePlatforms = stillLiveAvailablePlatformsByItem.get(it.id) || [];
      // 2026-10-11 (Patrick, unpublish-withdraws-listings): an item moved from Published back to Draft / Pending Review
      // must come down from EVERY marketplace. Nothing is queued when that happens; it is derived here: an AVAILABLE item
      // whose draftStatus is not PUBLISHED and whose latest (non-SKIPPED) job for a platform is POST/POSTED has that
      // listing served as a removal, reason 'UNPUBLISHED', through the same engine, skip caps and cooldowns as the
      // POLICY_INELIGIBLE takedowns. Idempotent (no rows written), cancelled by a re-publish before the extension acts,
      // and on /removed the normal REMOVE/REMOVED row is written, so a later re-publish can relist cleanly.
      const unpublished = it.draftStatus !== 'PUBLISHED';
      const nowIneligiblePlatforms = unpublished
        ? livePlatforms
        // 2026-12-24: our word filter never takes down a live, unsold Facebook listing; it only stops new posts and renewals.
        // Facebook removals are for items that sold, were deleted or were unpublished.
        : livePlatforms.filter(
            (p) => p !== 'FACEBOOK' && !checkEligibility(p as MarketplaceListingPlatform, eligibilityItem).eligible
          );
      if (nowIneligiblePlatforms.length === 0) continue;
      // Surface anything past the fast-fail cap for organizer visibility, same as the SOLD path.
      const stuckCompliance = nowIneligiblePlatforms
        .map((p) => ({ platform: p, skipCount: complianceSkipCount.get(it.id + ':' + p) || 0 }))
        .filter((p) => p.skipCount >= MAX_REMOVAL_SKIP_ATTEMPTS)
        .sort((a, b) => b.skipCount - a.skipCount);
      if (stuckCompliance.length) {
        needsManualReview.push({
          id: it.id,
          title: it.title,
          skipCount: stuckCompliance[0].skipCount,
          lastErrorMessage: complianceLastReason.get(it.id + ':' + stuckCompliance[0].platform) || null,
          platforms: stuckCompliance.map((p) => p.platform),
        });
      }
      const retryablePlatforms = nowIneligiblePlatforms.filter((p) => {
        if (resync) return true;
        const sk = it.id + ':' + p;
        const skipCount = complianceSkipCount.get(sk) || 0;
        if (isDeterministicSkipReason(complianceLastReason.get(sk)) && skipCount >= DETERMINISTIC_SKIP_STOP_AFTER) return false;
        if (skipCount < MAX_REMOVAL_SKIP_ATTEMPTS) return true;
        return postCapRetryEligible({
          skipCount,
          hardStopAfter: REMOVAL_HARD_STOP_AFTER_ATTEMPTS,
          hasRemoteListingId: !!liveAvailableByItemPlatform.get(sk)?.remoteListingId,
          lastSkipReason: complianceLastReason.get(sk),
          lastSkipAt: complianceLastSkipAt.get(sk),
          now,
          cooldownMs: RETRY_COOLDOWN_MS,
        });
      });
      if (retryablePlatforms.length === 0) continue;
      const refs: Record<string, string> = {};
      for (const p of retryablePlatforms) {
        const latest = liveAvailableByItemPlatform.get(it.id + ':' + p);
        if (latest?.remoteListingId) refs[p] = resolveListingRef(p, latest.remoteListingId).remoteListingId || latest.remoteListingId;
      }
      // 2026-10-17: per-platform rule reason string (additive, backwards compatible) so the extension can log WHY
      // a listing is coming down instead of calling every takedown "sold".
      const policyReasons: Record<string, string> = {};
      if (!unpublished) {
        for (const p of retryablePlatforms) {
          const r = checkEligibility(p as MarketplaceListingPlatform, eligibilityItem).reason;
          if (r) policyReasons[p] = r;
        }
      }
      complianceItems.push({ id: it.id, title: it.title, platforms: retryablePlatforms, listingRefs: refs, reason: unpublished ? 'UNPUBLISHED' : 'POLICY_INELIGIBLE', ...(Object.keys(policyReasons).length ? { policyReasons } : {}) });
    }
  }

  // ---- DELETED-ITEM REMOVALS (added 2026-09-28, item-delete-cross-marketplace-removal companion
  // fix) --------------------------------------------------------------------------------------
  // deleteItem (itemController.ts) hard-deletes the Item row immediately -- Patrick's question
  // ("what happens if i just delete an item that's already been pushed to ebay and other
  // marketplaces") surfaced that the extension-driven platforms (no removal API of their own)
  // had nothing at all keeping their listings' removal alive past that delete. deleteItem now
  // snapshots any still-live extension-platform listing into PendingListingRemoval (no FK to
  // Item -- see that table's own schema comment) before the delete; this section reads those
  // rows back and feeds them into the same `items`/`needsManualReview` shape SOLD_ELSEWHERE and
  // POLICY_INELIGIBLE items already use, tagged reason: 'ITEM_DELETED'. Simpler than the
  // sold-item pipeline above on purpose (no per-platform cooldown timer) -- deleted-item volume
  // is expected to be a small fraction of sold-item volume, so a flat MAX_REMOVAL_SKIP_ATTEMPTS
  // / REMOVAL_HARD_STOP_AFTER_ATTEMPTS gate (same two constants, same thresholds) gives the same
  // "don't retry forever, don't hide it either" guarantee without the added complexity.
  // markItemRemoved / markItemRemovalSkipped fall back to matching a PendingListingRemoval row
  // by id when the id in the request doesn't resolve to a real Item (see the
  // assertItemOwned-fails branch added to each) -- background.js needs no changes to call them,
  // since it already just POSTs whatever `id` this response handed it back.
  const deletedItemRows = await prisma.pendingListingRemoval.findMany({
    where: { organizerId: organizer.id },
  });
  // (2026-09-30) This gate used to be a flat skipCount < 10 with NO cooldown, so a deleted item's
  // removal was retried on every ~20 min poll (11 attempts in ~23h, live). Now the same shape as the
  // sold/compliance paths: 3 fast tries, then hourly, none at all for a deterministic reason after 2,
  // and a hard stop at REMOVAL_HARD_STOP_AFTER_ATTEMPTS when no listing id was ever captured.
  const deletedItemRetryable = deletedItemRows.filter((row) => {
    if (resync) return true;
    if (isDeterministicSkipReason(row.lastSkipReason) && row.skipCount >= DETERMINISTIC_SKIP_STOP_AFTER) return false;
    if (row.skipCount < MAX_REMOVAL_SKIP_ATTEMPTS) return true;
    return postCapRetryEligible({
      skipCount: row.skipCount,
      hardStopAfter: REMOVAL_HARD_STOP_AFTER_ATTEMPTS,
      hasRemoteListingId: !!row.remoteListingId,
      lastSkipReason: row.lastSkipReason,
      lastSkipAt: row.lastSkipAt,
      now,
      cooldownMs: RETRY_COOLDOWN_MS,
    });
  });
  const deletedItemStuck = deletedItemRows.filter((row) => row.skipCount >= MAX_REMOVAL_SKIP_ATTEMPTS);

  const complianceHandled = new Set(complianceItems.flatMap((c) => c.platforms.map((p) => c.id + ':' + p)));
  const verifyItems: Array<{ id: string; title: string; platforms: string[]; listingRefs: Record<string, string>; reason: 'RESYNC_VERIFY' }> = [];
  for (const [id, v] of resyncVerifyCandidates) {
    const platforms = v.platforms.filter((p) => !complianceHandled.has(id + ':' + p));
    // 1.0.75: carry the live listing id so a verify run can check it by id (extensions only ever LOOK on RESYNC_VERIFY, never delete).
    const refs: Record<string, string> = {};
    for (const p of platforms) {
      const latest = liveAvailableByItemPlatform.get(id + ':' + p);
      if (latest && latest.remoteListingId) {
        refs[p] = resolveListingRef(p, latest.remoteListingId).remoteListingId || latest.remoteListingId;
      }
    }
    if (platforms.length) verifyItems.push({ id, title: v.title, platforms, listingRefs: refs, reason: 'RESYNC_VERIFY' });
  }

  // S-EXT-DUPLICATE-POSTINGS (2026-09-30): two Craigslist postings existed for ONE deleted item and the
  // removal refused both ('ambiguous_duplicate_title'), retrying 11 times. When no OTHER AVAILABLE item
  // of this organizer shares the title, every posting carrying it belongs to the item being removed, so
  // the extension may delete all of them. Only ever set for removals (never RESYNC_VERIFY).
  const availableTitleRows = await prisma.item.findMany({
    where: { deletedAt: null, status: 'AVAILABLE', OR: [{ sale: { organizerId: organizer.id, deletedAt: null } }, { saleId: null, organizerId: organizer.id }] },
    select: { id: true, title: true },
  });
  const availableIdsByTitle = new Map<string, Set<string>>();
  for (const r of availableTitleRows) {
    const k = normalizeListingTitle(r.title);
    if (!availableIdsByTitle.has(k)) availableIdsByTitle.set(k, new Set());
    availableIdsByTitle.get(k)!.add(r.id);
  }
  const noOtherLiveItemWithTitle = (title: string, selfId: string | null): boolean => {
    const ids = availableIdsByTitle.get(normalizeListingTitle(title));
    if (!ids) return true;
    return [...ids].every((x) => x === selfId);
  };

  // 2026-09-30 per-marketplace pause: entries for a paused platform are held back here, AFTER every
  // retry/skip computation above, so a paused platform is never offered to the extension, no attempt is
  // made and no REMOVE/SKIPPED row is written (nothing is counted as a skip). They stay pending server-side
  // and are served again on the first poll after the organizer resumes. `pausedHeldBack` is informational.
  const paused = sanitizePausedPlatforms((organizer as any).pausedMarketplaces);
  // A build that does not ask for click permits is not handed Facebook work (routes/extension.ts marks it).
  const held = (req as any).fasNoFacebookPacing ? [...paused, 'FACEBOOK' as const] : paused;
  const allEntries = [
    ...items.map((i) => ({ ...i, reason: 'SOLD_ELSEWHERE' as const, deleteAllMatches: noOtherLiveItemWithTitle(i.title, i.id) })),
    ...complianceItems.map((c) => ({ ...c, deleteAllMatches: noOtherLiveItemWithTitle(c.title, c.id) })),
    ...deletedItemRetryable.map((row) => ({
      id: row.id,
      title: row.itemTitle,
      platforms: [row.platform] as string[],
      listingRefs: (row.remoteListingId ? { [row.platform]: resolveListingRef(row.platform, row.remoteListingId).remoteListingId || row.remoteListingId } : {}) as Record<string, string>,
      reason: 'ITEM_DELETED' as const,
      deleteAllMatches: noOtherLiveItemWithTitle(row.itemTitle, null),
    })),
    ...verifyItems,
  ];
  // Postings saved under a title of their own: send that title too, so removal can check it.
  const titled = (await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: allEntries.map((e) => e.id) }, platform: 'CRAIGSLIST', action: 'POST', remoteListingId: { contains: '#title=' } },
    select: { itemId: true, remoteListingId: true },
  })) ?? [];
  for (const e of allEntries as Array<{ id: string; listingRefs?: Record<string, string>; listingTitles?: Record<string, string> }>) {
    const row = titled.find((t) => t.itemId === e.id && extractRemoteId('CRAIGSLIST', t.remoteListingId) === e.listingRefs?.CRAIGSLIST);
    if (row) e.listingTitles = { CRAIGSLIST: postingTitleOf(row.remoteListingId) };
  }

  const pendingOut = applyPauseToRemovalEntries(allEntries, held);
  const reviewOut = applyPauseToRemovalEntries(
    [
      ...needsManualReview,
      ...deletedItemStuck.map((row) => ({
        id: row.id,
        title: row.itemTitle,
        skipCount: row.skipCount,
        lastErrorMessage: row.lastSkipReason,
        platforms: [row.platform] as string[],
      })),
    ],
    held,
  );

  // Removals go before renewals: the extension sends auto=1 when it removes on its own.
  if ((req as any).query?.auto === '1' && !held.includes('FACEBOOK')) {
    try {
      await noteRemovalsPending(organizer.id, pendingOut.kept.some((e: any) => e.platforms.includes('FACEBOOK')));
    } catch (err) {
      console.warn('[facebookPacing] could not note pending removals:', (err as Error)?.message || err);
    }
  }

  res.json({
    items: pendingOut.kept,
    needsManualReview: reviewOut.kept,
    pausedMarketplaces: paused,
    pausedHeldBack: pendingOut.heldBack,
  });
};

// POST /api/extension/items/:id/remote-listing-id — S-EXT-VINTED-REMOTE-LISTING-ID (2026-09-23).
// Vinted is fill-and-stop (the organizer clicks Vinted's own Upload), so markItemListed is always
// reported with remoteListingId: null and every VINTED POST/POSTED row had no listing id (30/30 on
// 2026-09-22). The extension now learns the numeric Vinted listing id AFTER the fact -- from the
// organizer's own /items/<id> page right after a fill, from their own wardrobe right after publish,
// or from the removal flow's unique exact-title wardrobe match -- and reports it here.
// Guards: authenticated organizer (route chain), item must belong to that organizer (404 otherwise,
// no existence leak), platform restricted to REMOTE_ID_FORMATS' keys, id must match that platform's
// own format, only the item's LIVE listing for that platform (latest non-SKIPPED row is POST/POSTED)
// is touched, and the id is only ever written when currently null (set-once; the write itself is
// conditional on remoteListingId: null so two racing reports cannot overwrite each other). An id
// already recorded on another of this organizer's live listings for the same platform is refused --
// one listing can never be attached to two FindA.Sale items.
// ADR-mercari-remote-listing-id-capture-2026-09-24: generalized from a bare NUMERIC_REMOTE_ID_PLATFORMS
// array + single shared /^\d{1,20}$/ regex (Vinted-only) to a per-platform format map, so Mercari gets
// the same after-the-fact capture mechanism -- Mercari's own id is scraped/normalized lowercase
// (mercRemItemIdFromHref in fas-mercari.js), e.g. 'm12345678', never bare digits like Vinted's.
// 2026-10-18: widened to every platform the edit engine targets by id (Facebook, Poshmark, Grailed, Craigslist, Gumtree AU), and the
// body may carry the posted URL (remoteListingUrl) instead of / alongside the bare id -- the id is parsed out of it.
const REMOTE_ID_FORMATS: Record<string, RegExp> = {
  VINTED: /^\d{1,20}$/, MERCARI: /^m\d{1,20}$/,
  FACEBOOK: /^\d{6,}$/, POSHMARK: /^[0-9a-f]{24}$/, GRAILED: /^\d{1,20}$/, CRAIGSLIST: /^\d{9,12}$/, GUMTREE_AU: /^\d{8,12}$/,
};
// getExtensionItems' craigslistRemoteListingId: the id on the item's latest CRAIGSLIST row when that row is the live POST/POSTED listing, else null.
export function craigslistSavedPostingId(latest: { action: string; status: string; remoteListingId: string | null } | undefined): string | null {
  if (!latest || latest.action !== 'POST' || latest.status !== 'POSTED' || !latest.remoteListingId) return null;
  return extractRemoteId('CRAIGSLIST', latest.remoteListingId) || null;
}
export const setItemRemoteListingId = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }

  const platformRaw = typeof req.body?.platform === 'string' ? req.body.platform.toUpperCase() : '';
  const bodyRemoteId = typeof req.body?.remoteListingId === 'string' ? req.body.remoteListingId.trim() : '';
  const bodyRemoteUrl = typeof req.body?.remoteListingUrl === 'string' ? req.body.remoteListingUrl.trim() : '';
  let remoteListingId = bodyRemoteId;
  if (REMOTE_ID_FORMATS[platformRaw] && !REMOTE_ID_FORMATS[platformRaw].test(remoteListingId)) {
    remoteListingId = extractRemoteId(platformRaw, bodyRemoteId) || extractRemoteId(platformRaw, bodyRemoteUrl);
  }
  if (!REMOTE_ID_FORMATS[platformRaw]?.test(remoteListingId)) {
    res.status(400).json({ message: 'Unsupported platform or invalid remoteListingId format', reason: 'unsupported_platform' });
    return;
  }
  const platform = platformRaw as MarketplaceListingPlatform;

  // Latest row for (item, platform), ignoring REMOVE/SKIPPED (a failed removal attempt, not a state
  // change -- same rule getPendingRemovals applies).
  const latest = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform, NOT: { action: 'REMOVE', status: 'SKIPPED' } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, action: true, status: true, remoteListingId: true, lastErrorMessage: true },
  });
  // 2026-10-27: a Poshmark Multi Item listing that sold some units there is still live; its POST row takes the id.
  const liveMulti = latest && !(latest.action === 'POST' && latest.status === 'POSTED') ? await liveListingAfterUnitSale(itemId, platform, latest) : null;
  const target = latest && latest.action === 'POST' && latest.status === 'POSTED'
    ? { id: latest.id, remoteListingId: latest.remoteListingId }
    : liveMulti ? { id: liveMulti.postRow.id, remoteListingId: liveMulti.postRow.remoteListingId ?? null } : null;
  if (!target) {
    res.status(409).json({ message: 'No live listing recorded for this item on this platform', reason: 'no_live_listing' });
    return;
  }
  if (target.remoteListingId) {
    if (target.remoteListingId === remoteListingId || extractRemoteId(platformRaw, target.remoteListingId) === remoteListingId) { res.json({ ok: true, unchanged: true }); return; }
    res.status(409).json({ message: 'A different listing id is already recorded', reason: 'already_set' });
    return;
  }

  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Item not found' }); return; }
  const clash = await prisma.marketplaceListingJob.findFirst({
    where: {
      platform,
      remoteListingId,
      action: 'POST',
      status: 'POSTED',
      itemId: { not: itemId },
      item: { OR: [{ sale: { organizerId: organizer.id } }, { saleId: null, organizerId: organizer.id, listingType: 'KIT' }] },
    },
    select: { id: true },
  });
  if (clash) {
    res.status(409).json({ message: 'That listing id is already recorded on another item', reason: 'id_in_use' });
    return;
  }

  // Craigslist / Gumtree AU keep the real URL when one was reported (their id-only URL cannot be rebuilt); everyone else stores the id.
  const toStore = pickStoredRemoteRef(platformRaw, { remoteListingId, remoteListingUrl: bodyRemoteUrl }) || remoteListingId;
  const updated = await prisma.marketplaceListingJob.updateMany({
    where: { id: target.id, remoteListingId: null },
    data: { remoteListingId: toStore },
  });
  if (updated.count !== 1) {
    res.status(409).json({ message: 'Listing id was set concurrently', reason: 'already_set' });
    return;
  }
  res.json({ ok: true });
};

// POST /api/extension/craigslist/live-postings  body: { postings: [{ postingId, title, href }] }
// The postings a complete, account-checked dashboard scan saw ACTIVE. See services/craigslistLivePostings.ts.
export const reportCraigslistLivePostings = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer not found' }); return; }

  const postings: SeenPosting[] = (Array.isArray(req.body?.postings) ? req.body.postings : [])
    .slice(0, 500)
    .filter((p: any) => p && typeof p.postingId === 'string' && typeof p.title === 'string')
    .map((p: any) => ({ postingId: p.postingId, title: String(p.title).slice(0, 200), href: typeof p.href === 'string' ? p.href.slice(0, 400) : '' }));
  if (!postings.length) { res.json({ ok: true, revived: [], stockLeft: [], unmatched: [] }); return; }

  const items = await prisma.item.findMany({
    where: { OR: [{ sale: { organizerId: organizer.id } }, { saleId: null, organizerId: organizer.id, listingType: 'KIT' }] },
    select: {
      id: true, title: true, status: true, stockTotal: true, stockSold: true,
      marketplaceJobs: {
        where: { platform: 'CRAIGSLIST' },
        select: { action: true, status: true, remoteListingId: true, lastErrorMessage: true, createdAt: true },
      },
    },
  });
  const plan = planRevivals(postings, items.map((i) => ({ ...i, rows: i.marketplaceJobs })));

  for (const r of plan.revive) {
    const remoteListingId = r.storedRef || pickStoredRemoteRef('CRAIGSLIST', { remoteListingId: r.postingId, remoteListingUrl: r.href }) || r.postingId;
    await prisma.marketplaceListingJob.create({
      data: { itemId: r.itemId, action: 'POST', status: 'POSTED', platform: 'CRAIGSLIST', remoteListingId, lastErrorMessage: SEEN_LIVE_MARKER },
    });
  }
  res.json({ ok: true, revived: plan.revive.map((r) => r.itemId), stockLeft: plan.stockLeft, unmatched: plan.unmatched });
};

// POST /api/extension/vinted-sold -- S-EXT-VINTED-SOLD-DETECT (2026-09-23). fas-vinted.js reads the
// organizer's own Vinted wardrobe (same-origin API, their own session) and reports every listing
// Vinted shows as sold (is_closed + item_closing_action 'sold') as { vintedId, title }. Each entry is
// resolved ONLY against the calling organizer's items (VINTED job remoteListingId first, then a
// unique normalized-title match; ambiguous titles are never guessed) and committed through the
// same shared sale helper as markItemSoldOnFacebook / internal mark-item-sold-elsewhere, with
// lastSoldVia 'VINTED'. The item's own VINTED listing record is closed (REMOVE/REMOVED) first so
// the cross-platform removal engine never tries to delete the listing that just sold on Vinted;
// every other still-posted platform then shows up in getPendingRemovals as usual.
// See services/vintedSoldDetectionService.ts. Idempotent: a repeat report returns alreadySold.
export const reportVintedSold = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  const raw = req.body?.items;
  if (!Array.isArray(raw)) { res.status(400).json({ message: 'items must be an array', reason: 'invalid_items' }); return; }
  if (raw.length > VINTED_SOLD_MAX_ENTRIES) {
    res.status(400).json({ message: 'Too many items in one report', reason: 'too_many_items' });
    return;
  }
  const entries = sanitizeVintedSoldEntries(raw);
  try {
    const results = await processVintedSoldReport(organizer.id, entries);
    const summary: Record<string, number> = { sold: 0, alreadySold: 0, notAvailable: 0, ambiguous: 0, notFound: 0, error: 0 };
    for (const r of results) summary[r.result] = (summary[r.result] || 0) + 1;
    // S-VINTED-BUNDLE-SALE: only LEGACY bundle notices (no Vinted conversation id) are closed by a wardrobe report.
    // A notice that carries a conversation id is closed solely by POST /extension/vinted-bundle-orders/report, once
    // every item of that bundle has been resolved (a wardrobe report alone cannot prove that).
    if (summary.sold) await acknowledgeLegacyVintedBundleSales(userId);
    if (summary.sold || summary.ambiguous || summary.error) {
      console.log('[VintedSoldDetection]', JSON.stringify({ organizerId: organizer.id, received: raw.length, accepted: entries.length, summary }));
    }
    res.json({ ok: true, results, summary });
  } catch (err: any) {
    console.error('[VintedSoldDetection] report failed:', err?.message || err);
    res.status(500).json({ message: 'Vinted sold report failed' });
  }
};

// POST /api/extension/vinted-live { complete: true, listings: [{ vintedId, title, state }] } -- the whole Vinted wardrobe, sent
// after its sales were handled. See services/vintedLiveListings.ts.
export const reportVintedLive = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  if (req.body?.complete !== true || !Array.isArray(req.body?.listings)) { res.status(400).json({ message: 'A complete list of listings is required', reason: 'invalid_listings' }); return; }
  try {
    const plan = await recordVintedLive(organizer.id, userId, sanitizeVintedListings(req.body.listings));
    const summary = { closed: plan.close.length, added: plan.add.length, hidden: plan.hidden.length, ...(plan.refused ? { refused: plan.refused } : {}) };
    console.log('[VintedLive]', JSON.stringify({ organizerId: organizer.id, listings: req.body.listings.length, ...summary, closedItems: plan.close.map((c) => c.itemId), addedItems: plan.add.map((a) => a.itemId) }));
    res.json({ ok: true, summary });
  } catch (err: any) {
    console.error('[VintedLive] report failed:', err?.message || err);
    res.status(500).json({ message: 'Vinted listing report failed' });
  }
};

// POST /api/extension/vinted-bundle-orders/report -- automatic Vinted BUNDLE reconciliation (2026-10-12).
// fas-vinted.js reads the bundle order from Vinted itself (the conversation id served by pending-sold-checks as
// vintedBundleOrders[]) and reports the Vinted item ids here: { noticeId, conversationId, items: [{ vintedId, title }],
// readFailed? }. Each item is matched ONLY against the caller's own items (VINTED job remoteListingId, then unique
// title) and committed through the same sale path as a single Vinted sale; the notice closes only when every item of
// the bundle (the email's item count) resolved, otherwise it stays open and the next sold-check retries.
// See services/vintedBundleOrderService.ts. Idempotent.
export const reportVintedBundleOrderItems = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  const noticeId = typeof req.body?.noticeId === 'string' ? req.body.noticeId.trim().slice(0, 64) : '';
  if (!noticeId) { res.status(400).json({ message: 'noticeId required', reason: 'invalid_notice' }); return; }
  const conversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId.trim().slice(0, 24) : null;
  try {
    const outcome = await reportVintedBundleOrder({
      userId,
      organizerId: organizer.id,
      noticeId,
      conversationId,
      items: req.body?.items,
      readFailed: req.body?.readFailed === true,
      failReason: req.body?.failReason,
    });
    if (outcome.status === 'notFound') { res.status(404).json({ message: 'Bundle notice not found', reason: 'not_found' }); return; }
    if (outcome.status === 'rejected') { res.status(400).json({ message: 'Bundle report refused', reason: outcome.reason }); return; }
    res.json({ ok: true, ...outcome });
  } catch (err: any) {
    console.error('[VintedBundleOrder] report failed:', err?.message || err);
    res.status(500).json({ message: 'Vinted bundle report failed' });
  }
};

// GET /api/extension/pending-updates — ADR-086: items whose FindA.Sale price has drifted from
// the price last successfully synced to their live Facebook post. Same "poll, not push" pattern
// as getPendingRemovals (Facebook has no API for a live edit either) -- pure read composed from
// Item.price / Item.marketplaceListedPrice / MarketplaceListingJob, no queued job created.
// FAIL-CLOSED per legal condition 2 (non-negotiable): any item without a confirmed
// remoteListingId is skipped entirely, never returned here -- there is no acceptable fuzzy
// fallback for a price EDIT the way removal has a title-match fallback (editing the wrong live
// listing shows a real buyer the wrong price with no undo, a strictly worse failure mode).
export const getPendingUpdates = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({ where: { userId } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  // 2026-09-30 per-marketplace pause: this is the Facebook price-sync queue.
  if (isPlatformPaused((organizer as any).pausedMarketplaces, 'FACEBOOK')) { res.json({ items: [], paused: true }); return; }

  // Mirrors getExtensionItems' base item-list filter (status AVAILABLE, excluding DONT_LIST via
  // the same NULL-safe OR -- see the 2026-07-16 fix comment above) so a sold/removed/do-not-list
  // item can never surface here.
  // 2026-10-23 defense in depth (lib/publishGate.ts): the organizer is the signed-in account (looked up by userId), so
  // when that account cannot publish (unverified email, not admin) nothing of theirs is listed on any marketplace.
  const ownerCanPublish = await actorCanPublish(req.user);
  const items = await prisma.item.findMany({
    where: {
      // 2026-07-26 (S1169): sale.deletedAt filter -- see matching comment in getExtensionItems.
      AND: [{ OR: organizerListableScope(organizer.id) }, ...(ownerCanPublish ? [] : [{ id: { in: [] as string[] } }])], // sale items + the organizer's saleless kits
      status: 'AVAILABLE',
      draftStatus: 'PUBLISHED', // 2026-10-11: a Draft / Pending Review item is never listed, price-synced or renewed on a marketplace
      OR: [
        { ebayShippingOverride: null },
        { ebayShippingOverride: { not: 'DONT_LIST' } },
        { listingType: 'KIT' }, // a one-off kit the organizer listed on purpose keeps its price and count in sync
      ],
    },
    select: { id: true, title: true, price: true, marketplaceListedPrice: true, stockTotal: true, stockSold: true },
  });
  if (!items.length) { res.json({ items: [] }); return; }

  const itemIds = items.map((i) => i.id);
  const jobs = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, action: true, status: true, remoteListingId: true, createdAt: true, platform: true, syncedQuantity: true, lastErrorMessage: true },
    orderBy: { createdAt: 'desc' },
  });
  // 2026-10-27 (services/liveListingState.ts): this is the FACEBOOK edit queue, so liveness, the listing id and the confirmed
  // quantity all come from the item's live FACEBOOK listing. It used to be item-level (any POST row on any platform, and no
  // REMOVE/REMOVED row on any platform ever), so a Poshmark unit sale's REMOVE row (or any removal elsewhere) stopped Facebook
  // price and quantity sync for the item, and an item live only on another market was offered with that market's listing id.
  const liveFacebook = liveListingsByItemPlatform(jobs.filter((j) => j.platform === 'FACEBOOK'));
  const liveFacebookItemIds = new Set<string>();
  const remoteListingIdByItem = new Map<string, string | null>();
  // QUANTITY DRIFT (2026-10-13): the quantity last confirmed on this item's live FACEBOOK listing (null = never recorded, read as 1).
  const syncedQtyByItem = new Map<string, number | null>();
  for (const [key, live] of liveFacebook) {
    const itemId = key.slice(0, key.lastIndexOf(':'));
    liveFacebookItemIds.add(itemId);
    remoteListingIdByItem.set(itemId, live.remoteListingId);
    syncedQtyByItem.set(itemId, live.postRow.syncedQuantity ?? null);
  }

  // An entry is due when the PRICE drifted (unchanged rule) OR the one stock number differs from the quantity last confirmed on the
  // Facebook listing (a component sale that only shrank a kit, a sale elsewhere of a multi-unit item). markItemPriceSynced clears both.
  const quantityDrifted = (it: { id: string; stockTotal: number | null; stockSold: number }): boolean =>
    syncedQtyByItem.has(it.id) && (syncedQtyByItem.get(it.id) ?? 1) !== stockRemainingOf(it);
  // No recorded price is not a price change (it would queue an edit for every listing at once). Record today's price as the
  // starting point so the next real change is picked up.
  const priceDrifted = (it: { price: number | null; marketplaceListedPrice: number | null }): boolean =>
    it.price != null && it.marketplaceListedPrice != null && Math.round(it.price) !== it.marketplaceListedPrice;
  for (const it of items) {
    if (!liveFacebookItemIds.has(it.id) || it.price == null || it.marketplaceListedPrice != null) continue;
    try {
      await prisma.item.updateMany({ where: { id: it.id, marketplaceListedPrice: null }, data: { marketplaceListedPrice: Math.round(it.price) } });
    } catch { /* recorded on a later check */ }
  }

  const dueItems = items
    .filter((it) => liveFacebookItemIds.has(it.id))
    .filter((it) => it.price != null && (priceDrifted(it) || quantityDrifted(it)))
    .sort((a, b) => (b.price as number) - (a.price as number)); // the extension takes a few an hour from the top
  const extras = await loadListingExtras(dueItems.map((i) => i.id));
  const pending = dueItems
    .map((it) => {
      // 2026-10-18: the stored value may be Facebook's full post URL; the edit engine wants the bare item id (and a URL alongside).
      const ref = resolveListingRef('FACEBOOK', remoteListingIdByItem.get(it.id));
      return {
      id: it.id,
      title: it.title,
      newPrice: Math.round(it.price as number),
      remoteListingId: ref.remoteListingId || null,
      ...(ref.remoteListingUrl ? { remoteListingUrl: ref.remoteListingUrl } : {}),
      priceDrift: priceDrifted(it),
      quantityDrift: quantityDrifted(it),
      quantity: stockRemainingOf(it),
      ...listingExtraFields(extras.get(it.id)),
      };
    })
    // Fail-closed: skip any item without a confirmed remoteListingId (legal condition 2).
    .filter((it) => !!it.remoteListingId);

  res.json({ items: pending });
};

// POST /api/extension/items/:id/price-synced — ADR-086: record that this item's current price
// was successfully pushed to its live Facebook post. Reads the item's price fresh from the DB
// (never trusts a client-supplied value) and does not touch MarketplaceListingJob -- a price
// sync is a recurring "is FB currently out of date" check, not a one-time queued job.
export const markItemPriceSynced = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }

  const item = await prisma.item.findUnique({ where: { id: itemId }, select: { price: true, stockTotal: true, stockSold: true } });
  if (!item || item.price == null) { res.status(404).json({ message: 'Item not found' }); return; }

  await prisma.item.update({
    where: { id: itemId },
    data: { marketplaceListedPrice: Math.round(item.price) },
  });
  // 2026-10-13: the same confirmation records the quantity now shown on the live Facebook listing (read fresh, never client-supplied).
  await stampSyncedQuantity(itemId, 'FACEBOOK', stockRemainingOf(item as any));
  res.json({ ok: true });
};

// Items live on Facebook whose price there is on record as different from the item's price now.
type FacebookJobRow = Parameters<typeof liveListingsByItemPlatform>[0][number];
async function loadFacebookPriceDrift(organizerId: string, jobs?: readonly FacebookJobRow[]) {
  const items = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizerId), status: 'AVAILABLE', draftStatus: 'PUBLISHED' },
    select: { id: true, title: true, price: true, marketplaceListedPrice: true },
  });
  const changed = items.filter((i) => i.price != null && i.marketplaceListedPrice != null && Math.round(i.price) !== i.marketplaceListedPrice);
  if (!changed.length) return { drifted: [] };
  const changedIds = changed.map((i) => i.id);
  const facebookJobs = (jobs ?? await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: changedIds }, platform: 'FACEBOOK' },
    select: { itemId: true, action: true, status: true, createdAt: true, platform: true, lastErrorMessage: true, syncedQuantity: true },
  })).filter((j) => j.platform === 'FACEBOOK');
  const live = liveListingsByItemPlatform(facebookJobs);
  const refRows = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: changedIds }, platform: 'FACEBOOK', action: 'POST', status: 'POSTED' },
    select: { itemId: true, remoteListingId: true },
    orderBy: { createdAt: 'desc' },
  });
  const drifted = changed.filter((i) => live.has(`${i.id}:FACEBOOK`)).map((i) => ({
    id: i.id,
    title: i.title,
    listedPrice: i.marketplaceListedPrice as number,
    newPrice: Math.round(i.price as number),
    hasListingId: !!resolveListingRef('FACEBOOK', refRows.find((r) => r.itemId === i.id)?.remoteListingId).remoteListingId,
  }));
  return { drifted };
}

// POST /api/extension/facebook-prices (the extension, after a full read of the organizer's selling page: title, price and
// listing id) and POST /api/organizers/me/facebook-prices (the web card's "I changed it": itemId + price). For every item live
// on Facebook this records what the listing really shows:
//  - the price, so a listing that never got a price change is seen as behind (and one changed by hand is not);
//  - the listing id when none is saved, or the saved one is no longer on the page (relisted by hand). Without it
//    getPendingUpdates fails closed and no price change ever reaches Facebook.
// A listing that is behind is then edited by the extension like any later price change, a few an hour (LIMITS.FACEBOOK in
// fas-edit-core.js), never all at once.
export const reportFacebookPrices = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  const entries = sanitizeFacebookPrices(req.body?.listings);
  if (!entries.length) { res.json({ matched: 0, corrected: 0, linked: 0 }); return; }

  const items = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizer.id), status: 'AVAILABLE', draftStatus: 'PUBLISHED' },
    select: { id: true, title: true, price: true, marketplaceListedPrice: true, stockTotal: true, stockSold: true },
  });
  const rows = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: items.map((i) => i.id) }, platform: 'FACEBOOK' },
    select: { id: true, itemId: true, action: true, status: true, createdAt: true, platform: true, lastErrorMessage: true, syncedQuantity: true, remoteListingId: true },
  });
  const live = liveListingsByItemPlatform(rows);
  const savedId = (itemId: string): string | null => resolveListingRef('FACEBOOK', live.get(`${itemId}:FACEBOOK`)?.remoteListingId).remoteListingId || null;
  const takenIds = new Set(items.map((i) => savedId(i.id)).filter(Boolean));
  const shown = matchFacebookPrices(items.map((i) => ({ id: i.id, title: i.title, listingId: savedId(i.id) })), entries);
  let matched = 0;
  let corrected = 0;
  let linked = 0;
  for (const it of items) {
    const listing = live.get(`${it.id}:FACEBOOK`);
    const seen = shown.get(it.id);
    if (!listing || !seen || it.price == null) continue;
    // Read first, link after: the recorded price must be the real one before the item can be queued for an edit.
    if (seen.price !== it.marketplaceListedPrice) {
      // The recorded price is part of the condition, so a listing posted meanwhile keeps the price it was posted at.
      const r = await prisma.item.updateMany({ where: { id: it.id, marketplaceListedPrice: it.marketplaceListedPrice }, data: { marketplaceListedPrice: seen.price } });
      if (!r.count) continue;
      if (seen.price === Math.round(it.price)) matched += 1; else corrected += 1;
    }
    // seen.listingId is the saved id itself whenever that listing is on the page (it is matched first).
    if (seen.listingId && seen.listingId !== savedId(it.id) && !takenIds.has(seen.listingId) && listing.postRow.id) {
      // A quantity never recorded is not a quantity change: today's stock is the starting point, as for the price.
      const quantity = listing.postRow.syncedQuantity == null ? { syncedQuantity: stockRemainingOf(it) } : {};
      const r = await prisma.marketplaceListingJob.updateMany({ where: { id: listing.postRow.id, remoteListingId: listing.remoteListingId }, data: { remoteListingId: seen.listingId, ...quantity } });
      if (r.count) { linked += 1; takenIds.add(seen.listingId); }
    }
  }
  res.json({ matched, corrected, linked });
};

// GET /api/extension/pending-sold-checks — items currently AVAILABLE that this extension
// actually posted LIVE to Facebook Marketplace (MarketplaceListingJob action=POST/POSTED,
// not yet action=REMOVE/REMOVED) -- candidates for the content script's reverse-direction
// scan (fas-remove.js): "did one of MY live FB listings quietly flip to Sold on Facebook's
// own UI, with FindA.Sale never told?" Facebook has no webhook/API for this, same "poll a DOM
// signal" gap as pending-removals/pending-updates above.
//
// Deliberately gated on MarketplaceListingJob (the exact postedByItem/removedByItem
// computation getExtensionItems already does for its `marketplaceListed` flag, and the same
// set getPendingRemovals filters `stillPending` against) rather than the passive
// Item.fbExportedAt column. fbExportedAt only means "was included in a CSV/XLSX Marketplace
// export" at some point in the past -- it says nothing about whether a live Facebook listing
// currently exists to go check, and using it here would hand the content script titles to
// search for that may never have actually been posted (or were posted then removed), wasting
// scan cycles and risking a coincidental title collision on an unrelated FB listing. Only an
// item this extension itself confirmed POSTED (and not yet REMOVED) can plausibly show up as
// a Sold card on facebook.com/marketplace/you/selling.
export const getPendingSoldChecks = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({ where: { userId } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  // S-VINTED-BUNDLE-SALE (2026-10-11): extra flag the Vinted content script reads (via the
  // getFacebookSoldChecks passthrough) to force an early wardrobe sold-check after a bundle email.
  const vintedSoldCheckRequested = await hasPendingVintedBundleSale(userId);
  // 2026-10-12: open bundle orders (notice id + Vinted order conversation id + price + item count) the extension
  // reconciles automatically from Vinted's own order data. See vintedBundleOrderService.ts.
  const vintedBundleOrders = await listOpenVintedBundleOrders(userId);

  // 2026-09-30 per-marketplace pause: this is the Facebook sold-detection poll.
  if (isPlatformPaused((organizer as any).pausedMarketplaces, 'FACEBOOK')) { res.json({ items: [], paused: true, vintedSoldCheckRequested, vintedBundleOrders }); return; }

  const availableItems = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizer.id), status: 'AVAILABLE', draftStatus: 'PUBLISHED' }, // 2026-10-11: unpublished items are never re-renewed / re-checked on a marketplace
    select: { id: true, title: true },
  });
  if (!availableItems.length) { res.json({ items: [], vintedSoldCheckRequested, vintedBundleOrders }); return; }

  const itemIds = availableItems.map((i) => i.id);
  const jobs = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, action: true, status: true, platform: true, createdAt: true },
  });
  // 2026-10-27 (services/liveListingState.ts): an item with a live FACEBOOK listing (this is the Facebook sold-detection poll).
  // It used to be item-level (any POST anywhere, no REMOVE anywhere), so a removal or unit sale on another market hid it.
  const liveFacebook = livePlatformsByItem(liveListingsByItemPlatform(jobs.filter((j) => j.platform === 'FACEBOOK')));

  const liveItems = availableItems.filter((i) => liveFacebook.has(i.id)
    && !closedByOurExtension(i.id, jobs.filter((j) => j.itemId === i.id && j.platform === 'FACEBOOK' && j.action === 'POST').map((j) => j.createdAt).sort((a, b) => b.getTime() - a.getTime())[0]));
  const soldCheckExtras = await loadListingExtras(liveItems.map((i) => i.id));
  const items = liveItems.map((i) => ({ id: i.id, title: i.title, ...listingExtraFields(soldCheckExtras.get(i.id)) }));

  res.json({ items, vintedSoldCheckRequested, vintedBundleOrders });
};

// GET /api/extension/pending-renewals -- ADR-100 (2026-08-06/07): items this extension posted
// to Facebook or Craigslist (MarketplaceListingJob action=POST/POSTED, not yet
// action=REMOVE/REMOVED) whose per-platform renewDueAt has arrived (within
// RENEWAL_NOTIFY_LEAD_TIME_DAYS). Same postedByItem/removedByItem set-difference shape as
// getPendingSoldChecks above -- deliberately not a fourth divergent computation of "is this
// item's listing still live." saleId is included (unlike getPendingSoldChecks) so the
// extension's renewal notification can deep-link straight to the item's sale page.
//
// Consumed two ways by background.js's renewal alarm (extension/background.js):
// - fasAutoRenew toggle OFF (default): notify-only, organizer renews manually (ADR-100 §5).
// - fasAutoRenew toggle ON: background.js separately calls GET /extension/items for full
//   item fields (title/price/description/photos/etc.) and cross-references by id here to
//   build a fresh posting queue, reusing fas-content.js/fas-craigslist.js's EXISTING posting
//   flow rather than duplicating it (ADR-100 §8 amendment).
export const getPendingRenewals = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({ where: { userId } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  // category/ebayCategoryId added for the Facebook Commerce Policy gate below (coins/currency)
  // -- defense against a LEGACY/grandfathered item that already has a FACEBOOK POST/POSTED
  // MarketplaceListingJob row from before this gate existed (markItemListed now refuses to
  // create new ones, but pre-existing rows are untouched data, not retroactively cleaned up
  // here). Without this filter, auto-renew would keep refreshing/reposting an already-live
  // Facebook coin listing forever.
  const computed = await computeRenewals(organizer.id, (organizer as any).pausedMarketplaces);
  const noFacebook = (req as any).fasNoFacebookPacing === true;
  res.json({
    items: noFacebook ? computed.items.filter((i) => i.platform !== 'FACEBOOK') : computed.items,
    needsManualReview: computed.needsManualReview,
  });
};

// Listings due for renewal. Facebook items whose renewal failed wait 7 days, stop after 3 failures (listed for manual
// review) and sort behind items that have not failed, so one bad item never holds up the rest.
async function computeRenewals(organizerId: string, pausedMarketplaces: string[] | null | undefined) {
  const none = { items: [] as Array<{ id: string; title: string; saleId: string | null; platform: MarketplaceRenewalPlatform; renewDueAt: string }>, needsManualReview: [] as Array<{ id: string; title: string; failures: number; reason: string | null }> };
  const availableItems = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizerId), status: 'AVAILABLE', draftStatus: 'PUBLISHED' }, // 2026-10-11: unpublished items are never re-renewed / re-checked on a marketplace
    select: { id: true, title: true, saleId: true, category: true, ebayCategoryName: true, ebayCategoryId: true },
  });
  if (!availableItems.length) return none;
  const availableItemById = new Map(availableItems.map((i) => [i.id, i]));

  const itemIds = availableItems.map((i) => i.id);
  const jobs = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, action: true, status: true, platform: true, renewDueAt: true, createdAt: true, lastErrorMessage: true },
    orderBy: { createdAt: 'desc' },
  });
  // jobs is ordered createdAt desc, so the first POST/POSTED row seen per item is the most
  // recent one -- only set it once so an older renewal job can't overwrite a newer renewDueAt
  // (same "first-seen wins under desc order" idiom getPendingUpdates uses for remoteListingId).
  // 2026-10-27 (services/liveListingState.ts): one entry per LIVE listing on a renewal platform (Facebook, Craigslist, Gumtree AU).
  // An item due on two platforms is returned once for each. Keeping only the earliest per item let a due Craigslist listing
  // hide the same item's Facebook renewal for good.
  const renewals: Array<{ itemId: string; platform: MarketplaceRenewalPlatform; renewDueAt: Date | null }> = [];
  for (const [key, live] of liveListingsByItemPlatform(jobs)) {
    const sep = key.lastIndexOf(':');
    const itemId = key.slice(0, sep);
    const platform = key.slice(sep + 1) as MarketplaceListingPlatform;
    if (!isRenewalEligiblePlatform(platform)) continue;
    renewals.push({ itemId, platform, renewDueAt: live.postRow.renewDueAt ?? null });
  }

  const dueThreshold = Date.now() + RENEWAL_NOTIFY_LEAD_TIME_DAYS * 24 * 60 * 60 * 1000;
  const items = renewals
    .filter((r) => availableItemById.has(r.itemId))
    .map((r) => {
      const i = availableItemById.get(r.itemId)!;
      return { id: i.id, title: i.title, saleId: i.saleId, platform: r.platform, renewDueAt: r.renewDueAt };
    })
    // renewDueAt is null for every pre-ADR-100 row (no backfill, ADR-100 §7 Q4) -- such items
    // simply never surface a renewal nudge until a fresh POST row is written for them.
    .filter((i) => i.renewDueAt != null && i.renewDueAt.getTime() <= dueThreshold)
    // 2026-09-30 per-marketplace pause: never nudge/auto-renew a paused platform's listing.
    .filter((i) => !isPlatformPaused(pausedMarketplaces, i.platform))
    // Facebook Commerce Policy gate (coins/currency) -- see comment on availableItems' select
    // above. Only excludes platform === 'FACEBOOK'; a coin/currency item due for renewal on
    // Craigslist or Gumtree AU is unaffected.
    .filter((i) => {
      if (i.platform !== 'FACEBOOK') return true;
      if (closedByOurExtension(i.id, jobs.filter((j) => j.itemId === i.id && j.platform === 'FACEBOOK' && j.action === 'POST').map((j) => j.createdAt).sort((a, b) => b.getTime() - a.getTime())[0])) return false;
      const full = availableItemById.get(i.id);
      return !full || !isFacebookRestrictedItem(full.ebayCategoryName || full.category, full.ebayCategoryId, full.title);
    })
    .map((i) => ({ id: i.id, title: i.title, saleId: i.saleId, platform: i.platform, renewDueAt: (i.renewDueAt as Date).toISOString() }));

  const rows = await renewalRows(organizerId, items.filter((i) => i.platform === 'FACEBOOK').map((i) => i.id));
  const failed = new Map<string, number>();
  const needsManualReview: typeof none.needsManualReview = [];
  const due = items.filter((i) => {
    if (i.platform !== 'FACEBOOK') return true;
    const postedAt = jobs.filter((j) => j.itemId === i.id && j.platform === 'FACEBOOK' && j.action === 'POST').map((j) => j.createdAt).sort((a, b) => b.getTime() - a.getTime())[0];
    const state = renewalFailureState(rows.filter((r) => r.itemId === i.id), postedAt ?? null);
    if (!state.failures) return true;
    failed.set(i.id, state.failures);
    if (state.failures >= RENEW_MAX_FAILURES) {
      needsManualReview.push({ id: i.id, title: i.title, failures: state.failures, reason: state.reason });
      return false;
    }
    return !state.lastFailedAt || Date.now() - state.lastFailedAt.getTime() >= RENEW_RETRY_MS;
  });
  const failuresOf = (i: { id: string; platform: string }) => (i.platform === 'FACEBOOK' ? failed.get(i.id) || 0 : 0);
  due.sort((a, b) => failuresOf(a) - failuresOf(b) || a.renewDueAt.localeCompare(b.renewDueAt));
  return { items: due, needsManualReview };
}

async function pacingOrganizer(req: AuthRequest, res: Response) {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return null; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true, timezone: true, pausedMarketplaces: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return null; }
  return { ...organizer, userId };
}

// GET /api/extension/facebook-pace -- may an action be permitted now? Consumes nothing.
export const getFacebookPace = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizer = await pacingOrganizer(req, res);
  if (!organizer) return;
  if (isPlatformPaused(organizer.pausedMarketplaces, 'FACEBOOK')) { res.json({ allowedNow: false, reason: 'paused', retryAfterMs: 0, remainingToday: 0 }); return; }
  const action = req.query?.action === 'RENEW' ? 'RENEW' : req.query?.action === 'REMOVE' ? 'REMOVE' : undefined;
  res.json(await paceStatus(organizer.id, organizer.timezone, new Date(), action));
};

// POST /api/extension/items/:id/facebook-permit  body: { action: 'REMOVE'|'RENEW', step?: 'continue', browserId }
export const requestFacebookPermit = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizer = await pacingOrganizer(req, res);
  if (!organizer) return;
  const itemId = req.params.id;
  const action = req.body?.action;
  const browserId = typeof req.body?.browserId === 'string' ? req.body.browserId.slice(0, 64) : '';
  if ((action !== 'REMOVE' && action !== 'RENEW') || !browserId) { res.status(400).json({ message: 'action and browserId required' }); return; }
  // Same reach as the removal list: any item of this organizer, with or without a sale.
  let owned = !!(await prisma.item.findFirst({
    where: { id: itemId, OR: [{ sale: { organizerId: organizer.id } }, { saleId: null, organizerId: organizer.id }] },
    select: { id: true },
  }));
  // A removal can also name a deleted item's pending-removal row.
  if (!owned && action === 'REMOVE') {
    owned = !!(await prisma.pendingListingRemoval.findFirst({ where: { id: itemId, organizerId: organizer.id }, select: { id: true } }));
  }
  if (!owned) { res.status(404).json({ message: 'Item not found' }); return; }
  const refuse = (reason: string) => { res.json({ granted: false, reason, retryAfterMs: 0 }); };
  if (isPlatformPaused(organizer.pausedMarketplaces, 'FACEBOOK')) { refuse('paused'); return; }
  const step = req.body?.step === 'continue' ? 'continue' : 'begin';
  if (action === 'RENEW' && step === 'begin') {
    const due = await computeRenewals(organizer.id, organizer.pausedMarketplaces);
    if (!due.items.some((i) => i.id === itemId && i.platform === 'FACEBOOK')) { refuse('not_due'); return; }
  }
  res.json(await requestPermit({ organizerId: organizer.id, timezone: organizer.timezone, itemId, action, browserId, step }));
};

// POST /api/extension/items/:id/renewal-failed  body: { reason }
export const reportRenewalFailed = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizer = await pacingOrganizer(req, res);
  if (!organizer) return;
  if (!(await assertItemOwned(organizer.userId, req.params.id))) { res.status(404).json({ message: 'Item not found' }); return; }
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'unknown';
  await recordRenewalFailure(organizer.id, req.params.id, reason);
  res.json({ ok: true });
};

// GET/PATCH /api/organizers/me/facebook-pacing and POST .../retry-renewal (cookie session + CSRF, routes/organizers.ts).
async function facebookPacingView(organizer: { id: string; timezone: string | null; pausedMarketplaces: string[] }) {
  const row = await loadPacing(organizer.id);
  const review = await computeRenewals(organizer.id, []);
  return {
    ok: true,
    settings: { dailyActionCap: actionCapOf(row), dailyReplyCap: replyCapOf(row), dailyPublishCap: await publishCapOf(organizer.id), publishBatchSize: await publishBatchSizeOf(organizer.id) },
    defaults: { dailyActionCap: DEFAULT_DAILY_ACTION_CAP, dailyReplyCap: DEFAULT_DAILY_REPLY_CAP, dailyPublishCap: DEFAULT_DAILY_PUBLISH_CAP, publishBatchSize: DEFAULT_PUBLISH_BATCH_SIZE },
    listedToday: await publishesToday(organizer.id, new Date(), validTimezone(organizer.timezone)),
    usedToday: await permitsToday(organizer.id, new Date(), validTimezone(organizer.timezone)),
    paused: isPlatformPaused(organizer.pausedMarketplaces, 'FACEBOOK'),
    renewalReview: review.needsManualReview,
  };
}

export const getFacebookPacingSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizer = await pacingOrganizer(req, res);
  if (!organizer) return;
  res.json(await facebookPacingView(organizer));
};

export const patchFacebookPacingSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  const parsed = parsePacingPatch(req.body);
  if (parsed.ok === false) { res.status(400).json({ message: parsed.message }); return; }
  const organizer = await pacingOrganizer(req, res);
  if (!organizer) return;
  await savePacingSettings(organizer.id, parsed.data);
  res.json(await facebookPacingView(organizer));
};

export const retryFacebookRenewal = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizer = await pacingOrganizer(req, res);
  if (!organizer) return;
  const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId : '';
  if (!itemId || !(await assertItemOwned(organizer.userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }
  await clearRenewalFailures(organizer.id, itemId);
  res.json(await facebookPacingView(organizer));
};

// POST /api/extension/items/:id/sold-on-facebook — the reverse-direction cascade: the content
// script's new sold-detection scan (fas-remove.js, SEL.allSoldListingCards()) confidently
// matched this item's title against a card on facebook.com/marketplace/you/selling that
// Facebook's OWN UI already shows as Sold ("Mark as available"/"Relist this item"), meaning
// the item sold NATIVELY on Facebook -- something FindA.Sale had no other way to learn.
//
// IDOR: ownership verified via assertItemOwned before any mutation, same pattern as
// markItemRemoved/markItemListed above -- this is a real, unauthenticated-adjacent,
// money-relevant mutation reachable from an extension endpoint; ownership is mandatory here,
// not optional.
//
// (2026-09-20, ADR-131) The actual commit-and-cascade (ADR-098 commitItemSale, the
// lastSoldVia tag, and the eBay/Shopify/Discogs withdrawal fan-out, including the
// ItemAlreadyCommittedError idempotency handling) now lives in the shared
// commitFacebookNativeSale helper (services/facebookNativeSaleService.ts) -- extracted so
// the new order-confirmation-email detection path (services/facebookMarketplaceEmailSoldDetection.ts)
// can call the exact same cascade with a different soldVia tag instead of duplicating it a
// third time (routes/internal.ts's /mark-item-sold-elsewhere now calls the same helper, 2026-09-23).
// Zero behavior change here: this endpoint calls that helper with soldVia='FB_NATIVE', same
// value and same idempotent-success-on-repeat response shape as before extraction.
export const markItemSoldOnFacebook = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }

  const pauseRow = await prisma.organizer.findUnique({ where: { userId }, select: { pausedMarketplaces: true } });
  if (isPlatformPaused((pauseRow as any)?.pausedMarketplaces, 'FACEBOOK')) { res.json({ ok: true, ignored: 'paused' }); return; }

  // 2026-10-13 (S-SINGLE-INVENTORY-NUMBER): name the platform so a MULTI-unit item takes exactly one unit (the Facebook row is consumed
  // as the idempotency key, so the content script re-reporting the same Sold card cannot take a second one) instead of going fully SOLD
  // and being pulled from every market. Single-unit items fall through to the legacy whole-item SOLD cascade unchanged.
  const lastPost = await prisma.marketplaceListingJob.findFirst({ where: { itemId, platform: 'FACEBOOK', action: 'POST' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  if (closedByOurExtension(itemId, lastPost?.createdAt)) { res.json({ ok: true, ignored: 'closed_by_extension' }); return; }
  // An old sold listing of an item that is listed again is not a new sale (services/facebookSoldReport.ts).
  const details = parseFacebookSoldDetails(req.body);
  const verdict = await facebookSoldReportVerdict(itemId, details);
  if (verdict !== 'count') {
    console.log(`[facebook-sold] item ${itemId}: report ignored (${verdict})`);
    res.json({ ok: true, ignored: verdict });
    return;
  }
  const sale = await runWithSaleFacts(parseReportedSaleFacts(req.body), () =>
    commitFacebookNativeSale(itemId, 'FB_NATIVE', { soldOnPlatform: { platform: 'FACEBOOK', remoteListingId: null, orderId: details.orderId } }));
  res.json({ ok: true, ...(sale?.partial ? { partial: true, remainingStock: sale.remainingStock } : {}) });
};

// POST /api/extension/items/:id/mark-posted -- manual counterpart to markItemListed above.
// Covers the case where the organizer posted this item to Facebook Marketplace by hand
// (outside the extension's automated flow -- e.g. the automation stalled, or they simply
// did it themselves on facebook.com directly), so FindA.Sale has no MarketplaceListingJob
// row for it at all. Without a real POST/POSTED row: (1) the extension popup keeps showing
// the item as "available to push" forever even though it's genuinely already live, and
// (2) getPendingSoldChecks above filters its candidate pool to
// `postedByItem.has(i.id) && !removedByItem.has(i.id)` -- i.e. ONLY items with a real
// POST/POSTED job row are ever checked by the reverse sold-detection scan -- so the item
// would also never be picked up if it later sells on Facebook. A separate boolean flag on
// Item would silently satisfy neither of those; this MUST write a real MarketplaceListingJob
// row shaped exactly like a genuine automated post (same fields, same platform/action/status,
// same renewDueAt convention) or the item drops out of sold-detection permanently.
//
// IDOR: ownership verified via assertItemOwned before any mutation, same pattern as
// markItemListed/markItemRemoved/markItemSoldOnFacebook above.
//
// Facebook Commerce Policy gate (coins/currency AND weapons/ammunition/explosives as of
// S-FB-WEAPON-COIN-FIX-2026-09-03) -- reuses isFacebookRestrictedItem/facebookRestrictionReason,
// the same reject markItemListed applies for platform === 'FACEBOOK'. Deliberately still
// Facebook-only, not generalized to the other 6 platforms -- see markItemListed's own comment
// (S-CROSS-MARKETPLACE-AUDIT-2026-09-03) for why: this is post-hoc bookkeeping, not a real
// pre-submit gate for any platform, so generalizing it would only risk breaking the "Show all
// items" override with no real preventive benefit.
//
// Idempotent: mirrors the "most-recent-row-per-item+platform wins" idiom used by
// getExtensionItems' latestByItemPlatform / getPendingRenewals' renewalInfoByItem (first-seen
// under `orderBy: { createdAt: 'desc' }`) -- if the latest job for this item+platform is
// already POST/POSTED, this is a no-op success rather than inserting a duplicate row.
//
// GENERALIZED 2026-08-30 (S-EXT-MARK-POSTED-PARITY, Patrick-directed -- "make it so the others
// are similar to facebook with the already posted buttons"): this used to be hardcoded to
// platform: 'FACEBOOK' throughout, exactly mirroring markItemListed's pre-2026-08-19 bug (see
// MarketplaceListingPlatform's comment above) -- a Poshmark/Mercari/Vinted/etc. "Already
// posted?" click would have written a FACEBOOK row instead of that platform's own row, leaving
// marketplaceListedPoshmark (etc.) stuck false forever. Now follows markItemListed's exact
// established pattern: platform from req.body, validated against VALID_LISTING_PLATFORMS,
// Facebook Commerce Policy gate scoped to platform === 'FACEBOOK' only (see markItemListed's own
// comment for why this is deliberately NOT extended to the other 6 platforms), and renewDueAt
// gated by isRenewalEligiblePlatform instead of unconditionally reading
// RENEWAL_LAPSE_WINDOW_DAYS.FACEBOOK (which has no entry for Grailed/Poshmark/Mercari/Vinted).
export const markItemAlreadyPostedManually = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }

  const platformRaw = typeof req.body?.platform === 'string' ? req.body.platform.toUpperCase() : 'FACEBOOK';
  const platform: MarketplaceListingPlatform = (VALID_LISTING_PLATFORMS as string[]).includes(platformRaw)
    ? (platformRaw as MarketplaceListingPlatform)
    : 'FACEBOOK';

  if (platform === 'FACEBOOK') {
    const fbItem = await prisma.item.findUnique({
      where: { id: itemId },
      select: { category: true, ebayCategoryName: true, ebayCategoryId: true, title: true },
    });
    // See markItemListed's identical gate above for why this reads the registry's own reason
    // string now instead of a hardcoded coin/currency-only message (S-FB-WEAPON-COIN-FIX-2026-09-03).
    if (fbItem) {
      const reason = facebookRestrictionReason(fbItem.ebayCategoryName || fbItem.category, fbItem.ebayCategoryId, fbItem.title);
      if (reason) {
        res.status(400).json({ message: reason });
        return;
      }
    }
  }

  // 2026-10-18: an optional posted URL / id from the organizer's own listing, stored so the edit engine can target it by id.
  const manualRemoteListingId = pickStoredRemoteRef(platform, {
    remoteListingId: req.body?.remoteListingId,
    remoteListingUrl: req.body?.remoteListingUrl ?? req.body?.listingUrl ?? req.body?.url,
  });
  const latestJob = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform },
    orderBy: { createdAt: 'desc' },
    select: { id: true, action: true, status: true, remoteListingId: true, lastErrorMessage: true },
  });
  if (latestJob && latestJob.action === 'POST' && latestJob.status === 'POSTED') {
    // Already posted (this call, a prior manual mark, or the automated flow) -- idempotent
    // success, never a duplicate row.
    if (manualRemoteListingId && latestJob.id && !latestJob.remoteListingId) {
      try { await prisma.marketplaceListingJob.updateMany({ where: { id: latestJob.id, remoteListingId: null }, data: { remoteListingId: manualRemoteListingId } }); } catch { /* best effort */ }
    }
    res.json({ ok: true, status: 'POSTED' });
    return;
  }
  // 2026-10-27: a Poshmark Multi Item listing that sold some units there is still the live listing (services/liveListingState.ts).
  const liveMultiListing = await liveListingAfterUnitSale(itemId, platform, latestJob);
  if (liveMultiListing) {
    if (manualRemoteListingId && !liveMultiListing.postRow.remoteListingId) {
      try { await prisma.marketplaceListingJob.updateMany({ where: { id: liveMultiListing.postRow.id, remoteListingId: null }, data: { remoteListingId: manualRemoteListingId } }); } catch { /* best effort */ }
    }
    res.json({ ok: true, status: 'POSTED' });
    return;
  }

  const renewDueAt = isRenewalEligiblePlatform(platform)
    ? new Date(Date.now() + RENEWAL_LAPSE_WINDOW_DAYS[platform] * 24 * 60 * 60 * 1000)
    : null;
  await prisma.marketplaceListingJob.create({
    data: { itemId, action: 'POST', status: 'POSTED', platform, renewDueAt, ...(manualRemoteListingId ? { remoteListingId: manualRemoteListingId } : {}) },
  });
  if (platform === 'FACEBOOK') await recordFacebookListedPrice(itemId);
  res.json({ ok: true, status: 'POSTED' });
};

// GET /api/extension/sync-health -- organizer-facing summary of Marketplace Autofill
// activity, powering the "Marketplace Sync Health" card on marketplace-extension.tsx
// (the organizer's install page, NOT the extension itself -- this is a normal
// cookie-authenticated web request, unlike the Bearer-only endpoints above).
// Pure read, no writes, no new schema. Reuses the SAME organizer-scoping pattern as
// getExtensionItems/getPendingRemovals/getPendingSoldChecks above (sale: { organizerId,
// deletedAt: null }) and the SAME MAX_REMOVAL_SKIP_ATTEMPTS dead-letter threshold
// getPendingRemovals uses (~L358 above) -- deliberately not a fourth divergent
// implementation of the posted/removed-set computation.
export const getSyncHealth = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({ where: { userId } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  const sales = await prisma.sale.findMany({
    where: { organizerId: organizer.id, deletedAt: null },
    select: { id: true, title: true },
  });
  const saleTitleById = new Map(sales.map((s) => [s.id, s.title]));

  // --- lastSyncActivity + activePostedCount ---
  // Scoped to ALL items under this organizer's non-deleted sales, regardless of
  // Item.status -- a POST/REMOVE job's history is still real "last activity" even for
  // an item that has since sold or been archived, unlike the AVAILABLE-only scoping
  // getExtensionItems/getPendingUpdates use for their listable-item sets above.
  const allItems = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizer.id) },
    select: { id: true },
  });
  const allItemIds = allItems.map((i) => i.id);
  const activityJobs = allItemIds.length
    ? await prisma.marketplaceListingJob.findMany({
        where: { itemId: { in: allItemIds } },
        select: { itemId: true, action: true, status: true, createdAt: true, platform: true, lastErrorMessage: true, syncedQuantity: true },
      })
    : [];
  let lastPostAt: Date | null = null;
  let lastRemoveAt: Date | null = null;
  for (const j of activityJobs) {
    if (j.action === 'POST' && j.status === 'POSTED') {
      if (!lastPostAt || j.createdAt > lastPostAt) lastPostAt = j.createdAt;
    }
    if (j.action === 'REMOVE' && j.status === 'REMOVED') {
      if (!lastRemoveAt || j.createdAt > lastRemoveAt) lastRemoveAt = j.createdAt;
    }
  }
  // 2026-10-27 (services/liveListingState.ts): items with at least one live listing. It used to be item-level (any POST ever and
  // no REMOVE/REMOVED ever on any platform), so one platform's removal or a Poshmark unit sale hid every other live listing.
  const liveActivityItems = livePlatformsByItem(liveListingsByItemPlatform(activityJobs));
  const activePostedCount = allItemIds.filter((id) => liveActivityItems.has(id)).length;

  // --- manualReviewBacklog ---
  // Mirrors getPendingRemovals' needsManualReview computation exactly (same
  // MAX_REMOVAL_SKIP_ATTEMPTS threshold declared above, same soldItems/jobs shape),
  // with a saleTitle join and lastAttemptAt surfaced for display on this card.
  const soldItems = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizer.id), status: 'SOLD', listingType: { not: 'CONSIGNOR_TAG' } }, // 2026-10-13: includes saleless kits
    select: { id: true, title: true, saleId: true },
  });
  const soldItemIds = soldItems.map((i) => i.id);
  const removalJobs = soldItemIds.length
    ? await prisma.marketplaceListingJob.findMany({
        where: { itemId: { in: soldItemIds } },
        select: { itemId: true, action: true, status: true, lastErrorMessage: true, lastAttemptAt: true, platform: true, createdAt: true, syncedQuantity: true },
      })
    : [];
  // BUG FIX 2026-09-04 (S-EXT-SYNCHEALTH-CROSS-PLATFORM-MASKING): everything below used to be a
  // byte-identical copy of getPendingRemovals' pre-fix ITEM-level logic. When that endpoint was
  // made per-platform earlier the same day (S-EXT-GETPENDINGREMOVALS-CROSS-PLATFORM-MASKING) this
  // copy was left behind, so the organizer's status card and the removal engine could disagree
  // outright -- the card saying "nothing needs review" while a platform was in fact dead-lettered,
  // or the reverse. Now mirrors getPendingRemovals exactly: the LATEST job row per
  // `${itemId}:${platform}` decides whether that platform's listing is still live (POST/POSTED),
  // the skip counters are keyed per item+platform, and an item enters the backlog when ANY of its
  // still-listed platforms has burned MAX_REMOVAL_SKIP_ATTEMPTS on its own -- reporting the
  // worst-affected platform's skipCount/lastErrorMessage/lastAttemptAt.
  // DELIBERATE MIRROR of getPendingRemovals above: if that computation changes, change this one in
  // the same pass, or the card and the engine drift apart again exactly as they just did.
  // Every pre-existing response field (itemId/title/saleTitle/skipCount/lastErrorMessage/
  // lastAttemptAt) is unchanged for MarketplaceSyncHealthCard.tsx; `platforms` is purely additive.
  // 2026-10-27: the same live-listing rule as getPendingRemovals (services/liveListingState.ts).
  const stillListedPlatformsByRemovalItem = livePlatformsByItem(liveListingsByItemPlatform(removalJobs));
  const skipCountByItemPlatform = new Map<string, number>();
  const lastSkipReasonByItemPlatform = new Map<string, string | null>();
  const lastSkipAtByItemPlatform = new Map<string, Date>();
  // 2026-10-30: same skip counter as getPendingRemovals (utils/removalSkipStats.ts) -- only skips since the newest POST/POSTED.
  for (const [skipKey, st] of removalSkipStatsByItemPlatform(removalJobs)) {
    skipCountByItemPlatform.set(skipKey, st.count);
    lastSkipReasonByItemPlatform.set(skipKey, st.lastReason);
    if (st.lastAttemptAt) lastSkipAtByItemPlatform.set(skipKey, st.lastAttemptAt);
  }
  const stillPendingRemoval = soldItems.filter((i) => (stillListedPlatformsByRemovalItem.get(i.id) || []).length > 0);
  const manualReviewBacklog: Array<{
    itemId: string;
    title: string;
    saleTitle: string;
    skipCount: number;
    lastErrorMessage: string | null;
    lastAttemptAt: string | null;
    platforms: string[];
  }> = [];
  for (const i of stillPendingRemoval) {
    const stuck = (stillListedPlatformsByRemovalItem.get(i.id) || [])
      .map((p) => ({ platform: p, skipCount: skipCountByItemPlatform.get(i.id + ':' + p) || 0 }))
      .filter((p) => p.skipCount >= MAX_REMOVAL_SKIP_ATTEMPTS)
      .sort((a, b) => b.skipCount - a.skipCount);
    if (!stuck.length) continue;
    const worstKey = i.id + ':' + stuck[0].platform;
    manualReviewBacklog.push({
      itemId: i.id,
      title: i.title,
      saleTitle: saleTitleById.get(i.saleId || '') || 'Sale',
      skipCount: stuck[0].skipCount,
      lastErrorMessage: lastSkipReasonByItemPlatform.get(worstKey) || null,
      lastAttemptAt: lastSkipAtByItemPlatform.get(worstKey)?.toISOString() || null,
      platforms: stuck.map((p) => p.platform),
    });
  }

  // --- recentFbNativeSold ---
  // Items that sold NATIVELY on Facebook via the reverse-direction cascade
  // (markItemSoldOnFacebook above sets lastSoldVia='FB_NATIVE'). Capped at the last 30
  // days / 20 rows -- this card is a recent-activity glance, not a full history.
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const fbNativeSoldItems = await prisma.item.findMany({
    where: {
      OR: organizerListableScope(organizer.id),
      status: 'SOLD',
      lastSoldVia: 'FB_NATIVE',
      updatedAt: { gte: thirtyDaysAgo },
    },
    select: { id: true, title: true, saleId: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
    take: 20,
  });
  const recentFbNativeSold = fbNativeSoldItems.map((i) => ({
    itemId: i.id,
    title: i.title,
    saleTitle: saleTitleById.get(i.saleId || '') || 'Sale',
    soldAt: i.updatedAt.toISOString(),
  }));

  // --- facebookPriceManual ---
  // Price changes the automatic Facebook price sync cannot apply: the listing has no saved listing id, and the sync only
  // edits a listing it can identify by id (ADR-086). Listed here so the organizer can change them on Facebook.
  // Every listing that is behind is counted; automatic = the extension has its listing id and changes it itself.
  const facebookPriceManual = (await loadFacebookPriceDrift(organizer.id, activityJobs)).drifted
    .map((i) => ({ itemId: i.id, title: i.title, listedPrice: i.listedPrice, newPrice: i.newPrice, automatic: i.hasListingId }))
    .sort((a, b) => b.newPrice - a.newPrice);

  res.json({
    facebookPriceManual,
    lastSyncActivity: {
      lastPostAt: lastPostAt ? lastPostAt.toISOString() : null,
      lastRemoveAt: lastRemoveAt ? lastRemoveAt.toISOString() : null,
      activePostedCount,
    },
    manualReviewBacklog,
    recentFbNativeSold,
  });
};

// POST /api/extension/items/:id/message-autosend-decision — Feature #602 (2026-08-05):
// AI Message-Reply Autosend, Price + Availability. The content script calls this with
// the latest buyer message text for a Facebook Messenger thread it has matched to this
// item (title match, same idiom fas-remove.js's sold-detection scan already uses); the
// response tells it whether to autosend a reply (and what text) or leave it draft-only.
//
// IDOR: ownership verified via assertItemOwned before any read/decision, same pattern as
// every other mutation-adjacent endpoint in this file. The extension is a client and is
// never trusted for the autosendPriceAvailabilityEnabled gate or the threshold math --
// both are re-derived server-side inside decideMessageAutosend from the organizer/item
// rows this handler loads itself.
//
// Security self-check (rule 5 of this feature's dispatch spec): parsing is a plain
// regex extraction of a single unambiguous "$X" figure, never an LLM call -- see
// messageAutosendService.ts's file-level comment for the full reasoning. A buyer can
// only trigger an unintended AUTOSENT_ACCEPT by typing a real dollar figure at or above
// the organizer's OWN configured threshold -- the same trust boundary eBay's built-in
// Best Offer auto-accept already has today, not a new exploit surface.
export const decideMessageAutosendForItem = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const messageText = typeof req.body?.messageText === 'string' ? req.body.messageText : '';
  if (!messageText.trim()) { res.status(400).json({ message: 'messageText is required' }); return; }

  const organizer = await prisma.organizer.findUnique({
    where: { userId },
    select: {
      id: true,
      autosendPriceAvailabilityEnabled: true,
      defaultBestOfferAcceptPct: true,
      defaultBestOfferDeclinePct: true,
      pausedMarketplaces: true,
      timezone: true,
    },
  });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  // Facebook is paused: no suggestion and nothing to send.
  if (isPlatformPaused(organizer.pausedMarketplaces, 'FACEBOOK')) {
    res.json({ category: null, decision: null, autosend: false, replyText: null, paused: true });
    return;
  }

  const item = await prisma.item.findFirst({
    where: { id: itemId, OR: [{ sale: { organizerId: organizer.id } }, { saleId: null, organizerId: organizer.id, listingType: 'KIT' }] },
    select: { id: true, price: true, bestOfferAutoAcceptAmt: true, bestOfferMinimumAmt: true },
  });
  if (!item) { res.status(404).json({ message: 'Item not found' }); return; }

  const result = await decideMessageAutosend({
    organizerId: organizer.id,
    itemId: item.id,
    messageText,
    organizer: {
      autosendPriceAvailabilityEnabled: organizer.autosendPriceAvailabilityEnabled,
      defaultBestOfferAcceptPct: organizer.defaultBestOfferAcceptPct,
      defaultBestOfferDeclinePct: organizer.defaultBestOfferDeclinePct,
    },
    item: {
      price: item.price,
      bestOfferAutoAcceptAmt: item.bestOfferAutoAcceptAmt,
      bestOfferMinimumAmt: item.bestOfferMinimumAmt,
    },
  });

  if (result.autosend) {
    // Daily cap on automatic sends. If it cannot be counted, the reply stays a suggestion.
    let slot = false;
    try { slot = await claimReplySlot(organizer.id, organizer.timezone); } catch (err) {
      console.warn('[facebookPacing] could not count the reply:', (err as Error)?.message || err);
    }
    if (!slot) { res.json({ ...result, autosend: false, capped: true }); return; }
  }
  res.json(result);
};

// GET /extension/autolist-queue — Approve-to-Autolist Fan-Out, content-script tier
// (ADR-DRAFT-approve-to-autolist-fanout-2026-09-16.md, "Architect Handoff — 2026-09-17",
// section D). Covers Craigslist, Facebook, Gumtree AU, Grailed, Poshmark, Mercari --
// Discogs/Reverb are the API tier and go through autoFanoutDispatcher.ts instead, not this
// endpoint. Stateless and safe to poll repeatedly: no MarketplaceListingJob rows are written
// here, no claim/lock semantics -- background.js's alarm just merges whatever comes back into
// its existing chrome.storage.local queues (see the ADR's section E).
//
// Ownership: mirrors assertItemOwned/getExtensionItems exactly -- organizer is resolved from
// req.user.id server-side; every item query is scoped to sale.organizerId = organizer.id.
// Never accepts a client-supplied organizer/account id.
type AutoListPlatform = 'CRAIGSLIST' | 'FACEBOOK' | 'GUMTREE_AU' | 'GRAILED' | 'POSHMARK' | 'MERCARI';

export const getAutolistQueue = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({
    where: { userId },
    select: {
      id: true,
      subscriptionTier: true,
      removeWatermarkEnabled: true,
      craigslistAutoListEnabled: true,
      facebookAutoListEnabled: true,
      gumtreeAuAutoListEnabled: true,
      grailedAutoListEnabled: true,
      poshmarkAutoListEnabled: true,
      mercariAutoListEnabled: true,
      pausedMarketplaces: true,
    },
  });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  // 2026-10-26: a successful poll is the extension's heartbeat (services/extensionHeartbeat.ts). Recorded before any
  // early return so an empty queue still counts. recordExtensionPoll never throws, so this cannot fail the poll.
  // Only the extension counts: it always sends its version (?v=). Any other caller of this route (e.g. a cookie GET
  // from the web) carries no v and must not record a heartbeat or wipe the held list / version the extension reported.
  // 1.0.67 (2026-10-26): dropHolds = reported Poshmark-flag holds the extension should forget (item sold / deleted /
  // unpublished / already on Poshmark; live: Samurai Shodown II sold on Mercari stayed held); releaseHolds = holds the
  // organizer asked to try again from the web card. The extension acks releases with ?released= on its next poll.
  // 1.0.71 (2026-10-27, Patrick): the 1.0.69 certifyOversizedIds field is gone. FindA.Sale never clicks Publish Listing in
  // Poshmark's flag box for the organizer; they click it themselves.
  const pollVersion = parseVersionParam(req.query?.v);
  let releaseHolds: string[] = [];
  let dropHolds: string[] = [];
  if (pollVersion) {
    const reportedHeld = parseHeldParam(req.query?.held);
    dropHolds = await staleFlagHoldIds(organizer.id, reportedHeld);
    const poll = await recordExtensionPoll(organizer.id, {
      held: reportedHeld.filter((h) => !dropHolds.includes(h.itemId)),
      version: pollVersion,
      acked: parseIdListParam(req.query?.released),
    });
    releaseHolds = poll.releaseHolds;
  }
  const holdChanges = { releaseHolds, dropHolds };

  const emptyQueues: Record<AutoListPlatform, unknown[]> = {
    CRAIGSLIST: [], FACEBOOK: [], GUMTREE_AU: [], GRAILED: [], POSHMARK: [], MERCARI: [],
  };

  const enabledPlatforms: AutoListPlatform[] = [];
  if (organizer.craigslistAutoListEnabled === true) enabledPlatforms.push('CRAIGSLIST');
  if (organizer.facebookAutoListEnabled === true) enabledPlatforms.push('FACEBOOK');
  if (organizer.gumtreeAuAutoListEnabled === true) enabledPlatforms.push('GUMTREE_AU');
  if (organizer.grailedAutoListEnabled === true) enabledPlatforms.push('GRAILED');
  if (organizer.poshmarkAutoListEnabled === true) enabledPlatforms.push('POSHMARK');
  if (organizer.mercariAutoListEnabled === true) enabledPlatforms.push('MERCARI');

  // 2026-09-30 per-marketplace pause: a paused platform never gets a queue, even if its auto-list toggle is on.
  const pausedForQueue = sanitizePausedPlatforms(organizer.pausedMarketplaces);
  const activePlatforms = filterPausedPlatforms(enabledPlatforms, pausedForQueue);
  enabledPlatforms.length = 0;
  enabledPlatforms.push(...activePlatforms);

  if (enabledPlatforms.length === 0) {
    res.json({ ok: true, queues: emptyQueues, pausedMarketplaces: pausedForQueue, ...holdChanges });
    return;
  }

  // Candidate items: approved/published only (draftStatus: 'PUBLISHED' per the handoff),
  // still AVAILABLE (never auto-fan-out something already sold/reserved between polls -- same
  // status filter getExtensionItems' own base query uses), owned by this organizer, sale not
  // soft-deleted, and not opted out of cross-listing entirely (ebayShippingOverride !=
  // 'DONT_LIST' -- same ADR-084 amendment getExtensionItems already applies at the query level).
  const applyWatermark = !canRemoveWatermark(organizer);

  // 2026-10-23 defense in depth (lib/publishGate.ts): the organizer is the signed-in account (looked up by userId), so
  // when that account cannot publish (unverified email, not admin) nothing of theirs is listed on any marketplace.
  const ownerCanPublish = await actorCanPublish(req.user);
  const items = await prisma.item.findMany({
    where: {
      AND: [{ OR: organizerListableScope(organizer.id) }, ...(ownerCanPublish ? [] : [{ id: { in: [] as string[] } }])],
      draftStatus: 'PUBLISHED',
      status: 'AVAILABLE',
      OR: [
        { ebayShippingOverride: null },
        { ebayShippingOverride: { not: 'DONT_LIST' } },
      ],
    },
    take: 2000,
    select: {
      id: true, saleId: true, title: true, description: true, price: true,
      category: true, ebayCategoryName: true, tags: true, ebayCategoryId: true, condition: true, conditionGrade: true,
      photoUrls: true, qrEmbedEnabled: true, qrAssetReady: true,
      brand: true, size: true, color: true, material: true, isbn: true,
      packageWeightOz: true, aiPackageWeightOz: true,
      packageLengthIn: true, packageWidthIn: true, packageHeightIn: true,
      aiPackageDimsJson: true, // 2026-10-27: Poshmark's label note (length plus girth) falls back to the photo estimate
      packageConfirmedByOrganizer: true, packageEstimateSource: true,
      ebayShippingOverride: true, crosslisterFreeShipping: true,
      allowBestOffer: true, bestOfferMinimumAmt: true, bestOfferAutoAcceptAmt: true,
      createdAt: true, // 2026-11-05: COLLECTIBLE_ROUTING applies only to items created on/after COLLECTIBLE_ROUTING_SINCE
    },
  });

  if (items.length === 0) {
    res.json({ ok: true, queues: emptyQueues, ...holdChanges });
    return;
  }

  const saleIds = Array.from(new Set(items.map((i) => i.saleId).filter((id): id is string => !!id)));
  const sales = saleIds.length
    ? await prisma.sale.findMany({ where: { id: { in: saleIds } }, select: { id: true, title: true, city: true, zip: true, address: true } })
    : [];
  const saleTitleById = new Map(sales.map((s) => [s.id, s.title]));
  const saleLocationById = new Map(sales.map((s) => [s.id, { city: s.city, zip: s.zip, address: s.address }]));

  // Already-listed dedupe -- reuse the exact same "latest MarketplaceListingJob row per
  // item+platform wins" signal getExtensionItems computes for its marketplaceListedX booleans
  // (see that function's own 2026-08-15 "Silent Service" comment for why time-ordering, not just
  // row existence, matters), rather than reinventing it. Once markItemListed (or background.js's
  // own post-success confirmation, once Track B wires it up) writes a POST/POSTED row for an
  // item+platform, this dedupe stops it from reappearing on the next poll.
  const itemIds = items.map((i) => i.id);
  const jobs = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, action: true, status: true, platform: true, createdAt: true, lastErrorMessage: true, syncedQuantity: true },
  });
  // Every row per item+platform (REMOVE/SKIPPED included; listingStateForAutoQueue ignores them: 2026-09-22
  // S-EXT-REMOVAL-SKIP-ENDS-LISTING, a failed removal attempt never ends a live listing).
  const rowsByItemPlatform = new Map<string, ListingJobRow[]>();
  for (const j of jobs) {
    const key = `${j.itemId}:${j.platform}`;
    const list = rowsByItemPlatform.get(key);
    const row: ListingJobRow = { action: j.action, status: j.status, createdAt: j.createdAt, lastErrorMessage: j.lastErrorMessage ?? null, syncedQuantity: (j as any).syncedQuantity ?? null };
    if (list) list.push(row); else rowsByItemPlatform.set(key, [row]);
  }
  // The latest row per item+platform decides (services/singleUnitRepost.ts):
  //  - POST/POSTED = listed; 'resync:*' REMOVE = the organizer's Resync found the listing gone and closed the record, never
  //    auto-relisted (organizer decision 2026-09-30, relisted deliberately from Add Items);
  //  - 2026-10-27 repost on single-quantity marketplaces: a sold_on_<platform> REMOVE row on a one-unit marketplace (Mercari,
  //    Grailed, Facebook) with stock remaining is offered again as ONE fresh listing (repostAfterSale on the entry); a Poshmark
  //    Multi Item listing that still shows units after a sale is still listed (no duplicate); no stock left = nothing to post.
  const autoQueueState = (itemId: string, platform: AutoListPlatform, stockRemaining: number) =>
    listingStateForAutoQueue(rowsByItemPlatform.get(`${itemId}:${platform}`) ?? [], platform, stockRemaining);

  // Same package-weight/dimension trust gate getExtensionItems applies (2026-09-14 fix) --
  // never surface an unconfirmed AI/SEED package estimate to a content script as if it were
  // real data. Kept as an independent copy here (not cross-imported), same posture the
  // resolveOwnedOrganizerAndItem helpers in discogsMarketplaceController.ts/reverbMarketplaceController.ts
  // already take for their own small duplicated helpers.
  const UNTRUSTED_PACKAGE_SOURCES = ['SEED', 'AI'];
  const hasTrustedPackage = (it: { packageEstimateSource: string | null; packageConfirmedByOrganizer: boolean | null }) =>
    it.packageConfirmedByOrganizer === true ||
    (it.packageEstimateSource != null && !UNTRUSTED_PACKAGE_SOURCES.includes(it.packageEstimateSource));

  // 2026-10-13 (kits listable everywhere): same stock number + kit fields as getExtensionItems.
  const listingExtras = await loadListingExtras(items.map((i) => i.id));
  const descriptionOf = (it: { id: string; description: string | null }) => {
    const x = listingExtras.get(it.id);
    return x?.isKit && x.description !== undefined ? x.description : it.description;
  };

  const shapeItem = (it: (typeof items)[number]) => ({
    id: it.id,
    saleId: it.saleId,
    saleTitle: saleTitleById.get(it.saleId || '') || 'Sale',
    title: it.title,
    price: it.price != null ? Number(it.price.toFixed(2)) : null,
    condition: toFacebookCondition(it.condition),
    // Canonical condition and grade as stored, for the extension's fas-condition.js (read-only additions).
    conditionRaw: it.condition ?? null,
    conditionGrade: it.conditionGrade ?? null,
    description: buildDescription(descriptionOf(it), it.saleId),
    descriptionWithBacklink: buildDescriptionWithBacklink(descriptionOf(it), it.saleId),
    category: it.ebayCategoryName || it.category || null,
    tags: Array.isArray((it as any).tags) ? (it as any).tags : [],
    categoryBreadcrumb: it.category || null,
    ...vintedCategoryFields(it),
    // S-EXT-CATEGORY-MAPS: Poshmark/Mercari/Grailed/Craigslist exact leaves -- see marketplaceCategoryFields.
    ...marketplaceCategoryFields(it),
    ...listingExtraFields(listingExtras.get(it.id), { keepDescription: false }),
    photoUrls: applyWatermark
      ? (it.photoUrls || []).map((u) => getWatermarkedUrlWithQR(u, it.id, it.qrEmbedEnabled !== false, it.qrAssetReady))
      : (it.photoUrls || []),
    packageWeightOz: hasTrustedPackage(it) ? it.packageWeightOz : null,
    aiPackageWeightOz: hasTrustedPackage(it) ? it.aiPackageWeightOz : null,
    packageLengthIn: hasTrustedPackage(it) && it.packageLengthIn != null ? Number(it.packageLengthIn) : null,
    packageWidthIn: hasTrustedPackage(it) && it.packageWidthIn != null ? Number(it.packageWidthIn) : null,
    packageHeightIn: hasTrustedPackage(it) && it.packageHeightIn != null ? Number(it.packageHeightIn) : null,
    brand: it.brand,
    size: it.size,
    color: it.color,
    material: it.material,
    isbn: it.isbn,
    shippingOverride:
      it.ebayShippingOverride === 'LOCAL_PICKUP_ONLY' || it.packageWeightOz == null
        ? 'LOCAL_PICKUP_ONLY'
        : it.ebayShippingOverride,
    // S-VINTED-PICKUP-ONLY (2026-10-05): see isLocalPickupOnlyItem.
    localPickupOnly: isLocalPickupOnlyItem(it),
    crosslisterFreeShipping: it.crosslisterFreeShipping === true,
    allowBestOffer: it.allowBestOffer,
    bestOfferMinimumAmt: it.bestOfferMinimumAmt != null ? Number(it.bestOfferMinimumAmt) : null,
    bestOfferAutoAcceptAmt: it.bestOfferAutoAcceptAmt != null ? Number(it.bestOfferAutoAcceptAmt) : null,
    saleCity: saleLocationById.get(it.saleId || '')?.city || null,
    saleZip: saleLocationById.get(it.saleId || '')?.zip || null,
    saleAddress: saleLocationById.get(it.saleId || '')?.address || null,
    // 2026-10-27: Poshmark's label deduction for this item (services/poshmarkLabelSurcharge.ts), the one source of
    // truth the extension shows while filling, on a flag hold and in the run summary.
    poshmarkLabel: poshmarkLabelPayload(it, saleLocationById.get(it.saleId || '')?.zip || null),
  });

  // Generate + store each item's QR overlay asset on Cloudinary once (fire-and-forget, never
  // awaited/blocking) so subsequent calls can use the short public_id instead of re-deriving
  // the external QR-service URL on every photo. Iterates `items` directly (not `shapeItem`,
  // which runs once per item per enabled platform below) so it fires exactly once per item.
  for (const it of items) {
    if (it.qrAssetReady === false) {
      ensureQrCodeAsset(it.id).catch(() => {});
    }
  }

  const queues: Record<AutoListPlatform, unknown[]> = {
    CRAIGSLIST: [], FACEBOOK: [], GUMTREE_AU: [], GRAILED: [], POSHMARK: [], MERCARI: [],
  };
  for (const it of items) {
    const eligibilityItem = { ...buildListingEligibilityItem(it, { forNewListing: true }), originZip: saleLocationById.get(it.saleId || '')?.zip || null };
    const stockLeft = listingExtras.get(it.id)?.stockRemaining ?? 1;
    for (const platform of enabledPlatforms) {
      const state = autoQueueState(it.id, platform, stockLeft);
      if (blocksAutoQueue(state)) continue;
      // 2026-10-21: same pickup-only rule the popup applies (Mercari and Poshmark have no local pickup option).
      if (isPickupOnlyBlockedForAutoQueue(platform, isLocalPickupOnlyItem(it))) continue;
      // TOCTOU-safe: re-run fresh on every call, never cached -- a category/title edit between
      // polls is picked up automatically (per the handoff's section D).
      // S-SIZE-WEIGHT-CEILING-2026-09-27: weight/dimension fields included for every platform here
      // (harmless no-op for CRAIGSLIST/FACEBOOK/GUMTREE_AU/GRAILED, which have no SIZE_WEIGHT_CEILING
      // rule) so POSHMARK/MERCARI's automated autolist queue actually gates on real package size --
      // this loop is exactly the unattended fan-out Patrick was asking about ("why is the extension
      // allowing me to push those kind of items"), so it needs the same gate getExtensionItems' UI
      // filter now has, not just the manual popup.js path.
      const eligibility = checkEligibility(platform, eligibilityItem);
      if (!eligibility.eligible) continue;
      // repostAfterSale: the previous listing on this marketplace sold and stock remains (trace + extension log only).
      queues[platform].push(state === 'repost_after_sale' ? { ...shapeItem(it), repostAfterSale: true } : shapeItem(it));
    }
  }

  // 2026-10-27 Mercari active-listing cap (services/mercariListingCap.ts): at most (cap - live) Mercari items, reposts after a
  // sale first. A database error while counting fails closed (no Mercari items this poll, the next poll retries).
  let mercari: MercariCapacity | null = null;
  const notes: Record<string, string> = {};
  if (enabledPlatforms.includes('MERCARI')) {
    try {
      mercari = await loadMercariCapacity(organizer.id);
      queues.MERCARI = applyMercariCap(queues.MERCARI as Array<{ repostAfterSale?: boolean }>, mercari.free).kept;
      if (mercari.note) notes.MERCARI = mercari.note;
    } catch (err: any) {
      console.warn('[autolist-queue] Mercari listing count failed, no Mercari items this poll:', err?.message);
      queues.MERCARI = [];
    }
  }

  // 2026-10-23: optional per-organizer test limits (max new listings per response / only these item ids). Read after
  // every other gate so they only ever narrow the queue. A read error other than "table not migrated yet" fails the
  // request (fail closed: never hand out an unlimited queue when a limit may be set).
  const { limits } = await loadAutoQueueLimits(organizer.id);
  const limited = applyAutoQueueLimits(queues as unknown as Record<string, Array<{ id: string }>>, limits, enabledPlatforms);
  res.json({ ok: true, queues: limited, pausedMarketplaces: pausedForQueue, limits, ...(mercari ? { mercari } : {}), ...(Object.keys(notes).length ? { notes } : {}), ...holdChanges });
};

// Auto queue test limits (2026-10-23). { limits, available }: available=false only when the OrganizerAutoQueueLimit
// table does not exist yet (migration not applied) -- then nobody can have saved a limit, so "no limits" is correct.
async function loadAutoQueueLimits(organizerId: string): Promise<{ limits: AutoQueueLimits; available: boolean }> {
  try {
    const row = await prisma.organizerAutoQueueLimit.findUnique({ where: { organizerId }, select: { maxNewPerRun: true, onlyItemIds: true } });
    return { limits: toAutoQueueLimits(row), available: true };
  } catch (err) {
    if (isMissingTableError(err)) return { limits: { ...NO_AUTO_QUEUE_LIMITS, onlyItemIds: [] }, available: false };
    throw err;
  }
}

// FACEBOOK excluded -- see getPriceSyncQueue's doc comment for why it already has its own
// dedicated ADR-086 mechanism above and isn't duplicated here.
type PriceSyncPlatform = Exclude<AutoListPlatform, 'FACEBOOK'>;

/**
 * GET /api/extension/price-sync-queue -- ADR-129 (2026-09-19), Patrick: "ebay, facebook, and
 * all other markets need to do things automatically ... no rollbacks -- fix the issues."
 *
 * DETECTS which already-listed items have a local price change (Item.priceUpdatedAt) that
 * hasn't reached a given content-script-tier platform's live listing yet. Deliberately covers
 * only the 5 platforms getPendingUpdates/markItemPriceSynced above does NOT already handle --
 * Facebook already has its own dedicated ADR-086 detector (Item.marketplaceListedPrice, a
 * single-column signal that only ever made sense for one platform). CRAIGSLIST, GUMTREE_AU,
 * GRAILED, POSHMARK, MERCARI have no equivalent at all -- Craigslist/Gumtree AU only get an
 * incidental, DELAYED price refresh as a side effect of their renewal repost cycle
 * (autoRenewDueItems in background.js), not an immediate one, and Grailed/Poshmark/Mercari have
 * no renewal automation either, so a markdown on an item live there could go stale indefinitely
 * with nothing to ever notice. Reuses the exact same "latest MarketplaceListingJob row per
 * item+platform wins" signal getAutolistQueue uses (now via singleUnitRepost.ts), generalized
 * via the new priceSyncedAt column (per (item, platform) job row, not a single Item-level
 * scalar, since these 5 platforms need to be tracked independently of each other and of
 * Facebook) -- a platform needs a sync when its latest POST/POSTED row's priceSyncedAt is null
 * or older than the item's priceUpdatedAt.
 *
 * Deliberately does NOT attempt to auto-edit the live listing for CRAIGSLIST/GUMTREE_AU/GRAILED/
 * POSHMARK -- that would mean driving each platform's own "edit my listing" DOM flow (a
 * different, higher-risk flow than the initial-post automation these content scripts already do,
 * and unverified against any live account this session had access to) -- same Phase-A-detection-
 * only posture ADR-086 already established for Facebook, extended here rather than reinvented.
 * background.js's poller merges this into chrome.storage.local and popup.js surfaces it as a
 * plain "N items need a price update on X" notice so the organizer knows exactly what to go fix
 * by hand until a verified Phase B ships for those platforms.
 *
 * MERCARI IS THE EXCEPTION (Phase B, 2026-09-27, Patrick-approved -- see
 * claude_docs/decisions-log.md same date and
 * claude_docs/feature-notes/ADR-markdown-tier-mercari-pricing-renewal-coordination-2026-09-27.md
 * Decision 2 Part B): bounded to the 3-tier markdown schedule (Item.markdownTierApplied 0/1/2),
 * so this fires at most twice per item's whole lifetime -- once per tier transition, since
 * markdownCycleCron.ts is the only thing that re-stamps Item.priceUpdatedAt on an already-live
 * item without an organizer's own manual edit. Each MERCARI queue entry additionally requires a
 * captured remoteListingId (id-first-only, no title-based fallback -- an item without one is
 * filtered out of the MERCARI array entirely, see the loop below) so background.js's silent-mode
 * automation (fas-mercari.js's maybeRunMercariPricePush) knows exactly which live listing to open
 * and never guesses. Writes ONLY the Price field, never re-publishes the listing.
 */
export const getPriceSyncQueue = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }

  const organizer = await prisma.organizer.findUnique({
    where: { userId },
    select: { id: true, pausedMarketplaces: true },
  });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }

  const emptyQueues: Record<PriceSyncPlatform, Array<Record<string, unknown> & { id: string; title: string; price: number | null; remoteListingId?: string }>> = {
    CRAIGSLIST: [], GUMTREE_AU: [], GRAILED: [], POSHMARK: [], MERCARI: [],
  };

  // Any item with a pending local price change -- not gated on the organizer's
  // *AutoListEnabled toggles (unlike getAutolistQueue above), because this is about keeping an
  // ALREADY-live listing honest, not about creating a new one the organizer never opted into.
  const items = await prisma.item.findMany({
    where: {
      AND: [
        { OR: organizerListableScope(organizer.id) },
        // Price drift candidates (priceUpdatedAt) PLUS quantity drift candidates: multi-unit items and kits (2026-10-13). A single-unit
        // item can never have a quantity different from the 1 its listing carries, so it is only a candidate on price.
        { OR: [{ priceUpdatedAt: { not: null } }, { stockTotal: { gt: 1 } }, { listingType: 'KIT' }] },
      ],
      status: 'AVAILABLE',
    },
    take: 2000,
    select: { id: true, title: true, price: true, priceUpdatedAt: true, stockTotal: true, stockSold: true },
  });

  if (items.length === 0) {
    res.json({ ok: true, queues: emptyQueues });
    return;
  }

  const itemIds = items.map((i) => i.id);
  const jobs = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: itemIds } },
    select: { itemId: true, action: true, status: true, platform: true, createdAt: true, priceSyncedAt: true, remoteListingId: true, syncedQuantity: true, lastErrorMessage: true },
  });
  // 2026-10-27 (services/liveListingState.ts): the live listing per item+platform. Same rule as before (newest non-SKIPPED row
  // POST/POSTED; 2026-09-22 a REMOVE/SKIPPED row never ends a listing), plus a Poshmark Multi Item listing that sold some units
  // there: still live, its price still syncs, and its quantity is compared as the units it SHOWS now (posted/confirmed baseline
  // minus the unit sales there), so a sale elsewhere pushes the new remaining stock to Poshmark (owner rule 2026-10-13).
  const liveByItemPlatform = liveListingsByItemPlatform(jobs);

  // 2026-09-30 per-marketplace pause: skip paused platforms.
  const PRICE_SYNC_PLATFORMS: PriceSyncPlatform[] = filterPausedPlatforms(['CRAIGSLIST', 'GUMTREE_AU', 'GRAILED', 'POSHMARK', 'MERCARI'] as PriceSyncPlatform[], organizer.pausedMarketplaces);
  const queues: Record<PriceSyncPlatform, Array<Record<string, unknown> & { id: string; title: string; price: number | null; remoteListingId?: string }>> = {
    CRAIGSLIST: [], GUMTREE_AU: [], GRAILED: [], POSHMARK: [], MERCARI: [],
  };

  const priceSyncExtras = await loadListingExtras(items.map((i) => i.id));
  for (const it of items) {
    for (const platform of PRICE_SYNC_PLATFORMS) {
      const live = liveByItemPlatform.get(`${it.id}:${platform}`);
      if (!live) continue;
      // PRICE drift is unchanged (and only for items with a recorded price change); QUANTITY drift (2026-10-13): the one stock number
      // differs from the quantity last confirmed on this platform's listing (null = never recorded, read as 1).
      const priceSyncedAt = live.postRow.priceSyncedAt ?? null;
      const priceDrift = it.priceUpdatedAt != null && (priceSyncedAt == null || priceSyncedAt < it.priceUpdatedAt);
      const remaining = stockRemainingOf(it);
      const quantityDrift = live.unitsShowing !== remaining;
      const needsSync = priceDrift || quantityDrift;
      if (!needsSync) continue;
      // S-EXT-MERCARI-PRICE-PUSH (2026-09-27, Patrick-approved): Phase B (background price-push)
      // is id-first-only, no title-based fallback -- an item with no captured remoteListingId is
      // skipped silently here rather than surfaced with nothing for the content script to act on.
      // The other 4 platforms are unaffected -- still Phase-A/notify-only, no id requirement.
      const syncRef = listingRefFields(platform, live.remoteListingId);
      if (platform === 'MERCARI' && !syncRef.remoteListingId) continue;
      queues[platform].push({
        id: it.id,
        title: it.title,
        price: it.price != null ? Number(it.price.toFixed(2)) : null,
        priceDrift,
        quantityDrift,
        quantity: remaining,
        ...listingExtraFields(priceSyncExtras.get(it.id)),
        // 2026-10-18: best remote id (+ URL) for EVERY platform that has one, so the edit engine targets the exact listing instead of
        // title-matching (and skipping non-unique titles). Mercari alone still requires it (above); the others fall back to title.
        ...syncRef,
      });
    }
  }

  // Poshmark items with no saved listing id are matched in the closet by exact title, which is unsafe when several listings share it.
  // Send the accounting the extension needs to resolve that without guessing: how many of this organizer's live Poshmark items with the
  // same title still have no saved id, and which ids their siblings already hold.
  const poshNoId = queues.POSHMARK.filter((e) => !e.remoteListingId);
  if (poshNoId.length > 0) {
    try {
      const poshJobs = await prisma.marketplaceListingJob.findMany({
        where: { platform: 'POSHMARK', item: { OR: organizerListableScope(organizer.id) } },
        orderBy: { createdAt: 'desc' },
        select: { itemId: true, platform: true, action: true, status: true, createdAt: true, lastErrorMessage: true, syncedQuantity: true, remoteListingId: true, item: { select: { title: true } } },
      });
      // 2026-10-27: live Poshmark listings by the shared rule (services/liveListingState.ts; a Multi Item listing stays live after a unit sale).
      const titleByItem = new Map<string, string>();
      for (const j of poshJobs) if (!titleByItem.has(j.itemId)) titleByItem.set(j.itemId, titleKey(j.item?.title));
      const live: Array<{ itemId: string; title: string; id: string | null }> = [];
      for (const [key, l] of liveListingsByItemPlatform(poshJobs)) {
        const itemId = key.slice(0, key.lastIndexOf(':'));
        live.push({ itemId, title: titleByItem.get(itemId) ?? '', id: listingRefFields('POSHMARK', l.remoteListingId).remoteListingId ?? null });
      }
      for (const e of poshNoId) {
        const key = titleKey(e.title);
        const group = live.filter((l) => l.title === key);
        const claimedIds = group.filter((l) => l.id).map((l) => l.id as string).slice(0, 50);
        e.titleGroup = { unresolved: Math.max(1, group.filter((l) => !l.id).length), claimedIds };
      }
    } catch { /* accounting is optional: without it the extension refuses duplicate titles instead of guessing */ }
  }

  res.json({ ok: true, queues });
};
// Exact-title key for grouping an organizer's items (case and whitespace folded only, so it is never looser than the extension's match).
const titleKey = (t: string | null | undefined): string => String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * POST /api/extension/items/:id/price-synced-for-platform -- content-script (or, for now, the
 * organizer manually) confirms a SPECIFIC platform's live listing now matches Item.price.
 * Separate route/name from ADR-086's existing markItemPriceSynced (Facebook-only, no platform
 * param, writes Item.marketplaceListedPrice) -- this one requires an explicit platform and
 * writes to MarketplaceListingJob.priceSyncedAt instead, per getPriceSyncQueue's doc comment.
 * Idempotent -- calling this when there's nothing to sync (no live job for that pair) is a 404,
 * not an error to retry around.
 */
const PRICE_SYNC_FOR_PLATFORM_PLATFORMS: PriceSyncPlatform[] = ['CRAIGSLIST', 'GUMTREE_AU', 'GRAILED', 'POSHMARK', 'MERCARI'];

export const markItemPriceSyncedForPlatform = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  const itemId = req.params.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  if (!(await assertItemOwned(userId, itemId))) { res.status(404).json({ message: 'Item not found' }); return; }

  // Scoped to this endpoint's own 5 platforms, not the broader VALID_LISTING_PLATFORMS --
  // FACEBOOK has its own dedicated markItemPriceSynced above, and VINTED is excluded from
  // every auto-feature per the standing ToS decision. A FACEBOOK/VINTED value here is a caller
  // bug, not a valid request.
  const platformRaw = typeof req.body?.platform === 'string' ? req.body.platform.toUpperCase() : null;
  if (!platformRaw || !(PRICE_SYNC_FOR_PLATFORM_PLATFORMS as string[]).includes(platformRaw)) {
    res.status(400).json({ message: 'A valid platform (CRAIGSLIST, GUMTREE_AU, GRAILED, POSHMARK, or MERCARI) is required' });
    return;
  }
  const platform = platformRaw as PriceSyncPlatform;

  const latest = await prisma.marketplaceListingJob.findFirst({
    where: { itemId, platform, action: 'POST', status: 'POSTED' },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (!latest) { res.status(404).json({ message: 'No live listing found for this item on that platform' }); return; }

  const stockRow = await prisma.item.findUnique({ where: { id: itemId }, select: { stockTotal: true, stockSold: true } });
  // 2026-10-27: the units the listing shows. An extension that read the listing back may send it as body.quantity (a whole
  // number): that is recorded instead of the stock number, so a listing that still shows fewer units than stock (live: Poshmark
  // showed qty 1 while 3 were recorded) stays in quantity drift instead of being marked in sync. On Poshmark the stored value is
  // the baseline (shown + unit sales there since the POST, services/liveListingState.ts).
  const rawShown = req.body?.quantity;
  const reportedShown = typeof rawShown === 'number' && Number.isInteger(rawShown) && rawShown >= 0 && rawShown <= 100000 ? rawShown : null;
  const soldSincePost = isQuantityListingPlatform(platform) ? unitSalesSinceNewestPost(await loadListingRows(itemId, platform), platform) : 0;
  await prisma.marketplaceListingJob.update({
    where: { id: latest.id },
    // 2026-10-13: also records the quantity now shown on this platform's listing (fresh read), clearing quantity drift.
    data: {
      priceSyncedAt: new Date(),
      ...(reportedShown !== null
        ? { syncedQuantity: reportedShown + soldSincePost }
        : stockRow ? { syncedQuantity: stockRemainingOf(stockRow as any) + soldSincePost } : {}),
    },
  });
  res.json({ ok: true });
};


// POST /api/extension/logs -- Extension Runtime Log (2026-09-29). The browser extension's
// background worker previously had no server-side trace at all: every debugging session had to
// infer what it did indirectly from PendingListingRemoval/MarketplaceListingJob row changes, with
// no way to see a real outcome, error, or reason (surfaced concretely by a session unable to
// verify the Craigslist Renew-All completion path any other way). background.js's fasLog() helper
// posts here, fire-and-forget, alongside its existing console.log/error calls -- this never
// replaces those, it just also gives this event a server-side home that a future session can
// query directly instead of guessing. Accepts a small batch to avoid one HTTP request per log
// line. Deliberately lenient: a malformed entry in the batch is skipped, not a 400 for the whole
// request -- a logging endpoint should never be why a real extension action fails.
const EXTENSION_LOG_MAX_BATCH = 50;
const EXTENSION_LOG_LEVELS = ['info', 'warn', 'error'];
const EXTENSION_LOG_MESSAGE_MAX_LEN = 500;
// 2026-10-17 automatic failure diagnostics: the extension posts a compact, already-scrubbed record for every failed/blocked edit
// (source FAS_EDIT_DIAG) and every error-level publish/removal trace (FAS_FLOW_DIAG). They get a larger context cap than ordinary
// log lines, are scrubbed AGAIN here (defence in depth), stored in ExtensionRuntimeLog like any other entry (no new table), and
// emitted as ONE stdout JSON line with a stable prefix so they can be grepped in Railway logs.
const EXTENSION_DIAG_SOURCES = ['FAS_EDIT_DIAG', 'FAS_FLOW_DIAG'];
const EXTENSION_DIAG_CONTEXT_MAX_LEN = 16000;
// 2026-10-23 (security): also redacts bare JWTs (access / socket / OAuth id tokens pasted into a page or URL) and strips URL
// #fragments (OAuth implicit-flow access_token=... lives there), beside the existing ?query strip. Replacements never
// introduce quotes or backslashes, so this stays safe to run on a JSON.stringify'd context and JSON.parse it back.
export function scrubDiagString(raw: string): string {
  return raw
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/[^\s"'<>)\\]+\?[^\s"'<>)\\]*/gi, (m) => m.split('?')[0])
    .replace(/(https?:\/\/[^\s"'<>)\\#]+)#[^\s"'<>)\\]*/gi, '$1');
}

export const postExtensionLogs = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer not found' }); return; }

  const rawLogs = Array.isArray(req.body?.logs) ? req.body.logs : [];
  const rows = rawLogs
    .slice(0, EXTENSION_LOG_MAX_BATCH)
    .filter((entry: any) =>
      entry &&
      typeof entry.source === 'string' && entry.source.length > 0 &&
      typeof entry.message === 'string' && entry.message.length > 0
    )
    .map((entry: any) => ({
      organizerId: organizer.id,
      level: EXTENSION_LOG_LEVELS.includes(entry.level) ? entry.level : 'info',
      source: String(entry.source).slice(0, 100),
      platform: typeof entry.platform === 'string' ? entry.platform.slice(0, 30) : null,
      itemId: typeof entry.itemId === 'string' ? entry.itemId.slice(0, 30) : null,
      // 2026-10-23 (security): diag messages are stored scrubbed too, not only the context (scrub before the slice so a
      // secret straddling the cut cannot survive half-redacted).
      message: EXTENSION_DIAG_SOURCES.includes(entry.source)
        ? scrubDiagString(String(entry.message).slice(0, 20000)).slice(0, EXTENSION_LOG_MESSAGE_MAX_LEN)
        : String(entry.message).slice(0, EXTENSION_LOG_MESSAGE_MAX_LEN),
      // Guard against a caller accidentally passing something huge (e.g. a full page's worth of
      // data) -- this is an event log, not a blob store. JSON.stringify a second time is cheap at
      // this size and keeps the cap exact regardless of what shape `context` is.
      context: entry.context != null && JSON.stringify(entry.context).length <= (EXTENSION_DIAG_SOURCES.includes(entry.source) ? EXTENSION_DIAG_CONTEXT_MAX_LEN : 2000)
        ? (EXTENSION_DIAG_SOURCES.includes(entry.source) ? JSON.parse(scrubDiagString(JSON.stringify(entry.context))) : entry.context)
        : undefined,
    }));

  if (rows.length > 0) {
    await prisma.extensionRuntimeLog.createMany({ data: rows });
    for (const row of rows) {
      if (!EXTENSION_DIAG_SOURCES.includes(row.source)) continue;
      try {
        console.log(row.source + ' ' + JSON.stringify({ organizerId: row.organizerId, level: row.level, platform: row.platform, itemId: row.itemId, message: scrubDiagString(row.message), diag: row.context }));
      } catch { /* logging must never fail the request */ }
    }
  }
  res.json({ ok: true, accepted: rows.length, rejected: rawLogs.length - rows.length });
};

// GET /api/extension/paused-marketplaces -- per-marketplace pause (2026-09-30). Returns the platforms the
// organizer paused (Organizer.pausedMarketplaces) plus the full list of platforms that can be paused.
export const getPausedMarketplaces = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { pausedMarketplaces: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  res.json({ ok: true, paused: sanitizePausedPlatforms(organizer.pausedMarketplaces), pausable: [...PAUSABLE_PLATFORMS] });
};

// PUT /api/extension/paused-marketplaces  body: { paused: string[] } -- replaces the whole list. Unknown
// platform names are dropped (sanitizePausedPlatforms); a non-array body is rejected with 400.
export const setPausedMarketplaces = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const body = req.body as { paused?: unknown } | undefined;
  if (!body || !Array.isArray(body.paused)) { res.status(400).json({ message: 'paused must be an array of platform names' }); return; }
  const paused = sanitizePausedPlatforms(body.paused);
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  await prisma.organizer.update({ where: { id: organizer.id }, data: { pausedMarketplaces: paused } });
  res.json({ ok: true, paused, pausable: [...PAUSABLE_PLATFORMS] });
};

// GET /api/organizers/me/auto-queue-settings (cookie session + CSRF, routes/organizers.ts; moved 2026-10-23 off the
// Bearer-only /api/extension router, where the web card's cookie PATCH was always refused with BEARER_REQUIRED).
// Returns { ok, settings: { CRAIGSLIST: bool, ... }, paused: [...], limits: { maxNewPerRun, onlyItemIds }, limitsAvailable }.
// `paused` is Organizer.pausedMarketplaces, so the card can show that a marketplace is paused (nothing is queued for it).
const autoQueueResponse = async (organizerId: string) => {
  const org = await prisma.organizer.findUnique({ where: { id: organizerId }, select: { ...(AUTO_QUEUE_FLAG_SELECT as any), pausedMarketplaces: true } as any });
  const { limits, available } = await loadAutoQueueLimits(organizerId);
  const settings = toAutoQueueSettings(org as any);
  return {
    ok: true,
    settings,
    paused: sanitizePausedPlatforms((org as any)?.pausedMarketplaces),
    limits,
    limitsAvailable: available,
    extension: await extensionStatusFor(organizerId, Object.values(settings).some((v) => v === true)),
    // 2026-10-27: Mercari active-listing cap for the web card (null when it could not be counted; the card then says nothing).
    mercari: await loadMercariCapacity(organizerId).catch(() => null),
  };
};

// 2026-10-26: what the web card shows about the browser extension itself: when it last polled successfully, whether
// that is stale (auto queue on and silent for 24h+, usually a signed-out Chrome), and which items it is holding back
// from the Poshmark auto queue because Poshmark flagged them (oversized / prohibited, 30-day hold by design). Held items
// are resolved to titles only within this organizer's own items; unknown or foreign ids are dropped. Never throws.
async function extensionStatusFor(organizerId: string, anyAutoQueueOn: boolean) {
  const hb = await loadExtensionHeartbeat(organizerId);
  const status = heartbeatStatus(hb.lastPollAt, anyAutoQueueOn);
  let heldFlagged: Array<{ itemId: string; title: string; kind: string; at: string; platform: 'POSHMARK' }> = [];
  // 1.0.67: held items the organizer asked to try again, waiting for the extension's next check to pick them up.
  let releasePending: Array<{ itemId: string; title: string; at: string }> = [];
  const ids = Array.from(new Set([...hb.held.map((h) => h.itemId), ...hb.release.map((r) => r.itemId)]));
  if (ids.length) {
    try {
      // Own items only (OR: organizerListableScope(organizerId) inside loadHeldItemState); unknown or foreign ids drop out.
      const { titleById, eligibleIds, poshJobs } = await loadHeldItemState(organizerId, ids);
      const releasing = new Set(hb.release.map((r) => r.itemId));
      // 2026-10-26: an item that has since been listed on Poshmark, or is no longer listable (sold, deleted, unpublished),
      // is not held any more (heldStillUnlisted with eligibleIds).
      heldFlagged = heldStillUnlisted(hb.held, poshJobs, eligibleIds)
        .filter((h) => titleById.has(h.itemId) && !(h.kind !== 'edit' && releasing.has(h.itemId)))
        .map((h) => ({ itemId: h.itemId, title: titleById.get(h.itemId) || 'Item', kind: h.kind, at: h.at, platform: 'POSHMARK' as const }));
      releasePending = hb.release
        .filter((r) => eligibleIds.has(r.itemId))
        .map((r) => ({ itemId: r.itemId, title: titleById.get(r.itemId) || 'Item', at: r.at }));
    } catch {
      heldFlagged = [];
      releasePending = [];
    }
  }
  return {
    lastPollAt: hb.lastPollAt ? hb.lastPollAt.toISOString() : null,
    stale: status.stale,
    neverSeen: status.neverSeen,
    staleAfterHours: 24,
    version: hb.version,
    heldFlagged,
    releasePending,
  };
}

// POST /api/organizers/me/auto-queue-settings/release-holds (cookie session + CSRF, routes/organizers.ts; organizer, PRO)
//   body: { itemIds: string[] } or { all: true }
// 1.0.67 (2026-10-26, Patrick: "the rest are all things that aren't oversized"): the organizer's "Try again on Poshmark"
// for items the extension holds back because Poshmark flagged them (oversized / prohibited). Only items currently on this
// organizer's own held list are accepted (resolved from the session, never the body); anything else is ignored, and a
// request that matches nothing is a 400. The release rides on the next autolist-queue poll as releaseHolds. Edit holds
// (kind "edit") are not released here. If Poshmark flags the item again, the extension holds it again exactly as before.
// 1.0.71 (2026-10-27, Patrick): the 1.0.69 certifyOversized option is gone (FindA.Sale never clicks Publish Listing in
// Poshmark's flag box); a body that still sends it is treated as a plain release.
export const releaseHeldPoshmarkItems = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const parsed = parseReleaseHoldsBody(req.body);
  if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }
  const { all } = parsed;
  const requested = parsed.itemIds;
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  const status = await extensionStatusFor(organizer.id, false);
  const releasable = status.heldFlagged
    .filter((h) => h.kind === 'oversized' || h.kind === 'prohibited')
    .map((h) => h.itemId);
  const ids = all ? releasable : releasable.filter((id) => requested.includes(id));
  if (!ids.length) {
    res.status(400).json({ message: 'None of those items are held back from Poshmark right now.' });
    return;
  }
  try {
    const ok = await addHeldReleases(organizer.id, ids, Date.now());
    if (!ok) { res.status(400).json({ message: 'None of those items are held back from Poshmark right now.' }); return; }
  } catch (err) {
    console.warn('[releaseHeldPoshmarkItems] failed:', (err as Error)?.message || err);
    res.status(500).json({ message: 'That did not save. Try again.' });
    return;
  }
  res.json({ ...(await autoQueueResponse(organizer.id)), released: ids });
};

export const getAutoQueueSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  res.json(await autoQueueResponse(organizer.id));
};

// PATCH /api/organizers/me/auto-queue-settings
//   body: { settings?: { MERCARI: true, ... }, limits?: { maxNewPerRun?: number | null, onlyItemIds?: string[] } }
// Only those two top-level keys are accepted; settings values must be real booleans and limits are validated by
// parseAutoQueueLimitsPatch (400 otherwise, nothing is written). The organizer is resolved from the session, never
// the body, so an organizer can only ever change their own settings.
export const patchAutoQueueSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return; }
  const body = req.body as Record<string, unknown> | null | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) { res.status(400).json({ message: 'Body must be an object' }); return; }
  const unknownKey = Object.keys(body).find((k) => k !== 'settings' && k !== 'limits');
  if (unknownKey) { res.status(400).json({ message: 'Unknown field: ' + unknownKey }); return; }
  if (body.settings === undefined && body.limits === undefined) { res.status(400).json({ message: 'Nothing to update' }); return; }
  const parsedSettings = body.settings !== undefined ? parseAutoQueuePatch({ settings: body.settings }) : null;
  if (parsedSettings && parsedSettings.ok === false) { res.status(400).json({ message: parsedSettings.message }); return; }
  const parsedLimits = body.limits !== undefined ? parseAutoQueueLimitsPatch(body.limits) : null;
  if (parsedLimits && parsedLimits.ok === false) { res.status(400).json({ message: parsedLimits.message }); return; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return; }
  if (parsedLimits && parsedLimits.ok) {
    const d = parsedLimits.data;
    try {
      await prisma.organizerAutoQueueLimit.upsert({
        where: { organizerId: organizer.id },
        create: { organizerId: organizer.id, maxNewPerRun: d.maxNewPerRun ?? null, onlyItemIds: d.onlyItemIds ?? [] },
        update: {
          ...(d.maxNewPerRun !== undefined ? { maxNewPerRun: d.maxNewPerRun } : {}),
          ...(d.onlyItemIds !== undefined ? { onlyItemIds: d.onlyItemIds } : {}),
        },
      });
    } catch (err) {
      if (isMissingTableError(err)) { res.status(503).json({ message: 'Auto queue test limits are not available yet. Try again after the next update.' }); return; }
      throw err;
    }
  }
  if (parsedSettings && parsedSettings.ok) {
    await prisma.organizer.update({ where: { id: organizer.id }, data: parsedSettings.data, select: { id: true } });
  }
  res.json(await autoQueueResponse(organizer.id));
};
