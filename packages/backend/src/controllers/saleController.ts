import { Request, Response } from 'express';
import { shownXp } from '../lib/explorerRank';
import { getSaleAddressGate, isItemEmbargoedForViewer, nextPublicReleaseAt, SaleAddressGate, redactSalesForViewer, notEmbargoedForPublicWhere, hasNoLocationToProtect, publicScrapedMetadata } from '../lib/saleLocationPrivacy';
import { addSaleDateFields, stripInternalSaleFields } from '../lib/publicSaleGate'; // 2026-12-27: one list of owner/admin-only Sale fields
import { canAccessOrganizerSales, isOrganizerStaff, runsOrganizerSales } from '../utils/saleStaffAccess'; // owner organizer + any active workspace staff see the street address
import { z } from 'zod';
import QRCode from 'qrcode';
import { handleFavoriteBadge } from './userController';
import { prisma } from '../lib/prisma';
import { saleHasProFeatures } from '../lib/saleProFeatures'; // 2026-10-23: per-sale PRO features ($9.99 a-la-carte upgrade)
import { Prisma } from '@prisma/client';
import type { Organizer, Sale } from '@prisma/client';
import { AuthRequest } from '../middleware/auth';
import { createNotification } from '../lib/notificationService';
import { peopleInLine, tellPeopleInLine } from '../services/lineSaleOffService';
import { notifyFollowersOfNewSale } from '../services/followerNotificationService';
import { syncOrganizerTier } from '../services/tierService';
import { notifyMatchedBuyers } from '../services/buyerMatchService';
import { markSalePublished } from '../services/mailerliteService';
import { sendSaleLiveEmail } from '../services/saleLiveEmailService';
import { pingIndexNowForSale } from '../services/indexNowService';
import { generateSaleDescription, isAnthropicAvailable } from '../services/cloudAIService';
import { PUBLIC_ITEM_FILTER, isPublicItem } from '../helpers/itemQueries'; // Phase 1B: Rapidfire Mode public item filtering
import { canRemoveWatermark } from '../utils/watermarkPolicy'; // #27b: iCal watermark footer
import { buildSaleIcs } from '../utils/icalBuilder'; // RFC 5545 builder for GET /sales/:id/calendar.ics
import { keepReturnDeadlines } from '../services/returnService';
import { SALE_DATES_REQUIRED, SALE_DAYS_INVALID, SALE_ENDS_BEFORE_START, endsAfterStart } from '../utils/saleDateOrder';
import { datesAreDayOnly, saleDateFields, saleTimeZone, withSaleDateFields, hideSourceName } from '../utils/saleTimeZone';
import { resolveSaleDays, serializeSaleDays, sanitizeSaleDays, replaceSaleDays, loadSaleDays, moveSaleDays, moveSaleDaysToStart, MAX_EXPLICIT_DAYS, SaleDayWindow } from '../utils/saleDays'; // 2026-12-17: per-day open/close windows
import { createKeyOf, draftOfCreateKey } from '../utils/saleCreateKey';
import { invalidateCommandCenterCache } from '../services/commandCenterService'; // P2-3: Cache invalidation
import { triggerSaleAndCityRevalidation, triggerSaleTakedownRevalidation, citySlugFromCityState, debouncedTriggerSaleAndCityRevalidation } from '../services/revalidationService'; // ADR 2026-07-11: on-demand ISR revalidation
import { citySpellings } from '../utils/citySlug';
import { isOwnLocation, LOCATION_NOT_THEIRS } from '../utils/ownLocation';
import { isTrustedServerRequest } from '../middleware/rateLimitShared'; // 2026-10-23: getSale tells our ISR renderer a 404 is 'not public yet'
import { saleGoneBodyForRow, prunedSaleGoneBody } from '../utils/saleGone'; // 2026-11-19: 410 SALE_GONE for removed sales (trusted renderer only)
import { notifyNearbyFavorites } from '../services/rippleService'; // Phase 5: #51 Sale Ripples
import { getIO } from '../lib/socket'; // V1: Socket.io instance
import { checkAlertsForNewSale } from '../services/wishlistAlertService'; // Feature #32: Wishlist Alerts
import { checkFollowsForNewSale } from '../services/smartFollowService'; // Feature #32: Smart Follow
import { checkPassportMatchForNewSale } from '../services/collectorPassportService'; // Feature #45: Collector Passport
import { awardXp, XP_AWARDS, RANK_EARLY_ACCESS_HOURS } from '../services/xpService'; // Explorer's Guild XP awards
import { awardSaleVisitXp, noXpNote, repeatCheckinMessage } from '../services/saleVisitXpService'; // the limits on all sale visit XP
import { checkAndAwardLocalLegend } from '../services/badgeService'; // Feature #399: Local Legend badge
import { awardStampDetailed } from '../services/loyaltyService'; // Feature #29: Sale Passport (check-in stamps)
import { referralTrancheService } from '../services/referralTrancheService'; // Feature: Referral tranche system
import { awardOrgReferralFirstSale } from '../services/referralService'; // Feature #398: Org referral loop
import { checkCrewVisitBonus } from '../services/crewService'; // Crew visit XP multiplier
import { TIER_LIMITS } from '../constants/tierLimits'; // Feature #249: Concurrent Sales Gate
import { isSaleLocked, getEffectivePublishTime, getMinutesUntilUnlock } from '../services/rankService'; // Rank-based early access gate
import { lookUpSalePin } from '../services/pinLookupService'; // Map pin fix: geocode platform sales on publish
import { ADDRESS_LACKS_CITY, addressChanged, isTooFarForEntrance, lacksCity, pinToSave } from '../lib/addressPin';
import { redis } from '../lib/redis'; // Perf: short-TTL cache for getCities GROUP BY
import { checkQrScan, qrScanRejectionBody } from '../services/qrScanGuardService'; // anti-spoof guard for check-in (2026-09-29)
import { parseBodyLatitude, parseBodyLongitude, parseBodyAccuracyMeters } from '../utils/qrScanGuards';
import { joinOpenLine, lineJoinBlock } from '../lib/lineQueue';
import { publicShopperLabel } from '../utils/publicDisplayName';
import { shownRarity } from '../utils/rarityFilter';
import { SQUARE_SIGN_IN_SELECT, organizerSquareState } from '../services/squareReadinessService';
import { getSalePublishReadiness } from '../services/salePublishReadinessService';
import { canPublish, emailNotVerifiedBody } from '../lib/publishGate'; // 2026-10-23: verification is required to publish, not to set up // 2026-10-23: publish a sale together with its ready items // Privacy: public activity names are opt-in, first name + last initial
import { markDateUnconfirmed } from '../lib/dateUnconfirmed';
import { stripImportBoilerplate } from '../lib/importBoilerplate';

// Feature #5: Sale type categories (inlined from shared package)
enum SaleType {
  ESTATE = 'ESTATE',
  YARD = 'YARD',
  AUCTION = 'AUCTION',
  FLEA_MARKET = 'FLEA_MARKET',
  CONSIGNMENT = 'CONSIGNMENT',
  CHARITY = 'CHARITY',
  BUSINESS_CORPORATE = 'BUSINESS_CORPORATE',
  RETAIL = 'RETAIL',
  GARAGE = 'GARAGE',
  MOVING = 'MOVING',
  DOWNSIZING = 'DOWNSIZING',
  SWAP_MEET = 'SWAP_MEET',
  POPUP = 'POPUP',
  LIQUIDATION = 'LIQUIDATION',
  ONLINE = 'ONLINE',
  BOOTH = 'BOOTH',
  DORM_DASH = 'DORM_DASH',
}

// Updated datetime validation to accept ISO 8601 format with optional milliseconds and timezone,
// or plain YYYY-MM-DD date strings (coerced to midnight UTC)
const isoDateRegex = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

// startDate: date-only → start of day UTC (00:00:00Z)
const iso8601StartDateSchema = z.string()
  .regex(isoDateRegex, 'Invalid datetime format. Expected ISO 8601 format or YYYY-MM-DD.')
  .transform((val) => {
    if (!/T/.test(val)) return `${val}T00:00:00Z`;
    return val;
  });

// endDate: date-only → end of day UTC (23:59:59Z) so "Apr 17" stays Apr 17 in all timezones
const iso8601EndDateSchema = z.string()
  .regex(isoDateRegex, 'Invalid datetime format. Expected ISO 8601 format or YYYY-MM-DD.')
  .transform((val) => {
    if (!/T/.test(val)) return `${val}T23:59:59Z`;
    return val;
  });

// Validation schemas
const saleQuerySchema = z.object({
  city: z.string().optional(),
  zip: z.string().optional(),
  lat: z.string().optional(),
  lng: z.string().optional(),
  radius: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  page: z.string().optional().default('1'),
  limit: z.string().optional().default('10'),
  minConfidence: z.string().optional(),
  // ADR-023 Phase 2: allow filtering the public sale-browsing feed by saleType/saleSubtype
  saleType: z.string().optional(),
  saleSubtype: z.string().optional()
});

// Exported (2026-08-17) so __tests__/stripe.e2e.test.ts can assert the buyersPremiumPct
// rejection at the schema itself. A zod object strips unknown keys, so "the API refuses this
// field" is only true because of an explicit rule in here — that deserves a direct test rather
// than an inference from an HTTP round-trip.
export const saleCreateSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  startDate: iso8601StartDateSchema.optional(),
  endDate: iso8601EndDateSchema.optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  zip: z.string().optional(),
  // null: no position known for this address, so look it up (lib/addressPin.ts)
  lat: z.number().nullable().optional(),
  lng: z.number().nullable().optional(),
  photoUrls: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  isAuctionSale: z.boolean().optional().default(false), // Deprecated: use saleType instead
  // B1: Sale type — Feature #5: Strict validation for enum consistency
  // Allow all sale type options from frontend
  saleType: z.enum(['ESTATE', 'YARD', 'AUCTION', 'FLEA_MARKET', 'RETAIL', 'DORM_DASH', 'BOOTH'], {
    errorMap: () => ({ message: 'Invalid sale type. Must be one of: ESTATE, YARD, AUCTION, FLEA_MARKET, RETAIL, DORM_DASH, BOOTH' })
  }).optional().default(SaleType.ESTATE),
  // ADR vendor-booth-sale-onboarding-gate (2026-09-25): links a BOOTH sale to one of the
  // creating user's own claimed vendor booths. Ownership is verified server-side in
  // createSale/updateSale before persisting -- never trust this value blindly (same
  // mass-assignment discipline as commissionTierService.coerceTierInput). Can be
  // auto-defaulted (exactly one claimed booth) or left null (2+ booths, frontend picker
  // required) -- see resolveVendorBoothIdForSale below.
  vendorBoothId: z.string().optional(),
  // One of the locations of the organizer's workspace (#311, TEAMS). null takes it off. Checked with isOwnLocation.
  locationId: z.string().min(1).nullable().optional(),
  // ADR-023: granular flavor under the parent saleType tile (e.g. 'consignment', 'moving', 'downsizing')
  saleSubtype: z.string().optional(),
  // ADR-023: charity overlay, orthogonal to saleType/saleSubtype
  isCharitySale: z.boolean().optional().default(false),
  neighborhood: z.string().optional(), // U2
  // Feature 35: Front Door Locator
  entranceLat: z.number().optional(),
  entranceLng: z.number().optional(),
  entranceNote: z.string().max(150).optional(),
  // Feature #84: Day-of Approach Notes
  notes: z.string().optional(),
  // Feature #85: Treasure Hunt QR
  treasureHuntEnabled: z.boolean().optional(),
  treasureHuntCompletionBadge: z.boolean().optional(),
  holdsEnabled: z.boolean().optional(),  // Feature #121: allow organizer to disable holds per-sale
  // Feature: Retail Mode — auto-renewal for retail stores (saleType='RETAIL')
  retailAutoRenewDays: z.number().int().min(1).max(365).optional().default(30),
  // RETIRED — the auction buyer's premium is NOT organizer-settable (Patrick ruling,
  // 2026-08-17, reversing the #363 pass earlier the same day). The premium goes into Stripe's
  // application_fee_amount, i.e. it is FindA.Sale's revenue, so an organizer-settable 0-50%
  // control let an organizer set the platform's own income. It is locked at the platform rate
  // (utils/feeCalculator.AUCTION_BUYER_PREMIUM_RATE) and there is no UI for it.
  //
  // KEPT IN THE SCHEMA AS AN EXPLICIT REJECTION rather than simply deleted. A zod object
  // silently STRIPS unknown keys, so deleting the line would make the API accept
  // `{ buyersPremiumPct: 50 }` with a 200 and quietly ignore it — an integration (or an old
  // cached client bundle) would believe it had set a premium that does nothing. A 400 says so.
  // This is also the mass-assignment guard: there is no request shape that can reach the
  // column. `.optional()` keeps every request that omits the key working unchanged.
  buyersPremiumPct: z
    .any()
    .optional()
    .refine((v) => v === undefined, {
      message:
        "The auction buyer's premium is set by FindA.Sale and cannot be configured per sale.",
    }),
  // S696 Wave 2: Safety Notes — parking/entry info shown on sale detail
  safetyNotes: z.string().max(1000).optional().nullable(),
  // S696 Wave 2: Cover the Fee — organizer absorbs platform fee (AUCTION sales only)
  coversFee: z.boolean().optional(),
  // Online-only sale flag — sale has no physical location (e.g., shipping-only retail, virtual auction)
  isOnlineOnly: z.boolean().optional(),
  // Feature #411: Dorm Dash Phase 2 — dorm-specific fields
  dormBuilding: z.string().max(200).optional().nullable(),
  moveOutDate: z.string().datetime({ offset: true }).optional().nullable(),
  // 2026-12-17: different hours on different days. Each entry is one day's open/close instant (ISO).
  // Stored in the SaleDay table, never on Sale itself: createSale/updateSale destructure it out of the
  // parsed body before spreading the body into prisma.sale.create/update.
  saleDays: z
    .array(z.object({ startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }) }))
    .max(MAX_EXPLICIT_DAYS)
    .optional()
    .nullable(),
});

export const saleUpdateSchema = saleCreateSchema.partial();

/**
 * The `saleDays` value of a parsed create/update body (it is not a Sale column, so callers destructure it
 * out before spreading the body into Prisma): undefined = not sent (leave stored days alone), null or [] =
 * clear them, otherwise the windows in order. 'invalid' when one closes before it opens, lasts over 24 hours or overlaps
 * another: storing the rest would drop a day without anyone noticing.
 */
function normalizeRequestedSaleDays(raw: unknown[] | null | undefined): SaleDayWindow[] | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  const days = sanitizeSaleDays(raw);
  return days.length === raw.length ? days : 'invalid';
}

/** Sale.startDate/endDate of a sale with per-day hours: its first opening and its last closing. */
function windowOfDays(days: SaleDayWindow[]): { startDate: Date; endDate: Date } {
  return { startDate: days[0].startsAt, endDate: days[days.length - 1].endsAt };
}

/** A sale created without dates (online only, dorm, a half-finished draft) gets some, because the database needs them. */
const defaultEndDate = (startDate: Date | string) => new Date(new Date(startDate).getTime() + 3 * 24 * 60 * 60 * 1000);

// ADR 2026-08-10 (Vercel Hobby-cap cost pass, see revalidationService.ts /
// updateSale below): fields on Sale that are actually rendered on the public
// /sales/[id] page or /city/[slug] listing card. Used to gate on-demand ISR
// revalidation so edits to internal-only fields (entrance/parking logistics
// for day-of staff, private organizer notes, retail auto-renew cadence) don't
// cost a write. Deliberately conservative — anything plausibly public stays
// in this list; only fields confirmed pure-operational are left out. Keep in
// sync with schema.prisma's Sale model if new public-facing fields are added.
const PUBLICLY_RENDERED_SALE_FIELDS = [
  'title', 'description', 'startDate', 'endDate', 'address', 'city', 'state', 'zip',
  'lat', 'lng', 'photoUrls', 'tags', 'isAuctionSale', 'saleType', 'saleSubtype',
  'isCharitySale', 'neighborhood', 'safetyNotes', 'coversFee',
  'isOnlineOnly', 'dormBuilding', 'moveOutDate', 'treasureHuntEnabled',
  'treasureHuntCompletionBadge', 'holdsEnabled',
] as const;


