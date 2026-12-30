import { prisma } from '../lib/prisma';
import { gateCardCharge } from './restrictedItem/cardPaymentGate'; // 2026-11-06 restricted-item card gate
import { createNotification } from './notificationService';
import { sellItemUnits, InsufficientStockError } from './itemStockService';
import { fanOutItemSoldWithdrawals } from './soldFanOutService'; // 2026-09-23: withdraw-on-sellout fan-out
import { syncMarketplaceStock } from './marketplaceStockSyncService'; // ADR-087 Phase 4: revise-on-partial eBay quantity sync
import { createSquareCheckoutLink } from './squareCheckoutLinkService'; // Square migration Wave S2 #2 (2026-09-09): auction-winner-pays-later replacement for the Stripe Checkout Session below
import { buildSquareIdempotencyKey } from './squarePaymentService';
import { calculateApplicationFee, formatBuyerPremiumRate, getInclusivePlatformFeeRate, applyInclusiveFloor, squareAppFeeNetOfProcessingCents, SubscriptionTier } from '../utils/feeCalculator'; // inclusive-fee migration (2026-09-24, Patrick ruling): the winner completes payment remotely (Square hosted checkout link) -- ONLINE channel, mirrors jobs/auctionJob.ts's cron path exactly
import { awardXp, applyHuntPassMultiplier, XP_AWARDS, checkMonthlyXpCap } from './xpService'; // XP parity with jobs/auctionJob.ts — see awardAuctionWinXp below
import { evaluateAuctionReserve } from '../utils/auctionRules'; // Shared reserve rule — identical to jobs/auctionJob.ts
import { lotChannelRefusal } from './bulkLot/bulkLotInvariants'; // ADR-136 Addendum B (#659): a bulk lot is never an auction
import { isBulkLotsEnabled } from './bulkLot/bulkLotConfig';

/** What actually happened, so POST /api/items/:itemId/close-auction can tell the organizer. */
export type CloseAuctionOutcome =
  | 'SOLD'              // winner awarded, checkout session created (or attempted)
  | 'NO_BIDS'           // closed with no bidders
  | 'RESERVE_NOT_MET'   // bids existed but none reached the organizer's reserve — no sale
  | 'ALREADY_CLOSED'    // lost the atomic claim, or was already closed
  | 'NOT_FOUND'
  | 'NOT_AN_AUCTION'
  | 'ERROR';

export interface CloseAuctionResult {
  outcome: CloseAuctionOutcome;
  /** Highest bid seen, or null when there were none. */
  highestBidAmount?: number | null;
  /** The reserve in force, when one applied. */
  reservePrice?: number | null;
}

/**
 * Close an auction and handle winner checkout flow.
 *
 * Logic:
 * 1. Find highest bid for the item
 * 2. If no bids: mark closed, notify organizer
 * 3. RESERVE PRICE GATE — if the high bid is below the organizer's reserve, the lot is NOT
 *    awarded (see below)
 * 4. If a qualifying winner exists:
 *    - Decrement the shared stock pool (flips the item to SOLD when exhausted)
 *    - Create a Stripe checkout session (amount = bid + the sale's buyer premium)
 *    - Notify winner and organizer
 *
 * ── RESERVE PRICE (P1 money bug, fixed 2026-08-17) ───────────────────────────────────────
 * This function is reachable from the organizer's manual "Close Auction" button
 * (POST /api/items/:itemId/close-auction -> itemController.closeAuctionEndpoint). It had NO
 * reserve check, while `jobs/auctionJob.ts` — the cron that closes the very same lots when
 * their end time passes — has always had one. An organizer who set a $500 reserve and clicked
 * their own Close Auction button while the high bid stood at $120 sold the lot at $120 and the
 * bidder's card was charged. The reserve price is the single promise a reserve auction makes to
 * the seller and this path broke it.
 *
 * The rule now lives in `utils/auctionRules.evaluateAuctionReserve`, imported by BOTH paths, so
 * they cannot drift again. When the reserve is not met this function does exactly what the cron
 * does — and nothing more, which is deliberate: mark the auction closed, create no Purchase, no
 * Stripe object and no charge, award no XP, touch no stock, and send no winner notification.
 * (The cron's reserve-unmet branch carries a `TODO Phase 2: organizer dashboard UI to
 * approve/relist`; that gap is shared, not newly introduced here.) The one addition is the
 * returned `CloseAuctionResult` — the cron has no caller to report to, this path does, and an
 * organizer who clicks a button is owed an answer rather than a silent "closed successfully"
 * that hides the fact their reserve saved them.
 *
 * ── OTHER DIFFERENCES FROM THE CRON (intentional, documented, NOT consolidated) ───────────
 * These two paths still differ, on purpose — the manual button is an organizer ending bidding
 * early, the cron is time expiry:
 *   · Payment vehicle: this path creates a Stripe **Checkout Session** and sends the winner its
 *     URL; the cron creates a **PaymentIntent** + PENDING Purchase paid from /shopper/purchases.
 *   · Purchase row: written here by the `checkout.session.completed` AUCTION_WINNER webhook
 *     branch (stripeController), written inline by the cron.
 *   · Stock: this path calls `sellItemUnits` (pool decrement, eBay revise-qty sync, SOLD on
 *     exhaustion); the cron leaves the item at AUCTION_ENDED and updates `currentBid`.
 *   · XP: PARITY, as of 2026-08-17. Both paths award AUCTION_WIN XP with the same amount, the
 *     same Hunt Pass multiplier and the same monthly 'AUCTION' cap — the cron did and this path
 *     did not, so the identical outcome (same winner, same lot) paid a different reward purely
 *     because of which mechanism closed the auction. See `awardAuctionWinXp` below.
 *   · End time: the cron only ever closes lots past `auctionEndTime`; this path closes on
 *     demand, which is the whole point of the button.
 *   · Tie-breaking is `ORDER BY amount DESC` in both, with no secondary key — equal top bids
 *     resolve arbitrarily. Same in both paths; pre-existing.
 */
