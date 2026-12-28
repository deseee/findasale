import { prisma } from '../lib/prisma';
import { resolveVendorBoothSquareAccessToken, cancelSquareBoothCartLeg, getSquareBoothCartLegStatus } from './squareVendorBoothCartService'; // vendor-booth-cart-checkout dispatch (2026-09-07)
import { releaseAllCartLotLines, type CartLotDb } from './bulkLot/bulkLotBoothCartService'; // ADR-136 Addendum B (#659): a cancelled or abandoned cart gives its lot cards back

/** A Square leg still carrying this placeholder id has no confirmed payment yet (authorize is running, or stopped half way). */
const SQUARE_CLAIM_PREFIX = 'claim_square_';
const SQUARE_CLAIM_FRESH_MS = 2 * 60 * 1000;

export interface OpenCartLeg {
  id: string;
  vendorBoothId: string;
  processor: string;
  squarePaymentId: string | null;
  createdAt?: Date;
}

/**
 * Give back the card hold of one open (PENDING / REQUIRES_CAPTURE) leg and record the outcome on the leg.
 *   CANCELED  nothing is held or charged any more
 *   CAPTURED  Square says the payment had already completed: the booth is paid, its items must not go back on sale
 *   UNKNOWN   neither could be confirmed; the leg is left as it was
 */
export async function voidOpenCartLeg(leg: OpenCartLeg): Promise<'CANCELED' | 'CAPTURED' | 'UNKNOWN'> {
  const mark = async (status: 'CANCELED' | 'CAPTURED') => {
    await prisma.boothCartLeg.update({ where: { id: leg.id }, data: { status } });
    return status;
  };
  // A historical Stripe leg has nothing to cancel: Stripe is retired (2026-11-04) and its authorization can no longer be captured.
  if (leg.processor !== 'SQUARE') return mark('CANCELED');
  if (!leg.squarePaymentId || leg.squarePaymentId.startsWith(SQUARE_CLAIM_PREFIX)) {
    const age = leg.createdAt ? Date.now() - new Date(leg.createdAt).getTime() : Infinity;
    return age < SQUARE_CLAIM_FRESH_MS ? 'UNKNOWN' : mark('CANCELED');
  }
  // Square migration, vendor-booth-cart-checkout dispatch (2026-09-07): resolve THIS booth's own Square access token (the
  // client is scoped to that booth's own OAuth token, see squareVendorBoothCartService.ts's file header).
  const booth = await prisma.vendorBooth.findUnique({
    where: { id: leg.vendorBoothId },
    select: { id: true, userId: true, squareAccountId: true, squareOnboarded: true },
  });
  if (!booth) throw new Error(`[voidOpenCartLeg] Booth ${leg.vendorBoothId} not found for Square leg ${leg.id}`);
  const boothAccessToken = await resolveVendorBoothSquareAccessToken(booth);
  try {
    await cancelSquareBoothCartLeg(boothAccessToken, leg.squarePaymentId);
  } catch (cancelErr) {
    // Square refuses to cancel a payment that already ended. Ask how it ended.
    const live = await getSquareBoothCartLegStatus(boothAccessToken, leg.squarePaymentId);
    if (live === 'COMPLETED') return mark('CAPTURED');
    if (live !== 'CANCELED' && live !== 'FAILED') {
      console.error(`[voidOpenCartLeg] Could not cancel leg ${leg.id} (live status ${live}):`, cancelErr);
      return 'UNKNOWN';
    }
  }
  return mark('CANCELED');
}

/**
 * vendorBoothCartLifecycleService.ts
 *
 * Extracted (2026-08-01) from cancelBoothCart's core release logic in
 * vendorBoothCartController.ts, so the same "cancel every uncaptured leg for free +
 * release RESERVED items back to AVAILABLE + flip the cart to FAILED" behavior can be
 * reused by the abandonment sweep job (boothCartAbandonmentSweepJob.ts), not just the
 * cashier-initiated /cancel HTTP endpoint. Deliberately excludes the HTTP-request-specific
 * guards (auth, COMPLETED/FAILED/CAPTURING status checks) -- those remain the caller's
 * responsibility (see cancelBoothCart, which now delegates to this function for the
 * shared core after running its own guards).
 *
 * Booths that already paid (a CAPTURED leg) are left alone: their items and lot lines stay with the cart, and the cart ends
 * COMPLETED instead of FAILED because part of it was sold. `paidLegIds` names those legs; the caller runs
 * finalizePaidCartLegs (vendorBoothCartController) for them in case a Purchase row is still missing.
 */