/**
 * Address gate for public list/search endpoints (2026-10-13). Gates each sale for the viewer via
 * redactSalesForViewer (street address only for signed-in viewers from the day before the start,
 * sale local time; owner and admin always). These list routes carry no auth middleware, so in
 * practice every caller is anonymous here and gets city-level location; the street address is
 * revealed on the sale page itself. organizer.userId / organizer.timezone are selected only as gate
 * inputs and are removed again unless the endpoint already returned them (keepOrganizerKeys). Each sale also gets
 * saleTimeZone and datesAreDayOnly, which say how to show its dates.
 */
function gateSalesForViewer<T extends Record<string, any>>(sales: T[], viewer: any, keepOrganizerKeys: string[] = []): T[] {
  return redactSalesForViewer(sales, viewer).map(addSaleDateFields).map((s: any) => {
    if (!s.organizer || typeof s.organizer !== 'object') return s;
    const organizer = { ...s.organizer };
    for (const k of ['userId', 'timezone']) if (!keepOrganizerKeys.includes(k)) delete organizer[k];
    return { ...s, organizer };
  });
}

/**
 * Item counts on public sale lists: anonymous-level counts. They exclude non-public items and items still
 * inside an early-access window (notEmbargoedForPublicWhere), so a count never reveals a hidden item. An
 * early-access viewer may see a slightly higher real count on the sale page itself; that is acceptable.
 */
function publicItemCountWhere(now: Date = new Date()) {
  return { AND: [PUBLIC_ITEM_FILTER, notEmbargoedForPublicWhere(now)] };
}

// Helper function to convert Decimal values to numbers recursively
const convertDecimalsToNumbers = (obj: any) => {
  if (!obj) return obj;
  
  const converted: any = {};
  for (const key in obj) {
    if (obj[key] && typeof obj[key] === 'object' && 'toNumber' in obj[key]) {
      converted[key] = obj[key].toNumber();
    } else if (Array.isArray(obj[key])) {
      converted[key] = obj[key].map((item: any) => 
        typeof item === 'object' ? convertDecimalsToNumbers(item) : item
      );
    } else if (obj[key] && typeof obj[key] === 'object' && !(obj[key] instanceof Date)) {
      converted[key] = convertDecimalsToNumbers(obj[key]);
    } else {
      converted[key] = obj[key];
    }
  }
  return converted;
};

export const listSales = async (req: Request, res: Response) => {
  try {
    const query = saleQuerySchema.parse(req.query);
    
    const page = parseInt(query.page);
    // Perf P0: cap effective page size at 50 to prevent unbounded result sets
    const limit = Math.min(parseInt(query.limit) || 10, 50);
    const skip = (page - 1) * limit;
    
    const where: any = {
      status: 'PUBLISHED',
      deletedAt: null,
      isInventoryContainer: false,
      AND: [
        // Permanent storefronts (isOngoing) always count as current.
        { OR: [{ isOngoing: true }, { endDate: { gte: new Date() } }] },
        // Photo requirement: exclude contentless scraped directory stubs (e.g. Foursquare/HEREPlaces
        // business listings with zero photos) from the public browse feed, while still allowing real
        // organizer sales whose photos live only on their Items (Sale.photoUrls is optional and never
        // auto-synced from Item photos). Mirrors the existing photo-gate precedent in
        // getInspirationItems() (itemController.ts), extended to also check item-level photos so real
        // organizer content isn't wrongly hidden just because they skipped a separate sale cover photo.
        { OR: [{ photoUrls: { isEmpty: false } }, { items: { some: { photoUrls: { isEmpty: false } } } }] },
      ],
    };

    if (query.city) {
      where.city = { contains: query.city, mode: 'insensitive' };
    }

    if (query.zip) {
      where.zip = query.zip;
    }

    // ADR-023 Phase 2: sale type / subtype filtering for the public sale-browsing feed
    if (query.saleType) {
      where.saleType = query.saleType;
    }

    if (query.saleSubtype) {
      where.saleSubtype = query.saleSubtype;
    }

    if (query.startDate || query.endDate) {
      where.startDate = {};
      if (query.startDate) where.startDate.gte = new Date(query.startDate);
      if (query.endDate) where.startDate.lte = new Date(query.endDate);
    }

    if (query.lat && query.lng && query.radius) {
      const lat = parseFloat(query.lat);
      const lng = parseFloat(query.lng);
      const radius = parseFloat(query.radius);
      const latDelta = radius / 111;
      const lngDelta = radius / (111 * Math.cos(lat * Math.PI / 180));
      where.lat = { gte: lat - latDelta, lte: lat + latDelta };
      where.lng = { gte: lng - lngDelta, lte: lng + lngDelta };
    }

    const minConfidence = query.minConfidence ? parseFloat(query.minConfidence) : undefined;
    if (minConfidence !== undefined && !isNaN(minConfidence)) {
      where.organizer = { directoryConfidenceScore: { gte: minConfidence } };
    }

    const [sales, total] = await Promise.all([
      prisma.sale.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ isPinned: 'desc' }, { startDate: 'asc' }, { id: 'asc' }],
        include: {
          organizer: {
            // userId + timezone: address gate inputs only (removed from the response by gateSalesForViewer)
            select: { id: true, userId: true, timezone: true, businessName: true, reputationTier: true, directoryConfidenceScore: true, user: { select: { customMapPin: true } } }
          },
          _count: { select: { favorites: true } },
          trails: {
            where: { isActive: true, isPublic: true },
            select: { id: true, shareToken: true }
          },
        }
      }),
      prisma.sale.count({ where }),
    ]);

    // BoostPurchase has no direct relation on Sale — query separately by targetId
    const saleIds = sales.map((s: any) => s.id);

    // Perf P1: derive max organizer discount + markdown flag via aggregate groupBy
    // instead of pulling every item for every sale (per-sale fan-out).
    const [discountGroups, markdownGroups] = saleIds.length > 0
      ? await Promise.all([
          prisma.item.groupBy({
            by: ['saleId'],
            where: { saleId: { in: saleIds }, organizerDiscountAmount: { gt: 0 } },
            _max: { organizerDiscountAmount: true },
          }),
          prisma.item.groupBy({
            by: ['saleId'],
            where: { saleId: { in: saleIds }, markdownApplied: true },
          }),
        ])
      : [[], []];
    const maxDiscountBySaleId = new Map<string, number>();
    for (const g of discountGroups as any[]) {
      const v = g._max?.organizerDiscountAmount;
      if (g.saleId && v != null) maxDiscountBySaleId.set(g.saleId, Number(v));
    }
    const markdownSaleIds = new Set<string>(
      (markdownGroups as any[]).map((g) => g.saleId).filter(Boolean)
    );
    const activeBoosts = saleIds.length > 0
      ? await prisma.boostPurchase.findMany({
          where: {
            targetType: 'SALE',
            targetId: { in: saleIds },
            status: 'ACTIVE',
            expiresAt: { gt: new Date() },
          },
          select: { targetId: true, boostType: true, expiresAt: true, status: true },
          orderBy: { createdAt: 'desc' },
        })
      : [];
    const boostBySaleId = new Map<string, typeof activeBoosts[0]>();
    for (const b of activeBoosts) {
      if (b.targetId && !boostBySaleId.has(b.targetId)) boostBySaleId.set(b.targetId, b);
    }

    const authReq = req as any; // Cast to access user if present
    const userRank = authReq.user?.explorerRank || 'INITIATE';

    const convertedSales = sales.map((sale: any) => {
      const { _count, trails, ...rest } = stripInternalSaleFields(convertDecimalsToNumbers(sale)) as any;
      // Security: listSales is the primary public sale-browsing endpoint (homepage/map feed,
      // hit by anonymous users at the highest volume of any sale endpoint) and has no
      // privileged-viewer branch. Strip internal-ops Sale fields the same way
      // getSale/searchSales do for non-owner/non-admin callers (S1084 follow-up — these
      // fields were confirmed still leaking live on GET /api/sales after the S1083 pass
      // only patched getSale + searchSales).
      const maxOrganizerDiscount = maxDiscountBySaleId.has(sale.id)
        ? maxDiscountBySaleId.get(sale.id)!
        : null;
      const hasMarkdownItems = markdownSaleIds.has(sale.id);

      // Rank-Based Early Access: compute lock status for each sale
      const locked = isSaleLocked(sale.publishedAt, userRank);
      const minutesUntilUnlock = getMinutesUntilUnlock(sale.publishedAt, userRank);

      return {
        ...rest,
        maxOrganizerDiscount: maxOrganizerDiscount || null,
        hasMarkdownItems: hasMarkdownItems || false,
        favoriteCount: _count?.favorites ?? 0,
        hasActiveTrail: (trails && trails.length > 0) ?? false,
        trailShareToken: trails?.[0]?.shareToken ?? null,
        boost: boostBySaleId.get(sale.id) ?? null,
        locked,
        minutesUntilUnlock,
        confidenceScore: sale.organizer?.directoryConfidenceScore ?? null,
      };
    });
    
    res.json({
      // Street address / exact pin / entrance gated per viewer (lib/saleLocationPrivacy.ts).
      sales: dropApproachNotesWhereGated(convertedSales, gateSalesForViewer(convertedSales, authReq.user)),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: error.errors });
    }
    console.error(error);
    res.status(500).json({ message: 'Server error while fetching sales' });
  }
};

export const getMySales = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
    if (!organizer) return res.json({ sales: [] });

    const sales = await prisma.sale.findMany({
      where: { organizerId: organizer.id, isInventoryContainer: false, deletedAt: null },
      orderBy: [{ isPinned: 'desc' }, { startDate: 'asc' }],
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        startDate: true,
        endDate: true,
        address: true,
        city: true,
        state: true,
        zip: true,
        photoUrls: true,
        tags: true,
        saleType: true,
        saleSubtype: true,
        isCharitySale: true,
        createdAt: true,
        updatedAt: true,
        organizerId: true,
        lat: true,
        lng: true,
        qrScanCount: true,
        endingSoonNotified: true,
        entranceLat: true,
        entranceLng: true,
        entranceNote: true,
        notes: true,
        treasureHuntEnabled: true,
        treasureHuntCompletionBadge: true,
        holdsEnabled: true,
        isAuctionSale: true,
        isPinned: true,
        purchaseModel: true,
        alaCarteFeePaid: true,
        sourceName: true,
        organizer: { select: { userId: true, businessName: true, phone: true, address: true, timezone: true } },
        items: { where: { listingType: { not: 'CONSIGNOR_TAG' } }, select: { id: true, title: true, price: true, status: true, organizerDiscountAmount: true, draftStatus: true, isActive: true, listingType: true } },
        _count: { select: { items: { where: { listingType: { not: 'CONSIGNOR_TAG' } } } } }
      },
      take: 50
    });

    // Fetch active hold counts per sale
    const saleIds = sales.map(s => s.id);
    const holdCountsMap = new Map<string, number>();

    if (saleIds.length > 0) {
      const holdCounts = await prisma.itemReservation.groupBy({
        by: ['itemId'],
        where: {
          item: {
            saleId: { in: saleIds }
          },
          status: { in: ['PENDING', 'CONFIRMED'] }
        }
      });

      // Map holds to sales by joining on items
      const itemToSaleMap = new Map<string, string>();
      sales.forEach(sale => {
        sale.items.forEach(item => {
          itemToSaleMap.set(item.id, sale.id);
        });
      });

      holdCounts.forEach(holdCount => {
        const saleId = itemToSaleMap.get(holdCount.itemId);
        if (saleId) {
          holdCountsMap.set(saleId, (holdCountsMap.get(saleId) ?? 0) + 1);
        }
      });
    }

    // Enrich sales with stats
    const enrichedSales = sales.map((s: any) => {
      const maxOrganizerDiscount = s.items && s.items.length > 0
        ? Math.max(...s.items
            .filter((item: any) => item.organizerDiscountAmount && item.organizerDiscountAmount > 0)
            .map((item: any) => item.organizerDiscountAmount))
        : null;
      return {
        ...withSaleDateFields(s),
        maxOrganizerDiscount: maxOrganizerDiscount || null,
        // Per-sale PRO features (Flip Report, Virtual Queue, 10 photos, 500 auto tags): PRO/TEAMS, or this sale has
        // the paid $9.99 a-la-carte upgrade. One shared rule, lib/saleProFeatures.ts; the frontend only reads this flag.
        hasProFeatures: saleHasProFeatures(s, organizer),
        stats: {
          itemCount: s._count.items,
          // Items shoppers can actually see (same conditions as PUBLIC_ITEM_FILTER). Drives the
          // first-sale "add items" / "review items" / "ready to publish" nudges on the organizer side.
          liveItemCount: (s.items ?? []).filter((item: any) => isPublicItem(item)).length,
          // 2026-10-23: drives the "dates have passed, nothing sold, pick new dates" prompt.
          soldItemCount: (s.items ?? []).filter((item: any) => item.status === 'SOLD').length,
          holdCount: holdCountsMap.get(s.id) ?? 0,
          visitorCount: s.qrScanCount
        }
      };
    });

    res.json({ sales: enrichedSales.map((s: any) => convertDecimalsToNumbers(s)) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error while fetching your sales' });
  }
};

// Public sale privacy gates (address + embargo) live in lib/saleLocationPrivacy.ts, shared by every public surface.
export { getSaleAddressGate };

/**
 * Sale.notes holds the organizer's Day-of approach notes (parking, entrance, "red door at 123 ..."), so it
 * follows the street address: when the gate removed a sale's address, its notes go too. `gated` is the
 * output of gateSalesForViewer(original), same order.
 */
export function dropApproachNotesWhereGated<T extends Record<string, any>>(original: T[], gated: T[]): T[] {
  return gated.map((g: any, i) =>
    original[i]?.address && g && g.address === '' && 'notes' in g ? { ...g, notes: null } : g
  );
}
export type { SaleAddressGate };

