import { Response } from 'express';
import { gateCardCharge, linesFromItemPrices, CardPaymentBlockedError } from '../services/restrictedItem/cardPaymentGate'; // 2026-11-06 restricted-item card gate
import crypto from 'crypto';
import * as Sentry from '@sentry/node';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { isBulkLotsEnabled } from '../services/bulkLot/bulkLotConfig'; // ADR-136 (#659): bulk lots cannot be sold through this channel
import { BULK_LOT_MESSAGES, bulkChannelRefusal, type BulkLotDb } from '../services/bulkLot/bulkLotService';
import { loadLotPackSizes } from '../services/bulkLot/bulkLotPackService'; // ADR-136 Addendum E (#659): packs
import { tryHandleBulkPackPayment } from './bulkLotPackPaymentController'; // ADR-136 Addendum E (#659): online purchase of a lot sold in packs
import { createNotification } from '../lib/notificationService';
import { generateReceipt } from '../services/receiptService';
import { checkPaymentDuplicate, storePaymentFingerprint, logPaymentDuplicateWarning } from '../services/paymentDeduplicationService'; // Platform Safety #102
import {
  calculateApplicationFee,
  getInclusivePlatformFeeRate,
  calculateInclusiveCommissionCents,
  applyInclusiveFloor,
  snapshotForCommissionOnly,
  snapshotFromBreakdown,
  MIN_CARD_SALE_CENTS,
  SubscriptionTier,
} from '../utils/feeCalculator'; // inclusive-fee migration (2026-09-24, Patrick ruling): all 3 sites in this file are buyer-initiated online checkout except createSquareTestTransaction, which mirrors the POS path and uses IN_PERSON
import { sellItemUnits, InsufficientStockError } from '../services/itemStockService';
import { fanOutItemSoldWithdrawals } from '../services/soldFanOutService'; // 2026-09-23: eBay/Shopify/Discogs/FB withdraw on sell-out
import { syncItemStock } from '../services/inventoryStockSync'; // 2026-10-13: one in-stock number on every market after a partial sale
import { assertCheckoutAllowed, assertGuestCheckoutAllowed, recordConfirmedSignal, CheckoutGuardError } from '../services/checkoutGuard'; // S1072 Finding #4: collusion/wash-trade guard
import { assertSaleCanAcceptSquarePayment } from '../services/squarePaymentEligibilityService';
import { describeSquareError } from '../services/squareErrorReasons'; // 2026-10-11: specific, safe card-failure reason
import { checkGuestCheckoutVelocity, recordGuestCheckoutFailure, hashForVelocity } from '../services/guestCheckoutVelocityGuard'; // 2026-09-06 carding incident guard, ported as-is per fraud-hardening build tenet
import { getClientIp } from '../utils/getClientIp';
import { repriceNativeShippingForDestination, ShippingHardBlockError } from '../services/nativeShippingSuggestionService'; // ADR-110 Track 1
import {
  resolveOrganizerSquareAccessToken,
  SquareOnboardingIncompleteError,
  buildSquareIdempotencyKey,
  createSquareCharge,
  unansweredChargeMessage,
  toSquareMoney,
} from '../services/squarePaymentService';
import { applyCashDebtToAppFee, settleCashDebtCollection, releaseCashDebtClaim } from '../services/cashFeeService'; // Stripe-removal cash-fee-debt recoupment (2026-09-12)
import { saveOrUpdateDefaultAddress } from '../services/addressService'; // ADR-126 (2026-09-16): opt-in address save
import { recordAffiliateConversion, resolveAffiliateAttribution } from '../services/creatorAffiliateService'; // 2026-09-29: creator program attribution + commission ledger
import { getSquarePlatformClient, getPlatformSquareLocationId } from '../utils/square'; // #132 (2026-09-18): À La Carte Square rail, mirrors boostService.ts's platform-level flat-fee pattern
import { fireSquarePurchaseEngagement } from '../services/squarePurchaseEngagementService'; // 2026-09-29 Sale Passport wiring: purchase XP, milestones, referral, OG Buyer badge, achievement and passport stamp (idempotent, never throws)
import { SquareError } from 'square';
import { canViewerBuyItemOnline, PURCHASABLE_ITEM_SELECT } from '../helpers/purchasableItem'; // 2026-12-27: only items this shopper can open are payable online
import { STOCK_UNAVAILABLE_REFUND } from '../services/stockUnavailableRefund'; // 2026-12-27: marks a paid row whose item was already gone
import { createOrFindExisting } from '../utils/uniqueViolation'; // 2026-11-05: P2002 on a Purchase idempotency key = already recorded

/**
 * Square Checkout -- Wave 1 #1 (2026-09-07). Mirrors stripeController.ts's
 * createPaymentIntent (single item) and createCartCheckoutSession (cart), Square-flavored.
 *
 * BIGGEST STRUCTURAL DIFFERENCE FROM THE STRIPE VERSION: Square's CreatePayment is
 * SYNCHRONOUS -- there is no PaymentIntent-then-webhook-confirms two-step and no hosted
 * Checkout Session redirect. A successful call here means the charge is DONE (status
 * COMPLETED/APPROVED) in the same request/response cycle, so every "webhook does this"
 * comment in the Stripe file becomes "this function does it inline, right here" in this
 * one. Declines are also synchronous -- caught inline, never via a separate failure event.
 *
 * SCOPE NOTE (deliberate, see dispatch handoff for the full list): this is the CORE
 * money-correct + fraud-hardened path -- guards, fee math (incl. auction buyer premium,
 * organizer discount, coupon, shipping repricing), the Square charge itself, Purchase
 * creation with the fee snapshot, stock decrement, item status, a receipt row, and
 * buyer+organizer notifications. Loyalty stamps/badges/XP were ported 2026-09-29 (see services/squarePurchaseEngagementService.ts). NOT ported (see handoff): loyalty stamps/badges/XP (superseded),
 * live-feed socket pushes, Zapier webhooks, consignor-sold email, eBay/Shopify/FB
 * cross-listing sold-sync. None of those affect payment correctness or fraud posture --
 * they're engagement/distribution side effects Stripe's webhook handler also performs,
 * intentionally deferred to keep this dispatch inside its effort budget.
 */

const buildPurchaseFeeContext = (params: {
  isAuctionItem: boolean;
  priceCents: number;
  feePercent: number;
  saleCoversFee: boolean;
}) => {
  const rawBreakdown = calculateApplicationFee(params.priceCents, params.feePercent, params.isAuctionItem);
  // Inclusive-fee migration (2026-09-24): floors the organizer-commission component only,
  // never the buyer premium -- see applyInclusiveFloor's own header comment.
  const feeBreakdown = applyInclusiveFloor(rawBreakdown, params.feePercent);
  const buyerPremiumAmount = feeBreakdown.buyerPremiumCents;
  const totalWithBuyerPremium = params.priceCents + buyerPremiumAmount;
  const platformFeeAmount = feeBreakdown.applicationFeeCents;
  return { feeBreakdown, buyerPremiumAmount, totalWithBuyerPremium, platformFeeAmount };
};