export async function closeAuction(itemId: string): Promise<CloseAuctionResult> {
  try {
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: {
        // stripeConnectId + subscriptionTier added 2026-08-17: this session was created with
        // NO Connect routing and NO application fee — see the block below.
        // squareMerchantId/squareOnboarded added Square migration Wave S2 #2 (2026-09-09):
        // Square-onboarded organizers route here automatically (Stripe's platform account is
        // permanently closed) -- see organizerHasSquare below.
        sale: { include: { organizer: { select: { id: true, userId: true, stripeCustomerId: true, stripeConnectId: true, subscriptionTier: true, squareMerchantId: true, squareOnboarded: true } } } },
        bids: { orderBy: { amount: 'desc' }, take: 1, include: { user: { select: { id: true, email: true, name: true } } } }
      }
    });

    if (!item) {
      console.warn(`[auction] Item ${itemId} not found`);
      return { outcome: 'NOT_FOUND' };
    }

    if (item.auctionClosed) {
      console.warn(`[auction] Item ${itemId} already closed`);
      return { outcome: 'ALREADY_CLOSED' };
    }

    // Verify it's an auction
    if (item.listingType !== 'AUCTION') {
      console.warn(`[auction] Item ${itemId} is not an AUCTION, skipping close`);
      return { outcome: 'NOT_AN_AUCTION' };
    }

    // ADR-136 Addendum B (#659): a bulk lot sells by the card quantity and can never be closed as an auction. Checked before
    // the claim below so nothing is written; a lookup failure with the flag on also leaves the item alone (fail closed).
    const lotAuctionRefusal = await lotChannelRefusal(prisma as any, itemId, 'AUCTION', isBulkLotsEnabled());
    if (lotAuctionRefusal) {
      console.warn(`[auction] Item ${itemId} is a bulk lot (${lotAuctionRefusal.code}), not closing as an auction`);
      return { outcome: 'NOT_AN_AUCTION' };
    }

    // P2 idempotency fix (fix-and-reverify batch): the `if (item.auctionClosed)` check
    // above is a plain check-then-act read -- two concurrent closeAuction() calls for the
    // same item (e.g. an organizer double-tapping "Close Auction" on the manual endpoint,
    // POST /:itemId/close-auction in itemController.ts) could both pass it and each create
    // a Stripe Checkout Session + winner notification for the same auction. Closed with an
    // atomic conditional updateMany claim (auctionClosed: false -> true), same idiom as
    // auctionJob.ts's cron-side `tx.item.updateMany({ where: { status: 'AVAILABLE' }, data:
    // { status: 'AUCTION_ENDED' } })` guard. Only the caller that wins this claim proceeds;
    // the two later unconditional `auctionClosed: true` writes further down (no-bids branch
    // and winner branch) are removed since this claim already performs that write.
    const claim = await prisma.item.updateMany({
      where: { id: itemId, auctionClosed: false },
      data: { auctionClosed: true },
    });
    if (claim.count === 0) {
      console.warn(`[auction] Item ${itemId} already closed (lost race to a concurrent close)`);
      return { outcome: 'ALREADY_CLOSED' };
    }

    const highestBid = item.bids[0];
    const organizerId = item.sale!.organizer.userId;

    if (!highestBid) {
      // No bids — claim above already set auctionClosed: true; just notify organizer.
      await createNotification(
        organizerId,
        'AUCTION_CLOSED',
        `Auction closed with no bids`,
        `The auction for "${item.title}" ended with no bids.`,
        // item.saleId! — auction items always have saleId by domain invariant
        `/organizer/sales/${item.saleId!}`,
        'OPERATIONAL'
      );

      console.log(`[auction] Item ${itemId} closed with no bids`);
      return { outcome: 'NO_BIDS', highestBidAmount: null };
    }

    // ── RESERVE PRICE GATE ────────────────────────────────────────────────────────────────
    // Identical rule to jobs/auctionJob.ts — both call utils/auctionRules.evaluateAuctionReserve
    // (see this function's header for why). When the reserve is not met the lot is NOT awarded:
    // the atomic claim above has already set auctionClosed, and we additionally set the item to
    // AUCTION_ENDED so bidding is visibly over, which is the state the cron's own claim leaves a
    // reserve-unmet lot in. No Purchase, no Stripe object, no charge, no stock decrement, no
    // winner notification — exactly the cron's reserve-unmet branch.
    const reserve = evaluateAuctionReserve(item, highestBid.amount);
    if (!reserve.reserveMet) {
      await prisma.item.update({
        where: { id: itemId },
        data: { status: 'AUCTION_ENDED' },
      }).catch((err) =>
        console.error(`[auction] Failed to set AUCTION_ENDED on reserve-unmet item ${itemId}:`, err)
      );

      // The cron has no caller and so notifies nobody here. This path was invoked by an
      // organizer pressing a button, and the endpoint surfaces the outcome from the returned
      // result — an in-app notification would double up on that response, so the state change
      // is kept byte-for-byte identical to the cron's and the reporting is left to the caller.
      console.log(`[auction] Item ${itemId} closed WITHOUT a sale. ${reserve.reason}`);
      return {
        outcome: 'RESERVE_NOT_MET',
        highestBidAmount: highestBid.amount,
        reservePrice: reserve.reservePrice,
      };
    }

    // Winner found and the reserve is satisfied — create checkout and notify
    const winnerId = highestBid.user.id;
    const winnerEmail = highestBid.user.email;
    const winnerName = highestBid.user.name;
    const bidAmount = highestBid.amount;

    // TWO SEPARATE FEES (Patrick ruling, 2026-08-17 — see utils/feeCalculator.ts header).
    // The winner pays the hammer price plus the platform's 5% buyer premium; the ORGANIZER
    // separately pays their tier commission on the hammer price. application_fee_amount is the sum.
    // WHAT WAS BROKEN HERE (fixed 2026-08-17): this Checkout Session was created with NO
    // application_fee_amount and NO Connect routing at all — the whole charge landed in the
    // PLATFORM account, the organizer received nothing automatically, and FindA.Sale booked $0
    // in fees. Both are now set, matching jobs/auctionJob.ts and
    // controllers/stripeController.ts exactly.
    // Sale.coversFee: the organizer absorbs the premium, so the winner is charged the bid only
    // while the platform still collects premium + commission.
    // PREMIUM LOCKED TO THE PLATFORM RATE (2026-08-17, Patrick ruling — reverses the #363 pass
    // earlier the same day). The premium is FindA.Sale's revenue, not an organizer setting, so
    // calculateApplicationFee reads the platform constant itself and takes no rate parameter.
    const hammerPriceCents = Math.round(bidAmount * 100);
    const commissionRate = getInclusivePlatformFeeRate(
      item.sale!.organizer.subscriptionTier as SubscriptionTier,
      'ONLINE'
    );
    const rawAuctionFees = calculateApplicationFee(hammerPriceCents, commissionRate, true);
    // Inclusive-fee migration (2026-09-24): floors the organizer-commission component only,
    // never the buyer premium -- see applyInclusiveFloor's own header comment.
    const auctionFees = applyInclusiveFloor(rawAuctionFees, commissionRate);
    const organizerCoversPremium = item.sale!.coversFee === true;
    const buyerPremium = organizerCoversPremium ? 0 : auctionFees.buyerPremiumCents / 100;
    const amountInCents = hammerPriceCents + (organizerCoversPremium ? 0 : auctionFees.buyerPremiumCents);

    // Square migration Wave S2 #2 (2026-09-09): Square-onboarded organizers route here
    // automatically, not optionally -- Stripe's platform account is permanently closed (see
    // claude_docs/feature-notes/square-changeover-remaining-work-scoping-2026-09-09.md). Same
    // signal bountyController.ts's completeBountyPurchase (Wave S2 #1) and jobs/auctionJob.ts's
    // Wave S2 #2 cron branch already established: squareOnboarded === true && squareMerchantId
    // truthy. Existing Stripe-only organizers fall through to the untouched Stripe branch below.
    const organizerHasSquare =
      item.sale!.organizer.squareOnboarded === true && !!item.sale!.organizer.squareMerchantId;
    // Square migration Wave S2 #2: which processor actually produced checkoutUrl below, needed
    // by the Purchase row this function creates directly for the Square case (see the
    // "Purchase row" note in this function's own header -- the Stripe branch still defers
    // Purchase creation to the checkout.session.completed webhook, unchanged; Square has no
    // equivalent webhook wired yet, so the Square branch creates its own PENDING Purchase row
    // inline instead of silently having no record at all -- flagged in the dispatch handoff as
    // an intentional, documented design choice, not a silent workaround).
    let checkoutProcessor: 'STRIPE' | 'SQUARE' = 'STRIPE';
    // Persisted on the PENDING Purchase row below so squareWebhookController.ts's
    // payment.updated handler can find and flip it PAID once paid (Purchase.squarePaymentLinkId/
    // squareOrderId, added 2026-09-09).
    let checkoutSquarePaymentLinkId: string | null = null;
    let checkoutSquareOrderId: string | null = null;

    // Create Square payment link OR Stripe checkout session
    let checkoutUrl: string | null = null;
    // Restricted-item card gate (2026-11-06): a blocked lot gets no card link (same outcome as a non-Square organizer:
    // the winner is notified without a pay link and the organizer collects in cash).
    let auctionCardAllowed = true;
    if (organizerHasSquare) {
      const gate = await gateCardCharge({
        processor: 'SQUARE',
        organizerId: item.sale!.organizerId,
        lines: [{ itemId: item.id, amountCents: amountInCents }],
        cardChargeCents: amountInCents,
        context: { path: 'square.online.auctionClose', buyerUserId: winnerId, sessionRef: item.id },
      });
      if (!gate.ok) {
        auctionCardAllowed = false;
        console.warn(`[auction] item ${itemId}: card payment blocked by the restricted-item gate -- no checkout link.`);
      }
    }
    if (organizerHasSquare && auctionCardAllowed) {
      const linkResult = await createSquareCheckoutLink({
        organizerId: item.sale!.organizerId,
        idempotencyKey: buildSquareIdempotencyKey(['auction-close-square', item.id]),
        amountCents: amountInCents,
        description: `Auction Winner Payment - ${item.title}`.slice(0, 500),
        appFeeCents: auctionFees.applicationFeeCents,
        metadata: { itemId: item.id, winnerId, saleId: item.saleId! },
      });
      if (linkResult.ok) {
        checkoutUrl = linkResult.url;
        checkoutProcessor = 'SQUARE';
        checkoutSquarePaymentLinkId = linkResult.paymentLinkId;
        checkoutSquareOrderId = linkResult.orderId;
      } else {
        console.error(`[auction] Square payment link creation failed for item ${itemId}: ${linkResult.code} -- ${linkResult.message}`);
      }
    } else {
      // Stripe removal (2026-09-12): this organizer has no Square account connected, and
      // the platform's Stripe account is permanently closed -- there is no processor left
      // to create a checkout session against. The Stripe Checkout Session attempt that
      // used to live here is guaranteed to fail against a dead account, so it is removed
      // rather than left to hard-fail unpredictably. checkoutUrl stays null -- the existing
      // downstream fallback ("Contact the organizer to complete payment.") already handles
      // that gracefully, same as a failed Stripe attempt always did.
      console.warn(`[auction] Organizer for item ${itemId} is not Square-eligible (missing/incomplete Square onboarding) -- skipping checkout link creation.`);
    }

    // Square migration Wave S2 #2 (2026-09-09): unlike the Stripe branch above (which defers
    // Purchase creation to stripeController.ts's checkout.session.completed AUCTION_WINNER
    // webhook -- see this function's own header), Square has no equivalent webhook-driven
    // creation path, so this branch writes its own PENDING Purchase row inline. Now that
    // Purchase.squarePaymentLinkId/squareOrderId exist (schema change shipped 2026-09-09), that
    // row persists the real Square link/order identifiers so
    // squareWebhookController.ts's payment.updated handler (syncSquarePaymentStatus) can find
    // this exact row and flip it PAID once the winner actually pays.
    if (checkoutProcessor === 'SQUARE' && checkoutUrl) {
      try {
        await prisma.purchase.create({
          data: {
            userId: winnerId,
            itemId: item.id,
            saleId: item.saleId!,
            amount: amountInCents / 100,
            platformFeeAmount: auctionFees.applicationFeeCents / 100,
            squareAppFeeSentCents: squareAppFeeNetOfProcessingCents(auctionFees.applicationFeeCents, amountInCents), // 2026-10-12: app fee actually sent to Square via the link
            buyerPremiumAmount: buyerPremium,
            buyerPremiumRate: organizerCoversPremium ? 0 : auctionFees.buyerPremiumRate,
            commissionAmount: auctionFees.organizerCommissionCents / 100,
            commissionRate,
            organizerAbsorbedPremium: organizerCoversPremium,
            processor: 'SQUARE',
            ...(checkoutSquarePaymentLinkId ? { squarePaymentLinkId: checkoutSquarePaymentLinkId } : {}),
            ...(checkoutSquareOrderId ? { squareOrderId: checkoutSquareOrderId } : {}),
            status: 'PENDING',
          },
        });
      } catch (purchaseErr) {
        console.error(`[auction] Failed to create PENDING Purchase row for Square auction win, item ${itemId}:`, purchaseErr);
      }
    }

    // ADR-087 D3: route through the shared stock pool instead of a raw status
    // write, so a FindA.Sale-native auction win shares one consistent count with
    // every other sale channel (POS/Stripe/eBay/etc). sellItemUnits() flips
    // Item.status to SOLD itself once the pool is exhausted (matching today's
    // single-unit auction behavior exactly). auctionClosed is now made idempotent
    // by the atomic claim (auctionClosed: false -> true) above -- NOT merely by the
    // `if (item.auctionClosed)` read-then-act check at the top of this function,
    // which on its own was NOT sufficient under real concurrency (that was the P2
    // finding fixed this batch; this comment previously overstated the guarantee).
    // No additional ledger is needed here for this flag specifically -- unlike the
    // eBay paths, which reconcile a re-deliverable external order and need the
    // EbaySoldEvent ledger.
    // NOTE: this call site has no existing endEbayListingIfExists (P3
    // withdraw-on-sellout) hook wired up at all -- a pre-existing gap
    // confirmed by the ADR-087 Phase 4 architect review, out of scope for
    // this pass (flagged, not silently fixed here). The P4 revise-on-partial
    // hook below is still added per the hacker/architect review's explicit
    // inclusion of this call site.
    try {
      const { fullySoldOut, remainingStock } = await sellItemUnits(itemId, 1);
      // 2026-09-23: closes the gap flagged in the NOTE above -- an auction win that sells the
      // item out now withdraws it from eBay/Shopify/Discogs and nudges Facebook like every other
      // sale channel.
      if (fullySoldOut) fanOutItemSoldWithdrawals(itemId, 'auction_close');
      if (!fullySoldOut) {
        syncMarketplaceStock(itemId, { fullySoldOut: false, remainingStock }).catch(err =>
          console.error('[eBay ReviseQty] sync failed for item', itemId, err)
        );
      }
    } catch (stockErr) {
      if (stockErr instanceof InsufficientStockError) {
        // Pool already exhausted (e.g. sold on another channel first). Log
        // loudly but continue -- the winner still owes payment per the auction
        // result, and there's nothing safe to write to the pool here.
        console.error(`[auction] Stock pool already exhausted for item ${itemId} at auction close:`, stockErr.message);
      } else {
        throw stockErr;
      }
    }

    // auctionClosed already set true by the atomic claim above -- no further write needed.

    // XP PARITY WITH THE CRON (2026-08-17). See `awardAuctionWinXp` below for why this is a
    // call and not an inline copy. Placed after the atomic `auctionClosed: false -> true` claim
    // that gates this whole branch, so a double-tapped Close Auction button cannot double-award:
    // the loser of that claim returns ALREADY_CLOSED long before reaching this line.
    await awardAuctionWinXp(winnerId, item.id, item.saleId!);

    // Notify winner
    const checkoutCta = checkoutUrl ? `Complete your purchase: ${checkoutUrl}` : 'Contact the organizer to complete payment.';
    await createNotification(
      winnerId,
      'AUCTION_WON',
      `You won "${item.title}"!`,
      `Congratulations! You won the auction with a bid of $${bidAmount.toFixed(2)}. ${checkoutCta}`,
      // item.saleId! — auction items always have saleId by domain invariant
      checkoutUrl || `/sales/${item.saleId!}`,
      'OPERATIONAL',
      // S1195 (2026-08-08, notification-gap dispatch): AUCTION_WON is time-critical --
      // email so the winner sees it even if they don't have the app open.
      true,
      `You won "${item.title}"!`
    );

    // Notify organizer
    await createNotification(
      organizerId,
      'AUCTION_CLOSED',
      `Auction closed: "${item.title}" sold`,
      `Winner: ${winnerName} (${winnerEmail}) - Final bid: $${bidAmount.toFixed(2)}. Payment link sent.`,
      `/organizer/sales/${item.saleId!}`,
      'OPERATIONAL'
    );

    console.log(`[auction] Item ${itemId} closed successfully. Winner: ${winnerId}, Bid: $${bidAmount.toFixed(2)}`);
    return {
      outcome: 'SOLD',
      highestBidAmount: bidAmount,
      reservePrice: reserve.reservePrice,
    };
  } catch (error) {
    console.error(`[auction] Error closing auction for item ${itemId}:`, error);
    // Graceful degradation — log but don't throw. Preserved from the original: the caller gets
    // an ERROR outcome instead of an exception, so a partially-completed close (e.g. Stripe up,
    // notification down) never 500s an organizer who has in fact closed their auction.
    return { outcome: 'ERROR' };
  }
}