export const getSale = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const authReq = req as any; // Cast to access user if present

    const sale = await prisma.sale.findUnique({
      where: { id },
      include: {
        organizer: {
          select: {
            id: true, userId: true, businessName: true, phone: true, address: true,
            tier: true, verificationStatus: true, verificationSource: true, subscriptionTier: true, removeWatermarkEnabled: true,
            isClaimed: true, isUnmanagedListing: true,
            timezone: true, // address gate: sale-local day of the start date
            // Square migration cart-checkout fix (2026-09-10, findasale-dev, P0): CartDrawer.tsx
            // needs to know which processor this organizer is actually live on BEFORE calling
            // checkout so it can route to Stripe's create-cart-checkout-session or Square's
            // create-cart-payment instead of hardcoding Stripe. See responseSale.organizer below
            // for the public-safe exposure precedent (mirrors CheckoutModal.tsx's existing
            // organizerSquareOnboarded/squareMerchantId/squareLocationId props).
            squareOnboarded: true, squareMerchantId: true, squareLocationId: true, stripeOnboarded: true,
            ...SQUARE_SIGN_IN_SELECT, // read here, never sent: responseSale.organizer names its fields one by one
            user: { select: { userBadges: { include: { badge: true } } } }
          }
        },
        items: {
          where: PUBLIC_ITEM_FILTER,
          take: 1000,
          orderBy: [{ status: 'asc' }, { id: 'asc' }],
          select: {
            id: true, title: true, description: true, price: true,
            auctionStartPrice: true, auctionReservePrice: true, currentBid: true, bidIncrement: true,
            auctionEndTime: true, auctionClosed: true, listingType: true, reverseAuction: true,
            status: true, photoUrls: true, category: true, condition: true,
            organizerDiscountAmount: true, organizerDiscountXp: true,
            priceBeforeMarkdown: true, markdownApplied: true,
            rarity: true, // #57: Shiny/Rare Item Badges
            roomTag: true, // #416: Floor map room routing
            // Embargo gate inputs (stripped from the response for non-privileged viewers below)
            createdAt: true, isLegendary: true, legendaryVisibleAt: true, earlyAccessUntil: true
          }
        }
      }
    });

    // Soft-deleted sales must 404 (not render a stale shell)
    if (!sale || sale.deletedAt) {
      // 2026-11-19 (GSC 404 cleanup): our own ISR renderer (x-ssr-secret) learns that a pruned
      // (tombstoned) or soft-deleted sale is gone for good, with its city slug, so /sales/[id] can
      // 301 to the city page. Anonymous callers keep the plain 404 (no existence signal).
      if (isTrustedServerRequest(req)) {
        const gone = sale ? saleGoneBodyForRow(sale) : await prunedSaleGoneBody(id);
        if (gone) return res.status(410).json(gone);
      }
      return res.status(404).json({ message: 'Sale not found' });
    }

    // Rank-Based Early Access Gate: Check if user can view this sale
    const isOrganizer = authReq.user?.id === sale.organizer.userId;
    const isAdmin = authReq.user?.role === 'ADMIN';

    // Security: gate DRAFT/CANCELLED (and any future non-public status) to owner + admin only.
    // ENDED is deliberately allowed through for anonymous viewers — the frontend's own S1071
    // noindex policy handles SEO treatment for ended sales; 404ing here made that logic
    // unreachable (S1099 fix — see claude_docs/STATE.md Blocked Queue history).
    if (sale.status !== 'PUBLISHED' && sale.status !== 'ENDED' && !isOrganizer && !isAdmin) {
      // 2026-10-23: tell our own ISR renderer (x-ssr-secret) that this DRAFT exists but is not
      // public yet, so /sales/[id] caches its 404 briefly instead of for 30 days. CANCELLED /
      // ARCHIVED stay on the long 30-day 404 (they are not coming back; keeps ISR writes down).
      // Anonymous callers get the same plain 404 as before (no existence signal).
      if (sale.status === 'DRAFT' && isTrustedServerRequest(req)) {
        return res.status(404).json({ message: 'Sale not found', code: 'SALE_NOT_PUBLIC' });
      }
      // 2026-11-19: CANCELLED never comes back, so the renderer gets 410 SALE_GONE (-> 301 to the city).
      if (isTrustedServerRequest(req)) {
        const gone = saleGoneBodyForRow(sale);
        if (gone) return res.status(410).json(gone);
      }
      return res.status(404).json({ message: 'Sale not found' });
    }

    // Only its owner or an admin gets here with a sale that isn't public: no cache may keep it.
    if (sale.status !== 'PUBLISHED' && sale.status !== 'ENDED') res.setHeader('Cache-Control', 'private, no-store');

    // Street address gate (signed-in shoppers only, from the day before the sale starts, sale local time).
    let addressGate: SaleAddressGate = (isOrganizer || isAdmin || hasNoLocationToProtect(sale)) // online-only: no street and no pin to protect
      ? { visible: true }
      : getSaleAddressGate(sale, (sale.organizer as any).timezone, Boolean(authReq.user?.id));
    // The sale organizer's staff (any active member of its workspace) always see the address too.
    // Only queried for a signed-in viewer while the gate is closed.
    if (!addressGate.visible && authReq.user?.id) {
      if (await isOrganizerStaff(authReq.user.id, sale.organizerId)) addressGate = { visible: true };
    }
    // Without the street address the exact pin would give it away, so coordinates drop to ~1 km precision.
    const coarse = (n: number | null) => (n == null ? n : Math.round(n * 100) / 100);

    if (!isOrganizer && !isAdmin && sale.status === 'PUBLISHED' && sale.publishedAt) {
      // Get user's rank (default INITIATE if unauthenticated)
      const userRank = authReq.user?.explorerRank || 'INITIATE';
      const locked = isSaleLocked(sale.publishedAt, userRank);

      if (locked) {
        // Sale is locked — return minimal info + lock details instead of full sale data
        const effectiveTime = getEffectivePublishTime(sale.publishedAt, userRank);
        const minutesUntilUnlock = getMinutesUntilUnlock(sale.publishedAt, userRank);

        return res.json({
          id: sale.id,
          title: sale.title,
          address: addressGate.visible ? sale.address : '',
          addressGate,
          city: sale.city,
          state: sale.state,
          zip: sale.zip,
          lat: addressGate.visible ? sale.lat : coarse(sale.lat),
          lng: addressGate.visible ? sale.lng : coarse(sale.lng),
          neighborhood: sale.neighborhood,
          photoUrls: sale.photoUrls,
          locked: true,
          publishedAt: sale.publishedAt,
          unlocksAt: effectiveTime,
          minutesUntilUnlock: minutesUntilUnlock,
          userRank: userRank,
          organizer: {
            id: sale.organizer.id,
            businessName: sale.organizer.businessName,
          },
        });
      }
    }

    // Perf P1: aggregate avg + count in the DB instead of pulling every review row.
    const reviewAgg = await prisma.review.aggregate({
      where: { sale: { organizerId: sale.organizerId } },
      _avg: { rating: true },
      _count: true,
    });
    const reviewCount = reviewAgg._count;
    const avgRating = reviewCount > 0 && reviewAgg._avg.rating != null
      ? Math.round(reviewAgg._avg.rating * 10) / 10
      : 0;

    const organizer = sale.organizer as any;
    const badges = organizer.user?.userBadges?.map((ub: any) => ({
      id: ub.badge.id, name: ub.badge.name, description: ub.badge.description,
      iconUrl: ub.badge.iconUrl, awardedAt: ub.awardedAt,
    })) || [];

    // Security: internal-ops Sale fields + organizer.phone are only for the owner/organizer or admin.
    // Anonymous/non-owner/non-admin callers never see them (public GET /api/sales/:id is hit by
    // anonymous users, the frontend, and the public MCP server at mcp.finda.sale).
    const isPrivilegedViewer = isOrganizer || isAdmin;

    // Embargoed early-access / Legendary items never reach viewers without early access (organizer + admin keep all).
    const now = new Date();
    // Workspace staff see held items too (same rule as GET /items/:id); looked up only when something is held.
    const staffSeesHeld = !isPrivilegedViewer && Boolean(authReq.user?.id)
      && sale.items.some((item: any) => isItemEmbargoedForViewer(item, authReq.user, now))
      && await isOrganizerStaff(authReq.user!.id, sale.organizerId);
    const visibleItems = isPrivilegedViewer
      ? sale.items
      : sale.items
          .filter((item: any) => staffSeesHeld || !isItemEmbargoedForViewer(item, authReq.user, now))
          .map((item: any) => {
            const { createdAt, isLegendary, legendaryVisibleAt, earlyAccessUntil, ...publicItem } = item;
            return { ...publicItem, rarity: shownRarity(item) };
          });

    // Per-day open/close windows (2026-12-17) for the sale page's day list and the calendar fallback.
    const resolvedDays = await resolveSaleDays(sale as any, (organizer as any).timezone);

    const responseSale: any = {
      ...sale,
      items: visibleItems,
      description: stripImportBoilerplate((sale as any).description),
      saleDays: serializeSaleDays(resolvedDays.days),
      saleDaysSource: resolvedDays.source,
      ...saleDateFields(sale), // saleTimeZone and datesAreDayOnly: how the page shows startDate and endDate
      // Raw scraper payload (source street address, exact pin) is for owner/admin only.
      scrapedMetadata: isPrivilegedViewer ? (sale as any).scrapedMetadata : publicScrapedMetadata((sale as any).scrapedMetadata),
      ...(addressGate.visible ? {} : {
        address: '',
        lat: coarse(sale.lat),
        lng: coarse(sale.lng),
        entranceLat: null,
        entranceLng: null,
        entranceNote: null, // same as redactSaleLocation: an entrance hint can point at the house
        notes: null, // Day-of approach notes (parking, entrance) can name the street address
      }),
      addressGate,
      locked: false,
      organizer: {
        id: organizer.id, userId: organizer.userId, businessName: organizer.businessName,
        ...(isPrivilegedViewer ? { phone: organizer.phone } : {}),
        // Organizer street address is never public (Patrick-approved 2026-10-23): owner/admin only, same
        // gate as phone. Matches GET /api/organizers/:id (2026-10-13). Sale-level address keeps its own gate.
        address: isPrivilegedViewer ? organizer.address : '', badges, avgRating,
        reviewCount,
        tier: organizer.tier, verificationStatus: organizer.verificationStatus, verificationSource: organizer.verificationSource,
        subscriptionTier: organizer.subscriptionTier, removeWatermarkEnabled: organizer.removeWatermarkEnabled,
        isClaimed: organizer.isClaimed, isUnmanagedListing: organizer.isUnmanagedListing,
        // Square migration cart-checkout fix (2026-09-10, findasale-dev, P0): non-secret
        // processor-identity fields (same exposure precedent as CheckoutModal.tsx's own
        // organizerSquareOnboarded/squareMerchantId/squareLocationId props for bounty checkout)
        // so CartDrawer.tsx can decide Stripe vs. Square BEFORE calling a checkout endpoint.
        squareOnboarded: organizerSquareState(organizer) === 'CONNECTED', // so checkout says up front when cards can't be taken
        squareMerchantId: organizer.squareMerchantId,
        squareLocationId: organizer.squareLocationId,
        stripeOnboarded: organizer.stripeOnboarded,
      },
    };

    // Only our own page renderer (x-ssr-secret) learns when the next held item opens, so that the item list it saves is
    // made again then. It never sends this on to the visitor.
    const nextItemOpensAt = isTrustedServerRequest(req) ? nextPublicReleaseAt(sale.items, now) : null;
    if (nextItemOpensAt) responseSale.nextItemOpensAt = nextItemOpensAt;

    const convertedSale = convertDecimalsToNumbers(isPrivilegedViewer ? responseSale : stripInternalSaleFields(responseSale));

    res.json(convertedSale);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error while fetching sale' });
  }
};

// ADR vendor-booth-sale-onboarding-gate (2026-09-25): shared by createSale/updateSale.
// Looks up the requester's own claimed vendor booths using the EXACT same where-clause
// vendorBoothController.ts's listMyVendorBooths already uses. Callers only invoke this when
// the resolved saleType === 'BOOTH'.
//   - Zero claimed booths: writes the 403 NO_VENDOR_BOOTH response itself and returns
//     { ok: false } -- caller must `return` immediately without touching res again.
//   - requestedVendorBoothId supplied: verified against this user's own claimed booths
//     (mass-assignment guard) before being accepted; 403 if it does not belong to them.
//   - requestedVendorBoothId omitted + exactly one claimed booth: defaults to it silently.
//   - requestedVendorBoothId omitted + 2+ claimed booths: resolves to undefined (left
//     null) -- the frontend gate should have prompted a picker; this is the defensive
//     fallback for a stale tab that bypassed it.
async function resolveVendorBoothIdForSale(
  userId: string,
  res: Response,
  requestedVendorBoothId: string | undefined
): Promise<{ ok: true; vendorBoothId: string | undefined } | { ok: false }> {
  const claimedBooths = await prisma.vendorBooth.findMany({
    where: { userId, deletedAt: null, isHubOwnerBooth: false },
    select: { id: true },
  });

  if (claimedBooths.length === 0) {
    res.status(403).json({
      error: 'NO_VENDOR_BOOTH',
      message: 'You need a vendor booth before creating a Vendor Booth sale.',
    });
    return { ok: false };
  }

  if (requestedVendorBoothId) {
    const ownsRequestedBooth = claimedBooths.some((b) => b.id === requestedVendorBoothId);
    if (!ownsRequestedBooth) {
      res.status(403).json({
        error: 'INVALID_VENDOR_BOOTH',
        message: 'That vendor booth does not belong to you.',
      });
      return { ok: false };
    }
    return { ok: true, vendorBoothId: requestedVendorBoothId };
  }

  if (claimedBooths.length === 1) {
    return { ok: true, vendorBoothId: claimedBooths[0].id };
  }

  return { ok: true, vendorBoothId: undefined };
}

/**
 * A storefront that never closes is for the TEAMS plan. On create, on edit when a sale becomes one, and on a copy. One that
 * exists can be closed, published and reopened on any plan.
 */
const STOREFRONT_NEEDS_TEAMS = {
  message: 'Storefront requires TEAMS tier',
  code: 'RETAIL_MODE_REQUIRES_TEAMS',
  upgradeUrl: '/pricing',
};
const mayRunStorefront = (organizer: { subscriptionTier?: unknown } | null | undefined): boolean =>
  organizer?.subscriptionTier === 'TEAMS' || organizer?.subscriptionTier === 'ENTERPRISE';

export const createSale = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    // Email verification is required to PUBLISH, not to create a draft (Patrick, 2026-10-23): unverified
    // organizers can set up a sale and add items; updateSaleStatus refuses the publish (lib/publishGate.ts).
    // A new sale is always a DRAFT (the schema never accepts a client status).

    const { saleDays: rawSaleDays, ...saleData } = saleCreateSchema.parse(req.body);
    // A storefront is always open, so it has no days of its own.
    const requestedSaleDays = saleData.saleType === 'RETAIL' ? [] : normalizeRequestedSaleDays(rawSaleDays);
    if (requestedSaleDays === 'invalid') return res.status(400).json(SALE_DAYS_INVALID);

    // ADR vendor-booth-sale-onboarding-gate (2026-09-25)
    if (saleData.saleType === 'BOOTH') {
      const boothResult = await resolveVendorBoothIdForSale(req.user.id, res, saleData.vendorBoothId);
      if (!boothResult.ok) return;
      saleData.vendorBoothId = boothResult.vendorBoothId;
    }

    let organizerId = req.user.organizerProfile?.id;
    let organizer = req.user.organizerProfile;

    if (!organizerId && isAdmin) {
      organizerId = req.body.organizerId;
      organizer = await prisma.organizer.findUnique({ where: { id: organizerId } });
    } else if (!organizerId && hasOrganizerRole) {
      let organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile) {
        organizerProfile = await prisma.organizer.create({
          data: {
            userId: req.user.id,
            businessName: req.user.name || 'My Business',
            phone: req.user.phone || '',
            address: '',
          }
        });

        // Forward-sync user roles: this user is acting as an organizer but had no
        // organizer profile yet. Ensure both the canonical roles[] array and the
        // deprecated scalar role reflect ORGANIZER. Never downgrade an ADMIN — only
        // promote a plain USER.
        const currentRoles = req.user.roles || ['USER'];
        const newRoles = Array.from(new Set([...currentRoles, 'ORGANIZER']));
        await prisma.user.update({
          where: { id: req.user.id },
          data: { roles: newRoles, ...(req.user.role === 'USER' ? { role: 'ORGANIZER' } : {}) },
        });
      }
      organizerId = organizerProfile.id;
      organizer = organizerProfile;
    }

    // Feature: Retail Mode — TEAMS tier only
    if (saleData.saleType === 'RETAIL' && !mayRunStorefront(organizer)) return res.status(403).json(STOREFRONT_NEEDS_TEAMS);
    if (saleData.locationId && !(await isOwnLocation(saleData.locationId, organizerId))) return res.status(400).json(LOCATION_NOT_THEIRS);

    // Feature: Retail Mode — permanent storefront.
    // Mark isOngoing so the sale is always treated as current/live everywhere.
    // endDate keeps a normal value (no sentinel) as a harmless placeholder; the
    // auto-renew cron is disabled, so this endDate is never used to expire the store.
    if (saleData.saleType === 'RETAIL') {
      (saleData as any).isOngoing = true;
      const startDate = new Date(saleData.startDate ?? Date.now());
      const renewDays = saleData.retailAutoRenewDays || 30;
      const calculatedEndDate = new Date(startDate.getTime() + renewDays * 24 * 60 * 60 * 1000);
      saleData.endDate = calculatedEndDate.toISOString();
    }

    const openDates = saleData.startDate ?? new Date().toISOString();
    const { startDate, endDate } = requestedSaleDays?.length
      ? windowOfDays(requestedSaleDays)
      : { startDate: openDates, endDate: saleData.endDate ?? defaultEndDate(openDates) };
    if (!endsAfterStart(startDate, endDate)) return res.status(400).json(SALE_ENDS_BEFORE_START);

    // The same form sent again because the answer to the first try got lost: the draft it made, instead of a second one. The page
    // saves what is in the form now on top of it.
    const sendDraftAgain = (draft: Sale) => {
      const freeProUsedAt = organizer?.firstSaleFreeProUsedAt ? new Date(organizer.firstSaleFreeProUsedAt).getTime() : 0;
      return res.status(200).json({
        ...convertDecimalsToNumbers(draft),
        achievements: [],
        isFirstSaleFreePro: Math.abs(draft.createdAt.getTime() - freeProUsedAt) < 60_000, // given for this sale, just before it was made
        replay: true,
      });
    };
    const createKey = createKeyOf(req.body);
    const earlier = await draftOfCreateKey(organizerId, createKey);
    if (earlier.draft) return sendDraftAgain(earlier.draft);

    // Feature #249: Check concurrent sales gate before creating draft
    let isFirstSaleFreePro = false;
    if (organizer) {
      const tier = (organizer.subscriptionTier as string) || 'SIMPLE';
      const limit = TIER_LIMITS[tier as keyof typeof TIER_LIMITS]?.maxConcurrentSales ?? 1;

      const activeSalesCount = await prisma.sale.count({
        where: {
          organizerId,
          status: 'PUBLISHED',
          deletedAt: null, // a deleted sale must not hold a concurrent-sale slot
          endDate: { gt: new Date() }
        }
      });

      if (activeSalesCount >= limit) {
        return res.status(409).json({
          message: `You've reached the maximum number of active sales for your ${tier} tier.`,
          code: 'TIER_LIMIT_EXCEEDED',
          limit,
          current: activeSalesCount,
          tier,
          upgradeUrl: '/pricing'
        });
      }

      // Feature: First Sale Free PRO (P0) — Security gate
      // Grant free PRO features for first sale if organizer is SIMPLE/FREE and created in last 7 days
      const organizerCreatedAt = new Date(organizer.createdAt);
      const legacyCutoff = new Date('2026-04-16');
      const isLegacyOrganizer = organizerCreatedAt < legacyCutoff;
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const isNewOrganizer = organizerCreatedAt > sevenDaysAgo;

      if (
        !isLegacyOrganizer &&
        isNewOrganizer &&
        organizer.firstSaleFreeProUsedAt === null &&
        (tier === 'SIMPLE' || tier === 'FREE')
      ) {
        // This is their first sale — grant free PRO for this sale
        await prisma.organizer.update({
          where: { id: organizerId },
          data: { firstSaleFreeProUsedAt: new Date() }
        });
        isFirstSaleFreePro = true;
      }
    }

    // DORM_DASH and isOnlineOnly sales may omit address fields — provide DB-required defaults
    let sale: Sale;
    try {
      sale = await prisma.sale.create({
        data: {
          ...saleData,
          id: earlier.id, // undefined without a key: the usual cuid
          photoUrls: saleData.photoUrls ?? [],
          startDate,
          endDate,
          address: saleData.address ?? '',
          city: saleData.city ?? '',
          state: saleData.state ?? '',
          zip: saleData.zip ?? '',
          organizerId,
          status: 'DRAFT',
        }
      });
    } catch (error) {
      // Both tries came in at the same time, and the other one was first.
      const { draft } = (error as { code?: string }).code === 'P2002' ? await draftOfCreateKey(organizerId, createKey) : { draft: undefined };
      if (!draft) throw error;
      return sendDraftAgain(draft);
    }

    // 2026-12-17: per-day hours, when the organizer set different hours for different days.
    if (requestedSaleDays?.length) await replaceSaleDays(sale.id, requestedSaleDays);

    // Check achievements and award XP (first sale creation)
    let newlyUnlockedAchievements: Array<{ id: string; key: string; name: string; icon?: string }> = [];
    if (req.user?.id) {
      try {
        const { checkAndAward } = await import('../services/achievementService');
        newlyUnlockedAchievements = await checkAndAward(req.user.id, 'SALE_CREATED');
        if (newlyUnlockedAchievements.some(a => a.key === 'FIRST_SALE_CREATED')) {
          await awardXp(req.user.id, 'FIRST_SALE_CREATED', XP_AWARDS.FIRST_SALE_CREATED, {
            saleId: sale.id,
            description: 'First sale created!',
            idempotencyKey: `FIRST_SALE_CREATED:${req.user.id}`,
          });
        }
      } catch (err) {
        console.error('[createSale] Achievement/XP check failed:', err);
      }
    }

    res.status(201).json({
      ...convertDecimalsToNumbers(sale),
      achievements: newlyUnlockedAchievements,
      isFirstSaleFreePro: isFirstSaleFreePro
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: error.errors });
    }
    console.error(error);
    res.status(500).json({ message: 'Server error while creating sale' });
  }
};