export const createSquarePayment = async (req: AuthRequest, res: Response) => {
  try {
    const {
      itemId,
      sourceId,
      affiliateLinkId,
      shippingRequested,
      couponCode,
      guestEmail,
      guestName,
      deviceFingerprint,
      clientToken,
      shippingZip,
      shippingAddressLine1,
      shippingAddressLine2,
      shippingCity,
      shippingState,
      verificationToken,
      // ADR-126 (2026-09-16): opt-in 'save this address' -- only ever acted on for a
      // logged-in shopper (Address.userId is required; a guest cannot save one). Never
      // saves anything unless this is explicitly true -- see saveOrUpdateDefaultAddress's
      // own call site below.
      saveAddress,
      recipientName,
    } = req.body;

    if (!itemId) {
      return res.status(400).json({ message: 'Item ID is required' });
    }
    if (!sourceId || typeof sourceId !== 'string' || !sourceId.trim()) {
      return res.status(400).json({ message: 'A tokenized payment source is required.' });
    }
    // Bulk lots (ADR-136 Addendum A, #659): the register sells a lot on every tender (cash, Venmo, Zelle, card on the phone,
    // manual card, QR link). THIS online buy-now checkout is the one path that still refuses: it has no quantity to ask the
    // shopper for (a lot is priced per 1,000 cards, so the charge depends on how many they want), and its shipping, coupon,
    // buyer-premium and affiliate math all assume one unit. Charging it as one unit would be a silent wrong charge, so it
    // refuses with a plain message and the shop rings the lot up in person. Revisit with a shopper-facing quantity picker.
    // ADR-136 Addendum E (#659): a lot that has a PACK SIZE is bought here as whole packs (the shopper never types a number of cards),
    // by a separate handler with its own money rules. It answers the request itself and this function returns. A lot with no pack
    // size, or any other item, falls through to the old refusal below, unchanged. Flag off: never reached.
    if (isBulkLotsEnabled() && (await tryHandleBulkPackPayment(req, res))) return;
    const bulkRefusal = await bulkChannelRefusal(prisma as unknown as BulkLotDb, [itemId], isBulkLotsEnabled());
    if (bulkRefusal) return res.status(bulkRefusal.status).json({ message: bulkRefusal.message, code: bulkRefusal.code });

    let normalizedGuestEmail: string | null = null;
    let normalizedGuestName: string | null = null;
    let guestIpHash: string | null = null;
    let guestFpHash: string | null = null;
    if (!req.user) {
      if (!guestEmail || typeof guestEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail.trim())) {
        return res.status(400).json({ message: 'A valid email is required to check out as a guest.' });
      }
      if (!guestName || typeof guestName !== 'string' || !guestName.trim()) {
        return res.status(400).json({ message: 'Your name is required to check out as a guest.' });
      }
      normalizedGuestEmail = guestEmail.trim().toLowerCase();
      normalizedGuestName = guestName.trim().slice(0, 200);

      // 2026-09-06 carding incident guard, ported as-is (fraud-hardening build tenet) --
      // see guestCheckoutVelocityGuard.ts for the full design writeup.
      const clientIp = getClientIp(req);
      guestIpHash = clientIp && clientIp !== 'unknown' ? hashForVelocity(clientIp) : null;
      guestFpHash = deviceFingerprint && typeof deviceFingerprint === 'string'
        ? hashForVelocity(deviceFingerprint)
        : null;
      const guestVelocity = await checkGuestCheckoutVelocity({ hashedIp: guestIpHash, hashedDeviceFingerprint: guestFpHash });
      if (guestVelocity.blocked) {
        return res.status(429).json({
          message: "We're temporarily pausing new guest checkouts from this device after a few payment issues in a row. Please wait about 30 minutes and try again, or sign in to your FindA.Sale account to check out without the wait.",
          code: 'GUEST_CHECKOUT_THROTTLED',
        });
      }
    }

    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: {
        sale: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
            paymentsHeldAt: true,
            paymentsHeldReason: true,
            zip: true,
            organizerId: true,
            coversFee: true,
            organizer: {
              select: {
                squareMerchantId: true,
                squareOnboarded: true,
                squareLocationId: true,
                userId: true,
                referralDiscountExpiry: true,
                subscriptionTier: true,
                lat: true,
                lng: true,
              },
            },
          },
        },
      },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }
    // An item this shopper could not open (draft, hidden, early access) answers like one that does not exist.
    if (!canViewerBuyItemOnline(item, req.user)) {
      return res.status(404).json({ message: 'Item not found' });
    }
    if (item.status !== 'AVAILABLE') {
      return res.status(409).json({ message: `Item is no longer available (status: ${item.status})` });
    }

    const eligibility = await assertSaleCanAcceptSquarePayment({
      prisma,
      sale: { id: item.sale!.id, status: item.sale!.status, deletedAt: item.sale!.deletedAt, paymentsHeldAt: item.sale!.paymentsHeldAt },
      organizerSquareMerchantId: item.sale!.organizer.squareMerchantId,
      organizerSquareOnboarded: item.sale!.organizer.squareOnboarded,
    });
    if (eligibility.blocked) {
      return res.status(eligibility.status).json(eligibility.body);
    }

    // VALID-STATE-ONLY-EXPOSURE (Security-QA Gate) -- parity with stripeController.ts's
    // createPaymentIntent: an open auction lot must not be buyable outright here.
    if (item.listingType === 'AUCTION' && !item.auctionClosed) {
      return res.status(403).json({
        message: 'This is an auction lot. Place a bid to compete for it -- it cannot be bought outright while bidding is open.',
      });
    }
    // A closed auction is never sold here either (2026-12-27): the winner pays through the link the close created, and a
    // lot that closed without bids or below its reserve was not sold. The organizer relists it as a priced item to sell it.
    if (item.listingType === 'AUCTION') {
      return res.status(409).json({
        message: 'This auction has ended, so it cannot be bought here. If you won it, use the payment link we sent you. Otherwise, contact the organizer.',
        code: 'AUCTION_CLOSED',
      });
    }

    try {
      if (req.user) {
        await assertCheckoutAllowed({
          buyerUserId: req.user.id,
          saleId: item.sale!.id,
          itemId: item.id,
          prisma,
          context: 'createSquarePayment',
        });
      } else {
        const hashedFp = deviceFingerprint && typeof deviceFingerprint === 'string'
          ? crypto.createHash('sha256').update(deviceFingerprint).digest('hex')
          : null;
        await assertGuestCheckoutAllowed({
          hashedDeviceFingerprint: hashedFp,
          saleId: item.sale!.id,
          itemId: item.id,
          prisma,
          context: 'createSquarePayment-guest',
        });
      }
    } catch (guardError) {
      if (guardError instanceof CheckoutGuardError) {
        return res.status(403).json({ message: guardError.message });
      }
      throw guardError;
    }

    // listingType decides (2026-12-27): auctions were refused above, so everything here is a priced item and charges
    // `price`, the amount the page shows. A starting bid left over from an earlier auction, or on a daily-drop
    // (REVERSE_AUCTION) item, is not a price.
    const isAuctionItem = item.listingType === 'AUCTION';
    const price = item.price ?? 0;
    if (isNaN(price) || price <= 0) {
      return res.status(400).json({ message: 'Invalid price value' });
    }
    if (Math.round(price * 100) < MIN_CARD_SALE_CENTS) { // platform minimum card sale $0.99 (Patrick 2026-10-12)
      return res.status(400).json({ message: `A card sale must be at least $${(MIN_CARD_SALE_CENTS / 100).toFixed(2)}` });
    }

    // ADR-110 Track 1: server-computed shipping only -- same posture as the Stripe path.
    let shippingCost = 0;
    let shippingTier: string | null = null;
    const shippingApplicable = !!shippingRequested && !isAuctionItem && item.shippingAvailable && item.shippingPrice != null;
    if (shippingApplicable) {
      const zipCandidate = typeof shippingZip === 'string' ? shippingZip.trim() : '';
      if (!/^\d{5}(-\d{4})?$/.test(zipCandidate)) {
        return res.status(400).json({ message: 'Enter your shipping ZIP code to see the shipping total.' });
      }
      if (item.packageWeightOz == null) {
        shippingCost = item.shippingPrice!;
      } else {
        try {
          const reprice = await repriceNativeShippingForDestination(
            {
              weightOz: item.packageWeightOz,
              dims: {
                length: item.packageLengthIn != null ? Number(item.packageLengthIn) : null,
                width: item.packageWidthIn != null ? Number(item.packageWidthIn) : null,
                height: item.packageHeightIn != null ? Number(item.packageHeightIn) : null,
              },
              packageType: item.packageType ?? null,
              origin: { zip: item.sale!.zip, lat: item.sale!.organizer.lat, lng: item.sale!.organizer.lng },
              subscriptionTier: item.sale!.organizer.subscriptionTier as any,
              categoryId: item.ebayCategoryId ?? null,
              category: item.category ?? null,
              priceUsd: item.price ?? null,
            },
            zipCandidate
          );
          shippingCost = reprice.shippingCost;
          shippingTier = reprice.tier;
        } catch (repriceErr) {
          if (repriceErr instanceof ShippingHardBlockError) {
            shippingCost = item.shippingPrice!;
            shippingTier = null;
          } else {
            throw repriceErr;
          }
        }
      }
    }

    const baseFeePercent = getInclusivePlatformFeeRate(item.sale!.organizer.subscriptionTier as any, 'ONLINE');
    const discountExpiry = item.sale!.organizer.referralDiscountExpiry;
    const hasReferralDiscount = discountExpiry != null && discountExpiry > new Date();
    const feePercent = hasReferralDiscount ? 0 : baseFeePercent;

    const priceCents = Math.round((price + shippingCost) * 100);
    const { feeBreakdown, totalWithBuyerPremium, platformFeeAmount } = buildPurchaseFeeContext({
      isAuctionItem,
      priceCents,
      feePercent,
      saleCoversFee: !isAuctionItem ? false : (item.sale as any)?.coversFee === true,
    });
    const saleCoversFee = !isAuctionItem ? false : (item.sale as any)?.coversFee === true;

    let organizerDiscountActive = false;
    let discountAmount = 0;
    let couponId: string | undefined;

    if (item.organizerDiscountAmount && parseFloat(item.organizerDiscountAmount.toString()) > 0) {
      organizerDiscountActive = true;
      discountAmount = Math.round(parseFloat(item.organizerDiscountAmount.toString()) * 100);
      discountAmount = Math.min(discountAmount, priceCents - 50);
    } else if (couponCode && !req.user) {
      return res.status(400).json({ message: 'Coupon codes require a FindA.Sale account. Sign in to use a coupon, or continue as a guest without one.' });
    } else if (couponCode) {
      const coupon = await prisma.coupon.findUnique({ where: { code: (couponCode as string).trim().toUpperCase() } });
      if (!coupon || coupon.userId !== req.user!.id || coupon.status !== 'ACTIVE' || coupon.expiresAt < new Date()) {
        return res.status(400).json({ message: 'Invalid or expired coupon code' });
      }
      // Security fix (2026-11-04, #32): enforce the coupon's minimum purchase, same rule and wording
      // as POST /api/coupons/validate (purchase amount before the discount; shipping not counted).
      if (coupon.minPurchaseAmount && Math.round(price * 100) < Math.round(coupon.minPurchaseAmount * 100)) {
        return res.status(400).json({ message: `Minimum purchase of $${coupon.minPurchaseAmount.toFixed(2)} required` });
      }
      if (coupon.discountType === 'FIXED') {
        discountAmount = Math.min(Math.round(coupon.discountValue * 100), priceCents - 50);
      } else {
        const pct = Math.round(priceCents * (coupon.discountValue / 100));
        const raw = coupon.maxDiscountAmount ? Math.min(pct, Math.round(coupon.maxDiscountAmount * 100)) : pct;
        discountAmount = Math.min(raw, priceCents - 50);
      }
      couponId = coupon.id;
    }

    const finalPriceCents = isAuctionItem && saleCoversFee
      ? priceCents - discountAmount
      : totalWithBuyerPremium - discountAmount;

    let organizerAccessToken: string;
    try {
      organizerAccessToken = await resolveOrganizerSquareAccessToken({
        id: item.sale!.organizerId,
        squareMerchantId: item.sale!.organizer.squareMerchantId,
        squareOnboarded: item.sale!.organizer.squareOnboarded,
      });
    } catch (err) {
      if (err instanceof SquareOnboardingIncompleteError) {
        return res.status(409).json({
          message: "This seller isn't set up to accept online payments yet. Please contact the organizer to arrange your purchase.",
          code: 'SELLER_PAYMENTS_UNAVAILABLE',
        });
      }
      throw err;
    }

    // Idempotency-key length note (Square caps at 45 chars, see squarePaymentService.ts):
    // hashed, not a literal cuid concatenation.
    const guestIdempotencySuffix = clientToken && typeof clientToken === 'string' && clientToken.trim()
      ? clientToken.trim().slice(0, 100)
      : crypto.randomUUID();
    const idempotencyKey = buildSquareIdempotencyKey([
      'sqpay',
      itemId,
      req.user ? req.user.id : `guest-${guestIdempotencySuffix}`,
      couponId,
    ]);

    // Security fix (2026-11-04, #32): the Square path validated the coupon but never used it up, so
    // one code discounted every later Square checkout until it expired. Claim it atomically BEFORE
    // the charge (ACTIVE -> USED, one winner), give it back if the charge throws or is declined, and
    // stamp redeemedPurchaseId once the Purchase exists (same end state as markCouponUsed).
    // An idempotent retry of a checkout that already succeeded with this coupon may proceed: Square
    // returns the same payment and the existing Purchase is found below, nothing is charged twice.
    let couponClaimedHere = false;
    if (couponId) {
      const claim = await prisma.coupon.updateMany({
        where: { id: couponId, userId: req.user!.id, status: 'ACTIVE' },
        data: { status: 'USED', usedAt: new Date() },
      });
      if (claim.count === 1) {
        couponClaimedHere = true;
      } else {
        const current = await prisma.coupon.findUnique({ where: { id: couponId }, select: { status: true, redeemedPurchaseId: true } });
        const priorPurchase = current?.status === 'USED' && current.redeemedPurchaseId
          ? await prisma.purchase.findUnique({ where: { id: current.redeemedPurchaseId }, select: { itemId: true, userId: true } })
          : null;
        if (!priorPurchase || priorPurchase.itemId !== item.id || priorPurchase.userId !== req.user!.id) {
          return res.status(400).json({ message: 'Invalid or expired coupon code' });
        }
      }
    }
    const releaseCouponClaim = async () => {
      if (!couponId || !couponClaimedHere) return;
      await prisma.coupon
        .updateMany({ where: { id: couponId, status: 'USED', redeemedPurchaseId: null }, data: { status: 'ACTIVE', usedAt: null } })
        .catch((err: unknown) => console.error(`[squarePayment] failed to release coupon claim ${couponId}:`, err));
    };

    // Restricted-item card gate (2026-11-06): last check before the charge (before the cash-debt claim, so nothing has
    // to be released on a block except the coupon claim). One item: either the card takes all of it or none of it.
    {
      const gate = await gateCardCharge({
        processor: 'SQUARE',
        organizerId: item.sale!.organizerId,
        lines: [{ itemId: item.id, amountCents: finalPriceCents }],
        cardChargeCents: finalPriceCents,
        context: { path: 'square.online.single', buyerUserId: req.user?.id ?? null, sessionRef: item.id },
      });
      if (!gate.ok) {
        await releaseCouponClaim();
        return res.status(gate.status).json(gate.body);
      }
    }

    // Cash-fee-debt recoupment (2026-09-12): pad this card sale's appFeeMoney with whatever
    // room exists to collect outstanding Organizer.cashFeeBalance -- see cashFeeService.ts.
    let appFeeCents: number;
    let debtAppliedCents: number;
    try {
      ({ appFeeCents, debtAppliedCents } = await applyCashDebtToAppFee({
        organizerId: item.sale!.organizerId,
        baseAppFeeCents: platformFeeAmount,
        saleAmountCents: finalPriceCents,
      }));
    } catch (debtErr) {
      await releaseCouponClaim();
      throw debtErr;
    }

    // applyCashDebtToAppFee CLAIMED debtAppliedCents above (2026-09-30): give it back if the charge never happens.
    let chargeResult: Awaited<ReturnType<typeof createSquareCharge>>;
    try {
      chargeResult = await createSquareCharge({
        organizerAccessToken,
        idempotencyKey,
        sourceId,
        amountCents: finalPriceCents,
        appFeeCents,
        locationId: item.sale!.organizer.squareLocationId,
        referenceId: item.id,
        note: item.title ? item.title.slice(0, 80) : undefined,
        buyerEmailAddress: !req.user && normalizedGuestEmail ? normalizedGuestEmail : undefined,
        verificationToken: typeof verificationToken === 'string' ? verificationToken : undefined,
      });
    } catch (chargeErr) {
      await releaseCashDebtClaim({ organizerId: item.sale!.organizerId, debtAppliedCents });
      await releaseCouponClaim();
      throw chargeErr;
    }

    if (!chargeResult.ok) {
      await releaseCashDebtClaim({ organizerId: item.sale!.organizerId, debtAppliedCents });
      await releaseCouponClaim();
      if (!req.user) {
        await recordGuestCheckoutFailure({ hashedIp: guestIpHash, hashedDeviceFingerprint: guestFpHash });
      }
      return res.status(402).json({ message: chargeResult.message, code: 'SQUARE_PAYMENT_DECLINED' });
    }

    // Creator program (2026-09-29): the client-supplied affiliateLinkId used to be written to the
    // Purchase raw, unvalidated, so a stale or bogus id failed on the foreign key AFTER the charge was
    // captured. resolveAffiliateAttribution validates it (link exists, is for THIS sale, creator active,
    // no self-referral) and returns null otherwise, so checkout can never fail on attribution.
    const attributedAffiliateLinkId = await resolveAffiliateAttribution({
      affiliateLinkId,
      saleId: item.sale!.id,
      buyerUserId: req.user?.id ?? null,
      buyerEmail: normalizedGuestEmail ?? req.user?.email ?? null,
    });

    // Idempotent-retry-safe lookup, same shape as the Stripe path's findFirst-before-create.
    let purchase = await prisma.purchase.findFirst({
      where: { squarePaymentId: chargeResult.paymentId, itemId: item.id },
    });

    let purchaseCreatedNow = false;
    if (!purchase) {
      // 2026-11-05 (schema review #2): a concurrent identical request can win the (squarePaymentId, itemId) partial unique
      // index between the findFirst above and this insert. The loser re-reads the winner's row and takes the idempotent-retry
      // branch below instead of answering 500 for a charge that is already recorded.
      const recorded = await createOrFindExisting(() => prisma.purchase.create({
        data: {
          userId: req.user?.id ?? null,
          itemId: item.id,
          saleId: item.sale!.id,
          amount: finalPriceCents / 100,
          // Recorded fee = the INCLUSIVE fee (+ debt padding), NOT the app fee sent to Square, which is net of Square's
          // processing cost since the 2026-10-11 decision (platform bears it). Organizer-facing numbers keep the inclusive fee.
          platformFeeAmount: (platformFeeAmount + debtAppliedCents) / 100,
          cashDebtCollectedAmount: debtAppliedCents > 0 ? debtAppliedCents / 100 : undefined,
          squareAppFeeSentCents: appFeeCents, // 2026-10-12: actual app_fee_money sent to Square (net of processing cost + debt padding); revenue reports read this
          ...snapshotFromBreakdown(feeBreakdown, feePercent, saleCoversFee),
          processor: 'SQUARE',
          squarePaymentId: chargeResult.paymentId,
          status: 'PAID',
          source: 'ONLINE',
          buyerEmail: normalizedGuestEmail ?? undefined,
          guestName: normalizedGuestName ?? undefined,
          // NOTE: field is named stripeCardFingerprint/buyerCardFingerprint in schema for
          // historical (Stripe-only-at-the-time) reasons -- it stores ANY processor's card
          // fingerprint. Not renamed here (schema is locked for this dispatch).
          buyerCardFingerprint: chargeResult.cardFingerprint ?? undefined,
          deliveryMethod: shippingApplicable ? 'SHIP' : 'LOCAL_PICKUP',
          affiliateLinkId: attributedAffiliateLinkId ?? undefined,
          ...(shippingApplicable
            ? {
                shippingZip: typeof shippingZip === 'string' ? shippingZip.trim() : '',
                shippingCountry: 'US',
                ...(typeof shippingAddressLine1 === 'string' && shippingAddressLine1.trim()
                  ? { shippingAddressLine1: shippingAddressLine1.trim().slice(0, 200) }
                  : {}),
                ...(typeof shippingAddressLine2 === 'string' && shippingAddressLine2.trim()
                  ? { shippingAddressLine2: shippingAddressLine2.trim().slice(0, 200) }
                  : {}),
                ...(typeof shippingCity === 'string' && shippingCity.trim()
                  ? { shippingCity: shippingCity.trim().slice(0, 100) }
                  : {}),
                ...(typeof shippingState === 'string' && shippingState.trim()
                  ? { shippingState: shippingState.trim().slice(0, 50) }
                  : {}),
                ...(shippingTier ? { shippingFedexSurchargeTier: shippingTier } : {}),
              }
            : {}),
        },
      }), () => prisma.purchase.findFirst({ where: { squarePaymentId: chargeResult.paymentId, itemId: item.id } }));
      purchase = recorded.row;
      purchaseCreatedNow = recorded.created;
    }

    if (purchaseCreatedNow) {
      // The debt was claimed before the charge (2026-09-30); this is now only the confirmation.
      await settleCashDebtCollection({ organizerId: item.sale!.organizerId, debtAppliedCents });

      // #32: the coupon was claimed (USED) before the charge; link it to the Purchase it paid for.
      if (couponId) {
        await prisma.coupon
          .update({ where: { id: couponId }, data: { status: 'USED', redeemedPurchaseId: purchase.id } })
          .catch((err: unknown) => console.error(`[squarePayment] failed to link coupon ${couponId} to purchase ${purchase!.id}:`, err));
      }

      // Creator program (2026-09-29): commission ledger row + conversion counter. Idempotent per
      // Purchase, never throws, only on the branch that just created the row.
      if (attributedAffiliateLinkId) {
        await recordAffiliateConversion(purchase.id);
      }

      // ADR-126 (2026-09-16): opt-in "save this address" checkbox. Only for a logged-in
      // shopper (Address.userId is required -- a guest checkout has none to attach this
      // to) who actually shipped this order and explicitly checked the box. Best-effort
      // and non-blocking: the charge already succeeded above, so a failure here must
      // never fail or roll back the checkout itself.
      if (req.user && shippingApplicable && saveAddress === true) {
        try {
          await saveOrUpdateDefaultAddress(
            req.user.id,
            {
              recipientName: typeof recipientName === 'string' ? recipientName : req.user.name,
              line1: typeof shippingAddressLine1 === 'string' ? shippingAddressLine1 : '',
              line2: typeof shippingAddressLine2 === 'string' ? shippingAddressLine2 : null,
              city: typeof shippingCity === 'string' ? shippingCity : '',
              state: typeof shippingState === 'string' ? shippingState : '',
              zip: typeof shippingZip === 'string' ? shippingZip : '',
              country: 'US',
            },
            'SHIP_TO'
          );
        } catch (addrErr) {
          console.warn('[squarePayment] save-address-on-checkout failed (non-fatal):', addrErr);
        }
      }
    } else {
      // Idempotent retry of a sale that is already recorded: the original request's claim paid for that charge,
      // so give back the claim this call just made (2026-09-30).
      await releaseCashDebtClaim({ organizerId: item.sale!.organizerId, debtAppliedCents });
    }

    // Platform Safety #102 (auth) / post-payment guest self-dealing check (S1072 Finding #4
    // shape) -- Square returns the card fingerprint SYNCHRONOUSLY, so this runs inline here
    // instead of in a webhook the way the Stripe path's guest half does.
    // Fingerprint hygiene (2026-09-30): a card sale with no fingerprint bypasses dedup / self-dealing checks; structured warn so it is greppable.
    if (!chargeResult.cardFingerprint) {
      console.warn(JSON.stringify({ level: 'warn', event: 'card_sale_null_fingerprint', source: 'square_single_payment', processor: 'SQUARE', squarePaymentId: chargeResult.paymentId, purchaseId: purchase?.id ?? null, itemId: item.id }));
    }
    if (chargeResult.cardFingerprint) {
      if (req.user) {
        try {
          const dup = await checkPaymentDuplicate(chargeResult.cardFingerprint, req.user.id);
          if (dup.isDuplicate) {
            logPaymentDuplicateWarning(req.user.id, chargeResult.cardFingerprint, dup.otherUserIds);
          }
          await storePaymentFingerprint(req.user.id, chargeResult.cardFingerprint);
        } catch (err) {
          console.warn('[squarePayment] dedup/fingerprint-store failed (non-fatal):', err);
        }
      } else {
        try {
          const organizerUser = await prisma.user.findUnique({
            where: { id: item.sale!.organizer.userId },
            select: { stripeCardFingerprint: true },
          });
          if (organizerUser?.stripeCardFingerprint && organizerUser.stripeCardFingerprint === chargeResult.cardFingerprint) {
            await recordConfirmedSignal(prisma, {
              userId: item.sale!.organizer.userId,
              itemId: item.id,
              saleId: item.sale!.id,
              signalType: 'SHARED_CARD_FP',
              notes: '[createSquarePayment-guest] post-payment card fingerprint matches sale organizer (self-dealing via guest identity).',
            });
          }
        } catch (err) {
          console.warn('[squarePayment] guest post-payment collusion check failed (non-fatal):', err);
        }
      }
    }

    // One Purchase row takes one unit (2026-12-27): only the request that created the row reduces stock. A retry of a
    // payment that is already recorded found the row above and must not take a second unit.
    let soldOut = false;
    let unitSold = false;
    let itemUnavailable = false;
    if (purchaseCreatedNow) try {
      ({ fullySoldOut: soldOut } = await sellItemUnits(item.id, 1));
      unitSold = true;
    } catch (stockErr: any) {
      if (stockErr instanceof InsufficientStockError) {
        // Race: Square already captured the charge (synchronous, no PENDING window the
        // way Stripe's async flow has) but the item sold out to someone else in the tiny
        // window between the eligibility check above and this decrement. The buyer is refunded right below.
        itemUnavailable = true;
        console.error(`[squarePayment] Stock race on item ${item.id}: Square payment ${chargeResult.paymentId} captured but item already sold out -- refunding.`);
        try {
          Sentry.captureMessage(
            `[squarePayment] Square stock-race refund: paymentId=${chargeResult.paymentId} itemId=${item.id} purchaseId=${purchase.id}`,
            'error'
          );
        } catch {
          // Sentry may not be initialized
        }
      } else {
        throw stockErr;
      }
    }

    const soldOutAnswer = (refunded: boolean) => ({
      charged: true,
      refunded,
      code: 'SOLD_OUT_AFTER_PAYMENT',
      purchaseId: purchase!.id,
      squarePaymentId: chargeResult.paymentId,
      message: refunded
        ? `Someone else bought this item while your payment was going through. Your card payment of $${purchase!.amount.toFixed(2)} was refunded in full. It can take a few days to show up.`
        : `Someone else bought this item while your payment was going through. Your card payment of $${purchase!.amount.toFixed(2)} is being refunded in full. If you do not see it in a few days, contact the organizer.`,
    });
    if (itemUnavailable) {
      const { refundUnfulfilledPurchases } = await import('../services/unfulfilledPurchaseRefundService');
      const refund = await refundUnfulfilledPurchases({
        rows: [{ id: purchase.id, amount: purchase.amount, itemTitle: item.title }],
        saleId: item.sale!.id,
        organizerUserId: item.sale!.organizer.userId,
        shopper: {
          userId: req.user?.id ?? null,
          email: normalizedGuestEmail ?? req.user?.email ?? null,
          name: normalizedGuestName ?? req.user?.name ?? null,
        },
        partiallyFulfilled: false,
      });
      // The coupon paid for nothing, so it goes back to the shopper.
      if (couponId) {
        await prisma.coupon
          .updateMany({ where: { id: couponId, status: 'USED', redeemedPurchaseId: purchase.id }, data: { status: 'ACTIVE', usedAt: null, redeemedPurchaseId: null } })
          .catch((err: unknown) => console.error(`[squarePayment] failed to give back coupon ${couponId}:`, err));
      }
      return res.status(409).json(soldOutAnswer(refund.pendingCents === 0));
    }
    // A retry of a payment whose item turned out to be gone gets the same answer as the first request.
    if (!purchaseCreatedNow && purchase.refundInitiatedBy === STOCK_UNAVAILABLE_REFUND) {
      return res.status(409).json(soldOutAnswer(purchase.status === 'REFUNDED'));
    }

    // 2026-09-23: this path flipped the item SOLD (via sellItemUnits) without withdrawing it from
    // eBay/Shopify/Discogs -- the only sale rail that skipped the fan-out (see header SCOPE NOTE).
    if (soldOut) fanOutItemSoldWithdrawals(item.id, 'square_payment');
    // 2026-10-13: a PARTIAL sale (units remain) brings every market's count down to the one in-stock number. Fire-and-forget, never throws.
    else if (unitSold) syncItemStock(item.id, 'square sale').catch((err) => console.warn(`[squarePayment] stock sync failed for item ${item.id}:`, err?.message));

    // Sale Passport wiring (2026-09-29): engagement awards for a logged-in buyer. Fired after the
    // Purchase row and stock decrement are committed (a refunded sold-out payment returned above), off the
    // response path, idempotent per purchase (the Square webhook may also fire), never throws.
    if (req.user) fireSquarePurchaseEngagement(purchase.id);

    setImmediate(() => {
      generateReceipt(purchase!.id).catch((err) => console.error('[squarePayment] Failed to generate receipt:', err));
    });

    // Notifications once per purchase, not once per retry.
    const organizerUserId = item.sale!.organizer.userId;
    if (organizerUserId && purchaseCreatedNow) {
      createNotification({
        userId: organizerUserId,
        type: 'payment_received',
        title: 'Payment received',
        body: `Payment of $${(finalPriceCents / 100).toFixed(2)} received for "${item.title}"`,
        link: `/organizer/sales/${item.sale!.id}`,
        channel: 'OPERATIONAL',
        sendEmail: true,
      }).catch((err) => console.error('[squarePayment] Failed to notify organizer:', err));
    }
    if (req.user && purchaseCreatedNow) {
      createNotification({
        userId: req.user.id,
        type: 'purchase',
        title: 'Purchase confirmed',
        body: `Your purchase of "${item.title}" is confirmed!`,
        // Stripe dead-link fix (2026-09-09, findasale-dev BUG MODE): /shopper/purchases is not
        // a real route (404s); purchase.id is already in scope (single-item payment).
        link: `/purchases/${purchase.id}`,
        channel: 'OPERATIONAL',
      }).catch((err) => console.error('[squarePayment] Failed to notify buyer:', err));
    }

    return res.status(200).json({ purchaseId: purchase.id, squarePaymentId: chargeResult.paymentId, status: soldOut === false ? purchase.status : 'PAID' });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[squarePayment] Error creating Square payment:', msg);
    const unanswered = unansweredChargeMessage?.(error);
    if (unanswered) return res.status(502).json({ message: unanswered, code: 'PAYMENT_UNCONFIRMED' });
    return res.status(500).json({ message: 'Failed to process payment' });
  }
};

