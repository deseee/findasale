import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createRateLimitStore, isTrustedServerRequest } from '../middleware/rateLimitShared';
import { prisma } from '../index';
import { saleHasProFeatures } from '../lib/saleProFeatures'; // 2026-10-23: per-sale PRO features ($9.99 a-la-carte upgrade)
import { authenticate, optionalAuthenticate, AuthRequest, checkTierLapse, requireOrganizer, requireAdmin } from '../middleware/auth';
import { gateSalesForViewer } from '../lib/publicSaleGate';
import { coarseCoord } from '../lib/saleLocationPrivacy';
import { getPerformanceMetricsHandler } from '../controllers/performanceController';
import { exportOrganizer, exportOrganizerCommerceManagerFeed } from '../controllers/exportController';
import { getCsvExportHandler } from '../controllers/csvExportController';
import { getPosTierStatus } from '../controllers/posTiersController';
import { getPrintKit, getYardSignKit, getDirectionalSignKit, getTableTentKit, getTearOffFlyer, getHangTagKit, getFullSignKitPDF, getPriceSheet } from '../controllers/printKitController';
import { createDonation, getDonations, generateReceipt } from '../controllers/donationController';
import { getCheatsheet, getItemsForLabels, createLabelBatch, printLabelBatch } from '../controllers/labelComposerController';
import {
  getPlatformFeeRate,
  isAuctionListing,
  resolveOrganizerFeeReport,
  SubscriptionTier,
} from '../utils/feeCalculator';
import { awardOrganizerClaimedXp, getOrgReferralStats, generateReferralCode } from '../services/referralService';
import {
  ensureFacebookSoldEmailToken,
  regenerateFacebookSoldEmailToken,
  buildFacebookSoldForwardingAddress,
} from '../services/organizerEmailForwardingService';
import { SOLD_VIA_FB_EMAIL_ORDER } from '../services/facebookMarketplaceEmailSoldDetection';
import { getWatermarkSetting, updateWatermarkSetting } from '../controllers/watermarkController';
import { getAutoQueueSettings, patchAutoQueueSettings, releaseHeldPoshmarkItems } from '../controllers/extensionController';
import { getFacebookPacingSettings, patchFacebookPacingSettings, retryFacebookRenewal, reportFacebookPrices } from '../controllers/extensionController';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { suppressionService } from '../services/suppressionService';
import { getPlatformStats, getPlatformGap, updateEbayQueueSettings, addToEbayQueue, removeFromEbayQueue, getEbayInsertionsForecast, getEbaySyncIssues, retryEbaySync } from '../controllers/platformStatsController';
import { requireTier } from '../middleware/requireTier';
import { getFacebookRelistHolds, releaseFacebookRelistHolds } from '../controllers/facebookRelistController';
import { resolveAudienceAccess } from '../utils/audienceAccess';
import { stripOrganizerCredentials } from '../utils/authSecurity';
import { firstNameLastInitial, publicShopperLabel } from '../utils/publicDisplayName';
import { csvCell } from '../utils/csvSafe';
// Website and social links are rendered as <a href> on public pages: http(s) only (2026-11-04).
import { websiteUrlSchema, socialUrlSchema } from '../utils/safeLinkUrl';
import { normalizeBusinessName, BUSINESS_NAME_MAX_LENGTH } from '../utils/businessName';
import { unfollowOrganizerEverywhere } from '../services/organizerFollowService';
import { escapeHtml, sanitizeHeaderText } from '../utils/htmlEscape';
import { maskEmail } from '../utils/logMask';
import { normalizeEmailInput } from '../utils/authSecurity';
import { isFreeMailDomain } from '../lib/freeMailDomains';
import { notifyAdminsOfClaim } from '../lib/claimReview';
import { foreignOnlyOrganizerWhere } from '../lib/foreignListings';
import { reissuedTokenTtl, supportSessionClaims } from '../lib/sessionReissue';

const router = Router();

// P1 Security: Rate limit public organizer endpoints to prevent bulk PII harvesting
// - 100 requests per 10 minutes per IP for directory/profile lookups
// - Prevents automated scraping of contact data (phone, address)
const publicDirectoryRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 100, // 100 requests per 10 min per IP
  message: { error: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
  // 2026-09-24: exempt our own frontend's server-side page generation (Vercel ISR for
  // pages/organizers/[id].tsx), which shares a few Vercel egress IPs across all crawler
  // traffic -- see isTrustedServerRequest in middleware/rateLimitShared.ts.
  skip: (req) => isTrustedServerRequest(req),
});