export const updateSale = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const { id } = req.params;
    const { saleDays: rawSaleDays, ...saleData } = saleUpdateSchema.parse(req.body);

    const existingSale = await prisma.sale.findUnique({ where: { id } });
    if (!existingSale || existingSale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile || existingSale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only update your own sales.' });
      }
      // One that is a storefront already can still be edited on any plan.
      if (saleData.saleType === 'RETAIL' && existingSale.saleType !== 'RETAIL' && !mayRunStorefront(organizerProfile)) {
        return res.status(403).json(STOREFRONT_NEEDS_TEAMS);
      }
    }

    // The create-sale page saves its draft with this. Another tab may have published the sale, and a live one is only changed on
    // its own edit page.
    if (req.body.onlyIfDraft === true && existingSale.status !== 'DRAFT') {
      return res.status(409).json({ code: 'SALE_NOT_DRAFT', message: 'This sale is no longer a draft.' });
    }

    if (saleData.locationId && saleData.locationId !== existingSale.locationId && !(await isOwnLocation(saleData.locationId, existingSale.organizerId))) {
      return res.status(400).json(LOCATION_NOT_THEIRS);
    }

    const newAddress = addressChanged(existingSale, saleData);
    if (newAddress && existingSale.status === 'PUBLISHED' && lacksCity({ ...existingSale, ...saleData })) {
      return res.status(400).json(ADDRESS_LACKS_CITY);
    }

    // The position belongs to the address: sent with it, kept while the address stays, else gone and looked up below.
    const { lat: _lat, lng: _lng, ...otherData } = saleData;
    const saleUpdate: Prisma.SaleUncheckedUpdateInput = { ...otherData, ...pinToSave(existingSale, saleData) };

    // P1 Bug 3: Validate entrance pin is within ~2.8 miles of sale address
    const { lat, lng, entranceLat, entranceLng } = { ...existingSale, ...saleUpdate } as typeof existingSale;
    if (lat && lng && entranceLat != null && entranceLng != null && isTooFarForEntrance({ lat: entranceLat, lng: entranceLng }, { lat, lng })) {
      if (entranceLat !== existingSale.entranceLat || entranceLng !== existingSale.entranceLng) {
        return res.status(400).json({
          message: 'Entrance pin is too far from the sale address. Please place it within ~2.8 miles.'
        });
      }
      // The sale moved to another address. The entrance pin still stood at the old one.
      if (newAddress) Object.assign(saleUpdate, { entranceLat: null, entranceLng: null });
    }

    const effectiveSaleType = saleData.saleType ?? existingSale.saleType;
    const isStorefront = effectiveSaleType === 'RETAIL';
    const typeChanged = effectiveSaleType !== existingSale.saleType;
    // "Moving sale" says nothing about an auction: another type without a subtype of its own has none.
    if (typeChanged && saleData.saleSubtype === undefined) saleUpdate.saleSubtype = null;
    // The booth belongs to a booth sale, the dorm and its move-out date to a dorm sale. Nothing reads them on another kind
    // (markdownCycleCron looks at the date of a DORM_DASH only), so they don't stay behind or come back later.
    if (effectiveSaleType !== 'BOOTH' && (typeChanged || saleData.vendorBoothId !== undefined)) saleUpdate.vendorBoothId = null;
    if (effectiveSaleType !== 'DORM_DASH' && (typeChanged || saleData.dormBuilding !== undefined || saleData.moveOutDate !== undefined)) {
      Object.assign(saleUpdate, { dormBuilding: null, moveOutDate: null });
    }

    // ADR vendor-booth-sale-onboarding-gate (2026-09-25): same booth-ownership gate as
    // createSale, keyed off the resolved (existing-or-incoming) saleType so an edit to an
    // existing BOOTH sale is re-validated too, not just a fresh create.
    if (effectiveSaleType === 'BOOTH') {
      const boothResult = await resolveVendorBoothIdForSale(req.user.id, res, saleData.vendorBoothId);
      if (!boothResult.ok) return;
      saleUpdate.vendorBoothId = boothResult.vendorBoothId;
    }

    // A storefront is always open: days it had as another kind of sale go away.
    const requestedSaleDays = isStorefront ? [] : normalizeRequestedSaleDays(rawSaleDays);
    if (requestedSaleDays === 'invalid') return res.status(400).json(SALE_DAYS_INVALID);
    if (requestedSaleDays?.length) Object.assign(saleUpdate, windowOfDays(requestedSaleDays));

    // Only a new start: the sale moves and stays as long as it was. Days with their own hours move along.
    const bothDatesSent = saleUpdate.startDate !== undefined && saleUpdate.endDate !== undefined;
    let movedSaleDays: SaleDayWindow[] = [];
    if (saleUpdate.startDate !== undefined && saleUpdate.endDate === undefined) {
      const newStart = new Date(saleUpdate.startDate as Date | string);
      const days = requestedSaleDays === undefined && newStart.getTime() !== existingSale.startDate.getTime() ? await loadSaleDays(id) : [];
      const length = existingSale.endDate.getTime() - existingSale.startDate.getTime();
      if (days.length > 0) {
        const organizer = await prisma.organizer.findUnique({ where: { id: existingSale.organizerId }, select: { timezone: true } });
        const onlyADay = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.startDate));
        movedSaleDays = moveSaleDaysToStart(days, newStart, saleTimeZone(existingSale.state, organizer?.timezone), onlyADay);
        // A day of 24 hours that lands on the night the clocks go back: storing it would drop that day.
        if (sanitizeSaleDays(movedSaleDays).length !== days.length) return res.status(400).json(SALE_DAYS_INVALID);
        Object.assign(saleUpdate, windowOfDays(movedSaleDays));
      } else if (length > 0) {
        saleUpdate.endDate = new Date(newStart.getTime() + length);
      }
    }

    const newDates = {
      startDate: new Date((saleUpdate.startDate ?? existingSale.startDate) as Date | string),
      endDate: new Date((saleUpdate.endDate ?? existingSale.endDate) as Date | string),
    };
    const datesMoved =
      newDates.startDate.getTime() !== existingSale.startDate.getTime() || newDates.endDate.getTime() !== existingSale.endDate.getTime();
    // Only when the dates change, so an old sale with odd dates can still get a new title.
    if (datesMoved && !isStorefront && !endsAfterStart(newDates.startDate, newDates.endDate)) {
      return res.status(400).json(SALE_ENDS_BEFORE_START);
    }

    // Permanent storefront: isOngoing follows the RETAIL type both ways. The dates of a storefront are placeholders (the day
    // it was made and some weeks later), so a sale that stops being one needs real dates.
    if (isStorefront) {
      saleUpdate.isOngoing = true;
    } else if (existingSale.saleType === 'RETAIL') {
      const hasNewDates = datesMoved && bothDatesSent;
      if (existingSale.status === 'PUBLISHED' && !(hasNewDates && newDates.endDate > new Date())) {
        return res.status(400).json(SALE_DATES_REQUIRED);
      }
      // Nobody sees it yet: the same dates as a new sale without any, until the organizer sets them.
      if (!hasNewDates) Object.assign(saleUpdate, { startDate: new Date(), endDate: defaultEndDate(new Date()) });
      saleUpdate.isOngoing = false;
    } else if (existingSale.isOngoing && !existingSale.sourceName && datesMoved) {
      // Stopped being a storefront before this was switched back, and has real dates now. Imported venues stay always open.
      saleUpdate.isOngoing = false;
    }

    await keepReturnDeadlines(existingSale, {
      startDate: new Date((saleUpdate.startDate ?? existingSale.startDate) as Date | string),
      endDate: new Date((saleUpdate.endDate ?? existingSale.endDate) as Date | string),
      isOngoing: saleUpdate.isOngoing === undefined ? existingSale.isOngoing : saleUpdate.isOngoing === true,
    });
    const sale = await prisma.sale.update({ where: { id }, data: saleUpdate });

    // 2026-12-17: per-day hours. Sent => store exactly these (empty clears). Only a new start sent => the days that moved
    // with it. Else, when the overall dates moved, stored days no longer match the sale, so clear them (same hours each day).
    let saleDaysChanged = false;
    if (requestedSaleDays !== undefined || datesMoved) {
      const stored = await replaceSaleDays(id, requestedSaleDays ?? movedSaleDays);
      saleDaysChanged = stored === 'replaced' || stored === 'cleared';
    }

    // ADR 2026-07-11: on-demand ISR revalidation — only PUBLISHED sales are on
    // /sales/[id] or /city/[slug] today, so a DRAFT edit has nothing to revalidate.
    // ADR 2026-07-23: debounced (not immediate) here specifically — autosave-per-blur
    // can fire this on every field edit, so we coalesce rapid consecutive saves to
    // the same sale into a single ISR write (see revalidationService.ts).
    // ADR 2026-08-10: additionally gated on whether a PUBLICLY_RENDERED_SALE_FIELDS
    // value actually changed. Compares VALUES, not just key presence, because
    // several fields on saleCreateSchema carry a zod .default() (isAuctionSale,
    // isCharitySale, retailAutoRenewDays) that injects a value into the parsed
    // body even when the client never submitted that field — key-presence alone
    // would have made this gate a no-op for those. The Decimal normalization below
    // is retained for any future Decimal field in the list (buyersPremiumPct, the
    // field it was written for, is retired and no longer in the list).
    if (sale.status === 'PUBLISHED') {
      const normalizeForCompare = (value: unknown): unknown => {
        if (value && typeof value === 'object' && 'toNumber' in (value as any)) {
          return (value as any).toNumber();
        }
        return value;
      };

      const changedPubliclyVisibleField = PUBLICLY_RENDERED_SALE_FIELDS.some((field) => {
        if (!(field in saleUpdate)) return false;
        const before = normalizeForCompare((existingSale as any)[field]);
        const after = normalizeForCompare((saleUpdate as any)[field]);
        if (before instanceof Date || after instanceof Date) {
          return new Date(before as any).getTime() !== new Date(after as any).getTime();
        }
        if (Array.isArray(before) || Array.isArray(after)) {
          return JSON.stringify(before) !== JSON.stringify(after);
        }
        return before !== after;
      });

      if (changedPubliclyVisibleField || saleDaysChanged) {
        const citySlug = citySlugFromCityState(sale.city, sale.state);
        debouncedTriggerSaleAndCityRevalidation(sale.id, citySlug);
      }
    }

    res.json(convertDecimalsToNumbers(sale));
    if (newAddress) void lookUpSalePin(sale);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: error.errors });
    }
    console.error(error);
    res.status(500).json({ message: 'Server error while updating sale' });
  }
};

// Shared by cancelSale and deleteSale (S1195 cancelSale fix; extended to deleteSale to close
// the same notification/hold-release gap -- deleteSale's "Delete Sale" button, the only
// sale-ending action actually wired to the UI, was leaving active shopper holds dangling and
// shoppers un-notified). Fetches active holds (ItemReservation PENDING/CONFIRMED) on the given
// sale's items, reverts the Item back to AVAILABLE (only if still actually RESERVED, same guard
// reservationExpiryJob.ts uses), cancels the ItemReservation rows, and notifies each affected
// shopper. Non-fatal on failure -- the sale-ending action itself has already been committed by
// the caller before this runs.
async function releaseActiveHoldsAndNotify(params: {
  saleId: string;
  items: { id: string; title: string }[];
  notificationTitle: string;
  notificationBody: (itemTitle: string) => string;
}): Promise<number> {
  const { saleId, items, notificationTitle, notificationBody } = params;
  const saleItemIds = items.map((i) => i.id);
  const itemTitleById = new Map(items.map((i) => [i.id, i.title]));
  const activeHolds = saleItemIds.length > 0
    ? await prisma.itemReservation.findMany({
        where: { itemId: { in: saleItemIds }, status: { in: ['PENDING', 'CONFIRMED'] } },
        select: { id: true, itemId: true, userId: true },
      })
    : [];

  if (activeHolds.length === 0) return 0;

  const heldReservationIds = activeHolds.map((h) => h.id);
  const heldItemIds = activeHolds.map((h) => h.itemId);
  try {
    await prisma.$transaction([
      prisma.itemReservation.updateMany({
        where: { id: { in: heldReservationIds } },
        data: { status: 'CANCELLED' },
      }),
      // Guarded exactly like reservationExpiryJob.ts's revert: only items still actually
      // RESERVED are reset to AVAILABLE, so a hold that already moved on to some other flow
      // (invoice issued, POS cart, sold) is left untouched.
      prisma.item.updateMany({
        where: { id: { in: heldItemIds }, status: 'RESERVED' },
        data: { status: 'AVAILABLE' },
      }),
    ]);

    for (const hold of activeHolds) {
      createNotification({
        userId: hold.userId,
        type: 'sale_cancelled_hold_released',
        title: notificationTitle,
        body: notificationBody(itemTitleById.get(hold.itemId) || 'an item'),
        link: `/sales/${saleId}`,
        channel: 'OPERATIONAL',
        sendEmail: true,
      }).catch((err) => console.error(`[releaseActiveHoldsAndNotify] Failed to create sale_cancelled_hold_released notification for sale ${saleId}:`, err));
    }
  } catch (holdRevertErr) {
    // Non-fatal: the sale-ending action itself is already committed by the caller. Log loudly
    // so this isn't silently lost -- a failure here means holds are left dangling.
    console.error(`[releaseActiveHoldsAndNotify] Failed to revert/notify active holds for sale ${saleId}:`, holdRevertErr);
  }

  return activeHolds.length;
}