export const createSquareCartPayment = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const { itemIds, sourceId, verificationToken, affiliateLinkId } = req.body as { itemIds?: string[]; sourceId?: string; verificationToken?: string; affiliateLinkId?: string };
    if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({ error: 'itemIds must be a non-empty array' });
    }
    if (itemIds.length > 50) {
      return res.status(400).json({ error: 'Cart cannot exceed 50 items' });
    }
    if (!sourceId || typeof sourceId !== 'string' || !sourceId.trim()) {
      return res.status(400).json({ error: 'A tokenized payment source is required.' });
    }
    // Bulk lots (ADR-136 Addendum A, #659): the online cart checkout still refuses a lot, for the same reason as the single
    // item checkout above (no quantity for the shopper to choose, one-unit shipping and fee math). The register sells lots.
    const bulkRefusal = await bulkChannelRefusal(prisma as unknown as BulkLotDb, itemIds, isBulkLotsEnabled());
    if (bulkRefusal) {
      // ADR-136 Addendum E (#659): a pack lot is bought on its own (single item checkout). One charge here covers many Purchase rows
      // with a best-effort, non-transactional decrement per row and no automatic partial refund, which is not safe for cards taken
      // by the pack. So a pack lot in a cart gets its own plain message instead of the generic one.
      let refusal = bulkRefusal;
      if (isBulkLotsEnabled()) {
        try {
          const sizes = await loadLotPackSizes(prisma as unknown as BulkLotDb, itemIds, true);
          if (itemIds.some((id) => typeof sizes.get(id) === 'number')) {
            refusal = { status: 409, message: BULK_LOT_MESSAGES.BULK_PACK_CART_UNSUPPORTED, code: 'BULK_PACK_CART_UNSUPPORTED' };
          }
        } catch {
          // keep the generic refusal
        }
      }
      return res.status(refusal.status).json({ error: refusal.message, code: refusal.code });
    }

    const items = await prisma.item.findMany({
      where: { id: { in: itemIds } },
      select: {
        id: true,
        title: true,
        price: true,
        status: true,
        saleId: true,
        listingType: true,
        auctionStartPrice: true,
        ...PURCHASABLE_ITEM_SELECT,
        sale: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
            paymentsHeldAt: true,
            paymentsHeldReason: true,
            organizerId: true,
            organizer: {
              select: {
                squareMerchantId: true,
                squareOnboarded: true,
                squareLocationId: true,
                subscriptionTier: true,
                userId: true,
              },
            },
          },
        },
      },
    });

    if (items.length !== itemIds.length) {
      const foundIds = new Set(items.map((i) => i.id));
      const missing = itemIds.filter((id) => !foundIds.has(id));
      return res.status(404).json({ error: `Items not found: ${missing.join(', ')}` });
    }

    // Security fix (findasale-hacker adversarial pass, 2026-09-10): the prior
    // `.filter(Boolean)` silently DROPPED any item with a null saleId before computing the
    // "all items share one sale" set. Item.saleId is genuinely nullable in production
    // (schema.prisma ~line 1304/1340 -- Feature #300 unlisted "library" inventory items,
    // status defaults AVAILABLE, denormalized organizerId). An item with saleId=null could
    // ride along in the same cart request as one legitimate item from an unrelated
    // sale/organizer: it would still be priced into totalCents, charged via THAT organizer's
    // Square account, stock-decremented via sellItemUnits, and given a Purchase row stamped
    // with a saleId it never belonged to -- a real cross-tenant charge/misattribution, not
    // merely a validation gap. Fix: every item must have a NON-NULL saleId, and all of them
    // must be the SAME saleId -- no more filtering nulls out of the uniqueness check.
    const itemsWithoutSale = items.filter((i) => !i.saleId);
    if (itemsWithoutSale.length > 0) {
      return res.status(400).json({ error: `Some items are not part of an active sale: ${itemsWithoutSale.map((i) => i.title).join(', ')}` });
    }
    // Same rule as the single-item checkout (2026-12-27): every item must be one this shopper can open.
    const notViewable = items.filter((i) => !canViewerBuyItemOnline(i, req.user));
    if (notViewable.length > 0) {
      return res.status(409).json({
        error: 'Some items in your cart are not available. Remove them and try again.',
        code: 'CART_ITEMS_UNAVAILABLE',
        itemIds: notViewable.map((i) => i.id),
      });
    }
    const saleIds = [...new Set(items.map((i) => i.saleId))];
    if (saleIds.length !== 1) {
      return res.status(400).json({ error: 'All cart items must belong to the same sale' });
    }
    const saleId = saleIds[0]!;
    const organizer = items[0].sale?.organizer;

    try {
      await assertCheckoutAllowed({
        buyerUserId: req.user.id,
        saleId,
        itemId: items[0].id,
        prisma,
        context: 'createSquareCartPayment',
      });
    } catch (guardError) {
      if (guardError instanceof CheckoutGuardError) {
        return res.status(403).json({ error: guardError.message });
      }
      throw guardError;
    }

    const cartEligibility = await assertSaleCanAcceptSquarePayment({
      prisma,
      sale: { id: saleId, status: items[0].sale!.status, deletedAt: items[0].sale!.deletedAt, paymentsHeldAt: items[0].sale!.paymentsHeldAt },
      organizerSquareMerchantId: organizer?.squareMerchantId,
      organizerSquareOnboarded: organizer?.squareOnboarded,
    });
    if (cartEligibility.blocked) {
      return res.status(cartEligibility.status).json(cartEligibility.body);
    }

    // AUCTION EXCLUSION GUARD -- new here, a real pre-existing gap in Stripe's
    // createCartCheckoutSession (confirmed by direct read: that function never checks
    // listingType/auctionStartPrice at all). Not carried forward into this new Square path.
    const auctionItems = items.filter((i) => i.listingType === 'AUCTION' || i.auctionStartPrice != null);
    if (auctionItems.length > 0) {
      return res.status(400).json({
        error: `Auction lots can't be added to a cart checkout -- place a bid instead: ${auctionItems.map((i) => i.title).join(', ')}`,
        code: 'AUCTION_ITEM_IN_CART',
      });
    }

    const unavailable = items.filter((i) => i.status !== 'AVAILABLE');
    if (unavailable.length > 0) {
      return res.status(409).json({ error: `Some items are no longer available: ${unavailable.map((i) => i.title).join(', ')}` });
    }

    const noPriceItems = items.filter((i) => i.price == null || i.price <= 0);
    if (noPriceItems.length > 0) {
      return res.status(400).json({ error: `Some items have no price set: ${noPriceItems.map((i) => i.title).join(', ')}` });
    }

    const tier = (organizer?.subscriptionTier ?? null) as SubscriptionTier;
    const feeRate = getInclusivePlatformFeeRate(tier, 'ONLINE');
    const totalCents = items.reduce((sum, i) => sum + Math.round((i.price as number) * 100), 0);
    const platformFeeAmount = calculateInclusiveCommissionCents(totalCents, tier, 'ONLINE');

    let organizerAccessToken: string;
    try {
      organizerAccessToken = await resolveOrganizerSquareAccessToken({
        id: items[0].sale!.organizerId,
        squareMerchantId: organizer?.squareMerchantId ?? null,
        squareOnboarded: organizer?.squareOnboarded ?? false,
      });
    } catch (err) {
      if (err instanceof SquareOnboardingIncompleteError) {
        return res.status(409).json({
          message: "This seller isn't set up to accept online payments yet. Please contact the organizer to arrange your purchase.",
          code: 'SELLER_PAYMENTS_UNAVAILABLE',
        });
      }
      throw err;
    }

    const idempotencyKey = buildSquareIdempotencyKey([
      'sqcart',
      saleId,
      req.user.id,
      itemIds.slice().sort().join(','),
    ]);

    // Restricted-item card gate (2026-11-06): online cart has no cash leg, so any blocked item refuses the whole card
    // charge with the per-item split (the shopper pays those items in cash with the seller).
    {
      const gate = await gateCardCharge({
        processor: 'SQUARE',
        organizerId: items[0].sale!.organizerId,
        lines: items.map((i) => ({ itemId: i.id, amountCents: Math.round((i.price as number) * 100) })),
        cardChargeCents: totalCents,
        context: { path: 'square.online.cart', buyerUserId: req.user.id, sessionRef: saleId },
      });
      if (!gate.ok) return res.status(gate.status).json(gate.body);
    }

    // Cash-fee-debt recoupment (2026-09-12): pad this cart's single charge's appFeeMoney with
    // whatever room exists to collect outstanding Organizer.cashFeeBalance -- see cashFeeService.ts.
    const { appFeeCents, debtAppliedCents } = await applyCashDebtToAppFee({
      organizerId: items[0].sale!.organizerId,
      baseAppFeeCents: platformFeeAmount,
      saleAmountCents: totalCents,
    });

    // applyCashDebtToAppFee CLAIMED debtAppliedCents above (2026-09-30): give it back if the charge never happens.
    let chargeResult: Awaited<ReturnType<typeof createSquareCharge>>;
    try {
      chargeResult = await createSquareCharge({
        organizerAccessToken,
        idempotencyKey,
        sourceId,
        amountCents: totalCents,
        appFeeCents,
        locationId: organizer?.squareLocationId,
        referenceId: saleId,
        note: `Cart checkout -- ${items.length} item(s)`,
        verificationToken: typeof verificationToken === 'string' ? verificationToken : undefined,
      });
    } catch (chargeErr) {
      await releaseCashDebtClaim({ organizerId: items[0].sale!.organizerId, debtAppliedCents });
      throw chargeErr;
    }

    if (!chargeResult.ok) {
      await releaseCashDebtClaim({ organizerId: items[0].sale!.organizerId, debtAppliedCents });
      return res.status(402).json({ error: chargeResult.message, code: 'SQUARE_PAYMENT_DECLINED' });
    }

    // All N Purchase rows share this one squarePaymentId -- genuinely new shape vs. the
    // Stripe cart path's hosted-Checkout-Session clone (per dispatch scope: do not port
    // that shape). Purchase.squarePaymentId is unique only in combination with itemId
    // (Wave 0 migration), same multi-item-cart reasoning as stripePaymentIntentId.
    // Creator program (2026-09-29): validated attribution for the whole cart (all items share one sale).
    const cartAffiliateLinkId = await resolveAffiliateAttribution({
      affiliateLinkId,
      saleId,
      buyerUserId: req.user.id,
      buyerEmail: req.user.email ?? null,
    });

    const createdPurchaseIds: string[] = [];
    const unavailableRows: Array<{ id: string; amount: number; itemTitle: string; itemId: string }> = [];
    let refundPending = false; // a refund for one of those rows has not gone through yet
    let anyNewPurchaseCreated = false;
    let remainingDebtCentsToAllocate = debtAppliedCents;
    let allocatedSentBaseCents = 0;
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const item = items[itemIndex];
      const itemPriceCents = Math.round((item.price as number) * 100);
      const itemFeeCents = Math.round(itemPriceCents * feeRate);
      // Allocate the cart's single debt-recoupment amount across per-item Purchase rows
      // proportionally to price share, so a later refund of ONE item can reverse exactly its
      // own share (see squareRefundService.ts) -- the last item absorbs any rounding remainder
      // so the per-item shares always sum to exactly debtAppliedCents.
      const isLastItem = itemIndex === items.length - 1;
      const itemDebtCents = isLastItem
        ? remainingDebtCentsToAllocate
        : Math.min(remainingDebtCentsToAllocate, Math.round(debtAppliedCents * (itemPriceCents / totalCents)));
      remainingDebtCentsToAllocate -= itemDebtCents;
      // 2026-10-12: this item's share of the app fee actually SENT to Square (net base, allocated by price share, last item
      // takes the rounding remainder) plus its debt padding, so the rows sum to exactly the cart's appFeeCents.
      const cartSentBaseCents = appFeeCents - debtAppliedCents;
      const itemSentBaseCents = isLastItem
        ? cartSentBaseCents - allocatedSentBaseCents
        : Math.round(cartSentBaseCents * (itemPriceCents / totalCents));
      allocatedSentBaseCents += itemSentBaseCents;

      let createdNow = false;
      let purchase = await prisma.purchase.findFirst({
        where: { squarePaymentId: chargeResult.paymentId, itemId: item.id },
      });
      if (!purchase) {
        // 2026-11-05 (schema review #2): a concurrent identical cart request that wins the (squarePaymentId, itemId) unique index
        // first leaves this request its row to reuse (no second affiliate conversion, debt claim released below).
        const recorded = await createOrFindExisting(() => prisma.purchase.create({
          data: {
            userId: req.user!.id,
            itemId: item.id,
            saleId,
            amount: item.price as number,
            platformFeeAmount: (itemFeeCents + itemDebtCents) / 100,
            cashDebtCollectedAmount: itemDebtCents > 0 ? itemDebtCents / 100 : undefined,
            squareAppFeeSentCents: itemSentBaseCents + itemDebtCents,
            ...snapshotForCommissionOnly(itemFeeCents / 100, feeRate),
            processor: 'SQUARE',
            squarePaymentId: chargeResult.paymentId,
            status: 'PAID',
            source: 'ONLINE',
            deliveryMethod: 'LOCAL_PICKUP',
            buyerCardFingerprint: chargeResult.cardFingerprint ?? undefined,
            affiliateLinkId: cartAffiliateLinkId ?? undefined,
          },
        }), () => prisma.purchase.findFirst({ where: { squarePaymentId: chargeResult.paymentId, itemId: item.id } }));
        purchase = recorded.row;
        createdNow = recorded.created;
        if (recorded.created) {
          anyNewPurchaseCreated = true;
          if (cartAffiliateLinkId) {
            await recordAffiliateConversion(purchase.id);
          }
        }
      }
      createdPurchaseIds.push(purchase.id);
      // Only the request that created the row takes its unit (same rule as the single-item checkout above). A retry of a
      // cart that is already recorded reports a row that was refunded and changes nothing.
      if (!createdNow) {
        if (purchase.refundInitiatedBy === STOCK_UNAVAILABLE_REFUND) {
          if (purchase.status !== 'REFUNDED') refundPending = true;
          unavailableRows.push({ id: purchase.id, amount: purchase.amount, itemTitle: item.title, itemId: item.id });
        }
        continue;
      }

      let itemUnavailable = false;
      try {
        const { fullySoldOut } = await sellItemUnits(item.id, 1);
        // 2026-09-23: same missing fan-out as the single-item Square path above.
        if (fullySoldOut) fanOutItemSoldWithdrawals(item.id, 'square_cart_payment');
        // 2026-10-13: partial sale -> every market follows the one in-stock number (fire-and-forget).
        else syncItemStock(item.id, 'square cart sale').catch((err) => console.warn(`[squareCartPayment] stock sync failed for item ${item.id}:`, err?.message));
      } catch (stockErr: any) {
        if (stockErr instanceof InsufficientStockError) {
          itemUnavailable = true;
          unavailableRows.push({ id: purchase.id, amount: purchase.amount, itemTitle: item.title, itemId: item.id });
          console.error(`[squareCartPayment] Stock race on item ${item.id}: Square payment ${chargeResult.paymentId} captured but item already sold out -- refunding that item.`);
          try {
            Sentry.captureMessage(
              `[squareCartPayment] Square stock-race refund: paymentId=${chargeResult.paymentId} itemId=${item.id} purchaseId=${purchase.id}`,
              'error'
            );
          } catch {
            // Sentry may not be initialized
          }
        } else {
          throw stockErr;
        }
      }

      if (!itemUnavailable) {
        setImmediate(() => {
          generateReceipt(purchase!.id).catch((err) => console.error('[squareCartPayment] Failed to generate receipt:', err));
        });
      }
    }

    // The debt was claimed before the charge (2026-09-30). A call that created new rows keeps its claim; an
    // idempotent retry where every item already had a Purchase row must give back the claim it just made (the
    // original request's claim already paid for that charge).
    if (anyNewPurchaseCreated) {
      await settleCashDebtCollection({ organizerId: items[0].sale!.organizerId, debtAppliedCents });
    } else {
      await releaseCashDebtClaim({ organizerId: items[0].sale!.organizerId, debtAppliedCents });
    }

    // Items that were gone by the time they were paid for are refunded now, each for its own price; the rest of the cart
    // stands. After the loop on purpose: every row of the payment exists before any of them is refunded.
    const organizerUserId = organizer?.userId;
    const allUnavailable = unavailableRows.length === items.length;
    if (anyNewPurchaseCreated && unavailableRows.length > 0) {
      const { refundUnfulfilledPurchases } = await import('../services/unfulfilledPurchaseRefundService');
      const refund = await refundUnfulfilledPurchases({
        rows: unavailableRows.map(({ id, amount, itemTitle }) => ({ id, amount, itemTitle })),
        saleId,
        organizerUserId,
        shopper: { userId: req.user.id, email: req.user.email ?? null, name: req.user.name ?? null },
        partiallyFulfilled: !allUnavailable,
      });
      refundPending = refund.pendingCents > 0;
    }

    // Fingerprint hygiene (2026-09-30): a card sale with no fingerprint bypasses dedup / self-dealing checks; structured warn so it is greppable.
    if (!chargeResult.cardFingerprint) {
      console.warn(JSON.stringify({ level: 'warn', event: 'card_sale_null_fingerprint', source: 'square_cart_payment', processor: 'SQUARE', squarePaymentId: chargeResult.paymentId, purchaseIds: createdPurchaseIds }));
    }
    if (chargeResult.cardFingerprint) {
      try {
        const dup = await checkPaymentDuplicate(chargeResult.cardFingerprint, req.user.id);
        if (dup.isDuplicate) {
          logPaymentDuplicateWarning(req.user.id, chargeResult.cardFingerprint, dup.otherUserIds);
        }
        await storePaymentFingerprint(req.user.id, chargeResult.cardFingerprint);
      } catch (err) {
        console.warn('[squareCartPayment] dedup/fingerprint-store failed (non-fatal):', err);
      }
    }

    // Sale Passport wiring (2026-09-29): one award per Square payment (the cart pays once for N rows;
    // the service canonicalises to the earliest PAID row), after all rows and stock decrements are
    // committed, off the response path, idempotent, never throws.
    const refundedCents = unavailableRows.reduce((sum, r) => sum + Math.round(r.amount * 100), 0);
    const refundedMoney = `$${(refundedCents / 100).toFixed(2)}`;
    const refundText = refundPending ? 'is being refunded' : 'was refunded';
    if (allUnavailable) {
      return res.status(409).json({
        charged: true,
        refunded: !refundPending,
        code: 'SOLD_OUT_AFTER_PAYMENT',
        squarePaymentId: chargeResult.paymentId,
        error: `Someone else bought ${items.length === 1 ? 'this item' : 'these items'} while your payment was going through. Your card payment of ${refundedMoney} ${refundText} in full. It can take a few days to show up.`,
      });
    }
    const soldCount = items.length - unavailableRows.length;
    const soldCents = totalCents - refundedCents;
    const soldPurchaseId = createdPurchaseIds.find((id) => !unavailableRows.some((r) => r.id === id));

    if (soldPurchaseId) fireSquarePurchaseEngagement(soldPurchaseId);

    if (organizerUserId && anyNewPurchaseCreated) {
      createNotification({
        userId: organizerUserId,
        type: 'payment_received',
        title: 'Payment received',
        body: `Payment of $${(soldCents / 100).toFixed(2)} received for ${soldCount} item(s)`,
        link: `/organizer/sales/${saleId}`,
        channel: 'OPERATIONAL',
        sendEmail: true,
      }).catch((err) => console.error('[squareCartPayment] Failed to notify organizer:', err));
    }
    if (anyNewPurchaseCreated) createNotification({
      userId: req.user.id,
      type: 'purchase',
      title: 'Purchase confirmed',
      body: `Your purchase of ${soldCount} item(s) is confirmed!`,
      // Stripe dead-link fix (2026-09-09, findasale-dev BUG MODE): /shopper/purchases is not a
      // real route (404s). This is a multi-item cart checkout (createdPurchaseIds can hold
      // several Purchase rows across different items) -- link straight to the single purchase
      // detail page only when there is exactly one, otherwise fall back to the real shopper
      // purchase-history list page rather than picking one purchase id arbitrarily.
      link: createdPurchaseIds.length === 1 ? `/purchases/${createdPurchaseIds[0]}` : '/shopper/dashboard',
      channel: 'OPERATIONAL',
    }).catch((err) => console.error('[squareCartPayment] Failed to notify buyer:', err));

    return res.status(200).json({
      purchaseIds: createdPurchaseIds,
      squarePaymentId: chargeResult.paymentId,
      status: unavailableRows.length === 0 ? 'PAID' : refundPending ? 'PARTIAL_REFUND_PENDING' : 'PARTIALLY_REFUNDED',
      ...(unavailableRows.length > 0
        ? {
            unavailableItems: unavailableRows.map((r) => ({ id: r.itemId, title: r.itemTitle })),
            message: `Someone else bought ${unavailableRows.map((r) => `"${r.itemTitle}"`).join(', ')} while your payment was going through. ${refundedMoney} ${refundText} to your card. The rest of your order is confirmed.`,
          }
        : {}),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[squareCartPayment] Error creating Square cart payment:', msg);
    const unanswered = unansweredChargeMessage?.(error);
    if (unanswered) return res.status(502).json({ error: unanswered, code: 'PAYMENT_UNCONFIRMED' });
    return res.status(500).json({ error: 'Failed to process cart payment' });
  }
};