// The claim form sends mail to whatever address is typed in, so it has its own small allowance (2026-12-27): 5 an hour
// per visitor and 2 a day per recipient. Only requests that went through count, so a typo costs nothing.
const claimFormVisitorLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  skipFailedRequests: true,
  keyGenerator: (req) => `claim-ip:${ipKeyGenerator(req.ip ?? 'unknown')}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many claim requests. Please try again in an hour.' },
  store: createRateLimitStore('rl:claim-form:'),
});
const claimFormRecipientLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 2,
  skipFailedRequests: true,
  keyGenerator: (req) => {
    const email = normalizeEmailInput((req as any).body?.claimantEmail);
    // name+tag@ reaches the same inbox as name@
    return email ? `claim-to:${email.replace(/\+[^@]*@/, '@')}` : `claim-to-ip:${ipKeyGenerator(req.ip ?? 'unknown')}`;
  },
  standardHeaders: false,
  legacyHeaders: false,
  message: { message: 'We already sent claim emails to that address today. Please check its inbox, or try again tomorrow.' },
  store: createRateLimitStore('rl:claim-form-to:'),
});

// Organizer profile validation schema
/**
 * Display-name hygiene (2026-09-29): control characters (CR/LF/tab/U+2028/U+2029/U+0085 ...) become a
 * space, whitespace collapses, empty after trim is rejected, max 120. See utils/businessName.ts.
 */
const businessNameSchema = z
  .string()
  .max(1000, 'Business name is too long')
  .transform(normalizeBusinessName)
  .refine((v) => v.length > 0, { message: 'Business name is required' })
  .refine((v) => v.length <= BUSINESS_NAME_MAX_LENGTH, { message: `Business name must be ${BUSINESS_NAME_MAX_LENGTH} characters or fewer` });

const organizerProfileSchema = z.object({
  businessName: businessNameSchema.optional(),
  phone: z.string().optional(),
  bio: z.string().optional(),
  tagline: z.string().max(120).optional(),
  yearFounded: z.number().int().min(1900).max(new Date().getFullYear()).optional(),
  onboardingComplete: z.boolean().optional(),
  website: websiteUrlSchema.optional(),
  facebook: socialUrlSchema.optional(),
  instagram: socialUrlSchema.optional(),
  etsy: socialUrlSchema.optional(),
  twitterUrl: socialUrlSchema.optional(),
  tiktokUrl: socialUrlSchema.optional(),
  youtubeUrl: socialUrlSchema.optional(),
  pinterestUrl: socialUrlSchema.optional(),
  venmoHandle: z.string().optional().or(z.literal('')),
  zelleHandle: z.string().optional().or(z.literal('')),
  pickupWindows: z.string().optional().or(z.literal('')),
  brandLogoUrl: z.string().url().optional().or(z.literal('')),
  brandPrimaryColor: z.string().optional(),
  brandSecondaryColor: z.string().optional(),
  customStorefrontSlug: z.string().optional(),
  brandFontFamily: z.string().optional(),
  brandBannerImageUrl: z.string().url().optional().or(z.literal('')),
  brandAccentColor: z.string().optional(),
  timezone: z.string().optional(),
  byAppointment: z.boolean().optional(),
  organizerTypes: z.array(z.string()).optional(),
  // eBay Push — shipping smart-pick organizer default.
  // S725: ebayDefaultPublishMode removed from PATCH allowlist (DRAFT mode killed —
  // see Organizer.ebayDefaultPublishMode @deprecated comment in schema.prisma).
  ebayDefaultShippingPolicyId: z.string().nullable().optional(),
  ebayStoreUrl: websiteUrlSchema.optional(),
  address: z.string().optional(),
  // eBay Custom Label append toggles
  skuAppendDate: z.boolean().optional(),
  skuAppendCost: z.boolean().optional(),
  skuAppendLocation: z.boolean().optional(),
  // Feature #358: Follower count visibility toggle
  showFollowerCount: z.boolean().optional(),
  // FB Commerce Manager catalog feed toggle
  fbCatalogEnabled: z.boolean().optional(),
  // Feature #603 (2026-08-05): platform-wide default best-offer thresholds (percentages,
  // 0-100). Null clears the default -- distinct from 0, which is a real (if unusual) setting.
  defaultBestOfferAcceptPct: z.number().int().min(0).max(100).nullable().optional(),
  defaultBestOfferDeclinePct: z.number().int().min(0).max(100).nullable().optional(),
  // Feature #602 (2026-08-05): AI Message-Reply Autosend opt-in (price/availability),
  // OFF by default, separate from any prior extension autosend opt-in.
  autosendPriceAvailabilityEnabled: z.boolean().optional(),
}).strict();

const awardBadgesSchema = z.object({
  userId: z.string().min(1, 'User ID is required'),
  badgeId: z.string().min(1, 'Badge ID is required'),
  earnedAt: z.string().datetime().optional(),
});

const claimRequestSchema = z.object({
  claimantEmail: z.string().trim().toLowerCase().max(254, 'Email address is too long').email('Invalid email address'),
  claimantName: z.string().trim().min(1, 'Name is required').max(100, 'Name must be 100 characters or fewer'),
  message: z.string().trim().max(1000, 'Message must be 1000 characters or fewer').optional(),
}).strict();

// Platform stats: per-platform listing counts, coverage score, eBay queue management
// Public: FB Commerce Manager catalog feed (no auth — crawled by Facebook bot)
router.get('/:organizerId/export/commerce-feed', exportOrganizerCommerceManagerFeed);

router.get('/me/platform-stats', authenticate, getPlatformStats);
router.get('/me/platform-gap', authenticate, getPlatformGap);
router.patch('/me/ebay-queue-settings', authenticate, updateEbayQueueSettings);
// Auto queue settings (2026-10-23): moved here from the Bearer-only /api/extension router, where the web card's cookie
// PATCH always got 401 BEARER_REQUIRED. Cookie session + the global CSRF check (this path is not CSRF-exempt);
// organizer-only, PRO-gated as before; the controller resolves the organizer from the session (own settings only).
router.get('/me/auto-queue-settings', authenticate, requireOrganizer, requireTier('PRO'), getAutoQueueSettings);
router.patch('/me/auto-queue-settings', authenticate, requireOrganizer, requireTier('PRO'), patchAutoQueueSettings);
// Facebook pacing: daily limits and renewals that need a manual check.
router.get('/me/facebook-pacing', authenticate, requireOrganizer, requireTier('PRO'), getFacebookPacingSettings);
router.patch('/me/facebook-pacing', authenticate, requireOrganizer, requireTier('PRO'), patchFacebookPacingSettings);
router.post('/me/facebook-pacing/retry-renewal', authenticate, requireOrganizer, requireTier('PRO'), retryFacebookRenewal);
router.post('/me/facebook-prices', authenticate, requireOrganizer, requireTier('PRO'), reportFacebookPrices); // "I changed it" on the web card
// 1.0.67 (2026-10-26): "Try again on Poshmark" for items the extension holds back after a Poshmark flag (own held items only).
router.get('/me/facebook-relist-holds', authenticate, requireOrganizer, requireTier('PRO'), getFacebookRelistHolds);
router.post('/me/facebook-relist-holds/release', authenticate, requireOrganizer, requireTier('PRO'), releaseFacebookRelistHolds);
router.post('/me/auto-queue-settings/release-holds', authenticate, requireOrganizer, requireTier('PRO'), releaseHeldPoshmarkItems);
router.post('/me/ebay-queue', authenticate, addToEbayQueue);
router.delete('/me/ebay-queue/:itemId', authenticate, removeFromEbayQueue);
// ADR ebay-renewal-forecasting (2026-09-15): real free-insertion usage + projected GTC-renewal forecast
router.get('/me/ebay-insertions-forecast', authenticate, getEbayInsertionsForecast);
// ebay-markdown-budget-warnings-ux-spec-2026-09-15.md Piece 2, Dev Handoff Note #4:
// list of currently-open eBay price sync issues for the platforms.tsx mini-panel.
router.get('/me/ebay-sync-issues', authenticate, getEbaySyncIssues);
router.post('/me/ebay-sync-issues/retry', authenticate, retryEbaySync);

// The Stripe Connect endpoints (/me/stripe/start-standard-migration, /me/hub-owner/stripe/status,
// /me/hub-owner/stripe/onboard) were removed with Stripe (2026-11-04); index.ts answers them with
// 410 STRIPE_RETIRED. Hub owners connect through /api/square-connect/hub-owner/onboard.

// Authenticated: get revenue analytics for the current organizer
router.get('/me/analytics', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
      select: { id: true, subscriptionTier: true },
    });

    if (!organizer) {
      return res.json({ totalRevenue: 0, totalFees: 0, itemsSold: 0, itemsUnsold: 0, sales: [] });
    }

    // LEGACY 10% / 8% (2026-09-30 audit): fallback ONLY for a purchase with no fee snapshot (the
    // select below carries the snapshot columns, which always win). It restates pre-snapshot history at
    // the rate it was really charged and is never a charge.
    const tierRate = getPlatformFeeRate(organizer.subscriptionTier as SubscriptionTier);

    // Fetch all sales with items and purchases
    const sales = await prisma.sale.findMany({
      where: { organizerId: organizer.id },
      include: {
        items: {
          where: { listingType: { not: 'CONSIGNOR_TAG' } },
          select: { id: true, status: true },
        },
        // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
        purchases: {
          where: { status: 'PAID', isTestTransaction: false },
          // item.listingType/auctionStartPrice let the reporting helper below recognise an
          // auction and strip the buyer's 5% premium back out of `amount`. The fee-snapshot
          // columns are what the platform ACTUALLY took at charge time — preferred over any
          // recomputation from this organizer's current tier.
          select: {
            amount: true,
            buyerPremiumAmount: true,
            commissionAmount: true,
            organizerAbsorbedPremium: true,
            item: { select: { listingType: true, auctionStartPrice: true } },
          },
        },
      },
      orderBy: { startDate: 'asc' },
    });

    let totalRevenue = 0;
    let totalFees = 0;
    let itemsSold = 0;
    let itemsUnsold = 0;
    let completedSalesCount = 0;
    let totalGMV = 0;

    const saleBreakdown = sales.map((sale: any) => {
      // TWO SEPARATE FEES (Patrick ruling, 2026-08-17 — see utils/feeCalculator.ts header).
      // The organizer's commission (10%/8%) applies to EVERY sale, auctions included. The
      // auction buyer's 5% premium came out of the WINNER's pocket, so it belongs in neither
      // the organizer's revenue nor their fee — it is stripped out of `amount` for both.
      // A $200 win at SIMPLE reports $200.00 revenue / $20.00 fees. (Reversal: an earlier pass
      // the same day reported the stored Purchase.platformFeeAmount here, which now holds the
      // COMBINED premium + commission.) The non-auction subtotal is still multiplied and
      // rounded ONCE, so a sale with no auction purchases produces a byte-identical number.
      const coversFee = (sale as any).coversFee === true;
      let nonAuctionRevenue = 0;
      let auctionRevenue = 0;
      let auctionFees = 0;
      // ROUTING (2026-08-17): a purchase goes through resolveOrganizerFeeReport when it is an
      // auction lot (the premium has to come back out of `amount`) OR when it carries a fee
      // SNAPSHOT (what the platform actually took, which beats any recomputation). Everything
      // else — every pre-snapshot regular sale — stays on the batched multiply below, which is
      // multiplied and rounded ONCE for the whole set. That is deliberate: rounding per purchase
      // instead would shift historical totals by cents, so existing rows keep byte-identical
      // numbers and only newly-snapshotted rows change how they are computed.
      for (const p of sale.purchases as any[]) {
        const hasFeeSnapshot = p.commissionAmount !== null && p.commissionAmount !== undefined;
        if (isAuctionListing(p.item) || hasFeeSnapshot) {
          const report = resolveOrganizerFeeReport(
            {
              amount: Number(p.amount) || 0,
              item: p.item,
              sale: { coversFee },
              buyerPremiumAmount: p.buyerPremiumAmount,
              commissionAmount: p.commissionAmount,
              organizerAbsorbedPremium: p.organizerAbsorbedPremium,
            },
            tierRate
          );
          auctionRevenue += report.grossSalePrice;
          auctionFees += report.platformFee;
        } else {
          nonAuctionRevenue += Number(p.amount) || 0;
        }
      }
      const saleRevenue = parseFloat((nonAuctionRevenue + auctionRevenue).toFixed(2));
      const saleFees = parseFloat((nonAuctionRevenue * tierRate + auctionFees).toFixed(2));
      const saleSold = sale.items.filter((i: any) => i.status === 'SOLD').length;
      const saleUnsold = sale.items.filter((i: any) => i.status !== 'SOLD').length;

      totalRevenue += saleRevenue;
      totalFees += saleFees;
      itemsSold += saleSold;
      itemsUnsold += saleUnsold;
      totalGMV += saleRevenue;

      // Count as completed if status is ENDED or PUBLISHED and has at least one PAID purchase
      if ((sale.status === 'ENDED' || sale.status === 'PUBLISHED') && sale.purchases.length > 0) {
        completedSalesCount++;
      }

      return {
        id: sale.id,
        title: sale.title,
        status: sale.status,
        itemsSold: saleSold,
        itemsUnsold: saleUnsold,
        revenue: saleRevenue,
        fees: saleFees,
        qrScanCount: (sale as any).qrScanCount ?? 0,
      };
    });

    res.json({
      totalRevenue,
      totalFees,
      itemsSold,
      itemsUnsold,
      completedSalesCount,
      totalGMV,
      sales: saleBreakdown,
    });
  } catch (error) {
    console.error('Error fetching organizer analytics:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /organizers/stats — consolidated dashboard stats (revenue, items, active sale metrics)
router.get('/stats', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.json({
        revenue: { totalLifetime: 0, currentSale: 0, thisMonth: 0 },
        items: { total: 0, available: 0, sold: 0, draft: 0 },
        activeSale: null,
      });
    }

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    // Fetch all sales with purchase and item data
    const sales = await prisma.sale.findMany({
      where: { organizerId: organizer.id },
      include: {
        items: {
          where: { listingType: { not: 'CONSIGNOR_TAG' } },
          select: { id: true, status: true, draftStatus: true, inInventory: true },
        },
        // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
        purchases: {
          where: { status: 'PAID', isTestTransaction: false },
          select: { amount: true, createdAt: true },
        },
      },
    });

    // Calculate lifetime revenue and this month's revenue
    let totalLifetime = 0;
    let thisMonth = 0;
    sales.forEach((sale: any) => {
      sale.purchases.forEach((p: any) => {
        const amount = Number(p.amount) || 0;
        totalLifetime += amount;
        if (new Date(p.createdAt) >= monthStart) {
          thisMonth += amount;
        }
      });
    });

    // Find most recently ended sale — for PostSaleMomentumCard sale-specific revenue
    const mostRecentEndedSale = [...sales]
      .filter((s: any) => s.status === 'ENDED')
      .sort((a: any, b: any) => new Date(b.endDate).getTime() - new Date(a.endDate).getTime())[0] ?? null;
    const mostRecentEndedRevenue = mostRecentEndedSale
      ? mostRecentEndedSale.purchases.reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0)
      : 0;

    // Find active sale (prefer PUBLISHED over DRAFT — match getDashboardState logic on frontend)
    const activeSale = sales.find(
      (s: any) => s.status === 'PUBLISHED'
    ) || sales.find(
      (s: any) => s.status === 'DRAFT'
    );

    // Count items by status — exclude inventory source items (inInventory=true are library originals,
    // not sale items; their pulled copies are counted separately via inInventory=false)
    let totalItems = 0;
    let availableItems = 0;
    let soldItems = 0;
    let draftItems = 0;
    // Draft count is scoped to the active sale only (not inventory container or ended sales)
    const activeSaleId = activeSale?.id;
    sales.forEach((sale: any) => {
      sale.items.forEach((item: any) => {
        if (item.inInventory) return; // skip inventory source items (eBay library)
        totalItems++;
        // Count unpublished items only from the active sale
        if (item.draftStatus !== 'PUBLISHED' && sale.id === activeSaleId) {
          draftItems++;
        } else if (item.draftStatus === 'PUBLISHED' && item.status === 'SOLD') {
          soldItems++;
        } else if (item.draftStatus === 'PUBLISHED' && item.status === 'AVAILABLE') {
          availableItems++;
        }
      });
    });

    let activeSaleData: any = null;
    if (activeSale) {
      const activeItemCount = activeSale.items.filter(
        (i: any) => i.draftStatus !== 'DRAFT' && i.status !== 'SOLD'
      ).length;
      const itemCount = activeSale.items.filter(
        (i: any) => i.draftStatus !== 'DRAFT'
      ).length;
      // S1200-audit fix: dashboard's "Items Listed" tile was reading the organizer-WIDE
      // items.total (summed across every sale this organizer owns) while every sibling
      // metric on this same card (viewCount, holdCount, itemsSold) is scoped to just
      // activeSale -- so "Items Listed" silently showed a bigger, unrelated number
      // (e.g. 193 org-wide vs 191 actually in this sale). totalItemCount mirrors the
      // add-items page's count exactly: every Item row with this saleId, any draftStatus
      // (DRAFT/PENDING_REVIEW/PUBLISHED), minus inInventory items -- same exclusion the
      // organizer-wide `items` aggregate above already applies (see `if (item.inInventory) return;`).
      const totalItemCount = activeSale.items.filter(
        (i: any) => !i.inInventory
      ).length;
      const itemsSold = activeSale.items.filter(
        (i: any) => i.status === 'SOLD'
      ).length;
      const activeSaleRevenue = activeSale.purchases.reduce(
        (sum: number, p: any) => sum + (Number(p.amount) || 0),
        0
      );
      const holdCount = await prisma.itemReservation.count({
        where: {
          status: 'PENDING',
          item: {
            saleId: activeSale.id,
          },
        },
      });

      activeSaleData = {
        id: activeSale.id,
        title: activeSale.title,
        status: activeSale.status,
        saleType: activeSale.saleType ?? 'ESTATE',
        saleSubtype: activeSale.saleSubtype ?? null,
        isCharitySale: activeSale.isCharitySale ?? false,
        endDate: activeSale.endDate,
        viewCount: activeSale.qrScanCount ?? 0,
        holdCount,
        itemCount,
        totalItemCount,
        itemsSold,
      };
    }

    res.json({
      revenue: {
        totalLifetime,
        currentSale: activeSale?.purchases.reduce((sum: any, p: any) => sum + (Number(p.amount) || 0), 0) ?? 0,
        thisMonth,
        mostRecentEndedSale: mostRecentEndedRevenue,
      },
      items: {
        total: totalItems,
        available: availableItems,
        sold: soldItems,
        draft: draftItems,
      },
      activeSale: activeSaleData,
    });
  } catch (error) {
    console.error('Error fetching organizer stats:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /organizers/performance?saleId=X&range=30d — seller performance dashboard metrics
// Feature #6: Revenue, top items, conversion rate, category breakdown, hold/no-show rate
router.get('/performance', authenticate, getPerformanceMetricsHandler);

// PATCH /organizers/me — update current organizer's profile (businessName, phone, bio, onboardingComplete)
router.patch('/me', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const validatedData = organizerProfileSchema.parse(req.body);
    const { businessName, phone, bio, tagline, yearFounded, onboardingComplete, website, facebook, instagram, etsy, twitterUrl, tiktokUrl, youtubeUrl, pinterestUrl, venmoHandle, zelleHandle, pickupWindows, brandLogoUrl, brandPrimaryColor, brandSecondaryColor, customStorefrontSlug, brandFontFamily, brandBannerImageUrl, brandAccentColor, timezone, byAppointment, organizerTypes, ebayDefaultShippingPolicyId, ebayStoreUrl, address, skuAppendDate, skuAppendCost, skuAppendLocation, showFollowerCount, fbCatalogEnabled, defaultBestOfferAcceptPct, defaultBestOfferDeclinePct, autosendPriceAvailabilityEnabled } = validatedData;

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    const updated = await prisma.organizer.update({
      where: { userId: req.user.id },
      data: {
        ...(businessName && { businessName }),
        ...(phone && { phone }),
        ...(bio !== undefined && { bio }),
        ...(tagline !== undefined && { tagline }),
        ...(yearFounded !== undefined && { yearFounded }),
        ...(onboardingComplete !== undefined && { onboardingComplete }),
        ...(website !== undefined && { website }),
        ...(facebook !== undefined && { facebook }),
        ...(instagram !== undefined && { instagram }),
        ...(etsy !== undefined && { etsy }),
        ...(twitterUrl !== undefined && { twitterUrl }),
        ...(tiktokUrl !== undefined && { tiktokUrl }),
        ...(youtubeUrl !== undefined && { youtubeUrl }),
        ...(pinterestUrl !== undefined && { pinterestUrl }),
        ...(venmoHandle !== undefined && { venmoHandle }),
        ...(zelleHandle !== undefined && { zelleHandle }),
        ...(pickupWindows !== undefined && { pickupWindows }),
        ...(brandLogoUrl !== undefined && { brandLogoUrl }),
        ...(brandPrimaryColor !== undefined && { brandPrimaryColor }),
        ...(brandSecondaryColor !== undefined && { brandSecondaryColor }),
        ...(customStorefrontSlug !== undefined && { customStorefrontSlug }),
        ...(brandFontFamily !== undefined && { brandFontFamily }),
        ...(brandBannerImageUrl !== undefined && { brandBannerImageUrl }),
        ...(brandAccentColor !== undefined && { brandAccentColor }),
        ...(timezone !== undefined && { timezone }),
        ...(byAppointment !== undefined && { byAppointment }),
        ...(organizerTypes !== undefined && { organizerTypes }),
        ...(ebayDefaultShippingPolicyId !== undefined && { ebayDefaultShippingPolicyId }),
        ...(ebayStoreUrl !== undefined && { ebayStoreUrl }),
        ...(address !== undefined && { address }),
        ...(skuAppendDate !== undefined && { skuAppendDate }),
        ...(skuAppendCost !== undefined && { skuAppendCost }),
        ...(skuAppendLocation !== undefined && { skuAppendLocation }),
        ...(showFollowerCount !== undefined && { showFollowerCount }),
        ...(fbCatalogEnabled !== undefined && {
          fbCatalogEnabled,
          ...(fbCatalogEnabled ? { fbCatalogRegisteredAt: new Date() } : {}),
        }),
        ...(defaultBestOfferAcceptPct !== undefined && { defaultBestOfferAcceptPct }),
        ...(defaultBestOfferDeclinePct !== undefined && { defaultBestOfferDeclinePct }),
        ...(autosendPriceAvailabilityEnabled !== undefined && { autosendPriceAvailabilityEnabled }),
      },
    });

    res.json(stripOrganizerCredentials(updated));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: error.errors });
    }
    console.error('Error updating organizer profile:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /organizers/me/onboarding-complete — mark onboarding as completed, return fresh JWT
router.post('/me/onboarding-complete', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    const updated = await prisma.organizer.update({
      where: { userId: req.user.id },
      data: { onboardingComplete: true },
    });

    // Generate fresh JWT with updated onboardingComplete flag
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
    });

    const token = jwt.sign(
      {
        id: user!.id,
        email: user!.email,
        name: user!.name,
        role: user!.role,
        referralCode: user!.referralCode,
        tokenVersion: user!.tokenVersion,
        subscriptionTier: updated.subscriptionTier ?? 'SIMPLE',
        organizerTokenVersion: updated.tokenVersion ?? 0,
        onboardingComplete: updated.onboardingComplete,
        guildXp: user!.guildXp || 0, // Phase 2a: Explorer's Guild XP
        ...supportSessionClaims(req.user),
      },
      process.env.JWT_SECRET!,
      { expiresIn: reissuedTokenTtl(req.user) }
    );

    res.json({ success: true, onboardingComplete: updated.onboardingComplete, token });
  } catch (error) {
    console.error('Error marking onboarding complete:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Authenticated: get current organizer's own profile + tier data (Phase 22)
// Must be registered before /:id to avoid being swallowed by the wildcard
router.get('/me', authenticate, checkTierLapse, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
      include: {
        _count: {
          select: {
            followers: true,
          },
        },
      },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    const [endedSalesCount, reviews] = await Promise.all([
      prisma.sale.count({
        where: { organizerId: organizer.id, status: 'ENDED' },
      }),
      prisma.review.findMany({
        where: { sale: { organizerId: organizer.id } },
        select: { rating: true },
      }),
    ]);

    const followerCount = (organizer as any)._count.followers ?? 0;
    const avgRating =
      reviews.length > 0
        ? Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length) * 10) / 10
        : 0;

    // Build progress message toward next tier
    let progressMessage = '';
    if (organizer.reputationTier === 'NEW') {
      const salesNeeded = Math.max(0, 5 - endedSalesCount);
      if (salesNeeded > 0) {
        progressMessage = `${salesNeeded} more completed sale${salesNeeded !== 1 ? 's' : ''} to reach Trusted Seller.`;
      } else {
        progressMessage = 'Achieve a 4.0+ average rating to reach Trusted Seller.';
      }
    } else if (organizer.reputationTier === 'TRUSTED') {
      const parts: string[] = [];
      const salesNeeded = Math.max(0, 20 - endedSalesCount);
      const followersNeeded = Math.max(0, 50 - followerCount);
      if (salesNeeded > 0) parts.push(`${salesNeeded} more sale${salesNeeded !== 1 ? 's' : ''}`);
      if (followersNeeded > 0) parts.push(`${followersNeeded} more follower${followersNeeded !== 1 ? 's' : ''}`);
      if (avgRating < 4.5) parts.push('a 4.5+ average rating');
      progressMessage = parts.length > 0
        ? `Need ${parts.join(', ')} to reach Estate Curator.`
        : 'You qualify for Estate Curator. Tier recalculation runs weekly.';
    } else {
      progressMessage = "You've reached the highest tier!";
    }

    // Feature #11: Include referral discount expiry so frontend can display active discount banner
    const discountExpiry = (organizer as any).referralDiscountExpiry as Date | null;
    const referralDiscountActive = discountExpiry != null && discountExpiry > new Date();

    // Feature #75: Include subscription lapse status — use checkTierLapse middleware result for consistent
    // single source of truth (same logic as auth.ts /me and JWT middleware). Avoids split-brain between
    // subscriptionStatus field and UserRoleSubscription.tierLapsedAt.
    const subscriptionLapsed = req.user.subscriptionLapsed ?? false;

    res.json({
      id: organizer.id,
      businessName: organizer.businessName,
      phone: organizer.phone,
      bio: organizer.bio,
      tagline: (organizer as any).tagline || null,
      organizerTypes: (organizer as any).organizerTypes || [],
      yearFounded: (organizer as any).yearFounded || null,
      website: organizer.website,
      facebook: (organizer as any).facebook || null,
      instagram: (organizer as any).instagram || null,
      etsy: (organizer as any).etsy || null,
      twitterUrl: (organizer as any).twitterUrl || null,
      tiktokUrl: (organizer as any).tiktokUrl || null,
      youtubeUrl: (organizer as any).youtubeUrl || null,
      pinterestUrl: (organizer as any).pinterestUrl || null,
      reputationTier: organizer.reputationTier,
      avgRating: organizer.avgRating,
      totalReviews: organizer.totalReviews,
      completedSales: endedSalesCount,
      followerCount,
      progressMessage,
      onboardingComplete: (organizer as any).onboardingComplete,
      referralDiscountActive,
      referralDiscountExpiry: discountExpiry ? discountExpiry.toISOString() : null,
      subscriptionLapsed,
      stripeConnected: !!(organizer as any).stripeConnectId,
      // ADR-023 Express->Standard Stripe migration banner removed 2026-09-12
      // (Patrick-approved Stripe-removal pass): the Stripe platform account is
      // permanently closed, so this concept no longer applies to any organizer.
      // StripeMigrationBanner.tsx deleted; these response fields deleted with it.
      subscriptionTier: organizer.subscriptionTier ?? 'SIMPLE',
      graceEndAt: (organizer as any).graceEndAt ? (organizer as any).graceEndAt.toISOString() : null,
      graceTierBefore: (organizer as any).graceTierBefore || null,
      venmoHandle: (organizer as any).venmoHandle || null,
      zelleHandle: (organizer as any).zelleHandle || null,
      ebayStoreUrl: (organizer as any).ebayStoreUrl || null,
      foundingOrgBadge: (organizer as any).foundingOrgBadge ?? false,
      fbCatalogEnabled: (organizer as any).fbCatalogEnabled ?? false,
      address: organizer.address || null,
      pickupWindows: (organizer as any).pickupWindows || null,
      timezone: (organizer as any).timezone || null,
      byAppointment: (organizer as any).byAppointment ?? false,
      skuAppendDate: (organizer as any).skuAppendDate ?? false,
      skuAppendCost: (organizer as any).skuAppendCost ?? false,
      skuAppendLocation: (organizer as any).skuAppendLocation ?? false,
      showFollowerCount: (organizer as any).showFollowerCount ?? true,
      defaultBestOfferAcceptPct: (organizer as any).defaultBestOfferAcceptPct ?? null,
      defaultBestOfferDeclinePct: (organizer as any).defaultBestOfferDeclinePct ?? null,
      autosendPriceAvailabilityEnabled: (organizer as any).autosendPriceAvailabilityEnabled ?? false,
    });
  } catch (error) {
    console.error('Error fetching organizer /me profile:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/organizers/me/referral-stats — Feature #398: Org referral loop dashboard stats
// Returns referral link, total orgs referred, first-sale count, XP earned
router.get('/me/referral-stats', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    // Generate referral code if the organizer doesn't have one yet
    await generateReferralCode(req.user.id);

    const stats = await getOrgReferralStats(req.user.id);
    return res.json(stats);
  } catch (error) {
    console.error('[referral-stats] Error:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ADR-131: Facebook sold alerts (forwarding address). Organizer-scoped: the organizer is
// always resolved from req.user.id, never from a client-supplied id, so there is no IDOR
// surface. The first GET creates the organizer's routing token (organizer-initiated write).
const facebookSoldEmailRegenerateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { message: 'Too many address changes. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

async function buildFacebookSoldEmailPayload(organizerId: string, token: string) {
  const lastEmailSold = await prisma.item.findFirst({
    where: {
      lastSoldVia: SOLD_VIA_FB_EMAIL_ORDER,
      OR: [{ organizerId }, { sale: { organizerId } }],
    },
    orderBy: { updatedAt: 'desc' },
    select: { updatedAt: true },
  });
  return {
    address: buildFacebookSoldForwardingAddress(token),
    token,
    autoConfirmEnabled: process.env.GMAIL_FORWARDING_AUTOCONFIRM_ENABLED === 'true',
    lastSoldEmailAt: lastEmailSold?.updatedAt ?? null,
  };
}

// GET /api/organizers/me/facebook-sold-email
router.get('/me/facebook-sold-email', authenticate, requireOrganizer, async (req: AuthRequest, res: Response) => {
  try {
    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user!.id },
      select: { id: true },
    });
    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }
    const token = await ensureFacebookSoldEmailToken(organizer.id);
    return res.json(await buildFacebookSoldEmailPayload(organizer.id, token));
  } catch (error) {
    console.error('[facebook-sold-email] Error:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/organizers/me/facebook-sold-email/regenerate
router.post(
  '/me/facebook-sold-email/regenerate',
  authenticate,
  requireOrganizer,
  facebookSoldEmailRegenerateLimiter,
  async (req: AuthRequest, res: Response) => {
    try {
      const organizer = await prisma.organizer.findUnique({
        where: { userId: req.user!.id },
        select: { id: true },
      });
      if (!organizer) {
        return res.status(404).json({ message: 'Organizer profile not found' });
      }
      const token = await regenerateFacebookSoldEmailToken(organizer.id);
      return res.json(await buildFacebookSoldEmailPayload(organizer.id, token));
    } catch (error) {
      console.error('[facebook-sold-email/regenerate] Error:', error);
      return res.status(500).json({ message: 'Server error' });
    }
  }
);

// GET /api/organizers/me/sales — Get all sales for the current organizer
// Returns array of sales with basic info (id, title, status, etc.)
router.get('/me/sales', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    // Fetch all sales for this organizer
    const sales = await prisma.sale.findMany({
      where: { organizerId: organizer.id },
      select: {
        id: true,
        title: true,
        status: true,
        startDate: true,
        endDate: true,
        saleType: true,
        qrScanCount: true,
        organizerId: true,
        purchaseModel: true,
        alaCarteFeePaid: true,
      },
      orderBy: { startDate: 'desc' },
    });

    // hasProFeatures: PRO/TEAMS, or this sale has the paid $9.99 a-la-carte upgrade (lib/saleProFeatures.ts). The
    // line-queue page uses it to unlock the Virtual Queue for that one sale.
    res.json(sales.map((s) => ({ ...s, hasProFeatures: saleHasProFeatures(s, organizer) })));
  } catch (error) {
    console.error('Error fetching organizer sales:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Phase 32: CSV export — GET /api/organizers/me/export/items/:saleId
// Streams a CSV of all items in the given sale (organizer-owned sales only)
// 2026-09-29: PRO and above (roadmap #125, CSV export is a PRO feature) and formula-injection safe.
router.get('/me/export/items/:saleId', authenticate, requireTier('PRO'), async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
    if (!organizer) return res.status(404).json({ message: 'Organizer profile not found' });

    // Verify the sale belongs to this organizer
    const sale = await prisma.sale.findFirst({
      where: { id: req.params.saleId, organizerId: organizer.id },
      select: { title: true },
    });
    if (!sale) return res.status(404).json({ message: 'Sale not found' });

    const items = await prisma.item.findMany({
      where: { saleId: req.params.saleId, listingType: { not: 'CONSIGNOR_TAG' } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        title: true,
        description: true,
        price: true,
        auctionStartPrice: true,
        currentBid: true,
        condition: true,
        category: true,
        status: true,
        auctionEndTime: true,
        createdAt: true,
      },
    });

    // Build CSV. csvCell (utils/csvSafe.ts) quotes fields containing commas/quotes/newlines and
    // neutralizes spreadsheet formula injection (text cells starting with = + - @ get a leading apostrophe).
    const esc = csvCell;

    const header = ['id', 'title', 'description', 'price', 'auctionStartPrice', 'currentBid',
                    'condition', 'category', 'status', 'auctionEndTime', 'createdAt'];
    const rows = items.map((item) => [
      item.id, item.title, item.description, item.price, item.auctionStartPrice,
      item.currentBid, item.condition, item.category, item.status,
      item.auctionEndTime?.toISOString() ?? '', item.createdAt.toISOString(),
    ].map(esc).join(','));

    const csv = [header.join(','), ...rows].join('\r\n');
    const filename = `${sale.title.replace(/[^a-z0-9]/gi, '_')}_items.csv`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (error) {
    console.error('Error exporting items CSV:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #66: GET /api/organizers/export
// Download all organizer data as a ZIP with three CSVs (sales, items, purchases)
// Must be registered BEFORE /:id to avoid Express matching 'export' as an id param
router.get('/export', authenticate, exportOrganizer);

// Feature #89: GET /api/organizer/sales/:saleId/print-kit
// Download unified print kit PDF (QR code + item barcode stickers)
// Must be registered BEFORE /:id wildcard
router.get('/:saleId/print-kit', authenticate, getPrintKit);

// Feature #240: GET /api/organizer/sales/:saleId/signs/[type]
// Download sign templates: yard | directional | table-tent | hang-tag | full-kit
router.get('/:saleId/signs/yard', authenticate, getYardSignKit);
router.get('/:saleId/signs/directional', authenticate, getDirectionalSignKit);
router.get('/:saleId/signs/table-tent', authenticate, getTableTentKit);
router.get('/:saleId/signs/tear-off', authenticate, getTearOffFlyer);
router.get('/:saleId/signs/hang-tag', authenticate, getHangTagKit);
router.get('/:saleId/signs/full-kit', authenticate, getFullSignKitPDF);

// Feature #241: GET /api/organizers/:saleId/print-kit/price-sheet
// Download pre-printed price cheat sheet (27 price points, 3×9 grid)
router.get('/:saleId/print-kit/price-sheet', authenticate, getPriceSheet);

// Label Sheet Composer — batch QR pricetag generation
router.get('/:saleId/cheatsheet', authenticate, getCheatsheet);
router.get('/:saleId/items-for-labels', authenticate, getItemsForLabels);
router.post('/:saleId/label-batch', authenticate, createLabelBatch);
router.get('/batches/:batchId/print', authenticate, printLabelBatch);

// GET /organizers/efficiency-stats — Organizer benchmarks vs. cohort
// Must be registered BEFORE /:id to avoid Express matching 'efficiency-stats' as an id param
router.get('/efficiency-stats', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;

    const organizer = await prisma.organizer.findUnique({
      where: { userId },
      select: { id: true, totalSales: true },
    });
    if (!organizer) return res.status(404).json({ message: 'Organizer not found.' });

    // Fetch this organizer's sales with items
    const sales = await prisma.sale.findMany({
      where: { organizerId: organizer.id, status: 'ENDED' },
      select: {
        createdAt: true,
        items: {
          where: { listingType: { not: 'CONSIGNOR_TAG' } },
          select: { status: true, createdAt: true, draftStatus: true },
        },
      },
    });

    // Average photo-to-publish time (approximation: item createdAt to sale publish)
    let totalPublishMinutes = 0;
    let publishCount = 0;
    let totalItems = 0;
    let soldItems = 0;

    sales.forEach((sale: any) => {
      sale.items.forEach((item: any) => {
        totalItems++;
        if (item.status === 'SOLD') soldItems++;
        if (item.draftStatus === 'PUBLISHED') {
          const diff = (new Date(item.createdAt).getTime() - new Date(sale.createdAt).getTime()) / 60000;
          if (diff > 0 && diff < 10080) { // Cap at 7 days
            totalPublishMinutes += diff;
            publishCount++;
          }
        }
      });
    });

    const avgPhotoToPublishMinutes = publishCount > 0 ? Math.round(totalPublishMinutes / publishCount) : 0;
    const sellThroughRate = totalItems > 0 ? soldItems / totalItems : 0;

    // Simple percentile rank (based on total sales vs the organizer cohort).
    // 2026-10-23 (first-sale QA): "Compared to N organizers" counted every Organizer row, including the
    // scraped / unmanaged directory listings (isUnmanagedListing) that no real organizer runs, so the
    // dashboard quoted a cohort of directory shells. Cohort = real, managed organizer accounts only, the
    // same rule the admin organizer counts use (adminController: isUnmanagedListing false).
    const cohortWhere = { isUnmanagedListing: false };
    const allOrganizers = await prisma.organizer.count({ where: cohortWhere });
    const betterOrganizers = await prisma.organizer.count({
      where: { ...cohortWhere, totalSales: { lt: organizer.totalSales } },
    });
    const percentileRank = allOrganizers > 0 ? Math.round((betterOrganizers / allOrganizers) * 100) : 50;

    // Generate tips
    const tips: string[] = [];
    if (avgPhotoToPublishMinutes > 30) tips.push('Try batch-uploading photos to reduce your listing time.');
    if (sellThroughRate < 0.5) tips.push('Consider lowering prices on slow-moving items or using Auto-Markdown.');
    if (sellThroughRate >= 0.8) tips.push('Great sell-through rate! You could try higher starting prices.');
    if (tips.length === 0) tips.push('You\'re performing well. Keep up the great work!');

    res.json({
      avgPhotoToPublishMinutes,
      sellThroughRate: Math.round(sellThroughRate * 100) / 100,
      percentileRank,
      cohortSize: allOrganizers,
      tips,
    });
  } catch (error) {
    console.error('efficiency-stats error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #361: GET /organizers/claim/verify/:token — verify magic link email
router.get('/claim/verify/:token', async (req: Request, res: Response) => {
  try {
    const { token } = req.params;

    const claimRequest = await prisma.claimRequest.findUnique({
      where: { verificationToken: token },
      include: { organizer: { select: { id: true, businessName: true } } },
    });

    if (!claimRequest) {
      return res.status(404).json({ message: 'Invalid or expired verification link' });
    }

    if (claimRequest.emailVerifiedAt) {
      return res.status(200).json({ message: 'Email already verified', alreadyVerified: true });
    }

    // Check 72-hour expiry
    const expiryMs = 72 * 60 * 60 * 1000;
    if (Date.now() - claimRequest.createdAt.getTime() > expiryMs) {
      return res.status(410).json({ message: 'Verification link has expired. Please submit a new claim request.' });
    }

    await prisma.claimRequest.update({
      where: { id: claimRequest.id },
      data: { emailVerifiedAt: new Date() },
    });

    return res.status(200).json({
      message: 'Email verified successfully. We\'ll review your claim within 2-3 business days.',
      organizerName: claimRequest.organizer.businessName,
    });
  } catch (error) {
    console.error('Error verifying claim email:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Feature #361: GET /organizers/admin/claim-requests — list all claim requests
router.get('/admin/claim-requests', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    // Check admin role
    const isAdmin = req.user?.roles?.includes('ADMIN') || req.user?.role === 'ADMIN';
    if (!isAdmin) return res.status(403).json({ message: 'Admin access required' });

    const { status } = req.query;

    const claims = await prisma.claimRequest.findMany({
      where: status ? { status: status as string } : {},
      include: {
        organizer: { select: { id: true, businessName: true, isClaimed: true } },
      },
      orderBy: [
        { emailVerifiedAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
    });

    return res.json(claims);
  } catch (error) {
    console.error('Error fetching claim requests:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Feature #361: POST /organizers/admin/claim-requests/:id/approve
router.post('/admin/claim-requests/:id/approve', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const isAdmin = req.user?.roles?.includes('ADMIN') || req.user?.role === 'ADMIN';
    if (!isAdmin) return res.status(403).json({ message: 'Admin access required' });

    const claim = await prisma.claimRequest.findUnique({
      where: { id: req.params.id },
      include: { organizer: true },
    });

    if (!claim) return res.status(404).json({ message: 'Claim not found' });
    if (claim.status !== 'PENDING') return res.status(409).json({ message: 'Claim is not in PENDING state' });

    // Approve: update claim status AND mark organizer as claimed
    await prisma.$transaction([
      prisma.claimRequest.update({
        where: { id: claim.id },
        data: { status: 'APPROVED', reviewedAt: new Date(), reviewedBy: req.user!.id },
      }),
      prisma.organizer.update({
        where: { id: claim.organizerId },
        data: { isClaimed: true, isUnmanagedListing: false },
      }),
    ]);

    // Award XP to any shopper who introduced this organizer
    prisma.shopperOrganizerIntroduction.findFirst({
      where: { organizerId: claim.organizerId, claimedAt: null },
      orderBy: { introducedAt: 'asc' },
      select: { shopperId: true },
    }).then(intro => {
      if (intro) {
        awardOrganizerClaimedXp(intro.shopperId, claim.organizerId).catch(err =>
          console.error('[XP] awardOrganizerClaimedXp failed silently:', err)
        );
      }
    }).catch(err => console.error('[XP] intro lookup failed:', err));

    return res.json({ success: true, message: 'Claim approved' });
  } catch (error) {
    console.error('Error approving claim:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Feature #361: POST /organizers/admin/claim-requests/:id/reject
router.post('/admin/claim-requests/:id/reject', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const isAdmin = req.user?.roles?.includes('ADMIN') || req.user?.role === 'ADMIN';
    if (!isAdmin) return res.status(403).json({ message: 'Admin access required' });

    const claim = await prisma.claimRequest.findUnique({ where: { id: req.params.id } });
    if (!claim) return res.status(404).json({ message: 'Claim not found' });

    await prisma.claimRequest.update({
      where: { id: claim.id },
      data: { status: 'REJECTED', reviewedAt: new Date(), reviewedBy: req.user!.id },
    });

    return res.json({ success: true, message: 'Claim rejected' });
  } catch (error) {
    console.error('Error rejecting claim:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/organizers/off-platform-sales -- Bring-Your-Own-Rails (BYOR, 2026-09-06). The
// organizer's own paginated log of items marked sold off-platform. Registered here (a static
// path, NOT under /me) rather than under a new singular /api/organizer/* prefix -- matches this
// codebase's existing plural /api/organizers mount (findasale-dev scoping correction #4,
// 2026-09-06). MUST be registered before the generic `/:id` route below -- Express matches
// routes in registration order, so a static path declared after `/:id` would be swallowed by it
// (that route treats any single path segment as an id/slug lookup with no early bailout for
// known static routes).
router.get('/off-platform-sales', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
      select: { id: true },
    });
    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const page = Math.max(parseInt(req.query.page as string, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 25, 1), 100);

    const [items, total] = await Promise.all([
      prisma.offPlatformSale.findMany({
        where: { organizerId: organizer.id },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          itemId: true,
          saleId: true,
          quantity: true,
          reportedAmount: true,
          paymentMethodNote: true,
          buyerNameNote: true,
          buyerEmailNote: true,
          billingPeriodKey: true,
          invoiceId: true,
          createdAt: true,
          item: { select: { id: true, title: true, photoUrls: true } },
        },
      }),
      prisma.offPlatformSale.count({ where: { organizerId: organizer.id } }),
    ]);

    res.json({ items, page, limit, total, totalPages: Math.ceil(total / limit) || 1 });
  } catch (error) {
    console.error('Error fetching off-platform sales log:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /organizers/pos-tiers — POS Value Unlock Tiers (Roadmap #127)
// Returns organizer's current tier status based on transaction count + minimum revenue
// Declared before the public organizer lookup below so 'pos-tiers' is not captured as an organizer id.
router.get('/pos-tiers', authenticate, getPosTierStatus);

// Public: get organizer profile + their upcoming/active sales + badges + reputation
// Supports lookup by ID (CUID) or by customStorefrontSlug (user-friendly slug)
// P1 Security: Strip PII (phone, address) from unauthenticated responses
router.get('/:id', publicDirectoryRateLimiter, optionalAuthenticate, async (req: AuthRequest, res: Response) => {
  try {
    // Try lookup by ID first (internal CUID)
    let organizer = await prisma.organizer.findUnique({
      where: { id: req.params.id },
      include: {
        user: {
          include: {
            userBadges: {
              include: {
                badge: true,
              },
            },
          },
        },
        sales: {
          where: {
            status: { in: ['PUBLISHED', 'ENDED'] },
            isInventoryContainer: false,
            deletedAt: null,
          },
          orderBy: { startDate: 'asc' },
          select: {
            id: true,
            title: true,
            description: true,
            address: true,
            city: true,
            state: true,
            zip: true,
            startDate: true,
            endDate: true,
            photoUrls: true,
            status: true,
            saleType: true,
            isPinned: true,
            attendanceCount: true,
            scrapedMetadata: true,
            sourceName: true, // FIX (public storefront scraper-sale disclosure): needed so the
            // frontend can render the same "Sourced from public records" badge SaleCard.tsx
            // already uses on the general marketplace (see components/SaleCard.tsx :315) -- a
            // scraper-synced Sale row must not present identically to a genuine in-app sale
            // on the organizer's public storefront. sourceName convention: null = built in-app,
            // set = scraper-synced (see adminController.ts realSalesCount fix, 2026-08-08).
          },
          take: 200, // P2: bound unbounded public storefront sales list
        },
        broadcasts: {
          orderBy: { sentAt: 'desc' },
          take: 1,
          select: { message: true, sentAt: true },
        },
        shopperIntroductions: {
          where: { claimedAt: { not: null } },
          orderBy: { introducedAt: 'asc' },
          take: 3,
          select: {
            shopper: {
              select: {
                name: true,
                notificationPrefs: true, // decides whether the name may be shown
              },
            },
            introducedAt: true,
          },
        },
        hours: true,
        _count: { select: { followers: true } },
      },
    });

    // If not found by ID, try lookup by customStorefrontSlug (user-friendly slug)
    if (!organizer) {
      organizer = await prisma.organizer.findUnique({
        where: { customStorefrontSlug: req.params.id },
        include: {
          user: {
            include: {
              userBadges: {
                include: {
                  badge: true,
                },
              },
            },
          },
          sales: {
            where: {
              status: { in: ['PUBLISHED', 'ENDED'] },
              isInventoryContainer: false,
              deletedAt: null,
            },
            orderBy: { startDate: 'asc' },
            select: {
              id: true,
              title: true,
              description: true,
              address: true,
              city: true,
              state: true,
              zip: true,
              startDate: true,
              endDate: true,
              photoUrls: true,
              status: true,
              saleType: true,
              isPinned: true,
              attendanceCount: true,
              scrapedMetadata: true,
              sourceName: true, // FIX (public storefront scraper-sale disclosure): needed so the
              // frontend can render the same "Sourced from public records" badge SaleCard.tsx
              // already uses on the general marketplace (see components/SaleCard.tsx :315) -- a
              // scraper-synced Sale row must not present identically to a genuine in-app sale
              // on the organizer's public storefront. sourceName convention: null = built in-app,
              // set = scraper-synced (see adminController.ts realSalesCount fix, 2026-08-08).
            },
            take: 200, // P2: bound unbounded public storefront sales list
          },
          broadcasts: {
            orderBy: { sentAt: 'desc' },
            take: 1,
            select: { message: true, sentAt: true },
          },
          shopperIntroductions: {
            where: { claimedAt: { not: null } },
            orderBy: { introducedAt: 'asc' },
            take: 3,
            select: {
              shopper: {
                select: {
                  name: true,
                  notificationPrefs: true, // decides whether the name may be shown
                },
              },
              introducedAt: true,
            },
          },
          hours: true,
          _count: { select: { followers: true } },
        },
      });
    }

    // The profile of a suspended or deleted account is not public (2026-12-27). Unclaimed directory listings have no
    // suspended owner, so they are unaffected. Admins still see it.
    const ownerBlocked = Boolean(organizer?.user && (organizer.user.suspendedAt || organizer.user.deletedAt));
    if (!organizer || (ownerBlocked && req.user?.role !== 'ADMIN' && !req.user?.roles?.includes('ADMIN'))) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    // An imported business whose only listings were taken off as being abroad has no page here (lib/foreignListings.ts).
    if (organizer.isUnmanagedListing && organizer.sales.length === 0) {
      const foreign = await prisma.organizer.count({ where: { id: organizer.id, ...foreignOnlyOrganizerWhere } });
      if (foreign > 0) return res.status(404).json({ message: 'Organizer not found' });
    }

    // Fetch review count and average rating
    // P2: bound unbounded public findMany — DB-side aggregate instead of loading
    // every review row into memory (was prisma.review.findMany with no take).
    const reviewAgg = await prisma.review.aggregate({
      where: {
        sale: { organizerId: organizer.id }
      },
      _count: true,
      _avg: { rating: true },
    });

    const reviewCount = reviewAgg._count;
    const avgRating = reviewAgg._avg.rating ?? 0;

    // Check if requesting user follows this organizer (viewer resolved by optionalAuthenticate: cookie or Bearer)
    let isFollowing = false;
    const viewer = req.user;
    if (viewer?.id) {
      try {
        const follow = await prisma.follow.findUnique({
          where: { userId_organizerId: { userId: viewer.id, organizerId: organizer.id } },
        });
        isFollowing = !!follow;
      } catch {
        // isFollowing stays false
      }
    }

    // 2026-10-13 privacy gate: organizer phone / street address / exact pin only for the owner or admin.
    // Sale street addresses follow the public sale gate (signed in AND from the day before start).
    const isAdminViewer = viewer?.role === 'ADMIN' || (viewer as any)?.roles?.includes?.('ADMIN');
    const isOwnerViewer = Boolean(viewer?.id && organizer.userId && organizer.userId === viewer.id);
    const privilegedViewer = Boolean(isAdminViewer || isOwnerViewer);
    const gatedSales = gateSalesForViewer(
      (organizer.sales || []).map((s: any) => ({
        ...s,
        organizer: { userId: organizer!.userId, timezone: organizer!.timezone },
      })),
      isAdminViewer ? { id: viewer!.id, role: 'ADMIN' } : viewer
    ).map(({ organizer: _o, ...s }: any) => s);

    const responseData: any = {
      id: organizer.id,
      businessName: organizer.businessName,
      reputationTier: organizer.reputationTier,
      // Phone and street address are never public (2026-10-13, Patrick-approved): only the owner / admin
      // get them back. Everyone else gets a coarse (~1 km) pin.
      phone: privilegedViewer ? organizer.phone : null,
      address: privilegedViewer ? organizer.address : '',
      lat: privilegedViewer ? organizer.lat : coarseCoord(organizer.lat),
      lng: privilegedViewer ? organizer.lng : coarseCoord(organizer.lng),
      contactEmail: organizer.contactEmail || organizer.scrapedEmail || null,
      businessCategory: organizer.businessCategory,
      // Profile fields (S609 + storefront)
      bio: organizer.bio,
      tagline: organizer.tagline,
      yearFounded: organizer.yearFounded,
      profilePhoto: organizer.profilePhoto,
      website: organizer.website,
      facebook: organizer.facebook,
      instagram: organizer.instagram,
      etsy: organizer.etsy,
      twitterUrl: organizer.twitterUrl,
      tiktokUrl: organizer.tiktokUrl,
      youtubeUrl: organizer.youtubeUrl,
      pinterestUrl: organizer.pinterestUrl,
      linkedInUrl: organizer.linkedInUrl,
      // Brand kit fields (#355 org types, brand customization)
      organizerTypes: organizer.organizerTypes,
      brandLogoUrl: organizer.brandLogoUrl,
      brandPrimaryColor: organizer.brandPrimaryColor,
      brandSecondaryColor: organizer.brandSecondaryColor,
      brandFontFamily: organizer.brandFontFamily,
      brandBannerImageUrl: organizer.brandBannerImageUrl,
      brandAccentColor: organizer.brandAccentColor,
      customStorefrontSlug: organizer.customStorefrontSlug,
      subscriptionTier: organizer.tier,
      // Scheduling (#354 business hours)
      pickupWindows: organizer.pickupWindows,
      timezone: organizer.timezone,
      byAppointment: organizer.byAppointment,
      hours: (organizer as any).hours || [],
      // Sales (includes isPinned for #359, attendanceCount for #362)
      sales: gatedSales,
      // Feature #356: Latest Broadcast
      latestBroadcast: (organizer as any).broadcasts?.[0] || null,
      badges: organizer.user?.userBadges?.map((ub: any) => ({
        id: ub.badge.id,
        name: ub.badge.name,
        description: ub.badge.description,
        iconUrl: ub.badge.iconUrl,
        awardedAt: ub.awardedAt,
      })) || [],
      foundingShoppers: (organizer as any).shopperIntroductions?.map((intro: any, i: number) => ({
        // Same rule as every other public list of shoppers: "Jane D." if they opted in, else "Someone", and no account id.
        id: `shopper-${i + 1}`,
        name: publicShopperLabel(intro.shopper.name, intro.shopper.notificationPrefs),
        introducedAt: intro.introducedAt,
      })) || [],
      reviewCount: reviewCount,
      avgRating: Math.round(avgRating * 10) / 10,
      followerCount: (organizer as any)._count?.followers ?? 0,
      showFollowerCount: (organizer as any).showFollowerCount ?? true,
      isFollowing,
      isClaimed: organizer.isClaimed,
      isUnmanagedListing: organizer.isUnmanagedListing,
      foundingOrgBadge: organizer.foundingOrgBadge,
    };

    res.json(responseData);
  } catch (error) {
    console.error('Error fetching organizer profile:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /:id/follow-status — check if current user follows organizer (authenticated)
router.get('/:id/follow-status', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const organizerId = req.params.id;
    const organizer = await prisma.organizer.findUnique({ where: { id: organizerId } });
    if (!organizer) return res.status(404).json({ message: 'Organizer not found' });

    const follow = await prisma.follow.findUnique({
      where: { userId_organizerId: { userId: req.user.id, organizerId } },
    });

    res.json({ isFollowing: !!follow });
  } catch (error) {
    console.error('Error checking follow status:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /:id/follow — follow an organizer (authenticated)
router.post('/:id/follow', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const organizerId = req.params.id;
    const organizer = await prisma.organizer.findUnique({ where: { id: organizerId } });
    if (!organizer) return res.status(404).json({ message: 'Organizer not found' });

    // Can't follow yourself
    if (organizer.userId === req.user.id) {
      return res.status(400).json({ message: 'Cannot follow yourself' });
    }

    const follow = await prisma.follow.upsert({
      where: { userId_organizerId: { userId: req.user.id, organizerId } },
      update: {}, // already following — no-op
      create: { userId: req.user.id, organizerId },
    });

    // Return updated follower count
    const count = await prisma.follow.count({ where: { organizerId } });

    res.json({ following: true, followerCount: count });
  } catch (error) {
    console.error('Error following organizer:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /:id/follow — unfollow an organizer (authenticated)
router.delete('/:id/follow', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const organizerId = req.params.id;

    // Delete the canonical Follow AND any legacy SmartFollow row for the same pair in ONE transaction.
    // getUserFollows re-syncs Follow rows from SmartFollow, so removing only Follow let the follow
    // resurrect itself on the next read.
    await unfollowOrganizerEverywhere(req.user.id, organizerId);

    const count = await prisma.follow.count({ where: { organizerId } });

    res.json({ following: false, followerCount: count });
  } catch (error) {
    console.error('Error unfollowing organizer:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /:id/followers/count — public follower COUNT only (no shopper data)
router.get('/:id/followers/count', publicDirectoryRateLimiter, async (req: Request, res: Response) => {
  try {
    const count = await prisma.follow.count({ where: { organizerId: req.params.id } });
    res.json({ count });
  } catch (error) {
    console.error('Error fetching follower count:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /:id/followers — list followers of an organizer.
// 2026-09-29 (data minimization, GDPR/CCPA): this used to be PUBLIC and returned every follower's
// userId and full name, i.e. anyone could harvest a shopper list. It now requires sign-in, is limited
// to the organizer who owns the audience (or an admin, or workspace staff with the broadcast_alerts
// permission), never returns a userId, and shows names as "First name + last initial".
// The public follower count lives in GET /:id (followerCount) and GET /:id/followers/count.
router.get('/:id/followers', publicDirectoryRateLimiter, authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const organizerId = req.params.id;
    const access = await resolveAudienceAccess(req, organizerId);
    if (!access.allowed) {
      return res.status(403).json({
        message: 'Only the organizer (or their team) can view the follower list.',
        code: 'FOLLOWERS_FORBIDDEN',
      });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit as string) || 20), 50);

    const [followers, total] = await Promise.all([
      prisma.follow.findMany({
        where: { organizerId },
        include: { user: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.follow.count({ where: { organizerId } }),
    ]);

    res.json({
      followers: followers.map((f: any) => ({
        name: firstNameLastInitial(f.user?.name) ?? 'Shopper',
        followedAt: f.createdAt,
      })),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Error fetching followers:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Admin: award badges to organizers based on criteria
router.post('/admin/award-badges', authenticate, requireAdmin, async (req: AuthRequest, res: Response) => {
  try {

    // Ensure default badges exist
    const defaultBadges = [
      {
        name: 'first-time-organizer',
        description: 'First sale listed',
        criteria: { type: 'first-sale' }
      },
      {
        name: 'verified-organizer',
        description: 'Completed 5+ sales',
        criteria: { type: 'completed-sales', count: 5 }
      },
      {
        name: 'top-rated-organizer',
        description: 'Highly rated by shoppers',
        criteria: { type: 'avg-rating', minRating: 4.5, minReviews: 3 }
      }
    ];

    for (const badgeData of defaultBadges) {
      await prisma.badge.upsert({
        where: { name: badgeData.name },
        update: {},
        create: {
          name: badgeData.name,
          description: badgeData.description,
          criteria: badgeData.criteria,
        }
      });
    }

    // Get all organizers
    const organizers = await prisma.organizer.findMany({
      include: {
        user: {
          include: {
            userBadges: true,
          }
        },
        sales: {
          where: {
            status: 'PUBLISHED',
            isInventoryContainer: false,
            deletedAt: null,
          }
        }
      }
    });

    let awardedCount = 0;

    for (const organizer of organizers) {
      if (!organizer.user) continue;

      const existingBadgeNames = organizer.user.userBadges.map((ub: any) => ub.badgeId);

      // Check for first-time organizer badge
      const firstTimeOrgBadge = await prisma.badge.findUnique({
        where: { name: 'first-time-organizer' }
      });

      if (firstTimeOrgBadge && organizer.sales.length > 0 && !existingBadgeNames.includes(firstTimeOrgBadge.id)) {
        await prisma.userBadge.create({
          data: {
            userId: organizer.user.id,
            badgeId: firstTimeOrgBadge.id,
          }
        });
        awardedCount++;
      }

      // Check for verified organizer badge (5+ sales)
      const verifiedOrgBadge = await prisma.badge.findUnique({
        where: { name: 'verified-organizer' }
      });

      if (verifiedOrgBadge && organizer.sales.length >= 5 && !existingBadgeNames.includes(verifiedOrgBadge.id)) {
        await prisma.userBadge.create({
          data: {
            userId: organizer.user.id,
            badgeId: verifiedOrgBadge.id,
          }
        });
        awardedCount++;
      }

      // Check for top-rated organizer badge (avg rating >= 4.5, min 3 reviews)
      const reviews = await prisma.review.findMany({
        where: {
          sale: { organizerId: organizer.id }
        }
      });

      if (reviews.length >= 3) {
        const avgRating = reviews.reduce((sum: number, r: any) => sum + r.rating, 0) / reviews.length;
        const topRatedBadge = await prisma.badge.findUnique({
          where: { name: 'top-rated-organizer' }
        });

        if (topRatedBadge && avgRating >= 4.5 && !existingBadgeNames.includes(topRatedBadge.id)) {
          await prisma.userBadge.create({
            data: {
              userId: organizer.user.id,
              badgeId: topRatedBadge.id,
            }
          });
          awardedCount++;
        }
      }
    }

    res.json({ message: `Badges awarded to ${awardedCount} organizers.` });
  } catch (error) {
    console.error('Error awarding badges:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /organizers/export/csv?saleId=X&format=ebay|amazon|facebook — CSV Export (Roadmap #125)
// Export inventory items for a sale in platform-specific CSV formats (PRO tier required)
router.get('/export/csv', authenticate, getCsvExportHandler);

// ---- Feature: Remove Watermark (TEAMS tier) ----

// GET /api/organizer/settings/watermark — read watermark removal setting
router.get('/settings/watermark', authenticate, getWatermarkSetting);

// PATCH /api/organizer/settings/watermark — update watermark removal setting (TEAMS only)
router.patch('/settings/watermark', authenticate, updateWatermarkSetting);

// ---- Feature #228: Dashboard Widget Endpoints ----

// GET /organizers/sale-pulse/:saleId — Sale Pulse engagement score
router.get('/sale-pulse/:saleId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    const userId = req.user?.id;

    const sale = await prisma.sale.findFirst({
      where: { id: saleId, organizer: { userId } },
      select: { id: true },
    });
    if (!sale) return res.status(404).json({ message: 'Sale not found or access denied.' });

    // Count ripple views (not qrScanCount), item saves (favorites), shopper questions (conversations)
    const [rippleCounts, saleData] = await Promise.all([
      prisma.saleRipple.groupBy({
        by: ['type'],
        where: { saleId },
        _count: true,
      }),
      prisma.sale.findUnique({
        where: { id: saleId },
        select: {
          _count: {
            select: {
              favorites: true,
              conversations: true,
              subscribers: true,
            },
          },
        },
      }),
    ]);

    const pageViews = rippleCounts.find((r) => r.type === 'VIEW')?._count ?? 0;
    const itemSaves = saleData?._count?.favorites ?? 0;
    const shopperQuestions = saleData?._count?.conversations ?? 0;
    const shopperCount = saleData?._count?.subscribers ?? 0;

    // Buzz score: views×0.3 + saves×0.4 + questions×0.3, normalized 0-100
    const rawScore = pageViews * 0.3 + itemSaves * 0.4 + shopperQuestions * 0.3;
    const buzzscore = Math.min(100, Math.round(rawScore));

    res.json({
      saleId,
      pageViews,
      itemSaves,
      shopperQuestions,
      buzzscore,
      shopperCount,
    });
  } catch (error) {
    console.error('sale-pulse error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /organizers/smart-buyers/:saleId — Upcoming shoppers with tier + XP
router.get('/smart-buyers/:saleId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    const userId = req.user?.id;

    const sale = await prisma.sale.findFirst({
      where: { id: saleId, organizer: { userId } },
      select: { id: true, organizerId: true },
    });
    if (!sale) return res.status(404).json({ message: 'Sale not found or access denied.' });

    // Get subscribers + favorites users for this sale, ranked by XP
    const subscribers = await prisma.saleSubscriber.findMany({
      where: { saleId },
      select: {
        user: {
          select: {
            id: true,
            name: true,
            guildXp: true,
            explorerRank: true,
            huntPassActive: true,
          },
        },
      },
    });

    const favoriteUsers = await prisma.favorite.findMany({
      where: { saleId },
      select: {
        user: {
          select: {
            id: true,
            name: true,
            guildXp: true,
            explorerRank: true,
            huntPassActive: true,
          },
        },
      },
    });

    // Deduplicate and merge
    const userMap = new Map<string, any>();
    [...subscribers, ...favoriteUsers].forEach((entry: any) => {
      if (entry.user && !userMap.has(entry.user.id)) {
        userMap.set(entry.user.id, entry.user);
      }
    });

    // Check which users follow this organizer
    const followerIds = await prisma.follow.findMany({
      where: { organizerId: sale.organizerId },
      select: { userId: true },
    });
    const followerSet = new Set(followerIds.map((f: any) => f.userId));

    const buyers = Array.from(userMap.values())
      .sort((a: any, b: any) => (b.guildXp || 0) - (a.guildXp || 0))
      .slice(0, 20)
      .map((user: any) => ({
        userId: user.id,
        displayName: user.name || 'Anonymous',
        avatarUrl: null,
        tier: user.huntPassActive ? 'HUNT_PASS' : 'FREE',
        xp: user.guildXp || 0,
        rank: user.explorerRank || 'INITIATE',
        isFollowing: followerSet.has(user.id),
      }));

    res.json(buyers);
  } catch (error) {
    console.error('smart-buyers error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #235: Charity Close + Tax Receipt PDF
// POST /api/organizer/sales/:saleId/donate — create charity donation
router.post('/sales/:saleId/donate', authenticate, createDonation);

// GET /api/organizer/sales/:saleId/donations — list donations for a sale
router.get('/sales/:saleId/donations', authenticate, getDonations);

// GET /api/organizer/donations/:donationId/receipt — generate tax receipt PDF
router.get('/donations/:donationId/receipt', authenticate, generateReceipt);

// Feature #354: OrganizerHours — GET /organizers/me/hours (authenticated organizer's hours)
router.get('/me/hours', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const hours = await prisma.organizerHours.findMany({
      where: { organizerId: organizer.id },
      orderBy: { dayOfWeek: 'asc' },
    });
    res.json(hours);
  } catch (error) {
    console.error('Error fetching organizer hours:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #354: OrganizerHours — GET /organizers/:id/hours (public, for storefront)
router.get('/:id/hours', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const hours = await prisma.organizerHours.findMany({
      where: { organizerId: id },
      orderBy: { dayOfWeek: 'asc' },
    });
    res.json(hours);
  } catch (error) {
    console.error('Error fetching organizer hours:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #354: OrganizerHours — PUT /organizers/me/hours (upsert all 7 days)
router.put('/me/hours', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const hoursArray = req.body; // Array of { dayOfWeek, openTime, closeTime }

    if (!Array.isArray(hoursArray)) {
      return res.status(400).json({ message: 'Hours must be an array' });
    }

    // Validate each entry (empty strings mean "closed" for that day)
    for (const entry of hoursArray) {
      if (typeof entry.dayOfWeek !== 'number' || entry.dayOfWeek < 0 || entry.dayOfWeek > 6) {
        return res.status(400).json({ message: 'dayOfWeek must be 0-6' });
      }
      if (typeof entry.openTime !== 'string' || (entry.openTime !== '' && !/^\d{2}:\d{2}$/.test(entry.openTime))) {
        return res.status(400).json({ message: 'openTime must be HH:MM format or empty (closed)' });
      }
      if (typeof entry.closeTime !== 'string' || (entry.closeTime !== '' && !/^\d{2}:\d{2}$/.test(entry.closeTime))) {
        return res.status(400).json({ message: 'closeTime must be HH:MM format or empty (closed)' });
      }
    }

    // Upsert all entries
    const results = await Promise.all(
      hoursArray.map((entry) =>
        prisma.organizerHours.upsert({
          where: {
            organizerId_dayOfWeek: {
              organizerId: organizer.id,
              dayOfWeek: entry.dayOfWeek,
            },
          },
          update: {
            openTime: entry.openTime,
            closeTime: entry.closeTime,
          },
          create: {
            organizerId: organizer.id,
            dayOfWeek: entry.dayOfWeek,
            openTime: entry.openTime,
            closeTime: entry.closeTime,
          },
        })
      )
    );

    res.json(results);
  } catch (error) {
    console.error('Error updating organizer hours:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #359: Sale Pinned/Featured Flag — PATCH /organizers/me/sales/:saleId/pin
router.patch('/me/sales/:saleId/pin', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const { saleId } = req.params;

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
    });

    if (!sale || sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Sale not found or access denied' });
    }

    const updated = await prisma.sale.update({
      where: { id: saleId },
      data: { isPinned: true },
    });

    res.json(updated);
  } catch (error) {
    console.error('Error pinning sale:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #359: Sale Pinned/Featured Flag — PATCH /organizers/me/sales/:saleId/unpin
router.patch('/me/sales/:saleId/unpin', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const { saleId } = req.params;

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
    });

    if (!sale || sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Sale not found or access denied' });
    }

    const updated = await prisma.sale.update({
      where: { id: saleId },
      data: { isPinned: false },
    });

    res.json(updated);
  } catch (error) {
    console.error('Error unpinning sale:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #362: Sale Attendance Count — PATCH /organizers/me/sales/:saleId/attendance
router.patch('/me/sales/:saleId/attendance', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const { saleId } = req.params;
    const { attendanceCount } = req.body;

    // Validate
    if (typeof attendanceCount !== 'number' || attendanceCount < 0 || !Number.isInteger(attendanceCount)) {
      return res.status(400).json({ message: 'attendanceCount must be a non-negative integer' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
    });

    if (!sale || sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Sale not found or access denied' });
    }

    const updated = await prisma.sale.update({
      where: { id: saleId },
      data: { attendanceCount },
    });

    res.json(updated);
  } catch (error) {
    console.error('Error updating attendance count:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Feature #356: Organizer Broadcast — send message to followers
const broadcastSchema = z.object({
  subject: z.string().min(1).max(100, 'Subject must be 100 characters or less'),
  message: z.string().min(1).max(1000, 'Message must be 1000 characters or less'),
}).strict();

router.post('/me/broadcast', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    // Parse and validate request body
    const validationResult = broadcastSchema.safeParse(req.body);
    if (!validationResult.success) {
      return res.status(400).json({ message: 'Invalid input', errors: validationResult.error.errors });
    }
    const { subject, message } = validationResult.data;

    // Fetch organizer and check tier
    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
      select: { id: true, subscriptionTier: true },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    // Tier gate — PRO or TEAMS only
    if (organizer.subscriptionTier !== 'PRO' && organizer.subscriptionTier !== 'TEAMS') {
      return res.status(403).json({ message: 'Broadcast requires PRO or TEAMS tier' });
    }

    // Find all followers with email or push notifications enabled
    const followers = await prisma.follow.findMany({
      where: {
        organizerId: organizer.id,
        OR: [
          { notifyEmail: true },
          { notifyPush: true },
        ],
      },
      select: { userId: true, notifyEmail: true, notifyPush: true },
    });

    // Create broadcast record
    const broadcast = await prisma.organizerBroadcast.create({
      data: {
        organizerId: organizer.id,
        subject,
        message,
        recipientCount: followers.length,
      },
    });

    // Create notifications for each follower
    if (followers.length > 0) {
      await prisma.notification.createMany({
        data: followers.map((follower) => ({
          userId: follower.userId,
          type: 'organizer_broadcast',
          title: subject,
          body: message,
          link: `/broadcasts/${broadcast.id}`,
        })),
      });
    }

    res.json({
      success: true,
      broadcastId: broadcast.id,
      recipientCount: followers.length,
    });
  } catch (error) {
    console.error('Error sending broadcast:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get recent broadcasts for the current organizer
router.get('/me/broadcasts', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
      select: { id: true },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer not found' });
    }

    const broadcasts = await prisma.organizerBroadcast.findMany({
      where: { organizerId: organizer.id },
      select: {
        id: true,
        subject: true,
        sentAt: true,
        recipientCount: true,
      },
      orderBy: { sentAt: 'desc' },
      take: 10,
    });

    res.json(broadcasts);
  } catch (error) {
    console.error('Error fetching broadcasts:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

const OPTED_OUT_CLAIM_MESSAGE = 'This business asked us not to list it, so it cannot be claimed here. Contact support@finda.sale if it is yours.';

// Feature #361: POST /organizers/:id/claim — submit claim request for unclaimed listing
router.post('/:id/claim', publicDirectoryRateLimiter, claimFormVisitorLimiter, claimFormRecipientLimiter, async (req: Request, res: Response) => {
  try {
    const { randomBytes } = require('crypto');
    

    // Validate request body
    const validation = claimRequestSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ message: 'Invalid request body', errors: validation.error.errors });
    }

    const { claimantEmail, claimantName, message } = validation.data;
    const organizerId = req.params.id;

    // Verify organizer exists
    let foundOrganizer = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { id: true, isClaimed: true, claimStatus: true, businessName: true },
    });

    if (!foundOrganizer) {
      // Also try by slug
      foundOrganizer = await prisma.organizer.findUnique({
        where: { customStorefrontSlug: organizerId },
        select: { id: true, isClaimed: true, claimStatus: true, businessName: true },
      });

      if (!foundOrganizer) {
        return res.status(404).json({ message: 'Organizer not found' });
      }
    }

    // Check if already claimed
    if (foundOrganizer.isClaimed || foundOrganizer.claimStatus === 'CLAIMED') {
      return res.status(409).json({ message: 'This listing is already claimed' });
    }
    if (foundOrganizer.claimStatus === 'OPTED_OUT') {
      return res.status(403).json({ message: OPTED_OUT_CLAIM_MESSAGE });
    }

    // Check if PENDING claim already exists from this email
    const existingClaim = await prisma.claimRequest.findFirst({
      where: {
        organizerId: foundOrganizer.id,
        claimantEmail: claimantEmail,
        status: 'PENDING',
      },
    });

    if (existingClaim) {
      return res.status(409).json({ message: 'A claim request is already pending for this email' });
    }

    // Generate verification token
    const verificationToken = randomBytes(32).toString('hex');

    // Create claim request with verification token
    const claimRequest = await prisma.claimRequest.create({
      data: {
        organizerId: foundOrganizer.id,
        claimantEmail,
        claimantName,
        message: message || null,
        status: 'PENDING',
        verificationToken,
      },
    });

    // Send verification email via Resend
    
    const frontendUrl = process.env.NEXT_PUBLIC_FRONTEND_URL || 'https://finda.sale';
    const verificationUrl = `${frontendUrl}/claim/verify/${verificationToken}`;
    // Typed by the visitor or taken from a listing: escaped before it goes into the mail.
    const listingName = sanitizeHeaderText(foundOrganizer.businessName, BUSINESS_NAME_MAX_LENGTH);
    const listingNameHtml = escapeHtml(listingName);
    const claimantNameHtml = escapeHtml(sanitizeHeaderText(claimantName, 100));

    // Fire-and-forget — errors must never reach outer catch
    try {
      (async () => {
        if (await suppressionService.isSuppressed(claimantEmail)) {
          console.log(`[organizers] Skipping suppressed claimant: ${claimantEmail}`);
          return;
        }
        // 2026-10-25: aligned Resend rail (finda.sale) instead of the Gmail outreach mailbox.
        const sendResult = await transactionalEmailService.emails.send({
        from: process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>',
        to: claimantEmail,
        subject: `Verify your claim request for ${listingName}`,
        jobName: 'organizerClaimVerification',
        html: `
          <p>Hi ${claimantNameHtml},</p>
          <p>Thank you for submitting a claim request for <strong>${listingNameHtml}</strong>.</p>
          <p>To verify your email address and confirm your claim request, click the link below:</p>
          <p><a href="${verificationUrl}" style="background-color: #b45309; color: white; padding: 10px 20px; border-radius: 5px; text-decoration: none; display: inline-block;">Verify Email Address</a></p>
          <p>Or copy and paste this link in your browser: ${verificationUrl}</p>
          <p>This link expires in 24 hours.</p>
          <p>Once verified, we'll review your claim request within 2-3 business days.</p>
          <p>If you didn't submit this request, you can safely ignore this email.</p>
        `,
      }).catch(emailError => {
        console.error('Failed to send claim verification email:', emailError);
        return null;
      });
        if (sendResult && !sendResult.sent) {
          console.warn(`[organizers] Claim verification email NOT sent to ${maskEmail(claimantEmail)} (${sendResult.reason})`);
        }
      })().catch((emailError) => console.error('Failed to send claim verification email:', emailError));
    } catch (emailError) {
      console.error('Failed to send claim verification email (sync):', emailError);
    }

    return res.status(201).json({
      success: true,
      message: `Verification email sent to ${claimantEmail}. Please check your email and click the verification link to confirm your claim request.`,
    });
  } catch (error) {
    console.error('Error submitting claim request:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Feature #361: GET /claim/verify/:token — verify claim request email
router.get('/claim/verify/:token', async (req: Request, res: Response) => {
  try {
    const { token } = req.params;

    if (!token) {
      return res.status(400).json({ error: 'Invalid or expired verification link' });
    }

    // Look up ClaimRequest by verificationToken
    const claimRequest = await prisma.claimRequest.findFirst({
      where: { verificationToken: token },
      include: {
        organizer: {
          select: { id: true, businessName: true, user: { select: { email: true } } },
        },
      },
    });

    if (!claimRequest) {
      return res.status(400).json({ error: 'Invalid or expired verification link' });
    }

    // Check if expired (>24h)
    const createdAt = new Date(claimRequest.createdAt);
    const now = new Date();
    const hoursAgo = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60);
    if (hoursAgo > 24) {
      return res.status(400).json({ error: 'Invalid or expired verification link' });
    }

    // Mark as verified
    const updated = await prisma.claimRequest.update({
      where: { id: claimRequest.id },
      data: {
        status: 'VERIFIED',
        emailVerifiedAt: new Date(),
      },
    });

    return res.json({
      message: 'Claim verified',
      organizer: {
        id: claimRequest.organizer.id,
        name: claimRequest.organizer.businessName,
        email: claimRequest.organizer.user?.email || claimRequest.claimantEmail,
      },
    });
  } catch (error) {
    console.error('Error verifying claim request:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});


// The domain of an email address or website. Used to see whether the claiming person's confirmed email address is at
// the business's own domain.
function domainOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const raw = value.includes('@') ? value.split('@').pop()! : value;
    const withScheme = raw.startsWith('http') ? raw : `http://${raw}`;
    let host = new URL(withScheme).hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    return host || null;
  } catch {
    return null;
  }
}