export const deleteSale = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer/Admin access required.' });
    }

    const { id } = req.params;
    const existingSale = await prisma.sale.findUnique({ where: { id } });
    if (!existingSale || existingSale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile || existingSale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only delete your own sales.' });
      }
    }

    // Soft-delete only — never hard-delete a Sale. Review->Sale is onDelete:Cascade (a hard
    // delete would destroy real shopper reviews), Purchase.sale/Purchase.item are onDelete:SetNull
    // (a hard delete would silently orphan real paid-transaction records), and AffiliateLink->Sale
    // is onDelete:Restrict (a hard delete would 500 on any sale that ever had affiliate activity).
    // 2026-07-26: converted from hard delete after this was found to be a live data-loss risk.
    const [soldItemCount, purchaseCount, reviewCount, affiliateLinkCount] = await Promise.all([
      prisma.item.count({ where: { saleId: id, status: 'SOLD' } }),
      prisma.purchase.count({ where: { saleId: id } }),
      prisma.review.count({ where: { saleId: id } }),
      prisma.affiliateLink.count({ where: { saleId: id } }),
    ]);

    // Bug fix (notification-gap dispatch, mirrors S1195 cancelSale fix): deleteSale
    // previously only set Sale.deletedAt -- any shopper with an active hold
    // (ItemReservation status PENDING/CONFIRMED) on one of this sale's items was left with
    // a dangling hold: the Item stayed RESERVED forever and the shopper was never told the
    // sale was removed. Fetch the sale's items BEFORE the delete write so
    // releaseActiveHoldsAndNotify knows what to check.
    const saleItemsForHoldRelease = await prisma.item.findMany({
      where: { saleId: id },
      select: { id: true, title: true },
    });

    // Of two requests at the same moment one deletes the sale; the other finds it gone and tells nobody again.
    const { count } = await prisma.sale.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date() } });
    if (count === 0) return res.status(404).json({ message: 'Sale not found' });

    const holdsReleasedCount = await releaseActiveHoldsAndNotify({
      saleId: id,
      items: saleItemsForHoldRelease,
      notificationTitle: 'Sale removed. Your hold was released.',
      notificationBody: (itemTitle) =>
        `"${existingSale.title}" was removed by the organizer. Your hold on "${itemTitle}" has been released.`,
    });

    // Read after the delete, which nobody joins the line after. In the background: a long line must not hold up the answer.
    // The status is read again: a cancel that came in between has told them already.
    const status = (await prisma.sale.findUnique({ where: { id }, select: { status: true } }))?.status ?? existingSale.status;
    const waitingInLine = await peopleInLine({ ...existingSale, status });
    void tellPeopleInLine(waitingInLine, existingSale, 'deleted');

    // ADR 2026-07-11: on-demand ISR revalidation. 2026-10-23 (first-sale QA): the sale's
    // own /sales/[id] page and its item pages are ISR-cached for up to 7 days, so a deleted
    // sale kept rendering publicly until they were purged too. Only public statuses
    // (PUBLISHED/ENDED) can have a cached public page; a DRAFT/CANCELLED one already 404s.
    if (existingSale.status === 'PUBLISHED' || existingSale.status === 'ENDED') {
      const citySlug = citySlugFromCityState(existingSale.city, existingSale.state);
      triggerSaleTakedownRevalidation(id, saleItemsForHoldRelease.map((i) => i.id), citySlug).catch(() => {});
    }

    const hadActivity = soldItemCount > 0 || purchaseCount > 0 || reviewCount > 0 || affiliateLinkCount > 0;

    res.json({
      message: 'Sale deleted successfully',
      hadActivity,
      counts: { soldItems: soldItemCount, purchases: purchaseCount, reviews: reviewCount, affiliateLinks: affiliateLinkCount, holdsReleased: holdsReleasedCount, waitingInLine: waitingInLine.length },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error while deleting sale' });
  }
};

export const searchSales = async (req: Request, res: Response) => {
  try {
    const { q } = req.query;
    if (!q || typeof q !== 'string') {
      return res.status(400).json({ message: 'Search query is required' });
    }

    // GEO Phase 11a: Exclude ENDED scraped sales from MCP/public search results by default.
    // Scraped sales that have ended are stale event pages — they should not appear in AI tool
    // results or general search. Claimed organizer ENDED sales are kept (pricing history #449).
    // Pass ?includeEndedScraped=true to bypass (admin/internal use only).
    const includeEndedScraped = req.query.includeEndedScraped === 'true';
    const scrapedEndedExclusion = includeEndedScraped
      ? {}
      : {
          NOT: {
            AND: [
              { status: 'ENDED' },
              { sourceUrl: { not: null } },
            ],
          },
        };

    const minConfidenceSearch = req.query.minConfidence ? parseFloat(req.query.minConfidence as string) : undefined;
    const confidenceFilter = (minConfidenceSearch !== undefined && !isNaN(minConfidenceSearch))
      ? { directoryConfidenceScore: { gte: minConfidenceSearch } }
      : {};

    const sales = await prisma.sale.findMany({
      where: {
        ...scrapedEndedExclusion,
        // VALID-STATE-ONLY-EXPOSURE (2026-10-13): this public search had no status filter, so DRAFT and
        // soft-deleted sales matched. Only the publicly viewable states (same as GET /sales/:id) are searchable.
        status: { in: ['PUBLISHED', 'ENDED'] },
        deletedAt: null,
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
          { tags: { hasSome: [q] } }
        ],
        ...(Object.keys(confidenceFilter).length > 0 ? { organizer: confidenceFilter } : {}),
      },
      // userId + timezone: address gate inputs only (removed from the response by gateSalesForViewer)
      include: { organizer: { select: { businessName: true, directoryConfidenceScore: true, userId: true, timezone: true } } },
      take: 20
    });

    // Rank-Based Early Access: compute lock status for each sale
    const authReq = req as any; // Cast to access user if present
    const userRank = authReq.user?.explorerRank || 'INITIATE';

    const enrichedSales = sales.map((sale: any) => {
      const converted = stripInternalSaleFields(convertDecimalsToNumbers(sale)) as any;
      const locked = isSaleLocked(sale.publishedAt, userRank);
      const minutesUntilUnlock = getMinutesUntilUnlock(sale.publishedAt, userRank);
      // Security: searchSales has no privileged-viewer branch (no req.user gate) — every
      // caller is effectively anonymous/public (this backs the public MCP search_sales tool
      // too). Strip internal-ops Sale fields the same way listSales/getSale do for
      // non-owner/non-admin callers.
      return {
        ...converted,
        locked,
        minutesUntilUnlock,
        confidenceScore: (sale.organizer as any)?.directoryConfidenceScore ?? null,
      };
    });

    // Street address / exact pin / entrance gated per viewer (also backs the public MCP search_sales tool).
    res.json(dropApproachNotesWhereGated(enrichedSales, gateSalesForViewer(enrichedSales, authReq.user)));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error while searching sales' });
  }
};

/** Thrown inside the sale publish transaction when a ready item fails publishItemForUser; rolls everything back. */
class SaleItemPublishError extends Error {
  constructor(public itemId: string, public reason: string) {
    super(`Item ${itemId} could not be published: ${reason}`);
  }
}

/**
 * GET /api/sales/:id/publish-readiness (owner or admin). What the publish dialog shows: the unpublished
 * items that will go live with the sale, and the ones that are not ready yet and why.
 */
export const getSalePublishReadinessHandler = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }
    const { id } = req.params;
    const sale = await prisma.sale.findUnique({ where: { id }, select: { id: true, organizerId: true, deletedAt: true } });
    if (!sale || sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });
    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
      if (!organizerProfile || sale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only view your own sales.' });
      }
    }
    const readiness = await getSalePublishReadiness(id);
    res.json(readiness);
  } catch (error) {
    console.error('Error loading sale publish readiness:', error);
    res.status(500).json({ message: 'Server error while checking your items' });
  }
};

/**
 * POST /api/sales/:id/redate (owner or admin) { startDate, endDate } as ISO date-times.
 * One-click "pick new dates" for a draft or live sale whose dates have passed (activation nudges and the
 * edit-sale prompt, 2026-10-23). Only the two dates change, so a partial PUT can never touch other fields.
 */
const redateSchema = z
  .object({
    startDate: z.string().datetime({ offset: true }),
    endDate: z.string().datetime({ offset: true }),
  })
  .refine((v) => Date.parse(v.endDate) > Date.parse(v.startDate), { message: 'End must be after start.' })
  .refine((v) => Date.parse(v.endDate) > Date.now(), { message: 'Pick dates in the future.' })
  .refine((v) => Date.parse(v.endDate) - Date.parse(v.startDate) <= 60 * 24 * 60 * 60 * 1000, {
    message: 'A sale can run for at most 60 days.',
  });

export const redateSale = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }
    const parsed = redateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.errors[0]?.message || 'Invalid dates.' });
    }
    const { id } = req.params;
    const existing = await prisma.sale.findUnique({ where: { id }, include: { organizer: { select: { timezone: true } } } });
    if (!existing || existing.deletedAt) return res.status(404).json({ message: 'Sale not found' });
    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
      if (!organizerProfile || existing.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only update your own sales.' });
      }
    }
    if (existing.status === 'ENDED') {
      return res.status(400).json({ message: 'Reopen this sale before picking new dates.' });
    }
    const dates = { startDate: new Date(parsed.data.startDate), endDate: new Date(parsed.data.endDate) };
    // Days with their own hours move along. They would still show the old dates on the sale page otherwise.
    const days = await loadSaleDays(id);
    const movedDays = moveSaleDays(days, dates.startDate, dates.endDate, saleTimeZone(existing.state, existing.organizer?.timezone));
    const newDates = movedDays.length ? windowOfDays(movedDays) : dates;
    await keepReturnDeadlines(existing, { ...newDates, isOngoing: existing.isOngoing });
    const sale = await prisma.sale.update({ where: { id }, data: newDates });
    if (days.length) await replaceSaleDays(id, movedDays);
    if (sale.status === 'PUBLISHED') {
      const citySlug = citySlugFromCityState(sale.city, sale.state);
      triggerSaleAndCityRevalidation([sale.id], citySlug ? [citySlug] : []).catch(() => {});
      invalidateCommandCenterCache(sale.organizerId).catch(() => {});
    }
    res.json(convertDecimalsToNumbers(sale));
  } catch (error) {
    console.error('Error re-dating sale:', error);
    res.status(500).json({ message: 'Server error while updating the sale dates' });
  }
};