// ─── QA Test-Transaction Harness (2026-09-09) ──────────────────────────────────────────────
// isQABypassRequest reuses the SAME secret + header index.ts's isQABypassRequest (~line 407)
// and routes/auth.ts's isQABypass (~line 65) already gate QA-only behavior with. Neither of
// those is exported (both are file-local consts), so this file re-declares the identical
// 4-line check locally -- the same convention routes/auth.ts itself uses instead of importing
// from index.ts. This is layered ON TOP OF, not instead of, the organizer-auth + sale-ownership
// check inside createSquareTestTransaction below, which mirrors the actual authorization shape
// both cited precedents use (reservationController.ts's isTestTransaction branch,
// stripeController.ts's testTransaction) -- organizer role + verified ownership of the sale.
const isQABypassRequest = (req: AuthRequest): boolean => {
  const secret = process.env.QA_RATE_LIMIT_BYPASS_SECRET;
  if (!secret) return false;
  return req.headers['x-qa-bypass'] === secret;
};

/**
 * POST /api/square-payment/test-transaction
 *
 * Square QA test-settlement path. Mirrors stripeController.ts's testTransaction (POST
 * /api/stripe/test-transaction, ~line 4436) so QA can verify Square POS fee math end-to-end
 * without a real charge. Before this, squarePaymentController.ts had ZERO isTestTransaction
 * references (confirmed by grep) -- there was no sanctioned way to create a tagged Square
 * test Purchase row, so live Square QA either couldn't verify the fee math at all, or risked
 * writing an untagged real-looking row into revenue reporting -- the same "leftover test
 * account left live in production" failure pattern that has previously gotten FindA.Sale's
 * Stripe account closed by Stripe's fraud system.
 *
 * WHY THIS NEVER CALLS THE REAL SQUARE API (deliberate divergence from the Stripe precedent's
 * shape -- confirmed via code read, not assumed):
 * stripeController.ts's testTransaction calls getTestStripe() (utils/stripe.ts), a SEPARATE
 * Stripe secret key (STRIPE_TEST_SECRET_KEY) structurally isolated from any organizer's own
 * Connect account, so a "test" PaymentIntent can never touch real money or a real merchant.
 * Square has no equivalent isolated platform-level test credential in this codebase: every
 * real Square charge (createSquarePayment above, squarePosPaymentAdapter.ts) authenticates as
 * the ORGANIZER'S OWN connected access token via resolveOrganizerSquareAccessToken, and which
 * Square environment that token is valid in (sandbox vs production) is a single global env var
 * (SQUARE_ENVIRONMENT -- see utils/square.ts / squareConnectService.ts), not a separate
 * platform-level "test mode" key the way Stripe has. Calling the real Square API here would
 * mean charging a real card against a real organizer's real connected Square account whenever
 * SQUARE_ENVIRONMENT=production -- exactly the class of incident this endpoint exists to
 * prevent. Instead, this mirrors reservationController.ts's isTestTransaction branch
 * (batchUpdateHolds, ~line 1172): skip the real charge entirely, write a Purchase row tagged
 * isTestTransaction:true using the SAME fee-computation helper (buildPurchaseFeeContext,
 * defined above in this file and used by the real createSquarePayment path) so the fee math
 * is genuinely verified end-to-end without ever touching a real hold or a real charge.
 */