export async function releasePendingCartHold(cart: { id: string; status: string }): Promise<{ cancelledLegIds: string[]; released: boolean; paidLegIds: string[] }> {
  // findasale-hacker fix-and-reverify (2026-08-01): atomically CLAIM the release by
  // flipping PENDING/IN_PROGRESS -> FAILED with a conditional updateMany BEFORE doing
  // any leg-cancel or item-release work -- the same compare-and-swap idiom
  // beginCartCheckout (PENDING->IN_PROGRESS) and captureBoothCart's capture lock
  // (IN_PROGRESS->CAPTURING) already use.
  //
  // Without this, both callers of this function hand it a `cart` snapshot that can be
  // stale by the time this runs: cancelBoothCart's HTTP guards and, far more so, the
  // abandonment sweep job's batch `findMany` read (which can be seconds old, and is
  // itself followed by network calls to Stripe before this function's old unconditional
  // `.update({ status: 'FAILED' })` ran). In that window a live captureBoothCart call
  // can legitimately move the SAME cart PENDING/IN_PROGRESS -> CAPTURING -> COMPLETED --
  // capturing real money and creating Purchase rows. The old code had no re-check: it
  // would still cancel any leg it read as PENDING/REQUIRES_CAPTURE (a live race against
  // that same capture's Stripe calls) and then unconditionally overwrite the cart's
  // status to FAILED even after it had just gone COMPLETED, silently corrupting a
  // successful sale's transaction record.
  //
  // Now: whichever of this function's claim vs. captureBoothCart's capture-lock
  // updateMany wins the row in Postgres proceeds; the other's WHERE predicate no longer
  // matches (count 0) and it backs off as a no-op. If we lose the race, `released` is
  // false and nothing below runs -- no Stripe cancel calls, no item release, no status
  // write -- the concurrent capture owns the cart's fate instead.
  const claim = await prisma.boothCartTransaction.updateMany({
    where: { id: cart.id, status: { in: ['PENDING', 'IN_PROGRESS'] } },
    data: { status: 'FAILED' },
  });
  if (claim.count !== 1) {
    return { cancelledLegIds: [], released: false, paidLegIds: [] };
  }

  const legs = await prisma.boothCartLeg.findMany({
    where: { cartTransactionId: cart.id, status: { in: ['PENDING', 'REQUIRES_CAPTURE'] } },
  });

  const cancelledLegIds: string[] = [];
  for (const leg of legs) {
    try {
      if ((await voidOpenCartLeg(leg)) === 'CANCELED') cancelledLegIds.push(leg.id);
    } catch (err) {
      // Best-effort cleanup, not a hard guarantee: a hold that cannot be reached now expires on its own.
      console.error(`[releasePendingCartHold] Failed to cancel leg ${leg.id}:`, err);
    }
  }

  // Read after the loop above, so a leg just found to be captured counts too.
  const paidLegs = await prisma.boothCartLeg.findMany({
    where: { cartTransactionId: cart.id, status: 'CAPTURED' },
    select: { id: true, vendorBoothId: true },
  });
  const paidBoothIds = Array.from(new Set<string>(paidLegs.map((l) => l.vendorBoothId)));

  // Release THIS cart's reserved items back to AVAILABLE and drop the cart link.
  // Scoped to boothCartTransactionId so it can only ever touch its own reservations
  // (see the 2026-07-28 P0 cart-scope fix note on Item.boothCartTransactionId).
  // Items of a booth that was already paid are sold, not abandoned.
  await prisma.item.updateMany({
    where: { status: 'RESERVED', boothCartTransactionId: cart.id, ...(paidBoothIds.length > 0 ? { vendorBoothId: { notIn: paidBoothIds } } : {}) },
    data: {
      status: 'AVAILABLE',
      boothCartTransactionId: null,
      // ADR cashier-discretionary-discount (2026-09-25): clear the cart-scoped
      // discretion scratch columns on cart exit here too -- this is cancelBoothCart's
      // shared core (also reused by the abandonment sweep job), so a cancelled/
      // abandoned cart must never leave a stale discount staged on an item that is
      // now back on the shelf for a completely different sale.
      pendingCashierDiscretionAppliedCents: 0,
      pendingCashierDiscretionAppliedByType: null,
      pendingCashierDiscretionAppliedById: null,
    },
  });

  // ADR-136 Addendum B (#659): hand back the cards of every bulk lot line in this cart (each line is released by its own
  // compare-and-swap, so a line settled by a racing capture is never touched). Best effort and never fatal: before the
  // follow-up migration is applied the table does not exist, and then there are no lines to release.
  try {
    const lotItemIds = await releaseAllCartLotLines(prisma as unknown as CartLotDb, cart.id, paidBoothIds);
    if (lotItemIds.length > 0) {
      import('./bulkLot/bulkLotEbayWiring')
        .then((m) => { for (const id of new Set(lotItemIds)) m.reconcileBulkLotEbayInBackgroundIfEnabled(id, 'hub cart released'); })
        .catch(() => undefined);
    }
  } catch (lotErr) {
    console.warn(`[releasePendingCartHold] could not release bulk lot lines for cart ${cart.id} (ignored):`, lotErr instanceof Error ? lotErr.message : lotErr);
  }

  // Status already flipped to FAILED by the claim above. A cart that was partly paid is a finished sale, not a failed one.
  if (paidLegs.length > 0) {
    await prisma.boothCartTransaction.update({ where: { id: cart.id }, data: { status: 'COMPLETED' } });
  }

  return { cancelledLegIds, released: true, paidLegIds: paidLegs.map((l) => l.id) };
}