export const updateSaleStatus = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const { id } = req.params;
    const { status } = req.body;

    const allowedStatuses = ['PUBLISHED', 'ENDED'];
    if (!status || !allowedStatuses.includes(status)) {
      return res.status(400).json({ message: `Invalid status. Must be one of: ${allowedStatuses.join(', ')}` });
    }

    // Email verification gate (2026-10-23, moved here from createSale): publishing or reopening a sale needs
    // a verified email. Closing a sale early (ENDED) does not.
    if (status === 'PUBLISHED' && !canPublish(req.user)) {
      return res.status(403).json(emailNotVerifiedBody());
    }

    const existingSale = await prisma.sale.findUnique({ where: { id } });
    // 2026-10-23: a soft-deleted sale can never be republished or ended (same 404 as GET /sales/:id).
    if (!existingSale || existingSale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    let organizerProfile: Organizer | null = null;
    if (!isAdmin) {
      organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile || existingSale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only update your own sales.' });
      }
    } else {
      organizerProfile = await prisma.organizer.findUnique({ where: { id: existingSale.organizerId } });
    }

    const transitions: Record<string, string[]> = {
      DRAFT: ['PUBLISHED'],
      PUBLISHED: ['ENDED'],
      ENDED: ['PUBLISHED'],
    };
    const allowed = transitions[existingSale.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        message: `Cannot transition from ${existingSale.status} to ${status}.`,
      });
    }

    if (status === 'PUBLISHED' && lacksCity(existingSale)) return res.status(400).json(ADDRESS_LACKS_CITY);
    // Creating and editing refuse this too. An older sale, or an import they claimed, can still hold it.
    if (status === 'PUBLISHED' && !existingSale.isOngoing && existingSale.endDate < existingSale.startDate) return res.status(400).json(SALE_ENDS_BEFORE_START);

    // Feature #249: Check concurrent sales gate when transitioning DRAFT → PUBLISHED or ENDED → PUBLISHED
    if ((status === 'PUBLISHED' && existingSale.status === 'DRAFT') || (status === 'PUBLISHED' && existingSale.status === 'ENDED')) {
      if (organizerProfile) {
        const tier = (organizerProfile.subscriptionTier as string) || 'SIMPLE';
        const limit = TIER_LIMITS[tier as keyof typeof TIER_LIMITS]?.maxConcurrentSales ?? 1;

        const activeSalesCount = await prisma.sale.count({
          where: {
            organizerId: organizerProfile.id,
            status: 'PUBLISHED',
            deletedAt: null, // a deleted sale must not hold a concurrent-sale slot
            endDate: { gt: new Date() },
            id: { not: id } // Exclude current sale from count
          }
        });

        if (activeSalesCount >= limit) {
          return res.status(409).json({
            message: `You've reached the maximum number of active sales for your ${tier} tier.`,
            code: 'TIER_LIMIT_EXCEEDED',
            limit,
            current: activeSalesCount,
            tier,
            upgradeUrl: '/pricing'
          });
        }
      }
    }

    // Empty-sale publish gate (2026-10-13): publishing a sale with no items needs an explicit
    // confirmation from the organizer (request body allowEmpty: true). Item count uses the same
    // filter as the organizer's own item count (getMySales: every item except consignor price tags),
    // minus soft-deleted items.
    if (status === 'PUBLISHED') {
      const itemCount = await prisma.item.count({
        where: { saleId: id, deletedAt: null, listingType: { not: 'CONSIGNOR_TAG' } },
      });
      if (itemCount === 0) {
        if (req.body?.allowEmpty !== true) {
          return res.status(409).json({
            code: 'EMPTY_SALE_PUBLISH',
            itemCount: 0,
            message: 'This sale has no items yet. Confirm to publish it without items.',
          });
        }
        console.log(`[sale-publish] empty publish confirmed saleId=${id} organizerId=${existingSale.organizerId}`);
      }
    }

    // Rank-Based Early Access: Set publishedAt when transitioning to PUBLISHED
    const updateData: any = { status };
    if (status === 'PUBLISHED' && (!existingSale.publishedAt || existingSale.status === 'ENDED')) {
      updateData.publishedAt = new Date();
    }

    // 2026-10-23 (activation-funnel-2026-10-23.md, finding 1): publishing a sale also publishes its READY
    // unpublished items (services/salePublishReadinessService.ts), by default. The publish dialog sends
    // publishReadyItems: false when the organizer unticks "Also publish N ready items"; anything else
    // (true, or an older client that does not send it) means yes. Items that are not ready stay as they are.
    // The sale and every item publish run in ONE transaction: if any item fails its publish check (for
    // example it changed since the dialog loaded), nothing is published and the organizer is asked to retry.
    // Item side effects (webhooks, auto-fanout, eBay comps, marketplace enqueue) run only after the commit.
    // No tier or fee rule changes here: the concurrent-sales gate above already ran, items per sale are
    // uncapped on every tier (constants/tierLimits.ts), and publishing stays free on SIMPLE (the optional
    // $9.99 a-la-carte upgrade is offered by the client before it calls this endpoint, never required).
    const publishReadyItems = status === 'PUBLISHED' && req.body?.publishReadyItems !== false;
    const itemOwner = organizerProfile
      ? { id: organizerProfile.userId, organizerId: organizerProfile.id }
      : null;
    let readyItemIds: string[] = [];
    let notReadyItemCount = 0;
    if (publishReadyItems && itemOwner) {
      const readiness = await getSalePublishReadiness(id);
      readyItemIds = readiness.readyItems.map((i) => i.id);
      notReadyItemCount = readiness.notReadyItems.length;
    }

    let updated: Awaited<ReturnType<typeof prisma.sale.update>>;
    const itemSideEffects: Array<() => void> = [];
    if (readyItemIds.length > 0 && itemOwner) {
      const { publishItemForUser } = await import('./itemController');
      try {
        updated = await prisma.$transaction(
          async (tx) => {
            const sale = await tx.sale.update({ where: { id }, data: updateData });
            for (const itemId of readyItemIds) {
              // verifiedByCaller: the actor already passed the email verification gate at the top of this handler.
              const result = await publishItemForUser(itemOwner, itemId, {}, { tx, deferSideEffects: true, verifiedByCaller: true });
              if (!result.ok) {
                throw new SaleItemPublishError(itemId, result.message);
              }
              if (!result.dryRun && result.runSideEffects) itemSideEffects.push(result.runSideEffects);
            }
            return sale;
          },
          // A few queries per item; give large sales room without holding a connection forever.
          { timeout: Math.min(120_000, 15_000 + readyItemIds.length * 500), maxWait: 10_000 }
        );
      } catch (err) {
        if (err instanceof SaleItemPublishError) {
          console.warn(`[sale-publish] rolled back saleId=${id}: item ${err.itemId} failed its publish check: ${err.reason}`);
          return res.status(409).json({
            code: 'SALE_ITEMS_CHANGED',
            message: 'Some of your items changed while you were publishing. Nothing was published. Please try again.',
          });
        }
        throw err;
      }
      for (const run of itemSideEffects) {
        try { run(); } catch (e) { console.error('[sale-publish] item side effect failed:', e); }
      }
      console.log(`[sale-publish] saleId=${id} published with ${readyItemIds.length} ready item(s); ${notReadyItemCount} not ready`);
    } else {
      updated = await prisma.sale.update({ where: { id }, data: updateData });
    }

    // ADR 2026-07-11: on-demand ISR revalidation — status changed to/from PUBLISHED
    // means the sale's own page and its city listing page both need a refresh.
    {
      const citySlug = citySlugFromCityState(updated.city, updated.state);
      triggerSaleAndCityRevalidation([updated.id], citySlug ? [citySlug] : []).catch(() => {});
    }

    if (status === 'PUBLISHED' && existingSale.status === 'DRAFT') {
      // Notify organizer that sale is now live
      prisma.organizer.findUnique({ where: { id: updated.organizerId }, select: { userId: true } }).then((org) => {
        if (org?.userId) {
          createNotification({
            userId: org.userId,
            type: 'sale_published',
            title: 'Sale is now live',
            body: `Your sale "${updated.title}" is now live and visible to shoppers`,
            link: `/organizer/sales/${updated.id}`,
            channel: 'OPERATIONAL',
          }).catch(() => {});

          // Award XP for publishing a sale — one-time only (first sale published milestone)
          prisma.pointsTransaction.findFirst({
            where: {
              userId: org.userId,
              type: 'SALE_PUBLISHED',
            },
          }).then((existingSalePublishedXp) => {
            if (!existingSalePublishedXp) {
              awardXp(org.userId, 'SALE_PUBLISHED', XP_AWARDS.SALE_PUBLISHED, {
                saleId: updated.id,
                description: 'First sale published milestone',
                idempotencyKey: `SALE_PUBLISHED:${org.userId}`,
              }).catch(err =>
                console.error('[XP] Failed to award SALE_PUBLISHED XP:', err)
              );
            }
          }).catch(err =>
            console.error('[XP] Failed to check SALE_PUBLISHED XP eligibility:', err)
          );

          // REFERRAL_ORG_FIRST_SALE: award the shopper who referred this organizer.
          // Fires when the organizer publishes their first sale.
          // 2026-08-08 fix (roadmap #315, CRITICAL double-award): this used to ALSO run an
          // inline XP-award block here (duplicate of what awardOrgReferralFirstSale already
          // does below) with a non-description-scoped idempotency check -- on a referrer's
          // very first qualifying event neither check found a prior transaction, so BOTH
          // fired: 100 XP instead of 50, plus an extra real 30-day fee-discount extension.
          // awardOrgReferralFirstSale() (referralService.ts) is the correct, complete,
          // per-referred-org-idempotent implementation (does the XP award AND the discount
          // extension) -- it is now the sole path. The duplicate inline block was removed,
          // not just gated, so there is only ever one code path that can award this XP.
          try {
            // Check if this is the organizer's first published sale
            prisma.sale.count({
              where: {
                organizerId: updated.organizerId,
                status: 'PUBLISHED',
                deletedAt: null,
              },
            }).then((publishedSaleCount) => {
              if (publishedSaleCount === 1) {
                // Feature #398: Org referral loop — award XP + discount to the organizer who
                // referred this organizer. Sole path (see comment above).
                awardOrgReferralFirstSale(org.userId).catch(err =>
                  console.error('[referral] org first sale reward error:', err)
                );
              }
            }).catch(err => console.error('[XP] Failed to count published sales:', err));
          } catch (err) {
            console.error('[XP] Failed to check REFERRAL_ORG_FIRST_SALE eligibility:', err);
          }
        }
      }).catch(() => {});

      notifyFollowersOfNewSale(updated).catch(() => {});
      notifyMatchedBuyers(updated.id).catch((err) => {
        console.error('[buyerMatch] Failed to notify matched buyers:', err);
      });

      // Phase 5: #51 Sale Ripples — notify nearby favorites
      notifyNearbyFavorites(updated.id, getIO()).catch((err) => {
        console.error('[rippleService] Failed to notify nearby favorites:', err);
      });

      // Feature #32: Check wishlist alerts and smart follows
      checkAlertsForNewSale(updated.id).catch(console.error);
      checkFollowsForNewSale(updated).catch(console.error);

      // Feature #45: Check collector passports for matching items
      checkPassportMatchForNewSale(updated.id).catch(console.error);

      // MailerLite: set sale_published custom field so onboarding automation exits
      prisma.organizer.findUnique({
        where: { id: updated.organizerId },
        include: { user: { select: { email: true } } },
      }).then((org) => {
        if (org?.user?.email) {
          markSalePublished(org.user.email).catch((err) => {
            console.error('[mailerlite] markSalePublished failed:', err);
          });

          // Email 7: "Sale is live" confirmation + share prompt (dormant-email
          // ADR 2026-09-06 -- was fully built but never wired to the publish flow).
          sendSaleLiveEmail(
            { email: org.user.email, businessName: org.businessName, userId: org.userId },
            { title: updated.title, id: updated.id }
          ).catch((err) => {
            console.error('[saleLive] sendSaleLiveEmail failed:', err);
          });
        }
      }).catch(() => {});

      // IndexNow: notify search engines of newly published sale + items
      try {
        prisma.item.findMany({ where: { saleId: updated.id }, select: { id: true } }).then((items) => {
          const itemIds = items.map((item) => item.id);
          pingIndexNowForSale(updated.id, itemIds).catch((err) =>
            console.error('[IndexNow] ping failed:', err)
          );
        }).catch((err) => console.error('[IndexNow] failed to fetch item IDs:', err));
      } catch {
        // Non-blocking — never fail a publish because of IndexNow
      }
    }

    // Phase 31: When sale is marked ENDED, recalculate organizer's tier
    if (status === 'ENDED') {
      syncOrganizerTier(updated.organizerId).catch((err) => {
        console.error('[tierService] Failed to sync tier for organizer:', updated.organizerId, err);
      });

      // Roadmap #460: End-of-Sale Auto-Liquidation
      // Fire-and-forget: count AVAILABLE items and log them as queued for liquidation.
      // Items retain status='AVAILABLE' and isActive=true after the sale ends — this is the
      // liquidation queue. Phase 2 clearance UI can query:
      //   items WHERE status='AVAILABLE' AND isActive=true AND sale.status='ENDED'
      // No schema change required — existing fields support the full liquidation surface.
      prisma.item.count({
        where: {
          saleId: updated.id,
          status: 'AVAILABLE',
          isActive: true,
        },
      }).then((count) => {
        console.log(`[liquidation] Sale ${updated.id}: ${count} items queued for liquidation`);
        // Phase 2: build clearance UI — surface these items on /clearance discovery page.
        // Query: items WHERE status='AVAILABLE' AND isActive=true AND sale.status='ENDED'
      }).catch((err) => {
        console.error('[liquidation] Failed to count liquidation items for sale:', updated.id, err);
      });
    }

    res.json({
      ...convertDecimalsToNumbers(updated),
      // 2026-10-23: how many unpublished items went live with this publish, and how many were left as drafts.
      itemsPublished: readyItemIds.length,
      itemsNotReady: notReadyItemCount,
    });

    // Map pin fix: geocode platform sales on publish if lat is missing
    if (status === 'PUBLISHED') void lookUpSalePin(updated);

    // P2-3: Invalidate command center cache after sale status change
    invalidateCommandCenterCache(updated.organizerId).catch((err) =>
      console.warn('Failed to invalidate command center cache:', err)
    );
  } catch (error) {
    console.error('Error updating sale status:', error);
    res.status(500).json({ message: 'Server error while updating sale status' });
  }
};

export const trackQrScan = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    // Public route: only count scans for sales that exist, are not deleted and are not DRAFT
    // (status is a non-null String column, so `not` does not drop rows). Per-IP/per-sale
    // rate limiting lives in routes/sales.ts (trackScanLimiter); the client also sends at most one
    // scan per browser session per sale. Always 204 so a printed sign never shows an error.
    await prisma.sale.updateMany({
      where: { id, deletedAt: null, status: { not: 'DRAFT' } },
      data: { qrScanCount: { increment: 1 } },
    });
    res.status(204).end();
  } catch (error) {
    console.error('Error tracking QR scan:', error);
    res.status(204).end();
  }
};

export const generateQRCode = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const { id } = req.params;
    const existingSale = await prisma.sale.findUnique({ where: { id } });
    if (!existingSale || existingSale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile || existingSale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only generate QR codes for your own sales.' });
      }
    }
    
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    // Optional utm_source (body or query) lets each surface stamp its own source, e.g. the organizer
    // sale page asks for qr_sign. Restricted to "qr" or "qr_<letters/digits/underscores>" so the
    // scan tracker (which counts any utm_source starting with "qr") and the URL stay well formed.
    // Default stays "qr" for backward compatibility with existing callers.
    const requestedSource = String((req.body && req.body.utm_source) || req.query.utm_source || 'qr');
    const utmSource = /^qr(_[a-z0-9_]{1,40})?$/.test(requestedSource) ? requestedSource : 'qr';
    const saleUrl = `${frontendUrl}/sales/${id}?utm_source=${utmSource}`;
    const qrCodeSvg = await QRCode.toString(saleUrl, { type: 'svg' });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(qrCodeSvg);
  } catch (error) {
    console.error('Error generating QR code:', error);
    res.status(500).json({ message: 'Server error while generating QR code' });
  }
};

export const generateIcal = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const sale = await prisma.sale.findUnique({
      where: { id },
      include: { organizer: { select: { userId: true, businessName: true, subscriptionTier: true, removeWatermarkEnabled: true, timezone: true } } },
    });

    // Public route: never expose drafts or deleted sales.
    if (!sale || sale.deletedAt || sale.status === 'DRAFT') {
      return res.status(404).json({ message: 'Sale not found' });
    }
    if (!sale.startDate || !sale.endDate) {
      return res.status(400).json({ message: 'Sale is missing required start or end date' });
    }

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    // RFC 5545 output (CRLF, folding, escaping, ORGANIZER, UID, DTSTAMP, UTC times) is built and
    // unit tested in utils/icalBuilder.ts. #27b: TEAMS organizers with removeWatermarkEnabled get no
    // "Shared via FindA.Sale" footer (utils/watermarkPolicy.canRemoveWatermark).
    // Street address gate (same rule as GET /sales/:id): the calendar file would otherwise leak it to anyone.
    const icalViewer = (req as any).user;
    let icalGate: SaleAddressGate = (icalViewer?.role === 'ADMIN' || icalViewer?.id === sale.organizer?.userId || hasNoLocationToProtect(sale))
      ? { visible: true }
      : getSaleAddressGate(sale, sale.organizer?.timezone, Boolean(icalViewer?.id));
    // Organizer staff see the address too (same check as GET /sales/:id).
    if (!icalGate.visible && icalViewer?.id) {
      if (await isOrganizerStaff(icalViewer.id, sale.organizerId)) icalGate = { visible: true };
    }
    // One calendar event per sale day (2026-12-17): stored per-day hours, else same hours each day.
    const icalDays = await resolveSaleDays(sale, sale.organizer?.timezone);
    const ical = buildSaleIcs(
      {
        id,
        title: sale.title,
        description: stripImportBoilerplate(sale.description),
        address: icalGate.visible ? sale.address : '',
        city: sale.city,
        state: sale.state,
        zip: sale.zip,
        lat: icalGate.visible || sale.lat == null ? sale.lat : Math.round(sale.lat * 100) / 100,
        lng: icalGate.visible || sale.lng == null ? sale.lng : Math.round(sale.lng * 100) / 100,
        startDate: new Date(sale.startDate),
        endDate: new Date(sale.endDate),
        updatedAt: sale.updatedAt,
        organizerName: sale.organizer?.businessName,
        days: icalDays.days,
        dayOnly: datesAreDayOnly(sale),
        dateUnconfirmed: (sale as any).scrapedMetadata?.dateUnconfirmed === true,
      },
      { frontendUrl, includeWatermark: !canRemoveWatermark(sale.organizer) }
    );

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    // inline lets iOS Safari offer "Add to Calendar" directly; desktop browsers download the file.
    res.setHeader('Content-Disposition', `inline; filename="sale-${id}.ics"`);
    res.setHeader('Cache-Control', 'private, max-age=300'); // varies by viewer (address gate)
    res.send(ical);
  } catch (error) {
    console.error('Error generating iCal:', error);
    res.status(500).json({ message: 'Server error while generating calendar file' });
  }
};

/**
 * GET /api/sales/neighborhood/:slug
 * U2: Returns upcoming/active published sales tagged with this neighborhood slug.
 * Public — used by SEO landing pages at /neighborhoods/[slug].
 */