export const createSquareTestTransaction = async (req: AuthRequest, res: Response) => {
  try {
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!req.user || !hasOrganizerRole) {
      return res.status(403).json({ message: 'Organizer access required' });
    }

    // Additional QA gate (dispatch-directed, layered ON TOP of the organizer-auth check
    // above -- not a replacement for it): reuses the same X-QA-Bypass /
    // QA_RATE_LIMIT_BYPASS_SECRET mechanism index.ts/routes/auth.ts already use to gate
    // QA-only behavior elsewhere in this codebase.
    if (!isQABypassRequest(req)) {
      return res.status(403).json({ message: 'QA bypass header required for test transactions' });
    }

    const { saleId, amount } = req.body as { saleId?: string; amount?: number };

    if (!saleId || typeof saleId !== 'string') {
      return res.status(400).json({ message: 'saleId is required' });
    }
    if (!amount || typeof amount !== 'number' || amount <= 0) {
      return res.status(400).json({ message: 'amount must be a positive number' });
    }

    // Verify sale ownership -- same check as stripeController.ts's testTransaction
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      include: { organizer: true },
    });
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
    if (sale.organizer.userId !== req.user.id) {
      return res.status(403).json({ message: 'You do not own this sale' });
    }

    const amountCents = Math.round(amount * 100);
    const feeRate = getInclusivePlatformFeeRate(sale.organizer.subscriptionTier as SubscriptionTier, 'IN_PERSON');

    // Reuse the EXACT SAME fee-computation helper createSquarePayment (above, this file)
    // calls -- not hand-rolled. isAuctionItem is always false here: POS/test-harness
    // transactions are never auction settlements, same posture as stripeController.ts's
    // testTransaction (source: 'POS', commission-only, no buyer premium).
    const { platformFeeAmount } = buildPurchaseFeeContext({
      isAuctionItem: false,
      priceCents: amountCents,
      feePercent: feeRate,
      saleCoversFee: false,
    });
    const netAmount = (amountCents - platformFeeAmount) / 100;

    // No real Square API call -- see this function's header comment for why. Synthetic id
    // mirrors reservationController.ts's `cash_test_${randomUUID()}` convention.
    const squareTestPaymentId = `sq_test_${crypto.randomUUID()}`;

    const purchase = await prisma.purchase.create({
      data: {
        saleId,
        amount,
        platformFeeAmount: platformFeeAmount / 100,
        // FEE SNAPSHOT (2026-08-17 convention, see schema.prisma's Purchase model):
        // commission-only, same shape stripeController.ts's testTransaction writes. Test
        // rows are excluded from earnings (Purchase.isTestTransaction) but kept consistent
        // with the same reporting-visible columns as a real row.
        ...snapshotForCommissionOnly(platformFeeAmount / 100, feeRate),
        processor: 'SQUARE',
        squarePaymentId: squareTestPaymentId,
        status: 'PAID',
        source: 'POS',
        isTestTransaction: true,
      },
    });

    return res.json({
      success: true,
      transactionId: purchase.id,
      squarePaymentId: squareTestPaymentId,
      amount,
      platformFeeAmount: platformFeeAmount / 100,
      netAmount,
      message: 'Square test transaction successful. No real Square API call was made -- see createSquareTestTransaction header comment for why.',
    });
  } catch (error: any) {
    console.error('[square-test-transaction] error:', error);
    return res.status(500).json({ message: 'Test transaction failed', details: error.message });
  }
};