// Security fix (2026-11-04, #9): the singleton system organizer that every unattributed scraped sale
// hangs off (services/scraper/index.ts getOrCreateSystemOrganizer, user email below, business name
// "FindA.Sale Directory"). It is isClaimed:false like a ghost listing, but claiming it would hand the
// claimant every one of those sales and break scraper ingestion, so it is never claimable.
const SYSTEM_SCRAPER_EMAIL = 'system-scraper@finda.sale';

// Feature #443: POST /organizers/:id/claim-oauth — 1-click claim for ghost listings
// SECURITY FIX (findasale-hacker pass, 2026-07-20): the sibling manual-review claim
// endpoint (POST /:id/claim, line ~1939) already carries publicDirectoryRateLimiter;
// this one didn't. The per-account blast radius is already capped at exactly one
// successful claim (Organizer.userId is @unique, and the existingOrg check blocks a
// second claim from the same account), so this isn't an unbounded attack surface, but
// there was nothing throttling how fast a single account could probe/attempt claims
// against different organizer ids before hitting that wall. Added for consistency and
// defense-in-depth, not because a critical hole was open.
router.post('/:id/claim-oauth', authenticate, publicDirectoryRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const id = req.params.id;

    if (!req.user) {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }

    // Verify organizer exists and is unclaimed
    const organizer = await prisma.organizer.findUnique({ where: { id }, include: { user: { select: { email: true } } } });
    if (!organizer) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    // #9: the system catch-all organizer is never claimable.
    if ((organizer as any).user?.email?.toLowerCase() === SYSTEM_SCRAPER_EMAIL) {
      return res.status(403).json({ error: 'NOT_CLAIMABLE' });
    }
    // #9: already claimed by anyone (flag or claim status) means no second claim.
    if (organizer.isClaimed || organizer.claimStatus === 'CLAIMED') {
      return res.status(409).json({ error: 'ALREADY_CLAIMED' });
    }

    // The business asked not to be listed.
    if (organizer.claimStatus === 'OPTED_OUT') {
      return res.status(403).json({ error: 'NOT_CLAIMABLE', message: OPTED_OUT_CLAIM_MESSAGE });
    }
    // 2026-12-27: everything below relies on the account's email address, so it has to be confirmed first.
    if (req.user.emailVerified !== true) {
      return res.status(403).json({
        error: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email address first. We will finish your claim after that.',
      });
    }

    // Check user doesn't already have a different organizer profile
    const existingOrg = await prisma.organizer.findFirst({
      where: { userId: req.user.id, id: { not: id } },
    });
    if (existingOrg) {
      return res.status(409).json({ error: 'ALREADY_ORGANIZER' });
    }

    // One-click claims stay (decided 2026-07-20), for a confirmed address. The listing is marked verified when that
    // address is at the business's own domain, or is the very address on file for it. A free mail domain
    // (lib/freeMailDomains.ts) on its own proves nothing. Every other claim goes through unverified, and the admins
    // are told so they can look at it.
    const claimantEmail = normalizeEmailInput(req.user.email);
    const claimantDomain = domainOf(req.user.email);
    const knownDomains = [domainOf(organizer.website), domainOf(organizer.scrapedEmail), domainOf(organizer.contactEmail)];
    const domainMatches = claimantDomain !== null && !isFreeMailDomain(claimantDomain) && knownDomains.includes(claimantDomain);
    const addressOnFile = !!claimantEmail && [organizer.scrapedEmail, organizer.contactEmail].some((e) => normalizeEmailInput(e) === claimantEmail);
    const verified = domainMatches || addressOnFile;

    // Build updated roles array — match pattern from users.ts organizer creation
    const currentRoles = req.user.roles || ['USER'];
    const newRoles = [...new Set([...currentRoles, 'ORGANIZER'])];

    // Atomic claim transaction with optimistic lock (where: { id, isClaimed: false })
    await prisma.$transaction([
      prisma.organizer.update({
        where: { id, isClaimed: false, claimStatus: { notIn: ['CLAIMED', 'OPTED_OUT'] } }, // optimistic lock — prevents double-claim
        data: {
          isClaimed: true,
          isUnmanagedListing: false,
          isHiddenFromDirectory: false,
          claimStatus: 'CLAIMED',
          userId: req.user.id,
          verificationStatus: verified ? 'VERIFIED' : 'PENDING',
          verificationSource: domainMatches ? 'email_domain_match' : addressOnFile ? 'email_on_file' : 'self_attested_unverified',
        },
      }),
      prisma.user.update({
        where: { id: req.user.id },
        data: { roles: newRoles },
      }),
    ])

    if (!verified) void notifyAdminsOfClaim(organizer.businessName);

    return res.json({ success: true, organizerId: id, verified });
  } catch (error: any) {
    // P2025 = Prisma record not found (optimistic lock failed — race condition)
    if (error?.code === 'P2025') {
      return res.status(409).json({ error: 'ALREADY_CLAIMED' });
    }
    console.error('[claim-oauth] Error:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

export default router;