export const getSalesByNeighborhood = async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    const now = new Date();

    const sales = await (prisma as any).sale.findMany({
      where: {
        neighborhood: slug,
        status: 'PUBLISHED',
        deletedAt: null,
        OR: [{ isOngoing: true }, { endDate: { gte: now } }],
      },
      select: {
        id: true, title: true, description: true, startDate: true, endDate: true, sourceName: true,
        address: true, city: true, state: true, zip: true, lat: true, lng: true,
        neighborhood: true, photoUrls: true, tags: true,
        // userId + timezone: address gate inputs only (removed from the response by gateSalesForViewer)
        organizer: { select: { businessName: true, avgRating: true, userId: true, timezone: true } },
        // Anonymous-level public count (see publicItemCountWhere): never counts hidden or embargoed items.
        _count: { select: { items: { where: publicItemCountWhere(now) } } },
      },
      orderBy: { startDate: 'asc' },
      take: 50,
    });

    // Perf P1: derive discount/markdown via aggregate groupBy instead of per-sale item fan-out.
    const nbSaleIds = sales.map((s: any) => s.id);
    const [nbDiscountGroups, nbMarkdownGroups] = nbSaleIds.length > 0
      ? await Promise.all([
          prisma.item.groupBy({
            by: ['saleId'],
            where: { saleId: { in: nbSaleIds }, organizerDiscountAmount: { gt: 0 } },
            _max: { organizerDiscountAmount: true },
          }),
          prisma.item.groupBy({
            by: ['saleId'],
            where: { saleId: { in: nbSaleIds }, markdownApplied: true },
          }),
        ])
      : [[], []];
    const nbMaxDiscount = new Map<string, number>();
    for (const g of nbDiscountGroups as any[]) {
      const v = g._max?.organizerDiscountAmount;
      if (g.saleId && v != null) nbMaxDiscount.set(g.saleId, Number(v));
    }
    const nbMarkdownSaleIds = new Set<string>(
      (nbMarkdownGroups as any[]).map((g) => g.saleId).filter(Boolean)
    );

    const enrichedSales = sales.map((sale: any) => {
      const convertedSale = convertDecimalsToNumbers(sale);
      const maxOrganizerDiscount = nbMaxDiscount.has(sale.id) ? nbMaxDiscount.get(sale.id)! : null;
      const hasMarkdownItems = nbMarkdownSaleIds.has(sale.id);
      return {
        ...convertedSale,
        maxOrganizerDiscount: maxOrganizerDiscount || null,
        hasMarkdownItems: hasMarkdownItems || false,
      };
    });

    const marked = await markDateUnconfirmed(gateSalesForViewer(enrichedSales, (req as any).user).map(hideSourceName));
    res.json({ neighborhood: slug, sales: marked, total: enrichedSales.length });
  } catch (error) {
    console.error('Error fetching neighborhood sales:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

export const getSalesByCity = async (req: Request, res: Response) => {
  try {
    const { city } = req.params;
    const { page = '1', limit = '12' } = req.query;

    const pageNum = parseInt(page as string) || 1;
    // Perf P0: cap effective page size at 50 to prevent unbounded result sets
    const limitNum = Math.min(parseInt(limit as string) || 12, 50);
    const skip = (pageNum - 1) * limitNum;

    // Decode city slug and convert hyphens to spaces for matching
    // Every spelling of the city: "st-louis" also finds "St. Louis" and "Saint Louis".
    const cityName = decodeURIComponent(city as string).replace(/-/g, ' ');
    const cityNames = [cityName, ...citySpellings(cityName).slice(1)];
    const cityMatch = { OR: cityNames.map((name) => ({ city: { contains: name, mode: 'insensitive' as const } })) };

    const now = new Date();
    const sales = await prisma.sale.findMany({
      where: {
        status: 'PUBLISHED',
        deletedAt: null,
        OR: [{ isOngoing: true }, { endDate: { gte: now } }],
        AND: [cityMatch],
      },
      skip,
      take: limitNum,
      select: {
        id: true, title: true, description: true, startDate: true, endDate: true, sourceName: true,
        address: true, city: true, state: true, zip: true, lat: true, lng: true,
        photoUrls: true, tags: true,
        // userId + timezone: address gate inputs only (removed from the response by gateSalesForViewer)
        organizer: { select: { businessName: true, avgRating: true, userId: true, timezone: true } },
        // Anonymous-level public count (see publicItemCountWhere): never counts hidden or embargoed items.
        _count: { select: { items: { where: publicItemCountWhere(now) } } },
      },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });

    const total = await prisma.sale.count({
      where: {
        status: 'PUBLISHED',
        deletedAt: null,
        OR: [{ isOngoing: true }, { endDate: { gte: now } }],
        AND: [cityMatch],
      }
    });

    // Perf P1: derive discount/markdown via aggregate groupBy instead of per-sale item fan-out.
    const citySaleIds = sales.map((s: any) => s.id);
    const [cityDiscountGroups, cityMarkdownGroups] = citySaleIds.length > 0
      ? await Promise.all([
          prisma.item.groupBy({
            by: ['saleId'],
            where: { saleId: { in: citySaleIds }, organizerDiscountAmount: { gt: 0 } },
            _max: { organizerDiscountAmount: true },
          }),
          prisma.item.groupBy({
            by: ['saleId'],
            where: { saleId: { in: citySaleIds }, markdownApplied: true },
          }),
        ])
      : [[], []];
    const cityMaxDiscount = new Map<string, number>();
    for (const g of cityDiscountGroups as any[]) {
      const v = g._max?.organizerDiscountAmount;
      if (g.saleId && v != null) cityMaxDiscount.set(g.saleId, Number(v));
    }
    const cityMarkdownSaleIds = new Set<string>(
      (cityMarkdownGroups as any[]).map((g) => g.saleId).filter(Boolean)
    );

    const enrichedSales = sales.map((sale: any) => {
      const convertedSale = convertDecimalsToNumbers(sale);
      const maxOrganizerDiscount = cityMaxDiscount.has(sale.id) ? cityMaxDiscount.get(sale.id)! : null;
      const hasMarkdownItems = cityMarkdownSaleIds.has(sale.id);
      return {
        ...convertedSale,
        maxOrganizerDiscount: maxOrganizerDiscount || null,
        hasMarkdownItems: hasMarkdownItems || false,
      };
    });

    const marked = await markDateUnconfirmed(gateSalesForViewer(enrichedSales, (req as any).user).map(hideSourceName));
    res.json({ sales: marked, total, page: pageNum, totalPages: Math.ceil(total / limitNum) });
  } catch (error) {
    console.error('Error fetching city sales:', error);
    res.status(500).json({ message: 'Server error while fetching city sales' });
  }
};

export const cloneSale = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const { id } = req.params;

    // Fetch the source sale
    const sourceSale = await prisma.sale.findUnique({ where: { id } });
    if (!sourceSale || sourceSale.deletedAt) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    // Verify ownership (unless admin)
    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile || sourceSale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only clone your own sales.' });
      }
      if (sourceSale.saleType === 'RETAIL' && !mayRunStorefront(organizerProfile)) return res.status(403).json(STOREFRONT_NEEDS_TEAMS);
    }

    // Create a new sale with cloned data
    // Feature #5: Preserve saleType during clone (not isAuctionSale which is deprecated)
    const clonedSale = await prisma.sale.create({
      data: {
        title: `Copy of ${sourceSale.title}`,
        description: sourceSale.description,
        address: sourceSale.address,
        city: sourceSale.city,
        state: sourceSale.state,
        zip: sourceSale.zip,
        lat: sourceSale.lat,
        lng: sourceSale.lng,
        neighborhood: sourceSale.neighborhood,
        photoUrls: sourceSale.photoUrls,
        tags: sourceSale.tags,
        saleType: sourceSale.saleType,
        saleSubtype: sourceSale.saleSubtype,
        isCharitySale: sourceSale.isCharitySale,
        isOnlineOnly: sourceSale.isOnlineOnly,
        locationId: sourceSale.locationId,
        isOngoing: sourceSale.saleType === 'RETAIL', // a storefront is always open, its copy too
        status: 'DRAFT',
        startDate: new Date(), // Organizer will fill in dates
        endDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // Default: 7 days from now
        organizerId: sourceSale.organizerId,
      },
    });

    res.status(201).json(convertDecimalsToNumbers(clonedSale));
  } catch (error) {
    console.error('Error cloning sale:', error);
    res.status(500).json({ message: 'Server error while cloning sale' });
  }
};

/**
 * GET /api/sales/:id/activity
 *
 * Real-time activity feed for a sale showing:
 * - Recent item favorites (last 10)
 * - Recent purchases (last 10)
 *
 * Returns: { activities: Activity[] }
 *
 * 2026-09-29 (privacy): this endpoint is public, so shopper names are minimized. A shopper who opted
 * in (notificationPrefs.showNameInGoingList) appears as "First name + last initial"; everyone else is
 * "Someone". It also used to return a fabricated hash-based viewCount ((hash % 15) + 1) that no client
 * read; that field is gone. Live viewer counts come from the viewers ping data (POST /api/viewers/:saleId/ping).
 */
export const getSaleActivity = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!id) {
      res.status(400).json({ message: 'Sale ID is required' });
      return;
    }

    // Fetch sale status to filter ENDED sales
    const sale = await prisma.sale.findUnique({
      where: { id },
      select: { status: true, deletedAt: true },
    });

    // Public feed: only for publicly viewable sales (same states as GET /sales/:id for anonymous viewers).
    if (!sale || sale.deletedAt || (sale.status !== 'PUBLISHED' && sale.status !== 'ENDED')) {
      return res.status(404).json({ message: 'Sale not found' });
    }
    // Item titles in this feed must never name an item that is still inside its early-access window.
    const activityItemWhere = { AND: [PUBLIC_ITEM_FILTER, notEmbargoedForPublicWhere(new Date())] };

    // Return empty activities for ended sales
    if (sale.status === 'ENDED') {
      return res.json({
        activities: [],
      });
    }

    // Query for recent favorites on items in this sale.
    // Wrapped in try/catch: Favorite.userId is non-nullable in schema but orphaned
    // FK rows can exist in the DB (user deleted without cascading), causing:
    // PrismaClientUnknownRequestError: Field user is required to return data, got null
    // Graceful fallback to [] keeps the activity feed alive when orphaned rows exist.
    let recentFavorites: Array<{ id: string; createdAt: Date; user: { name: string | null; notificationPrefs?: unknown } | null; item: { title: string } | null }> = [];
    try {
      recentFavorites = await prisma.favorite.findMany({
        where: {
          item: {
            saleId: id,
            ...activityItemWhere,
          },
          // Favorite.user is a required relation — `isNot: null` is invalid Prisma syntax here.
          // Orphan-FK runtime errors (rare) are caught by the surrounding try/catch.
        },
        include: {
          user: { select: { name: true, notificationPrefs: true } },
          item: { select: { title: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });
    } catch (favErr) {
      console.error('getSaleActivity: favorites query failed (likely orphaned user FK), returning empty:', favErr);
    }

    // Query for recent purchases in this sale.
    // Purchase.userId is nullable (walk-in POS buyers), so filter with isNot: null
    // to exclude both null and orphaned user references.
    const recentPurchases = await prisma.purchase.findMany({
      where: {
        saleId: id,
        // Only money that actually moved: PENDING, FAILED, REFUNDED and disputed rows are never
        // announced as "just bought". Shoppers who hid their purchases (purchasesVisible = false,
        // the same switch that hides purchase history on their public profile) are excluded too.
        status: 'PAID',
        user: { is: { purchasesVisible: true } },
        // Purchases of an item still inside its early-access window are not announced to the public yet.
        // Purchase.item is optional: rows without an item are named "an item" and stay in the feed.
        OR: [{ itemId: null }, { item: { is: notEmbargoedForPublicWhere(new Date()) } }],
      },
      include: {
        user: { select: { name: true, notificationPrefs: true } },
        item: { select: { title: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    // Build activities array — guard against null user references
    const activities = [
      ...recentFavorites.map((fav) => ({
        id: fav.id,
        type: 'save' as const,
        message: `${publicShopperLabel(fav.user?.name, fav.user?.notificationPrefs)} just saved ${fav.item?.title || 'an item'}`,
        timestamp: fav.createdAt.toISOString(),
      })),
      ...recentPurchases.map((purch) => ({
        id: purch.id,
        type: 'purchase' as const,
        message: `${publicShopperLabel(purch.user?.name, purch.user?.notificationPrefs)} just bought ${purch.item?.title || 'an item'}`,
        timestamp: purch.createdAt.toISOString(),
      })),
    ];

    // Sort by timestamp descending and take top 20
    activities.sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    res.json({
      activities: activities.slice(0, 20),
    });
  } catch (error) {
    console.error('Error fetching sale activity:', error);
    res.status(500).json({ message: 'Server error loading activity feed' });
  }
};

// ── AI Sale Description Generator ─────────────────────────────────────────────

export const generateSaleDescriptionHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  const { title, tags, city, isAuctionSale, saleType, startDate, endDate } = req.body as {
    title?: string;
    tags?: string[];
    city?: string;
    isAuctionSale?: boolean;
    saleType?: string;
    startDate?: string;
    endDate?: string;
  };

  if (!title || typeof title !== 'string' || title.trim() === '') {
    res.status(400).json({ message: 'title is required' });
    return;
  }

  if (title.trim().length > 300) {
    res.status(400).json({ message: 'title must be 300 characters or fewer' });
    return;
  }

  if (!isAnthropicAvailable()) {
    res.status(503).json({ message: 'Smart description service unavailable' });
    return;
  }

  try {
    const description = await generateSaleDescription({
      title: title.trim(),
      tags: Array.isArray(tags)
        ? tags.filter((t): t is string => typeof t === 'string').slice(0, 20).map((t) => t.slice(0, 50))
        : [],
      city: typeof city === 'string' ? city.slice(0, 100) : undefined,
      isAuctionSale: typeof isAuctionSale === 'boolean' ? isAuctionSale : false,
      saleType: typeof saleType === 'string' ? saleType.slice(0, 50) : undefined,
      startDate: typeof startDate === 'string' ? startDate.slice(0, 50) : undefined,
      endDate: typeof endDate === 'string' ? endDate.slice(0, 50) : undefined,
    });

    if (!description) {
      res.status(503).json({ message: 'Smart description service unavailable' });
      return;
    }

    res.json({ description });
  } catch (error) {
    console.error('Error generating sale description:', error);
    res.status(500).json({ message: 'Failed to generate description' });
  }
};

/**
 * Feature #14: Get real-time sale status (items sold, holds, remaining, revenue)
 * GET /api/sales/:id/status
 * Public endpoint (no auth required)
 */
export const getSaleStatus = async (req: Request, res: Response) => {
  try {
    const { id: saleId } = req.params;
    if (!saleId) {
      return res.status(400).json({ message: 'saleId is required' });
    }

    const { getSaleStatus: getSaleStatusService } = await import('../services/saleStatusService');
    const status = await getSaleStatusService(saleId);
    res.json(status);
  } catch (error: any) {
    console.error('[sale-status] Error:', error);
    if (error.message?.includes('not found')) {
      return res.status(404).json({ message: 'Sale not found' });
    }
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get cities with active sales and item counts
 * GET /api/sales/cities
 * Public endpoint (no auth required)
 * Returns: [{ city: string, count: number }, ...] sorted by count DESC, then alphabetically
 */
export const getCities = async (req: Request, res: Response) => {
  try {
    // Perf P1: short-TTL cache around the full GROUP BY (degrades gracefully if Redis is down).
    const CITIES_CACHE_KEY = 'cities:all';
    const CITIES_CACHE_TTL = 300; // seconds
    try {
      const cached = await redis.get(CITIES_CACHE_KEY);
      if (cached) {
        return res.json({ cities: JSON.parse(cached) });
      }
    } catch (cacheErr: any) {
      console.error('[cities] cache read failed, falling through to live query:', cacheErr?.message);
    }

    const now = new Date();

    // #105: SQL Injection hardening - use Prisma.sql for parameterized queries
    const cityData = await prisma.$queryRaw<{ city: string; state: string; count: bigint; lastSaleDate: Date | null }[]>(
      Prisma.sql`
        SELECT city, state, COUNT(*) as count, MAX("endDate") as "lastSaleDate"
        FROM "Sale"
        WHERE status IN ('PUBLISHED', 'ACTIVE')
          AND "deletedAt" IS NULL
          AND "endDate" >= ${now}
          AND city IS NOT NULL
          AND TRIM(city) != ''
        GROUP BY city, state
        ORDER BY count DESC, city ASC
      `
    );

    const response = cityData.map(item => ({
      city: item.city,
      state: item.state,
      activeSales: Number(item.count),
      totalSales: Number(item.count),
      lastSaleDate: item.lastSaleDate ? item.lastSaleDate.toISOString() : undefined,
    }));

    try {
      await redis.setex(CITIES_CACHE_KEY, CITIES_CACHE_TTL, JSON.stringify(response));
    } catch (cacheErr: any) {
      console.error('[cities] cache write failed (non-fatal):', cacheErr?.message);
    }

    res.json({ cities: response });
  } catch (error: any) {
    console.error('[cities] Error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// Feature #91: Auto-Markdown (Smart Clearance)
// 2026-09-29 (Patrick D3): enabling/disabling the default Day-2 (50%) / Day-3+ (75%) schedule is
// available to EVERY tier, and any tier can always turn it off. This handler accepts only
// `markdownEnabled` and `markdownFloor` (an optional minimum price, not a custom percentage or
// step), so there is no PRO-only option to enforce here; anything beyond the default schedule
// (custom steps, cycles) is created through /api/markdown-cycles, which stays PRO. If a custom
// percentage/step option is ever added to this endpoint, gate it on the organizer's tier in
// this handler (utils/tierAccess.ts organizerHasTier).
export const updateMarkdownConfig = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const { id: saleId } = req.params;
    const { markdownEnabled, markdownFloor } = req.body;

    // Validate inputs
    if (typeof markdownEnabled !== 'boolean') {
      return res.status(400).json({ message: 'markdownEnabled must be a boolean' });
    }
    if (markdownFloor !== undefined && markdownFloor !== null && typeof markdownFloor !== 'number') {
      return res.status(400).json({ message: 'markdownFloor must be a number' });
    }
    if (markdownFloor !== undefined && markdownFloor !== null && markdownFloor < 0) {
      return res.status(400).json({ message: 'markdownFloor cannot be negative' });
    }

    const existingSale = await prisma.sale.findUnique({ where: { id: saleId } });
    if (!existingSale || existingSale.deletedAt) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    if (!isAdmin) {
      const organizerProfile = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
      if (!organizerProfile || existingSale.organizerId !== organizerProfile.id) {
        return res.status(403).json({ message: 'Access denied. You can only update your own sales.' });
      }
    }

    const sale = await prisma.sale.update({
      where: { id: saleId },
      data: {
        markdownEnabled,
        markdownFloor: markdownFloor || null,
      },
    });

    res.json(convertDecimalsToNumbers(sale));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error while updating markdown config' });
  }
};

export const getMarkdownConfig = async (req: AuthRequest, res: Response) => {
  try {
    const { id: saleId } = req.params;

    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: {
        id: true,
        organizerId: true,
        deletedAt: true,
        markdownEnabled: true,
        markdownFloor: true,
      },
    });

    if (!sale || sale.deletedAt) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    // The markdown floor is the seller's private pricing: owner, team and admin only.
    if (!(await canAccessOrganizerSales(req.user, sale.organizerId))) {
      return res.status(403).json({ message: 'Access denied. You can only see your own sales.' });
    }

    const { organizerId: _organizerId, deletedAt: _deletedAt, ...config } = sale;
    res.json(convertDecimalsToNumbers(config));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error while fetching markdown config' });
  }
};

// #120: Sale Cancellation Audit
export const cancelSale = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isAdmin = req.user?.role === 'ADMIN';
    if (!req.user || (!hasOrganizerRole && !isAdmin)) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    const { id } = req.params;
    const { cancellationReason } = req.body;

    const existingSale = await prisma.sale.findUnique({
      where: { id },
      include: {
        organizer: { select: { userId: true } },
        items: { select: { id: true, status: true, title: true } }
      }
    });

    if (!existingSale || existingSale.deletedAt) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    if (!isAdmin) {
      if (existingSale.organizer.userId !== req.user.id) {
        return res.status(403).json({ message: 'Access denied. You can only cancel your own sales.' });
      }
    }

    // Only allow cancellation of DRAFT or PUBLISHED sales
    if (!['DRAFT', 'PUBLISHED'].includes(existingSale.status)) {
      return res.status(400).json({
        message: `Cannot cancel sale with status ${existingSale.status}. Only DRAFT or PUBLISHED sales can be cancelled.`
      });
    }

    // #120: Store cancellation reason and mark as cancelled
    const reason = cancellationReason || 'NOT_PROVIDED';
    const waitingInLine = await peopleInLine(existingSale); // read first: a cancelled sale has no line any more
    // Of two requests at the same moment one cancels the sale; the other tells nobody again.
    const { count } = await prisma.sale.updateMany({
      where: { id, deletedAt: null, status: existingSale.status },
      data: {
        status: 'CANCELLED',
        cancellationReason: reason
      }
    });
    if (count === 0) return res.status(409).json({ message: 'This sale was just changed or already cancelled. Reload the page to see it.' });
    const cancelled = await prisma.sale.findUniqueOrThrow({ where: { id } });

    // Bug fix (S1195, 2026-08-08, notification-gap dispatch): cancelSale previously ended
    // here with only the organizer notified below -- any shopper with an active hold
    // (ItemReservation status PENDING/CONFIRMED -- same "active hold" pair every other
    // caller in this codebase checks, e.g. reservationController.ts, posController.ts,
    // reservationExpiryJob.ts) on one of this sale's items was left with a dangling hold:
    // the Item stayed RESERVED forever (nothing else reverts it once the sale itself is
    // CANCELLED, not ENDED) and the shopper was never told the sale disappeared out from
    // under them. Shared with deleteSale via releaseActiveHoldsAndNotify (notification-gap
    // dispatch, same fix applied to the Delete Sale button).
    await releaseActiveHoldsAndNotify({
      saleId: id,
      items: existingSale.items,
      notificationTitle: 'Sale cancelled. Your hold was released.',
      notificationBody: (itemTitle) =>
        `"${existingSale.title}" was cancelled by the organizer. Your hold on "${itemTitle}" has been released.`,
    });
    void tellPeopleInLine(waitingInLine, existingSale, 'cancelled');

    // ADR 2026-07-11: on-demand ISR revalidation — a cancelled sale that was
    // PUBLISHED needs to drop off its city listing page; its own /sales/[id]
    // page also needs to reflect the CANCELLED state immediately.
    if (existingSale.status === 'PUBLISHED') {
      const citySlug = citySlugFromCityState(cancelled.city, cancelled.state);
      // 2026-10-23: include the item pages too, so a cancelled sale's items stop rendering publicly.
      triggerSaleTakedownRevalidation(cancelled.id, existingSale.items.map((i: { id: string }) => i.id), citySlug).catch(() => {});
    }

    // #120: Audit alert — if created < 2h ago and has 100+ items on hold
    if (existingSale.status === 'PUBLISHED') {
      const minutesSinceCreation = (new Date().getTime() - existingSale.createdAt.getTime()) / (1000 * 60);
      const itemsOnHold = existingSale.items.filter((i: any) => i.status === 'RESERVED').length;

      if (minutesSinceCreation < 120 && itemsOnHold >= 100) {
        console.warn(`[audit] Sale cancelled shortly after publication: saleId=${id}, reason=${reason}, holds=${itemsOnHold}`);
      }
    }

    // Notify organizer
    createNotification({
      userId: existingSale.organizer.userId,
      type: 'sale_cancelled',
      title: 'Sale cancelled',
      body: `Your sale "${existingSale.title}" has been cancelled.`,
      link: `/organizer/sales/${id}`,
      channel: 'OPERATIONAL'
    }).catch(() => {});

    res.json(cancelled);
  } catch (error) {
    console.error('Cancel sale error:', error);
    res.status(500).json({ message: 'Server error while cancelling sale' });
  }
};

/**
 * Phase 2a: Record a visit to a sale and award visit XP (once per sale per day, inside the limits on visit XP)
 * POST /api/sales/:id/visit
 */
export const recordVisit = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id: saleId } = req.params;
    const userId = req.user?.id;

    if (!saleId || !userId) {
      res.status(400).json({ message: 'saleId and authentication required.' });
      return;
    }

    // Verify sale exists
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
    });

    // Only a live sale counts, as for page views (pointsController.trackSaleVisit)
    if (!sale || sale.deletedAt || sale.status !== 'PUBLISHED') {
      res.status(404).json({ message: 'Sale not found.' });
      return;
    }

    const award = await awardSaleVisitXp({
      userId,
      sale,
      type: 'VISIT',
      baseXp: XP_AWARDS.VISIT,
      description: `Visited sale: ${sale.title}`,
      once: 'day',
    });

    if (award.reason) {
      const { noXpReason, noXpMessage } = noXpNote(award);
      res.status(200).json({
        message:
          award.reason === 'ALREADY_EARNED' ? 'Sale already visited today.' : ['Visit recorded.', noXpMessage].filter(Boolean).join(' '),
        xpAwarded: 0,
        ...(noXpReason ? { noXpReason } : {}),
        guildXp: shownXp((await prisma.user.findUnique({ where: { id: userId }, select: { guildXp: true } }))?.guildXp),
      });
      return;
    }

    // Update user's lastVisitDate if field exists
    try {
      await prisma.user.update({
        where: { id: userId },
        data: { lastVisitDate: new Date() },
      });
    } catch {
      // Field may not exist, continue
    }

    // Feature: Record referral tranche sale visit (non-blocking)
    try {
      await referralTrancheService.recordSaleVisit(userId);
    } catch (err) {
      console.error('[referralTranche] recordSaleVisit failed:', err);
      // Never fail the visit recording due to tranche logic
    }

    res.json({
      message: 'Visit recorded. XP awarded!',
      guildXp: award.newXp,
      explorerRank: award.newRank,
      rankIncreased: award.rankIncreased,
    });
  } catch (error) {
    console.error('Record visit error:', error);
    res.status(500).json({ message: 'Server error while recording visit' });
  }
};