/**
 * Award AUCTION_WIN XP to an auction winner.
 *
 * PARITY REQUIREMENT (2026-08-17): this must stay byte-for-byte equivalent in behaviour to the
 * cron's award block in `jobs/auctionJob.ts` (the `if (result.highestBid)` XP block). The two
 * paths close the SAME lots for the SAME winners and differ only in what triggered the close —
 * time expiry versus the organizer pressing "Close Auction" — so paying different XP was a bug,
 * not a policy. Every element is mirrored deliberately, none of it invented here:
 *
 *   · Amount:     `XP_AWARDS.AUCTION_WIN` (flat, no value multiplier — D-XP-009).
 *   · Multiplier: `applyHuntPassMultiplier` applied to the base BEFORE the cap check.
 *   · Cap:        `checkMonthlyXpCap(userId, 'AUCTION')`; nothing is awarded when the monthly
 *                 allowance is exhausted, and a partial award is clamped to what remains.
 *   · Flag:       `preMultipliedHuntPassXp: true`, so `awardXp` does not multiply a second time.
 *   · Timing:     after the winner and reserve are settled, before the winner is notified.
 *   · Failure:    swallowed and logged. XP is a reward, not part of the transaction — a broken
 *                 XP service must never fail an auction close that has already taken money.
 *
 * DOUBLE-AWARD SAFETY: the sole caller sits downstream of `closeAuction`'s atomic
 * `updateMany({ where: { auctionClosed: false }, data: { auctionClosed: true } })` claim, which
 * exactly one caller can win per item. A concurrent close (or the cron racing the button) loses
 * that claim and returns ALREADY_CLOSED without reaching here, so the award fires at most once
 * per lot across both paths.
 */
async function awardAuctionWinXp(winnerId: string, itemId: string, saleId: string): Promise<void> {
  try {
    const baseXp = XP_AWARDS.AUCTION_WIN;
    const totalXp = await applyHuntPassMultiplier(winnerId, baseXp);
    const monthlyRemaining = await checkMonthlyXpCap(winnerId, 'AUCTION');
    if (monthlyRemaining > 0) {
      const xpToAward = Math.min(totalXp, monthlyRemaining);
      await awardXp(winnerId, 'AUCTION_WIN', xpToAward, {
        itemId,
        saleId,
        preMultipliedHuntPassXp: true,
      });
    }
  } catch (err) {
    console.error('[XP] Failed to award XP for auction win (manual close):', err);
  }
}