// #132 (2026-09-18): À La Carte Single-Sale Fee — Square replacement for the dead
// Stripe checkout (createAlaCarteCheckout in stripeController.ts, now unreachable --
// FindA.Sale's Stripe platform account is permanently closed). This is a PLATFORM-LEVEL
// flat-fee charge (goes to FindA.Sale's own Square account), the same shape as
// boostService.ts's SQUARE rail for boost purchases -- NOT an organizer-received
// payment, so this deliberately does NOT use assertSaleCanAcceptSquarePayment (that
// gate requires the sale already be PUBLISHED, which is backwards here: paying this
// fee is what publishes the sale).
export const createAlaCarteSquarePayment = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id } = req.params;
    const { sourceId } = req.body;

    if (!sourceId || typeof sourceId !== 'string' || !sourceId.trim()) {
      return res.status(400).json({ message: 'A tokenized payment source is required.' });
    }

    // Verify organizer role
    const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    if (!hasOrganizerRole) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }

    // Load organizer
    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user.id },
    });

    if (!organizer) {
      return res.status(404).json({ message: 'Organizer profile not found' });
    }

    // SIMPLE tier only (same restriction as the old Stripe flow)
    if (organizer.subscriptionTier !== 'SIMPLE') {
      return res.status(403).json({
        message: `À la carte pricing is only available for SIMPLE tier organizers. You are on ${organizer.subscriptionTier} tier.`,
      });
    }

    // Load and verify sale belongs to organizer
    const sale = await prisma.sale.findUnique({
      where: { id },
      select: { id: true, organizerId: true, title: true },
    });

    if (!sale) {
      return res.status(404).json({ message: 'Sale not found' });
    }

    if (sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Access denied. This sale does not belong to you.' });
    }

    // sourceId is single-use/fresh per tokenize() call -- naturally unique per real
    // purchase attempt, same idempotency-key reasoning as boostService.ts's SQUARE rail.
    const idempotencyKey = buildSquareIdempotencyKey(['ala-carte', sale.id, sourceId]);

    const client = getSquarePlatformClient();
    let paymentId: string;
    try {
      const response = await client.payments.create({
        idempotencyKey,
        sourceId,
        amountMoney: toSquareMoney(999), // $9.99
        locationId: getPlatformSquareLocationId(),
        autocomplete: true,
        referenceId: `ala-carte-${sale.id}`.slice(0, 40),
        note: `FindA.Sale A La Carte Sale Fee: ${sale.title}`,
      } as any);
      const payment = (response as any)?.payment;
      if (!payment?.id || payment.status !== 'COMPLETED') {
        return res.status(402).json({
          message: 'Your card was declined. Please check your card details or try a different card.',
        });
      }
      paymentId = payment.id;
    } catch (err: unknown) {
      if (err instanceof SquareError) {
        const first = (err as any).errors?.[0];
        console.warn(
          `[squarePaymentController] Square CreatePayment decline/error (ala-carte): ${first?.code || 'SQUARE_ERROR'} -- ${first?.detail || err.message}`
        );
        return res.status(402).json({
          message: describeSquareError(first).message, // 2026-10-11: specific, safe reason (squareErrorReasons.ts)
        });
      }
      console.error('[squarePaymentController] Square CreatePayment failed (ala-carte):', err);
      return res.status(500).json({ message: 'Failed to process payment. Please try again.' });
    }

    // Square already took the money at this point -- from here on, never leave a
    // charged-but-unrecorded state (mirrors boostService.ts's auto-refund-on-DB-failure).
    try {
      await prisma.sale.update({
        where: { id: sale.id },
        data: { alaCarteFeePaid: true, purchaseModel: 'ALA_CARTE', alaCarte: true },
      });

      await prisma.purchase.create({
        data: {
          amount: 9.99,
          platformFeeAmount: 9.99,
          status: 'PAID',
          saleId: sale.id,
          processor: 'SQUARE',
          squarePaymentId: paymentId,
          source: 'ALA_CARTE',
          isTestTransaction: false,
        },
      });
    } catch (dbErr) {
      console.error(
        `[squarePaymentController] Sale/Purchase update FAILED after a successful Square ala-carte charge (paymentId=${paymentId}, saleId=${sale.id}) -- attempting an automatic refund:`,
        dbErr
      );
      try {
        await client.refunds.refundPayment({
          idempotencyKey: buildSquareIdempotencyKey(['ala-carte-autorefund', paymentId]),
          paymentId,
          amountMoney: toSquareMoney(999),
        });
        console.error(`[squarePaymentController] Auto-refunded orphaned Square ala-carte payment ${paymentId} for saleId=${sale.id}.`);
      } catch (refundErr) {
        console.error(
          `[squarePaymentController] AUTO-REFUND FAILED for orphaned Square ala-carte payment ${paymentId} (saleId=${sale.id}) -- needs manual review/refund:`,
          refundErr
        );
      }
      return res.status(500).json({
        message: 'Your card was charged but the sale could not be published. It has been automatically refunded -- please try again.',
      });
    }

    return res.json({ success: true });
  } catch (error: unknown) {
    console.error('[squarePaymentController] À la carte Square payment error:', error);
    res.status(500).json({ message: 'Failed to process payment. Please try again.' });
  }
};