/**
 * The shopper's number after a check-in: only on a sale whose organizer opened its line. Someone already in it sees
 * their number even once it takes no new people. Null otherwise, or once they have gone in. The organizer and their
 * team never take a place in their own line. Best effort: never fails the check-in.
 */
const joinLineOnCheckin = async (
  saleId: string,
  userId: string,
  sale: Parameters<typeof lineJoinBlock>[0] &
    Parameters<typeof joinOpenLine>[0] & { organizer?: Parameters<typeof lineJoinBlock>[1]; publishedAt?: Date | null },
  explorerRank?: Parameters<typeof isSaleLocked>[1]
): Promise<number | null> => {
  try {
    // Who may take a new place: the same rules as Join Line, including early access.
    const mayJoin =
      !lineJoinBlock(sale, sale.organizer) &&
      !(sale.publishedAt && isSaleLocked(sale.publishedAt, explorerRank || 'INITIATE')) &&
      !(await runsOrganizerSales(userId, sale.organizerId));
    const joined = await joinOpenLine(sale, sale.organizer?.timezone, userId, mayJoin);
    return !joined || joined.entry.status === 'ENTERED' ? null : joined.entry.position;
  } catch (err) {
    console.error('Check-in line join failed:', err);
    return null;
  }
};

/**
 * POST /api/sales/:saleId/checkin
 * Award XP when a shopper checks in via QR code
 * Prevents duplicate check-ins on the same day. The XP has the limits of saleVisitXpService;
 * a check-in that earns none still counts and still joins the line.
 */
export const checkInToSale = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { saleId } = req.params;
    const userId = req.user.id;

    // Verify sale exists and is published
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      select: {
        id: true, title: true, status: true, lat: true, lng: true, startDate: true, endDate: true,
        state: true, sourceName: true,
        organizerId: true, publishedAt: true, deletedAt: true, isOngoing: true, purchaseModel: true, alaCarteFeePaid: true,
        organizer: { select: { id: true, timezone: true, subscriptionTier: true } },
      },
    });

    if (!sale || sale.deletedAt) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    if (sale.status !== 'PUBLISHED') {
      return res.status(403).json({ message: 'Sale is not published' });
    }

    // Anti-spoof guard (2026-09-29): sale active window in the sale timezone, per user+sale and per IP+sale rate
    // limits, and (when the client sends coordinates) radius + impossible-speed checks. The client does not send
    // coordinates yet, so location is optional here until QR_CHECKIN_REQUIRE_LOCATION=true is set after the
    // check-in page ships geolocation. A rejection is logged and awards nothing.
    const checkinGuard = await checkQrScan({
      kind: 'checkin',
      userId,
      ip: req.ip,
      lat: parseBodyLatitude(req.body?.latitude),
      lng: parseBodyLongitude(req.body?.longitude),
      accuracyMeters: parseBodyAccuracyMeters(req.body?.accuracy),
      sale: {
        id: sale.id,
        lat: sale.lat,
        lng: sale.lng,
        startDate: sale.startDate,
        endDate: sale.endDate,
        timeZone: sale.organizer?.timezone ?? null,
      },
    });
    if (!checkinGuard.ok) {
      return res.status(checkinGuard.status).json(qrScanRejectionBody(checkinGuard));
    }
    const checkinLat = checkinGuard.located ? parseBodyLatitude(req.body?.latitude) : undefined;
    const checkinLng = checkinGuard.located ? parseBodyLongitude(req.body?.longitude) : undefined;

    // Check if user already checked in today
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const todayCheckin = await prisma.pointsTransaction.findFirst({
      where: {
        userId,
        type: 'SALE_CHECKIN',
        saleId,
        createdAt: {
          gte: today,
        },
      },
    });

    if (todayCheckin) {
      // A repeat scan still puts a shopper who has no place into the line (2026-12-29).
      const repeatPosition = await joinLineOnCheckin(saleId, userId, sale, (req as any).user?.explorerRank);
      // Only promise XP tomorrow when tomorrow can pay: not at a sale they run, nor once the month's XP is used up.
      const repeatMessage = await repeatCheckinMessage(userId, sale);
      return res.json({
        success: true,
        xpEarned: 0,
        alreadyCheckedIn: true,
        queuePosition: repeatPosition,
        saleTitle: sale.title,
        message: 'Already checked in today',
        ...(repeatMessage ? { noXpMessage: repeatMessage } : {}),
      });
    }

    // Same XP as a sale visit, times the Hunt Pass multiplier and the crew bonus (1.25x if the crew visited together).
    const award = await awardSaleVisitXp({
      userId,
      sale: { id: saleId },
      type: 'SALE_CHECKIN',
      baseXp: XP_AWARDS.VISIT,
      description: `Checked in to sale: ${sale.title}`,
      once: 'day',
      multiplier: await checkCrewVisitBonus(userId, saleId),
    });

    const queuePosition = await joinLineOnCheckin(saleId, userId, sale, (req as any).user?.explorerRank);

    // UNAVAILABLE (a flagged account, or the XP could not be recorded) leaves no "checked in today" row, so this whole
    // path runs again on every scan. The attendance row below is one per sale; badges and stamps wait for a check-in
    // that was recorded.
    const recorded = award.reason !== 'UNAVAILABLE';

    // Feature #399: Local Legend badge — check after recording check-in
    // SaleCheckin is the source of truth for unique visits per sale per user
    let localLegendAwarded: string | null = null;
    try {
      // Upsert SaleCheckin record so Local Legend badge can count visits per ZIP
      await prisma.saleCheckin.upsert({
        where: { saleId_userId: { saleId, userId } },
        update: {
          checkinAt: new Date(),
          ...(checkinLat !== undefined && checkinLng !== undefined ? { latitude: checkinLat, longitude: checkinLng } : {}),
        },
        create: {
          saleId,
          userId,
          latitude: checkinLat ?? 0,
          longitude: checkinLng ?? 0,
          checkinAt: new Date(),
        },
      });
      // Working at a sale they run, or their team runs, is not a visit: no XP, no stamp, no place in line, no badge
      if (recorded && award.reason !== 'OWN_SALE') localLegendAwarded = await checkAndAwardLocalLegend(userId, saleId);
    } catch (err) {
      console.error('[Local Legend] Error during badge check:', err);
    }

    // Sale Passport (2026-09-29): a check-in is real attendance. Awards the legacy ATTEND_SALE tally
    // (once per sale, idempotent via saleId) and derives First Steps / Weekend Warrior / Road Tripper
    // from SaleCheckin. Never throws, so it can never fail the check-in itself.
    let passportUnlocks: { stamps: { key: string; name: string; icon: string }[]; milestones: { milestone: number; badgeType: string; name: string }[] } | null = null;
    try {
      const passportResult = recorded ? await awardStampDetailed(userId, 'ATTEND_SALE', saleId, saleId) : null;
      if (passportResult && (passportResult.newStamps.length > 0 || passportResult.newMilestones.length > 0)) {
        passportUnlocks = {
          stamps: passportResult.newStamps.map((st) => ({ key: st.key, name: st.name, icon: st.icon })),
          milestones: passportResult.newMilestones.map((m) => ({ milestone: m.milestone, badgeType: m.badgeType, name: m.name })),
        };
      }
    } catch (err) {
      console.error('[loyalty] Sale Passport check-in stamp failed:', err);
    }

    res.json({
      success: true,
      xpEarned: award.xpAwarded,
      ...noXpNote(award),
      alreadyCheckedIn: award.reason === 'ALREADY_EARNED',
      saleTitle: sale.title,
      guildXp: award.newXp,
      explorerRank: award.newRank,
      rankIncreased: award.rankIncreased,
      queuePosition,
      ...(localLegendAwarded ? { localLegendBadge: localLegendAwarded } : {}),
      ...(passportUnlocks ? { passportUnlocks } : {}),
    });
  } catch (error) {
    console.error('Check-in error:', error);
    res.status(500).json({ message: 'Server error during check-in' });
  }
};
