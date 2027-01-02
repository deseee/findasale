import { Response } from 'express';
import { gateCardCharge } from '../services/restrictedItem/cardPaymentGate'; // 2026-11-06 restricted-item card gate
import { randomUUID } from 'crypto';
import { AuthRequest } from '../middleware/auth';
import { BoothAuthRequest } from '../middleware/requireBoothAuth';
import { prisma } from '../lib/prisma';
import { isBulkLotsEnabled } from '../services/bulkLot/bulkLotConfig'; // ADR-136 (#659): bulk lots cannot be sold through this channel
import { BULK_LOT_MESSAGES, findBulkLotItemIds, isBulkLotError, parseBulkLineRequests, type BulkLotDb } from '../services/bulkLot/bulkLotService'; // ADR-136 Addendum B (#659): a hub cart takes lot lines (N cards) in bulkLines
import { listCartLotLines, removeCartLotLines, reserveCartLotLines, settleCartLotLine, type CartLotDb } from '../services/bulkLot/bulkLotBoothCartService';
import { assertLotLinesMatchPacks, loadLotPackSizes, packViewForRow, parsePackLineRequests, toCartLotRequests } from '../services/bulkLot/bulkLotPackService'; // ADR-136 Addendum E (#659): fixed-size packs in a hub cart
import { assertBoothCartCheckoutAllowed, CheckoutGuardError } from '../services/checkoutGuard';
import { endEbayListingIfExists } from './ebayController';
import { markShopifyItemSold } from '../services/shopifyService';
import { withdrawDiscogsListingIfExists } from '../services/marketplace/discogsListingConnector';
import { withdrawReverbListingIfExists } from '../services/marketplace/reverbConnector'; // 2026-09-23: withdraw Reverb listing on SOLD, beside Discogs
import { notifyFacebookExportedItemSold } from '../services/facebookNudgeService';
import { sellItemUnits, sellItemUnitsInTransaction, InsufficientStockError } from '../services/itemStockService';
import { syncMarketplaceStock } from '../services/marketplaceStockSyncService'; // ADR-087 Phase 4: revise-on-partial eBay quantity sync
import { generateReceipt, sendBoothCartReceiptEmail } from '../services/receiptService';
import { calculateInclusiveCommissionCents, squareAppFeeNetOfProcessingCents, MIN_CARD_SALE_CENTS } from '../utils/feeCalculator'; // ADR-090 Phase 2: platform's normal cut formula; inclusive-fee migration (2026-09-24, Patrick ruling) -- booth-cart legs (cash and card) are always IN_PERSON, collected at the physical booth
import { allocateCentsProportionally } from '../services/cashFeeService'; // 2026-10-12: split a Square leg's actually-sent app fee across its Purchase rows
import { notifyVendorOfBoothSale } from '../services/vendorBoothSaleNotificationService'; // per-vendor "your item sold" notification
import {
  ConsignorTagError,
  consignorTagErrorBody,
  formatTagTitle,
  isConsignorTagError,
  mintTagItemInTx,
  parseStoredTagLines,
  resolveTagLines,
  toTagLineInput,
  type StoredTagLine,
  type TagLineInput,
} from '../services/consignorTagService'; // consignor price tags at the hub register: each rides on the leg of the booth of the organizer who printed the tag
import { getOrCreateHouseBooth } from '../services/houseBoothService'; // Fix 2 (2026-08-01): hub owner's own items sell through a synthetic booth
import { releasePendingCartHold, voidOpenCartLeg } from '../services/vendorBoothCartLifecycleService'; // extracted cart-release-and-fail core, shared with the abandonment sweep job
import type { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { isPayoutFlaggedForReview } from '../services/connectAccountGuard'; // S1198 (2026-09-06): bank-fingerprint collusion hold, VendorBooth wiring
import { computeCashierDiscretionCap, resolveCashierDiscretion, isCashierDiscretionGrantedTo, CashierActorType } from '../services/cashierDiscretionService'; // ADR cashier-discretionary-discount (2026-09-25)
import { currentRevenueShare } from '../services/boothRevenueShare';
import { boothCardRefusal, loadBoothSquareStates } from '../services/squareReadinessService';
import { resolveOrganizerSquareAccessToken } from '../services/squarePaymentService'; // 2026-09-16 fix: live Square OAuth scope check (ADR-123 §5 item 1/§9), see computeLegFeeSplit
import { getSquareGrantedScopes, SQUARE_ADDITIONAL_RECIPIENTS_SCOPE } from '../services/squareConnectService'; // 2026-09-16 fix: same
import { isPurchaseKeyViolation } from '../utils/uniqueViolation'; // 2026-11-05: P2002 on a Purchase key = already recorded
import {
  resolveVendorBoothSquareAccessToken,
  SquareBoothOnboardingIncompleteError,
  createSquareSharedCardForCart,
  authorizeSquareBoothCartLeg,
  cancelSquareBoothCartLeg,
  getSquareBoothCartLegStatus,
  completeSquareBoothCartLeg,
} from '../services/squareVendorBoothCartService'; // vendor-booth-cart-checkout dispatch (2026-09-07) -- Square-side sibling, see that file's header comment for the researched design


// ADR-136 Addendum B (#659): thrown inside a lot-line transaction when the cart is no longer PENDING, so the whole transaction
// (cards taken or returned) rolls back.
class CartNotOpenError extends Error {}

/** Thrown inside the add-items transaction when an item stopped being available after it was read; the whole add rolls back. */
class ItemsTakenError extends Error {
  constructor(public readonly items: Array<{ id: string; title: string }>) {
    super('Items were taken by another sale');
  }
}

/**
 * Add an amount and booths to a cart that is still PENDING, inside the caller's transaction. Throws CartNotOpenError when it is not.
 * Same advisory lock as the price tag routes: two adds at once must not overwrite each other's booth list or total.
 */
async function addToOpenCart(tx: any, cartId: string, addCents: number, boothIds: string[]) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'boothcart-tags:' + cartId}))`;
  const cas = await tx.boothCartTransaction.updateMany({ where: { id: cartId, status: 'PENDING' }, data: { totalAmount: { increment: addCents / 100 } } });
  if (cas.count !== 1) throw new CartNotOpenError();
  const fresh = await tx.boothCartTransaction.findFirstOrThrow({ where: { id: cartId }, select: { boothsRepresented: true } });
  return tx.boothCartTransaction.update({
    where: { id: cartId },
    data: { boothsRepresented: Array.from(new Set([...fresh.boothsRepresented, ...boothIds])) },
  });
}

/** After a lot's cards change in a hub cart: let the eBay bundle catch up. Never throws, never blocks the sale. */
function notifyLotStockChanged(itemId: string, why: string): void {
  import('../services/bulkLot/bulkLotEbayWiring')
    .then((m) => m.reconcileBulkLotEbayInBackgroundIfEnabled(itemId, why))
    .catch(() => undefined);
}

/** RESERVED lot lines of a cart (one booth, or all). Flag off: a failed read means no lines (the table may not exist yet). */
async function readCartLotLines(cartId: string, vendorBoothId?: string) {
  try {
    return await listCartLotLines(prisma as unknown as CartLotDb, cartId, vendorBoothId);
  } catch (err) {
    if (isBulkLotsEnabled()) throw err;
    return [];
  }
}

// ---------------------------------------------------------------------------
// Which booth rings up an organizer's goods in a hub. Shared by addBoothCartItems and the consignor price tags below, so a tag and an
// ordinary item of the same organizer always land on the same booth.
// ---------------------------------------------------------------------------

/**
 * organizer id -> the booth that sells that organizer's goods in this hub (same rule addBoothCartItems has always used):
 *  1. the CONFIRMED VendorBooth of the organizer's user in this hub;
 *  2. otherwise, when the organizer is the hub owner, the synthetic house booth (created on first use);
 *  3. otherwise no booth: the organizer is absent from the map.
 * Two small queries however many organizers are passed (no N+1). The house booth is only created if some organizer needs it.
 */
async function resolveBoothsForOrganizers(
  hubId: string,
  hubOrganizerId: string,
  organizerIds: string[]
): Promise<Map<string, { id: string; userId: string | null }>> {
  const result = new Map<string, { id: string; userId: string | null }>();
  const distinctOrganizerIds = Array.from(new Set(organizerIds.filter((id) => !!id)));
  if (distinctOrganizerIds.length === 0) return result;
  const organizers = await prisma.organizer.findMany({ where: { id: { in: distinctOrganizerIds } }, select: { id: true, userId: true } });
  const candidateUserIds = Array.from(new Set(organizers.map((o) => o.userId)));
  const confirmedBooths = candidateUserIds.length
    ? await prisma.vendorBooth.findMany({
        where: { hubId, status: 'CONFIRMED', userId: { in: candidateUserIds } },
        select: { id: true, userId: true },
      })
    : [];
  const userIdToBooth = new Map(confirmedBooths.map((b) => [b.userId as string, b]));

  // Fix 2 (2026-08-01): lazily resolved at most once. `undefined` = not yet attempted; `null` = attempted and unavailable.
  let houseBooth: { id: string; userId: string; stripeAccountId: string | null } | null | undefined;
  for (const organizer of organizers) {
    let booth: { id: string; userId: string | null } | undefined = userIdToBooth.get(organizer.userId);
    if (!booth && organizer.id === hubOrganizerId) {
      if (houseBooth === undefined) {
        houseBooth = await getOrCreateHouseBooth(hubId);
      }
      if (houseBooth) booth = { id: houseBooth.id, userId: houseBooth.userId };
    }
    if (booth) result.set(organizer.id, { id: booth.id, userId: booth.userId });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Consignor price tags at the hub register.
//
// A tag is printed by SOME organizer (the one whose sale and consignor it is): the hub owner, or a vendor-organizer who sells in this
// hub. Patrick: "An organizer, not the mall, sets whether a piece is consigned." So the tag is verified against THAT organizer (their
// sale, their TEAMS tier, their workspace's consignor) and rides on THAT organizer's booth (resolveBoothsForOrganizers), exactly like a
// consigned item of theirs would. It is stored on BoothCartTransaction.consignorLines with the resolved vendorBoothId, the organizerId
// and the saleId, and the booth is added to boothsRepresented, so the leg, its total, its fee split (vendor revenue share, mall cut,
// cashier bonus, platform fee), its processor account and its capture are the ones every other item of that booth gets. Nothing is
// reserved and no Item exists until the payment is captured; finalizeCapturedLegs then mints the SOLD consignor Item (consignorId,
// organizerId, saleId and vendorBoothId set, the same pair reserve-time stamping gives a consigned hub item) in the same transaction as
// its Purchase row.
// ---------------------------------------------------------------------------
const MAX_CART_TAG_LINES = 50;

type CartTagLine = StoredTagLine & { saleId: string; vendorBoothId: string; organizerId: string };

/** The tag lines of a hub cart (optionally one booth's). A damaged line throws: a money line is never dropped silently. */
async function readCartTagLines(cartId: string, vendorBoothId?: string): Promise<CartTagLine[]> {
  const row = await prisma.boothCartTransaction.findUnique({
    where: { id: cartId },
    select: { consignorLines: true, hub: { select: { organizerId: true } } },
  });
  const lines = parseStoredTagLines((row as any)?.consignorLines ?? null);
  const hubOrganizerId: string | null = (row as any)?.hub?.organizerId ?? null;
  const complete = lines.map((l) => {
    // A line stored before organizerId existed belonged to the hub owner (the only tag the first version accepted).
    const organizerId = l.organizerId ?? hubOrganizerId;
    if (!l.saleId || !l.vendorBoothId || !organizerId) throw new ConsignorTagError('Stored consignor tag lines are damaged.', 500, 'TAG_LINES_CORRUPT');
    return { ...l, organizerId } as CartTagLine;
  });
  return vendorBoothId ? complete.filter((l) => l.vendorBoothId === vendorBoothId) : complete;
}

/**
 * Verify one scanned tag for a hub register and resolve the booth it sells on. Throws ConsignorTagError.
 * Order: sale lookup, then resolveTagLines for the sale's OWN organizer (flag, signing configured, TEAMS, signature, consignor in that
 * organizer's workspace), then the booth (TAG_SELLER_NO_BOOTH when that organizer has no confirmed booth here).
 */
async function resolveHubTagLine(
  hub: { id: string; organizerId: string },
  saleId: string,
  line: TagLineInput,
  opts: { refuseArchived?: boolean } = {}
) {
  const invalid = () => new ConsignorTagError('This price tag is not valid.', 400, 'TAG_INVALID');
  const sale = await prisma.sale.findUnique({ where: { id: saleId }, select: { id: true, organizerId: true } });
  if (!sale) throw invalid();
  const tagOrganizer = await prisma.organizer.findUnique({
    where: { id: sale.organizerId },
    select: { id: true, userId: true, subscriptionTier: true },
  });
  if (!tagOrganizer) throw invalid();
  const resolved = await resolveTagLines(prisma, { organizer: tagOrganizer, saleId, lines: [line], refuseArchived: opts.refuseArchived });
  const booth = (await resolveBoothsForOrganizers(hub.id, hub.organizerId, [tagOrganizer.id])).get(tagOrganizer.id);
  if (!booth) {
    throw new ConsignorTagError("This tag's seller does not have a confirmed booth at this market.", 409, 'TAG_SELLER_NO_BOOTH');
  }
  return { tag: resolved[0], organizerId: tagOrganizer.id, vendorBoothId: booth.id };
}

/**
 * Re-verify every tag line of a cart right before the first money moves: the booth is still this seller's booth in this hub, and the
 * signature, sale ownership, TEAMS tier and consignor still hold for the line's own organizer.
 * Throws CheckoutGuardError so the caller answers 403 and the cart stays PENDING for the cashier to fix.
 */
async function assertCartTagLinesStillValid(cart: { id: string; hubId: string }): Promise<void> {
  const lines = await readCartTagLines(cart.id);
  if (lines.length === 0) return;
  const hub = await prisma.saleHub.findUnique({ where: { id: cart.hubId }, select: { organizerId: true } });
  if (!hub) throw new CheckoutGuardError('This market could not be verified. Please try again.');
  const organizers = await prisma.organizer.findMany({
    where: { id: { in: Array.from(new Set(lines.map((l) => l.organizerId))) } },
    select: { id: true, userId: true, subscriptionTier: true },
  });
  const organizerById = new Map(organizers.map((o) => [o.id, o]));
  const booths = await prisma.vendorBooth.findMany({
    where: { id: { in: Array.from(new Set(lines.map((l) => l.vendorBoothId))) }, hubId: cart.hubId },
    select: { id: true, userId: true, status: true, isHubOwnerBooth: true },
  });
  const boothById = new Map(booths.map((b) => [b.id, b]));
  const byOrganizerSale = new Map<string, CartTagLine[]>();
  for (const l of lines) {
    const key = `${l.organizerId}|${l.saleId}`;
    byOrganizerSale.set(key, [...(byOrganizerSale.get(key) ?? []), l]);
  }
  try {
    for (const l of lines) {
      const organizer = organizerById.get(l.organizerId);
      const booth = boothById.get(l.vendorBoothId);
      const boothStillTheirs = !!organizer && !!booth && (booth.isHubOwnerBooth ? organizer.id === hub.organizerId : booth.status === 'CONFIRMED' && booth.userId === organizer.userId);
      if (!boothStillTheirs) {
        throw new ConsignorTagError("This tag's seller does not have a confirmed booth at this market.", 409, 'TAG_SELLER_NO_BOOTH');
      }
    }
    for (const group of byOrganizerSale.values()) {
      await resolveTagLines(prisma, {
        organizer: organizerById.get(group[0].organizerId)!,
        saleId: group[0].saleId,
        lines: group.map((l) => ({ consignorId: l.consignorId, nonce: l.nonce, sig: l.sig, priceCents: l.priceCents })),
        refuseArchived: false, // an archived consignor still gets credited for a tag already in a cart
      });
    }
  } catch (err) {
    if (isConsignorTagError(err)) {
      throw new CheckoutGuardError(`A consignor price tag in this cart can no longer be used (${err.message}) Remove it and try again.`);
    }
    throw err;
  }
}

// ADR-090 §6 (2026-07-20, Patrick "defaults based on industry standards"): server-enforced
// ceiling on VendorBooth.revenueSharePercent. Also enforced at write-time in
// vendorBoothController.ts (createVendorBooth/updateVendorBooth) -- clamped again here,
// defense-in-depth, so a stale/bypassed value can never inflate a real charge.
const REVENUE_SHARE_CAP_PERCENT = 30;

// ADR-127 (2026-09-25, cashier-bonus/self-checkout-fee-waiver build spec): graduated
// two-bracket cashier bonus on a leg's own amountCents, paid to whoever cashiered an
// "assisted" checkout (any booth, team member, or the hub owner cashiering a DIFFERENT
// booth's items) -- 15% on the first $100, 10% on the remainder above $100.
const CASHIER_BONUS_TIER_1_THRESHOLD_CENTS = 10000; // $100.00
const CASHIER_BONUS_TIER_1_RATE = 0.15;
const CASHIER_BONUS_TIER_2_RATE = 0.10;

/**
 * ADR-127 cashier-bonus build spec: same "two-bracket graduated percentage" shape as
 * calculateConsignorPayout()'s per-item tier lookup (ADR-096, commissionCalcService.ts),
 * adapted here to split a SINGLE leg amount across the two brackets (like a progressive
 * tax bracket) rather than select one whole-item tier. Sums both bracket portions before
 * rounding ONCE at the end -- never rounds each bracket separately -- so no fractional
 * cent is lost or double-counted at the $100 boundary (flagged explicitly in the ADR as a
 * cent-level exactness requirement for the findasale-hacker adversarial pass).
 */
function calculateGraduatedCashierBonusCents(amountCents: number): number {
  const tier1PortionCents = Math.min(amountCents, CASHIER_BONUS_TIER_1_THRESHOLD_CENTS);
  const tier2PortionCents = Math.max(amountCents - CASHIER_BONUS_TIER_1_THRESHOLD_CENTS, 0);
  const rawBonusCents =
    tier1PortionCents * CASHIER_BONUS_TIER_1_RATE + tier2PortionCents * CASHIER_BONUS_TIER_2_RATE;
  return Math.round(rawBonusCents);
}

/**
 * P1 cart-IDOR fix (findasale-hacker fix-and-reverify pass, 2026-07-28). Every cart
 * endpoint in this file resolves its cart with `findFirst({ id: cartTransactionId, hubId })`,
 * which proves only that the cart belongs to the SAME HUB the caller authenticated
 * against -- never that the caller is the cashier who opened it.
 * requireBoothTokenOrTeamMember() hands a BOOTH-type session to ANY CONFIRMED booth on
 * the hub, so before this check a competitor vendor's booth token could add a leg to,
 * capture, or cancel another booth's live cart -- and /cancel releases that cart's
 * RESERVED items back to AVAILABLE, i.e. a one-request basket drop mid-checkout.
 *
 * Rule: a TEAM_MEMBER session is the hub owner's own workspace staff (the middleware
 * resolves it through SaleHub -> Organizer -> OrganizerWorkspace -> WorkspaceMember ->
 * TeamMember) and may operate any cart on its hub -- that is the existing register model,
 * and the only live cashier UI (pages/organizer/hubs/[hubId]/cart.tsx) is TEAM_MEMBER-only,
 * so this changes nothing for it. A BOOTH session may only touch a cart it opened itself
 * (BoothCartTransaction.cashierBoothId, written at startBoothCart).
 */
function callerOwnsCart(
  boothAuth: NonNullable<BoothAuthRequest['boothAuth']>,
  cart: { cashierBoothId: string | null }
): boolean {
  // 2026-07-28 P0: HUB_OWNER is the market's own owner, resolved in
  // requireBoothAuth.ts by comparing req.user.organizerProfile.id === SaleHub.organizerId.
  // They own every cart on their own hub for the same reason their staff do, and strictly
  // more so. Without this line the owner would pass the middleware and then be rejected
  // with "This cart belongs to another cashier" on add-items, checkout and capture,
  // because this function's fallback requires a cashierBoothId match a HUB_OWNER session
  // does not have. Their carts store null in BOTH cashier columns (startBoothCart below),
  // so the booth-token branch could never match one.
  if (boothAuth.type === 'TEAM_MEMBER' || boothAuth.type === 'HUB_OWNER') return true;
  return !!boothAuth.vendorBoothId && boothAuth.vendorBoothId === cart.cashierBoothId;
}

// 403 (not 404) matches this file's existing guard-rejection convention
// (CheckoutGuardError -> 403) and requireBoothAuth.ts's own 403s for a valid-but-
// unauthorized session. The message carries no detail about the other cashier.
const CART_NOT_YOURS_ERROR = 'This cart belongs to another cashier';

/**
 * ADR cashier-discretionary-discount (2026-09-25): maps a BoothAuthRequest.boothAuth
 * session to the actor identity cashierDiscretionService.ts needs -- the same
 * discriminant requireBoothAuth.ts already produces, so this is a plain re-shape, never
 * a second source of truth about who the caller is. `appliedById` is what gets
 * snapshotted onto Item.pendingCashierDiscretionAppliedById / eventually
 * Purchase.cashierDiscretionAppliedById for the audit trail: the TeamMember id, the
 * VendorBooth id, or (HUB_OWNER) the Organizer id -- never a raw User id, so it lines up
 * with what every other actor-identity column on this cart already stores.
 */
function resolveDiscretionActor(boothAuth: NonNullable<BoothAuthRequest['boothAuth']>): {
  actorType: CashierActorType;
  actorTeamMemberId: string | null;
  actorBoothId: string | null;
  appliedById: string | null;
} {
  if (boothAuth.type === 'TEAM_MEMBER') {
    return { actorType: 'TEAM_MEMBER', actorTeamMemberId: boothAuth.teamMemberId ?? null, actorBoothId: null, appliedById: boothAuth.teamMemberId ?? null };
  }
  if (boothAuth.type === 'BOOTH') {
    return { actorType: 'BOOTH', actorTeamMemberId: null, actorBoothId: boothAuth.vendorBoothId ?? null, appliedById: boothAuth.vendorBoothId ?? null };
  }
  return { actorType: 'HUB_OWNER', actorTeamMemberId: null, actorBoothId: null, appliedById: boothAuth.organizerId ?? null };
}

/**
 * ADR-090 Phase 2: compute one booth-cart leg's application_fee_amount (the
 * platform's normal cut, using the SAME tier-based formula terminalController.ts
 * already uses for POS/Terminal charges, plus the hub owner's revenue-share cut on
 * top, clamped to REVENUE_SHARE_CAP_PERCENT) and, when a revenue share is actually
 * owed, verify the hub owner can receive it. When revenueSharePercent is 0 this is a
 * no-op pass-through (booth-fee-only or no split at all) -- never blocks checkout for
 * a booth with no revenue-share agreement, even if the hub owner has no Stripe account.
 *
 * Returns `{ blocked: true, reason }` when a revenue share is owed but the hub owner
 * is not connected + onboarded on a Standard account -- callers MUST 400 rather than
 * silently dropping the hub owner's cut (ADR-090 §6 decision, mirrors the existing
 * booth-not-onboarded block already in this file).
 */
async function computeLegFeeSplit(params: {
  amountCents: number;
  revenueSharePercent: number;
  // ADR-123 §3.2: which processor this leg charges on, so the readiness gate below
  // checks the RIGHT onboarding status. Defaults to 'STRIPE' so every call site that
  // predates this ADR (and never set this) keeps its exact existing behavior unchanged.
  processor?: 'STRIPE' | 'SQUARE';
  // ADR-127 (2026-09-25, cashier-bonus/self-checkout-fee-waiver build spec): who is
  // operating the register for the WHOLE cart this leg belongs to (cart.cashierBoothId --
  // null when a TEAM_MEMBER or the HUB_OWNER personally cashiered, per requireBoothAuth.ts's
  // three auth types), and which booth OWNS this particular leg's items (booth.id at both
  // call sites). Optional so any call site that predates this ADR keeps type-checking
  // unchanged -- omitting either simply means isSelfCheckout below is always false.
  cartCashierBoothId?: string | null;
  legOwnerVendorBoothId?: string;
  // ADR-127 hacker-pass fix (2026-09-25): the synthetic house booth
  // (VendorBooth.isHubOwnerBooth -- the hub owner's own inventory sold through the
  // shared register, revenueSharePercent hardcoded to 0, its Stripe/Square identity IS
  // the hub owner's own connected account) has no boothToken -- it's never claimed via
  // the normal vendor-claim flow -- so cartCashierBoothId can NEVER equal its own id and
  // the isSelfCheckout check above alone can never catch it. Without this, every
  // house-booth sale looks "assisted" and gets a bogus cashier bonus / mall cut computed
  // on the hub owner's own goods. Optional so pre-existing call sites keep type-checking
  // unchanged -- omitting it simply means a house-booth leg is (incorrectly) never
  // short-circuited, so every call site that can pass it now does.
  legOwnerIsHubOwnerBooth?: boolean;
  hubOwnerOrganizer: {
    // 2026-09-16 fix: id/squareMerchantId added so the SQUARE branch can resolve a real
    // usable access token (resolveOrganizerSquareAccessToken) and live-check its granted
    // OAuth scopes -- see the hubOwnerReady block below. Optional so pre-existing STRIPE-only
    // call sites that never select these two fields still type-check unchanged.
    id?: string;
    squareMerchantId?: string | null;
    subscriptionTier: string | null;
    stripeConnectId: string | null;
    stripeOnboarded: boolean;
    stripeAccountType: string | null;
    // ADR-123 §3.2: only read when processor === 'SQUARE'. Optional (not required on
    // every caller's select) so pre-ADR-123 call sites that only ever charge Stripe
    // don't need a schema-unrelated field just to satisfy this type.
    squareOnboarded?: boolean;
    squareLocationId?: string | null;
  } | null;
  // CASH ONLY (2026-07-31). A cash leg never touches Stripe at all -- not the booth's
  // own connected account (no PaymentIntent is ever created for it) and not the hub
  // owner's (no application_fee_amount is ever taken, and transferHubOwnerShareForLeg
  // is never called for a CASH leg -- see captureBoothCartCash). So neither party's
  // Stripe onboarding status can legitimately block a cash sale the way it blocks the
  // TERMINAL/QR rails' real charges. This flag skips ONLY the hubOwnerReady gate below
  // -- the platformFeeCents/hubOwnerShareCents math itself is unchanged and still runs,
  // because the hub owner is still OWED that share; it is just collected from the booth
  // by the organizer directly (outside Stripe) instead of Transferred automatically.
  skipReadinessGate?: boolean;
}): Promise<
  | { blocked: false; applicationFeeAmountCents: number; hubOwnerShareCents: number; cashierBonusCents: number }
  | { blocked: true; reason: string }
> {
  const {
    amountCents,
    revenueSharePercent,
    hubOwnerOrganizer,
    skipReadinessGate,
    processor,
    cartCashierBoothId,
    legOwnerVendorBoothId,
    legOwnerIsHubOwnerBooth,
  } = params;
  // as any: mirrors the existing cast terminalController.ts already uses at this
  // exact call site (Prisma's generated SubscriptionTier enum vs. feeCalculator.ts's
  // plain string-literal-union SubscriptionTier type are structurally distinct types).
  const platformFeeCents = calculateInclusiveCommissionCents(
    amountCents,
    (hubOwnerOrganizer?.subscriptionTier as any) ?? null,
    'IN_PERSON'
  );

  // ADR-127 cashier-bonus/self-checkout-fee-waiver build spec (2026-09-25, later same day
  // UPDATE): self-checkout is the vendor whose own items these are ringing themselves up.
  // cartCashierBoothId is null whenever a TEAM_MEMBER or the HUB_OWNER personally cashiered,
  // which never equals a real booth id, so that case correctly falls through to "assisted"
  // with zero special-casing (section 5.2's generalized rule -- any booth, not case-specific).
  const isSelfCheckout =
    cartCashierBoothId != null && legOwnerVendorBoothId != null && cartCashierBoothId === legOwnerVendorBoothId;

  if (isSelfCheckout || legOwnerIsHubOwnerBooth) {
    // Mall's base cut AND cashier bonus are BOTH waived, regardless of this booth's
    // configured revenueSharePercent. Platform fee is UNCHANGED (still always charged) --
    // section 5.2 is explicit that only the mall's cut is waived, never the platform's.
    // legOwnerIsHubOwnerBooth (ADR-127 hacker-pass fix, 2026-09-25): the house booth has
    // no boothToken so cartCashierBoothId can never equal its own id -- treat it exactly
    // like self-checkout regardless of who is physically cashiering, since it's the hub
    // owner's own inventory sold through their own register either way. The hub owner
    // can't owe themselves a mall cut or a cashier bonus.
    return { blocked: false, applicationFeeAmountCents: platformFeeCents, hubOwnerShareCents: 0, cashierBonusCents: 0 };
  }

  const clampedRevenueSharePercent = Math.min(Math.max(revenueSharePercent || 0, 0), REVENUE_SHARE_CAP_PERCENT);
  // Assisted checkout (including cartCashierBoothId === null, i.e. TEAM_MEMBER/HUB_OWNER
  // personally cashiered someone else's booth): the mall's existing flat
  // revenueSharePercent-of-amountCents cut is UNCHANGED by this ADR -- PLUS a graduated
  // cashier bonus on this leg's own amountCents (15% on the first $100, 10% on the
  // remainder), computed regardless of whether this booth has a revenue-share agreement at
  // all, since the bonus compensates whoever cashiered, not the mall.
  const cashierBonusCents = calculateGraduatedCashierBonusCents(amountCents);
  if (clampedRevenueSharePercent <= 0 && cashierBonusCents <= 0) {
    return { blocked: false, applicationFeeAmountCents: platformFeeCents, hubOwnerShareCents: 0, cashierBonusCents: 0 };
  }

  if (!skipReadinessGate) {
    // ADR-123 §3.2: symmetric SQUARE branch, mirrors the Stripe gate exactly (same
    // function, new branch) -- a hub owner who has never completed Square onboarding
    // cannot have a Square-rail sale with a revenue-share cut happen in their hub at all,
    // exactly the same guarantee the Stripe path already gives.
    //
    // RESOLVED 2026-09-16 (findasale-architect + findasale-dev, this dispatch): the KNOWN
    // GAP this comment used to describe (ADR-123 §5 item 1 / §9) is closed below. Confirmed
    // live via Square's own API reference this session: Square's RetrieveTokenStatus
    // endpoint (POST /oauth2/token/status) returns the scopes ACTUALLY granted on an
    // access token, so the cached squareOnboarded boolean no longer has to be trusted blind
    // -- a hub owner who completed Square onboarding BEFORE PAYMENTS_WRITE_ADDITIONAL_RECIPIENTS
    // was added (2026-09-07) now fails THIS pre-flight gate with a clear, actionable message
    // instead of reaching Square's real CreatePayment call and getting a generic decline
    // (resolveSquareAppFeeParams / authorizeSquareBoothCartLeg's existing catch block).
    // Stripe is retired (2026-11-04): only a Square card leg can carry a revenue-share cut now. A non-Square
    // card leg is always blocked (cash legs skip this gate via skipReadinessGate).
    const hubOwnerReady =
      processor === 'SQUARE' &&
      !!hubOwnerOrganizer &&
      !!hubOwnerOrganizer.squareOnboarded &&
      !!hubOwnerOrganizer.squareLocationId;

    if (!hubOwnerReady) {
      return {
        blocked: true,
        reason:
          processor === 'SQUARE'
            ? "This hub's owner has not completed Square onboarding yet. Checkout is unavailable for booths with a revenue-share agreement until they do."
            : 'Card payments for booths with a revenue-share agreement run through Square. Connect Square to take this payment.',
      };
    }

    // 2026-09-16 fix (ADR-123 §5 item 1 / §9): hubOwnerReady above only proves the cached
    // flags look right -- it cannot see whether the ADDITIONAL_RECIPIENTS scope was actually
    // granted. Live-check it here, once per checkout attempt (not cached -- a scope grant
    // can also be revoked later, e.g. if the hub owner disconnects/reconnects Square with a
    // narrower consent). Fails closed: any resolution/introspection error blocks the leg
    // with the same actionable message a missing scope gets, never lets an unverifiable
    // token through silently.
    if (processor === 'SQUARE' && hubOwnerOrganizer?.id) {
      let hasAllocationScope = false;
      try {
        const hubOwnerToken = await resolveOrganizerSquareAccessToken({
          id: hubOwnerOrganizer.id,
          squareMerchantId: hubOwnerOrganizer.squareMerchantId ?? null,
          squareOnboarded: !!hubOwnerOrganizer.squareOnboarded,
        });
        const grantedScopes = await getSquareGrantedScopes(hubOwnerToken);
        hasAllocationScope = grantedScopes.includes(SQUARE_ADDITIONAL_RECIPIENTS_SCOPE);
      } catch (err) {
        console.warn(
          '[vendorBoothCartController] computeLegFeeSplit: failed to verify hub owner Square OAuth scopes -- blocking leg (fail closed):',
          err
        );
      }
      if (!hasAllocationScope) {
        return {
          blocked: true,
          reason:
            "This hub's owner needs to reconnect Square (their existing connection predates a permission FindA.Sale now requires for revenue-share payouts). Checkout is unavailable for booths with a revenue-share agreement until they do.",
        };
      }
    }
  }

  const revenueShareCents = Math.round(amountCents * (clampedRevenueSharePercent / 100));
  // cashierBonusCents is added into the SAME total the function returns as the hub-side
  // cut, so application_fee_amount = platformFeeCents + hubOwnerShareCents at both call
  // sites needs no changes -- it already sums whatever this function returns.
  const hubOwnerShareCents = revenueShareCents + cashierBonusCents;
  return {
    blocked: false,
    applicationFeeAmountCents: platformFeeCents + hubOwnerShareCents,
    hubOwnerShareCents,
    cashierBonusCents,
  };
}

// transferHubOwnerShareForLeg / settleHubOwnerReversalForLeg (the Stripe platform -> hub-owner Transfer and
// its refund reversal) were removed with Stripe on 2026-11-04. A Square leg's hub-owner share is settled at
// authorize time through app_fee_allocations (ADR-123, squareVendorBoothCartService.ts); a leg that missed
// that allocation goes through the manual HubOwnerShareManualPayout flow
// (vendorBoothSettlementController.ts recordHubOwnerShareManualPayout).

/**
 * Vendor Booth Payments — Roaming Multi-Booth Cart (2026-07-07)
 * ADR-015 (base cart mechanic, clones posPaymentController.confirmPaymentRequest's
 * Stripe pattern) + ADR-016 (distributed vendor payouts happen at settlement time,
 * not at charge time — the cart charge itself is unchanged: one PaymentIntent on
 * the organizer's stripeConnectId) + ADR-017 (assertBoothCartCheckoutAllowed guard,
 * server-side PaymentIntent re-verification before creating completion rows).
 *
 * Decision log 2026-07-07: add-items REJECTS both non-CONFIRMED booths AND
 * unclaimed (userId IS NULL) booths — the cheapest fix for the wash-trade blind
 * spot an unclaimed booth otherwise represents.
 */

/**
 * POST /api/organizer/hubs/:hubId/cart/start
 * Cashier (TeamMember JWT or X-Booth-Token) opens a BoothCartTransaction.
 * requireBoothTokenOrTeamMember() must run before this and populate req.boothAuth.
 */
export const startBoothCart = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const hub = await prisma.saleHub.findUnique({ where: { id: hubId }, select: { id: true, isActive: true } });
    if (!hub) return res.status(404).json({ error: 'Hub not found' });
    // FIX (2026-08-31, live-confirmed gap): a closed market's register could still open a
    // brand-new cart with no warning at all. Block at the earliest possible point.
    if (!hub.isActive) {
      return res.status(403).json({ error: 'This market has been closed and can no longer accept payments.' });
    }

    // Refresh-during-sale fix (2026-08-01, live bug): a page refresh mid-sale used to
    // always create a brand-new PENDING cart, orphaning the previous one -- its RESERVED
    // items never got released (no cashier session left to /cancel it), so they vanished
    // from the visible cart AND from search (which only shows AVAILABLE items) forever.
    // Find-or-reuse this identity's existing PENDING cart on this hub before creating a
    // new one. 200 (not 201) signals "reused" to callers that care to distinguish.
    const identityWhere =
      req.boothAuth.type === 'TEAM_MEMBER' ? { cashierTeamMemberId: req.boothAuth.teamMemberId, cashierBoothId: null } :
      req.boothAuth.type === 'BOOTH' ? { cashierBoothId: req.boothAuth.vendorBoothId, cashierTeamMemberId: null } :
      { cashierTeamMemberId: null, cashierBoothId: null }; // HUB_OWNER

    const existing = await prisma.boothCartTransaction.findFirst({
      where: { hubId, status: 'PENDING', ...identityWhere },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) return res.status(200).json(existing);

    const cart = await prisma.boothCartTransaction.create({
      data: {
        hubId,
        // A HUB_OWNER cart stores null in BOTH columns. That is deliberate and it is a
        // legal row: schema.prisma:5641-5644 makes both FKs optional. The owner has no
        // TeamMember row to reference and is not a vendor, so writing either id would be
        // false. The owner is still a protected party in the fraud guard -- it derives
        // the hub organizer's User from hubId alone (checkoutGuard.ts:456-459), not from
        // cashierTeamMemberId.
        cashierTeamMemberId: req.boothAuth.type === 'TEAM_MEMBER' ? req.boothAuth.teamMemberId : null,
        cashierBoothId: req.boothAuth.type === 'BOOTH' ? req.boothAuth.vendorBoothId : null,
        status: 'PENDING',
        boothsRepresented: [],
      },
    });

    return res.status(201).json(cart);
  } catch (error) {
    console.error('[startBoothCart] Error:', error);
    return res.status(500).json({ error: 'Failed to start cart' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/items
 * Add item(s) to the cart. Server resolves each item's booth membership DYNAMICALLY
 * (2026-07-24 rework, Patrick's decision -- see claude_docs/feature-notes for the
 * contract): an Item no longer needs a pre-set vendorBoothId tag. Instead, the
 * item's owner (Item.organizerId -- denormalized, stays populated even for
 * saleId-null "persistent inventory" items, unlike going through Sale.organizerId)
 * is resolved to their User, and we check whether that User holds a CONFIRMED
 * VendorBooth at THIS hub. Under Patrick's mall-only-earns-a-cut-through-its-own-POS
 * model, this is the one and only place that decision gets enforced -- a vendor's
 * item sold any other way (their own Terminal/online checkout, eBay, Facebook)
 * never reaches this function, so the mall correctly gets no cut on it.
 *
 * Item.vendorBoothId is still WRITTEN here (as part of the RESERVED update below)
 * so every downstream consumer (resolveBoothLegItems, the cancel path) keeps
 * working completely unchanged -- it's now a derived, reservation-scoped value
 * instead of something a vendor/organizer pre-sets, not a dead field.
 *
 * Rejects items whose status !== 'AVAILABLE', OR whose owner has no CONFIRMED
 * VendorBooth at this hub at all (covers: not a vendor here, booth at a different
 * hub, booth not yet CONFIRMED, booth unclaimed -- VendorBooth.userId IS NULL rows
 * can never match this query since we search FOR a specific non-null userId, so
 * the 2026-07-07 "unclaimed booths hard-blocked" invariant holds for free with no
 * separate check needed). All reasons collapse to the same generic strings as
 * before so no distinct signal is ever leaked to the caller.
 * Body: { itemIds: string[] }
 */
export const addBoothCartItems = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    const { itemIds: rawItemIds, bulkLines: rawBulkLines, packLines: rawPackLines } = req.body as { itemIds?: string[]; bulkLines?: unknown; packLines?: unknown };
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    // ADR-136 Addendum B (#659): lot lines are { itemId, quantity, amount? } in bulkLines. The server prices them; amount is only a check.
    // ADR-136 Addendum E (#659): a lot with a pack size goes in as packLines { itemId, packs, amount? }; the server prices them.
    let lotRequests: ReturnType<typeof parseBulkLineRequests>;
    let packRequests: ReturnType<typeof parsePackLineRequests>;
    try {
      lotRequests = parseBulkLineRequests(rawBulkLines);
      packRequests = parsePackLineRequests(rawPackLines);
    } catch (lotErr) {
      if (isBulkLotError(lotErr)) return res.status(lotErr.status).json({ error: lotErr.message, code: lotErr.code });
      throw lotErr;
    }
    const plainItemIds: string[] = Array.isArray(rawItemIds) ? rawItemIds : [];
    if (plainItemIds.length === 0 && lotRequests.length === 0 && packRequests.length === 0) {
      return res.status(400).json({ error: 'itemIds is required and must be a non-empty array' });
    }
    if (lotRequests.length + packRequests.length > 0 && !isBulkLotsEnabled()) {
      return res.status(404).json({ error: BULK_LOT_MESSAGES.BULK_DISABLED, code: 'BULK_DISABLED' });
    }
    if (
      lotRequests.some((r) => plainItemIds.includes(r.itemId)) ||
      packRequests.some((r) => plainItemIds.includes(r.itemId) || lotRequests.some((l) => l.itemId === r.itemId))
    ) {
      return res.status(400).json({ error: BULK_LOT_MESSAGES.BULK_VALIDATION, code: 'BULK_VALIDATION' });
    }
    const itemIds: string[] = [...plainItemIds, ...lotRequests.map((r) => r.itemId), ...packRequests.map((r) => r.itemId)];

    // Fix 2 (2026-08-01): the hub's own organizerId, so an item belonging to the hub
    // OWNER (not a claimed vendor) can be recognized below and lazily routed to the
    // synthetic house booth instead of being rejected as "not a vendor here."
    const hub = await prisma.saleHub.findUnique({ where: { id: hubId }, select: { organizerId: true, isActive: true } });
    if (!hub) return res.status(404).json({ error: 'Hub not found' });
    // FIX (2026-08-31, live-confirmed gap): if the market is closed mid-session (cart was
    // started before close, items added after), block the add rather than let the cart grow.
    if (!hub.isActive) {
      return res.status(403).json({ error: 'This market has been closed and can no longer accept payments.' });
    }

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status !== 'PENDING') {
      return res.status(409).json({ error: `Cart is not open for edits (status: ${cart.status})` });
    }

    const items = await prisma.item.findMany({
      where: { id: { in: itemIds } },
      select: {
        id: true, title: true, price: true, status: true, organizerId: true, boothEligible: true, listingType: true,
        stockTotal: true, stockSold: true, // ADR-136 Addendum B: a lot line is priced and checked against these
      },
    });

    if (items.length !== itemIds.length) {
      return res.status(400).json({ error: 'One or more items not found' });
    }

    // Bulk lots (ADR-136, #659): a lot goes in the cart as a quantity line (bulkLines), never as a plain item id. Refuse
    // before anything is reserved. The lookup fails closed (503) while the flag is on.
    let lotIdSet: Set<string>;
    try {
      lotIdSet = await findBulkLotItemIds(prisma as unknown as BulkLotDb, itemIds, isBulkLotsEnabled());
    } catch (lotErr) {
      if (isBulkLotError(lotErr)) return res.status(lotErr.status).json({ error: lotErr.message, code: lotErr.code });
      throw lotErr;
    }
    if (plainItemIds.some((id) => lotIdSet.has(id))) {
      return res.status(400).json({ error: BULK_LOT_MESSAGES.BULK_QUANTITY_REQUIRED, code: 'BULK_QUANTITY_REQUIRED' });
    }
    if (lotRequests.some((r) => !lotIdSet.has(r.itemId)) || packRequests.some((r) => !lotIdSet.has(r.itemId))) {
      return res.status(409).json({ error: BULK_LOT_MESSAGES.BULK_NOT_LOT, code: 'BULK_NOT_LOT' });
    }
    // ADR-136 Addendum E (#659): a lot with a pack size is sold in whole packs only (no free quantity here), and a pack line needs a
    // lot that has a pack size. The pack size lookup fails closed (503) while the flag is on.
    let packSizes = new Map<string, number | null>();
    if (lotRequests.length + packRequests.length > 0) {
      try {
        packSizes = await loadLotPackSizes(prisma as unknown as BulkLotDb, Array.from(lotIdSet), isBulkLotsEnabled());
        assertLotLinesMatchPacks({ freeItemIds: lotRequests.map((r) => r.itemId), packItemIds: packRequests.map((r) => r.itemId), packSizes });
      } catch (lotErr) {
        if (isBulkLotError(lotErr)) return res.status(lotErr.status).json({ error: lotErr.message, code: lotErr.code });
        throw lotErr;
      }
    }

    // Batch-resolve each item's owning organizer to the booth that sells for them in this hub (the same helper consignor price tags use).
    const boothByOrganizerId = await resolveBoothsForOrganizers(
      hubId,
      hub.organizerId,
      items.map((i) => i.organizerId).filter((id): id is string => !!id)
    );

    const rejected: Array<{ itemId: string; reason: string; message?: string }> = [];
    const accepted: Array<{ id: string; title: string; price: number | null; vendorBoothId: string }> = [];
    const acceptedLots: Array<{ item: (typeof items)[number]; vendorBoothId: string }> = [];

    for (const item of items) {
      if (item.status !== 'AVAILABLE') {
        rejected.push({ itemId: item.id, reason: 'ITEM_NOT_AVAILABLE' });
        continue;
      }
      // Fix 2 (2026-08-01): an item owned by the hub itself resolves to the synthetic house booth inside the helper.
      const booth = item.organizerId ? boothByOrganizerId.get(item.organizerId) : undefined;
      if (!booth) {
        rejected.push({ itemId: item.id, reason: 'ITEM_NOT_AVAILABLE' });
        continue;
      }
      if (lotIdSet.has(item.id)) {
        acceptedLots.push({ item, vendorBoothId: booth.id });
        continue;
      }
      if (item.listingType === 'AUCTION') {
        rejected.push({ itemId: item.id, reason: 'AUCTION_ITEM', message: `"${item.title}" is an auction item. It is sold to the highest bidder, not at the register.` });
        continue;
      }
      if (!(Math.round((item.price ?? 0) * 100) > 0)) {
        rejected.push({ itemId: item.id, reason: 'ITEM_HAS_NO_PRICE', message: `"${item.title}" has no price. Set a price first, then add it to the cart.` });
        continue;
      }
      accepted.push({ id: item.id, title: item.title, price: item.price, vendorBoothId: booth.id });
    }

    if (accepted.length === 0 && acceptedLots.length === 0) {
      return res.status(409).json({ error: rejected.find((r) => r.message)?.message ?? 'No items could be added to the cart', rejected });
    }

    const acceptedCents = accepted.reduce((sum, i) => sum + Math.round((i.price ?? 0) * 100), 0);
    const acceptedBoothIds = Array.from(new Set(accepted.map((i) => i.vendorBoothId)));

    // Reserve items against this cart so a second concurrent cart can't also grab
    // them, AND persist BOTH the resolved vendorBoothId and this cart's own id.
    // boothCartTransactionId (P0 fix, 2026-07-28) is what makes a reservation
    // cart-scoped: resolveBoothLegItems and the cancel path below now key off it, so a
    // second cart on the same hub can never sum or release this cart's items.
    // Each write only matches an item that is still AVAILABLE, in the same transaction as the cart
    // update: the status read above may be stale. (AVAILABLE alone means "in no cart". A multi-unit
    // item keeps the id of the last cart that sold one of its units, so that column proves nothing.)
    const reserveAccepted = async (tx: any) => {
      const taken: Array<{ id: string; title: string }> = [];
      for (const i of [...accepted].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        const claim = await tx.item.updateMany({
          where: { id: i.id, status: 'AVAILABLE' },
          data: { status: 'RESERVED', vendorBoothId: i.vendorBoothId, boothCartTransactionId: cart.id },
        });
        if (claim.count !== 1) taken.push({ id: i.id, title: i.title });
      }
      if (taken.length > 0) throw new ItemsTakenError(taken);
    };
    const answerAddConflict = async (err: unknown) => {
      if (err instanceof ItemsTakenError) {
        return res.status(409).json({
          error: `No longer available: ${err.items.map((i) => `"${i.title}"`).join(', ')}. Another sale took ${err.items.length === 1 ? 'it' : 'them'} first. Nothing was added.`,
          code: 'ITEMS_TAKEN',
          rejected: [...rejected, ...err.items.map((i) => ({ itemId: i.id, reason: 'ITEM_NOT_AVAILABLE' }))],
        });
      }
      if (err instanceof CartNotOpenError) {
        const freshCart = await prisma.boothCartTransaction.findFirst({ where: { id: cart.id } });
        return res.status(409).json({ error: `Cart is not open for edits (status: ${freshCart?.status ?? 'unknown'})` });
      }
      throw err;
    };

    // ADR-136 Addendum B (#659): take the cards for each lot line and update the cart in ONE transaction. The cart update is a
    // compare-and-swap on PENDING; if checkout started meanwhile it throws and every card goes back.
    let addedLotLines: Awaited<ReturnType<typeof reserveCartLotLines>>['added'] = [];
    if (acceptedLots.length > 0) {
      try {
        const reserved = await reserveCartLotLines(
          prisma as unknown as CartLotDb,
          { sell: (tx, id, units) => sellItemUnitsInTransaction(tx, id, units) },
          {
            cartId: cart.id,
            // Pack lines are priced by the server from the lot's pack size (planPackLine); `amount` is only a check.
            requests: toCartLotRequests({
              lots: acceptedLots.map((l) => ({
                item: { id: l.item.id, price: l.item.price, status: l.item.status, stockTotal: l.item.stockTotal, stockSold: l.item.stockSold },
                vendorBoothId: l.vendorBoothId,
              })),
              freeRequests: lotRequests,
              packRequests,
              packSizes,
            }),
          },
          async (tx, added) => {
            await reserveAccepted(tx);
            await addToOpenCart(tx, cart.id, acceptedCents + added.totalCents, [...acceptedBoothIds, ...added.vendorBoothIds]);
          }
        );
        addedLotLines = reserved.added;
        for (const r of reserved.rejected) rejected.push({ itemId: r.itemId, reason: r.code });
      } catch (lotErr) {
        return await answerAddConflict(lotErr);
      }
      for (const l of addedLotLines) notifyLotStockChanged(l.itemId, 'hub cart line added');
      if (accepted.length === 0 && addedLotLines.length === 0) {
        return res.status(409).json({ error: 'No items could be added to the cart', rejected });
      }
    }

    // With lot lines, the plain items and the cart were already written in the transaction above.
    let updated;
    if (addedLotLines.length > 0) {
      updated = await prisma.boothCartTransaction.findFirstOrThrow({ where: { id: cart.id } });
    } else {
      try {
        updated = await prisma.$transaction(async (tx) => {
          await reserveAccepted(tx);
          return addToOpenCart(tx, cart.id, acceptedCents, acceptedBoothIds);
        });
      } catch (addErr) {
        return await answerAddConflict(addErr);
      }
    }

    return res.status(200).json({
      cart: updated,
      accepted: accepted.map((i) => ({ itemId: i.id, title: i.title, price: i.price })),
      acceptedLines: addedLotLines.map((l) => {
        const size = packSizes.get(l.itemId);
        return { lineId: l.lineId, itemId: l.itemId, quantity: l.quantity, lineCents: l.lineCents, ...(typeof size === 'number' ? { packSize: size, packs: Math.round(l.quantity / size) } : {}) };
      }),
      rejected,
    });
  } catch (error) {
    console.error('[addBoothCartItems] Error:', error);
    return res.status(500).json({ error: 'Failed to add items to cart' });
  }
};

/**
 * DELETE /api/organizer/hubs/:hubId/cart/:cartTransactionId/items/:itemId
 * Releases one RESERVED item back to AVAILABLE and removes it from this cart.
 * Only allowed while the cart is still PENDING (mirrors addBoothCartItems's own
 * status guard) -- once checkout has started (IN_PROGRESS or later), a leg may
 * already reference this item's booth, so removal is not safe/supported here.
 * Mirrors addBoothCartItems's reservation write exactly (status, vendorBoothId,
 * boothCartTransactionId -- confirmed those are the only three fields that write
 * sets) so the release is fully symmetric with the reservation.
 */
export const removeBoothCartItem = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId, itemId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status !== 'PENDING') {
      return res.status(409).json({ error: `Cart is not open for edits (status: ${cart.status})` });
    }

    // ADR-136 Addendum B (#659): itemId may name a bulk lot with lines in this cart. Remove one line (?lineId=) or all of them,
    // return the cards, and update the cart, in one transaction (a compare-and-swap on PENDING; if checkout started it rolls back).
    const lotLinesHere = (await readCartLotLines(cart.id)).filter((l) => l.itemId === itemId);
    if (lotLinesHere.length > 0) {
      const lineId = typeof req.query?.lineId === 'string' && req.query.lineId.length > 0 ? req.query.lineId : null;
      try {
        const removedLot = await removeCartLotLines(prisma as unknown as CartLotDb, { cartId: cart.id, itemId, lineId }, async (tx, r) => {
          const plainBooths: Array<{ vendorBoothId: string | null }> = await tx.item.findMany({
            where: { boothCartTransactionId: cart.id, status: 'RESERVED' },
            select: { vendorBoothId: true },
            distinct: ['vendorBoothId'],
          });
          const lotBooths: Array<{ vendorBoothId: string | null }> = await tx.boothCartBulkLine.findMany({
            where: { boothCartTransactionId: cart.id, status: 'RESERVED' },
            select: { vendorBoothId: true },
            distinct: ['vendorBoothId'],
          });
          const tagBoothIdsHere = (await readCartTagLines(cart.id)).map((l) => l.vendorBoothId);
          const stillRepresented = Array.from(new Set([...[...plainBooths, ...lotBooths].map((b) => b.vendorBoothId).filter((id): id is string => !!id), ...tagBoothIdsHere]));
          const cas = await tx.boothCartTransaction.updateMany({
            where: { id: cart.id, status: 'PENDING' },
            data: { boothsRepresented: stillRepresented, totalAmount: { decrement: r.cents / 100 } },
          });
          if (cas.count !== 1) throw new CartNotOpenError();
        });
        notifyLotStockChanged(itemId, 'hub cart line removed');
        let updatedAfterLot = await prisma.boothCartTransaction.findFirstOrThrow({ where: { id: cart.id } });
        if (Number(updatedAfterLot.totalAmount) < 0) {
          updatedAfterLot = await prisma.boothCartTransaction.update({ where: { id: cart.id }, data: { totalAmount: 0 } });
        }
        return res.status(200).json({ removed: true, cart: updatedAfterLot, removedLines: removedLot.lines, removedCards: removedLot.cards });
      } catch (lotErr) {
        if (lotErr instanceof CartNotOpenError) {
          const freshCart = await prisma.boothCartTransaction.findFirst({ where: { id: cart.id } });
          return res.status(409).json({ error: `Cart is not open for edits (status: ${freshCart?.status ?? 'unknown'})` });
        }
        if (isBulkLotError(lotErr) && lotErr.code === 'BULK_NOT_FOUND') return res.status(404).json({ error: 'Item is not reserved in this cart' });
        throw lotErr;
      }
    }

    const item = await prisma.item.findFirst({
      where: { id: itemId, status: 'RESERVED', boothCartTransactionId: cart.id },
      select: { id: true, price: true, vendorBoothId: true },
    });
    if (!item) return res.status(404).json({ error: 'Item is not reserved in this cart' });

    // P1 TOCTOU/lost-update fix (findasale-hacker adversarial pass, 2026-08-01).
    // Three races closed here, all requiring only the ALREADY-authorized cart owner
    // (no cross-tenant IDOR -- callerOwnsCart above already proved that), so this is
    // hardening against racing-yourself / double-fire, not a new attacker surface:
    //
    // 1) Money correctness (item release vs. checkout start): the PENDING checks
    //    above are plain reads. Without a re-check at write time, a concurrent
    //    authorizeBoothCart*Leg call could flip this cart PENDING -> IN_PROGRESS
    //    (beginCartCheckout) and read this item as still RESERVED into a leg's
    //    amountCents, while THIS request's release still lands, unreserving the item
    //    (and freeing it for resale) even though the shopper's card is about to be
    //    authorized/captured for it. Guarding the final cart write with the SAME
    //    conditional-updateMany CAS idiom beginCartCheckout/captureBoothCart already
    //    use (`status: 'PENDING'` in the WHERE, count checked after) -- and reverting
    //    the item release if the CAS loses -- closes the common case: once
    //    beginCartCheckout's flip has landed, this request's own final write fails
    //    and the item is put back to RESERVED before this handler returns, so any
    //    authorize call that reads it afterward sees it correctly still reserved.
    //
    // 2) Double-removal (two racing calls for the SAME item): item release is now a
    //    conditional updateMany keyed on `status: 'RESERVED'` (not a plain update by
    //    id), so a second racer that already lost the initial findFirst-style read
    //    still can't double-decrement the cart if it somehow reaches this point --
    //    it gets count 0 and a 409, matching this file's existing claim-key idiom
    //    (e.g. authorizeBoothCartTerminalLeg's BoothCartLeg claim).
    //
    // 3) Lost update on cart.boothsRepresented/totalAmount (two racing calls for
    //    DIFFERENT items in the same cart): the old code diffed against a `cart`
    //    snapshot read at the TOP of the request, so the second call to commit could
    //    silently overwrite the first call's change with a stale value. totalAmount
    //    now uses Prisma's atomic `decrement` (a single `SET total = total - x` at
    //    the DB layer, safe under any interleaving) instead of a precomputed value.
    //    boothsRepresented is now re-derived from a LIVE query of this cart's
    //    currently-RESERVED items (same live-query style this function already used
    //    for `stillHasBoothItems` below), not filtered off the stale snapshot, so a
    //    concurrent sibling call's change is never clobbered.
    const releaseClaim = await prisma.item.updateMany({
      where: { id: item.id, status: 'RESERVED', boothCartTransactionId: cart.id },
      data: {
        status: 'AVAILABLE',
        vendorBoothId: null,
        boothCartTransactionId: null,
        // ADR cashier-discretionary-discount (2026-09-25): clear the cart-scoped
        // discretion scratch columns on cart exit -- same "no new cleanup surface,
        // extend the paths that already reset cart-transient state" instruction as
        // boothCartTransactionId above. A re-add starts discretion fresh at 0, which is
        // correct: it prevents a stale discount surviving a remove-then-re-add with a
        // since-changed price.
        pendingCashierDiscretionAppliedCents: 0,
        pendingCashierDiscretionAppliedByType: null,
        pendingCashierDiscretionAppliedById: null,
      },
    });
    if (releaseClaim.count !== 1) {
      return res.status(409).json({ error: 'Item is not reserved in this cart (concurrent request)' });
    }

    const remainingBooths = await prisma.item.findMany({
      where: { boothCartTransactionId: cart.id, status: 'RESERVED' },
      select: { vendorBoothId: true },
      distinct: ['vendorBoothId'],
    });
    // A consignor price tag keeps its booth in the cart even when no item of that booth is left.
    const tagBoothIds = (await readCartTagLines(cart.id)).map((l) => l.vendorBoothId);
    const newBoothsRepresented = Array.from(
      new Set([...remainingBooths.map((b) => b.vendorBoothId).filter((id): id is string => !!id), ...tagBoothIds])
    );

    const cas = await prisma.boothCartTransaction.updateMany({
      where: { id: cart.id, status: 'PENDING' },
      data: { boothsRepresented: newBoothsRepresented, totalAmount: { decrement: item.price || 0 } },
    });
    if (cas.count !== 1) {
      // Lost the race to a concurrent checkout-start (beginCartCheckout already
      // flipped this cart to IN_PROGRESS). Revert the release above so the item
      // stays correctly RESERVED/attributed to its booth for whatever leg is now
      // being authorized against it, exactly as if this request had arrived a
      // moment earlier and simply hit the (still real, still enforced) PENDING
      // check at the top of this handler.
      await prisma.item.updateMany({
        where: { id: item.id, status: 'AVAILABLE', boothCartTransactionId: null },
        data: { status: 'RESERVED', vendorBoothId: item.vendorBoothId, boothCartTransactionId: cart.id },
      });
      const freshCart = await prisma.boothCartTransaction.findFirst({ where: { id: cart.id } });
      return res.status(409).json({ error: `Cart is not open for edits (status: ${freshCart?.status ?? 'unknown'})` });
    }

    let updated = await prisma.boothCartTransaction.findFirstOrThrow({ where: { id: cart.id } });
    if (Number(updated.totalAmount) < 0) {
      // Defense-in-depth floor: decrement is atomic and correct under concurrency,
      // but can only floor at 0 as a follow-up write, not inline -- guards against
      // totalAmount ever going negative if it was already inconsistent with the
      // live RESERVED-items sum for any other reason.
      updated = await prisma.boothCartTransaction.update({ where: { id: cart.id }, data: { totalAmount: 0 } });
    }

    return res.status(200).json({ removed: true, cart: updated });
  } catch (error) {
    console.error('[removeBoothCartItem] Error:', error);
    return res.status(500).json({ error: 'Failed to remove item from cart' });
  }
};

/**
 * PATCH /api/organizer/hubs/:hubId/cart/:cartTransactionId/items/:itemId/discretion
 * Body: { requestedPercent: number } -- 0-10, a PERCENT of the item's CURRENT price.
 * ADR cashier-discretionary-discount (2026-09-25): sets (or clears, with
 * requestedPercent: 0) this item's cart-scoped discretionary discount. Same booth/team
 * auth middleware and cart-ownership/PENDING-only guards as addBoothCartItems/
 * removeBoothCartItem above -- edits are only allowed before checkout has started.
 *
 * SERVER NEVER TRUSTS A CLIENT-SUPPLIED CENTS/DOLLAR AMOUNT: only a requested PERCENT is
 * accepted, and resolveCashierDiscretion (cashierDiscretionService.ts) resolves it to
 * cents from a FRESH read of this item's live price/originalPrice, then clamps to the
 * freshly-computed cap -- the same clamp resolveBoothLegItems re-runs again at
 * authorize/capture time, so a markdown firing in between can only ever shrink what
 * actually gets applied, never leave a stale over-cap amount in place.
 */
export const setBoothCartItemDiscretion = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId, itemId } = req.params;
    const { requestedPercent } = req.body as { requestedPercent?: number };
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    if (typeof requestedPercent !== 'number' || !Number.isFinite(requestedPercent)) {
      return res.status(400).json({ error: 'requestedPercent is required and must be a number' });
    }

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status !== 'PENDING') {
      return res.status(409).json({ error: `Cart is not open for edits (status: ${cart.status})` });
    }

    // FRESH read -- never trust anything the client sent about this item's price.
    const item = await prisma.item.findFirst({
      where: { id: itemId, status: 'RESERVED', boothCartTransactionId: cart.id },
      select: { id: true, price: true, originalPrice: true },
    });
    if (!item) return res.status(404).json({ error: 'Item is not reserved in this cart' });

    const discretionActor = resolveDiscretionActor(req.boothAuth);
    const resolution = await resolveCashierDiscretion({
      hubId,
      actorType: discretionActor.actorType,
      actorTeamMemberId: discretionActor.actorTeamMemberId,
      actorBoothId: discretionActor.actorBoothId,
      item: { price: item.price, originalPrice: item.originalPrice },
      requestedPercent,
    });
    if (!resolution.ok) {
      return res.status(resolution.status).json({ error: resolution.message });
    }

    // Conditional updateMany (not a plain update-by-id) -- same CAS idiom this file's
    // other cart-item writes use, so a concurrent remove/re-add of this exact item can't
    // land a stale discretion write onto an item that has already left this cart.
    const claim = await prisma.item.updateMany({
      where: { id: item.id, status: 'RESERVED', boothCartTransactionId: cart.id },
      data: {
        pendingCashierDiscretionAppliedCents: resolution.appliedCents,
        pendingCashierDiscretionAppliedByType: resolution.appliedCents > 0 ? discretionActor.actorType : null,
        pendingCashierDiscretionAppliedById: resolution.appliedCents > 0 ? discretionActor.appliedById : null,
      },
    });
    if (claim.count !== 1) {
      return res.status(409).json({ error: 'Item is not reserved in this cart (concurrent request)' });
    }

    return res.status(200).json({
      itemId: item.id,
      appliedCents: resolution.appliedCents,
      maxDiscretionCents: resolution.cap.maxDiscretionCents,
      netPriceCents: Math.max(0, resolution.cap.currentCents - resolution.appliedCents),
      clamped: resolution.appliedCents < Math.round((resolution.cap.currentCents * requestedPercent) / 100),
    });
  } catch (error) {
    console.error('[setBoothCartItemDiscretion] Error:', error);
    return res.status(500).json({ error: 'Failed to set item discount' });
  }
};

/**
 * ADR-020 (2026-07-07, Patrick-approved same session): Standard-account migration.
 * Replaces the old single-PaymentIntent-per-cart model (`chargeBoothCart` /
 * `confirmBoothCart`, one Direct charge on the ORGANIZER's stripeConnectId, vendor
 * payouts settled later via Transfer) with a sequential per-booth model — one
 * PaymentIntent PER VENDOR BOOTH, each a Direct charge on THAT booth's own Standard
 * account (`stripeAccountId`). Terminal rail: authorize-all (one physical tap per
 * booth, `capture_method: 'manual'`), then capture-all together. QR/in-app rail:
 * one shared PaymentMethod (via a platform SetupIntent) cloned into each booth's
 * account and confirmed off_session, also `capture_method: 'manual'` so it can
 * converge on the SAME capture-all endpoint as the Terminal rail. Any leg that
 * can't be resolved cancels the whole cart (free, since nothing is captured until
 * every leg has authorized) — v1 behavior is whole-cart-cancel-and-restart, NOT
 * partial-capture/split-transaction (explicitly rejected by Patrick's sign-off).
 *
 * Cart-lock (checkoutGuard timing gap flagged in ADR-020): `assertBoothCartCheckoutAllowed`
 * runs exactly ONCE per cart, at the first leg's authorize call, inside
 * `beginCartCheckout` below. That same call atomically flips
 * `BoothCartTransaction.status` PENDING -> IN_PROGRESS via a conditional
 * `updateMany` (only matches a row still PENDING, so a race can't double-run the
 * guard or double-lock). `addBoothCartItems` above already rejects any cart whose
 * status isn't PENDING — so this status flip IS the cart lock; no separate schema
 * field was needed for it. `boothsRepresented` therefore can't change out from
 * under the guard's evaluation once charging starts.
 */

/**
 * The RESERVED items of ONE vendor booth that belong to THIS cart, and nothing else.
 *
 * P0 fix (findasale-hacker fix-and-reverify pass, 2026-07-28): this function took
 * `cartTransactionId` and never used it -- the query was `{ status: 'RESERVED',
 * vendorBoothId }`, i.e. EVERY item that booth had reserved anywhere on the hub. Two
 * concurrent carts holding items of the same booth therefore each summed BOTH carts'
 * items: cart-2 could charge its shopper for cart-1's goods and inflate the platform
 * fee and the hub owner's revenue-share cut along with it. The ambiguity the old
 * comment described is now closed by the explicit Item.boothCartTransactionId link
 * written at add-items time, so this filter is exact rather than best-effort.
 *
 * Callers: leg amounts (both rails), the cashier's booth summary, and the capture
 * finalize loop -- all of which must see the same, cart-exact set.
 */
async function resolveBoothLegItemsBase(cartTransactionId: string, boothsRepresented: string[], vendorBoothId: string) {
  if (!boothsRepresented.includes(vendorBoothId)) return [];
  const items = await prisma.item.findMany({
    where: { status: 'RESERVED', vendorBoothId, boothCartTransactionId: cartTransactionId },
    select: {
      id: true, price: true, title: true, vendorBoothId: true,
      // ADR cashier-discretionary-discount (2026-09-25): originalPrice + the cart-scoped
      // scratch columns needed to resolve each item's NET (post-discretion) price below.
      originalPrice: true,
      pendingCashierDiscretionAppliedCents: true,
      pendingCashierDiscretionAppliedByType: true,
      pendingCashierDiscretionAppliedById: true,
    },
  });
  // ADR cashier-discretionary-discount (2026-09-25) Dev Instruction 5: "at capture time,
  // defensively re-run computeCashierDiscretionCap against the LIVE item row and take
  // min(stored cents, fresh cap) -- closes the window where a markdown fires between
  // 'cashier sets discount' and 'checkout completes'." Done HERE, once, at the single
  // choke point every caller of this function already goes through (leg amountCents at
  // Square authorize, cash-rail capture, the booth summary, and finalizeCapturedLegs'
  // Purchase-row creation at true finalize time) -- so every consumer gets the fresh
  // clamp for free, with no separate re-run needed at each call site. This mirrors how
  // markdown itself already "composes for free": each call reads Item.price/
  // originalPrice live, so a markdown that fired since this item was reserved is picked
  // up automatically, same as it always has been.
  const plainLegItems = items.map((item) => {
    const cap = computeCashierDiscretionCap({ originalPrice: item.originalPrice, price: item.price });
    const storedAppliedCents = item.pendingCashierDiscretionAppliedCents || 0;
    const discretionAppliedCents = Math.max(0, Math.min(storedAppliedCents, cap.maxDiscretionCents));
    const netPriceCents = Math.max(0, cap.currentCents - discretionAppliedCents);
    return {
      ...item,
      discretionAppliedCents,
      discretionCap: cap,
      /** Final per-item price in cents, after markdown (item.price) AND cashier discretion, clamped fresh. */
      netPriceCents,
    };
  });

  // ADR-136 Addendum B (#659): the lot lines (N cards each) of this booth in this cart join the leg as pseudo items, priced at the
  // snapshot taken when the line was added. Every consumer of this function (booth summary, leg amounts on every rail, cash
  // capture, finalize) therefore sums lots and ordinary items the same way. A lot line has no cashier discretion (cap 0).
  const lotLines = await readCartLotLines(cartTransactionId, vendorBoothId);
  if (lotLines.length === 0) return plainLegItems.map((i) => ({ ...i, bulkLine: undefined as undefined | { lineId: string; quantity: number; pricePerThousandCents: number } }));
  const lotTitles = await prisma.item.findMany({ where: { id: { in: Array.from(new Set(lotLines.map((l) => l.itemId))) } }, select: { id: true, title: true } });
  const titleById = new Map(lotTitles.map((t) => [t.id, t.title]));
  const lotLegItems = lotLines.map((l) => ({
    id: l.itemId,
    price: l.lineCents / 100,
    title: titleById.get(l.itemId) ?? 'Bulk lot',
    vendorBoothId: l.vendorBoothId as string | null,
    originalPrice: l.lineCents / 100 as number | null,
    pendingCashierDiscretionAppliedCents: 0,
    pendingCashierDiscretionAppliedByType: null,
    pendingCashierDiscretionAppliedById: null,
    discretionAppliedCents: 0,
    discretionCap: { currentCents: l.lineCents, originalCents: l.lineCents, maxDiscretionCents: 0 } as ReturnType<typeof computeCashierDiscretionCap>,
    netPriceCents: l.lineCents,
    bulkLine: { lineId: l.lineId, quantity: l.quantity, pricePerThousandCents: l.pricePerThousandCents } as undefined | { lineId: string; quantity: number; pricePerThousandCents: number },
  }));
  return [...plainLegItems.map((i) => ({ ...i, bulkLine: undefined as undefined | { lineId: string; quantity: number; pricePerThousandCents: number } })), ...lotLegItems] as Array<
    (typeof plainLegItems)[number] & { bulkLine: undefined | { lineId: string; quantity: number; pricePerThousandCents: number } }
  >;
}

/**
 * The leg's items INCLUDING consignor price tags. A tag has no Item yet, so it joins as a pseudo item (id `tag:<nonce>`, `tagLine` set)
 * priced at the signed cents, with no discretion cap. Every caller (summary, leg amounts on every rail, cash capture, finalize) therefore
 * totals tags and goods the same way. A tag rides on the leg of the booth that belongs to the organizer who printed it (the house booth for the hub owner).
 */
async function resolveBoothLegItems(cartTransactionId: string, boothsRepresented: string[], vendorBoothId: string) {
  const base = await resolveBoothLegItemsBase(cartTransactionId, boothsRepresented, vendorBoothId);
  type LegItem = (typeof base)[number] & { tagLine: undefined | CartTagLine };
  const plain: LegItem[] = base.map((i) => ({ ...i, tagLine: undefined }));
  if (!boothsRepresented.includes(vendorBoothId)) return plain;
  const tagLines = await readCartTagLines(cartTransactionId, vendorBoothId);
  if (tagLines.length === 0) return plain;
  const tagItems = tagLines.map(
    (t) =>
      ({
        id: `tag:${t.nonce}`,
        price: t.priceCents / 100,
        title: formatTagTitle(t.priceCents),
        vendorBoothId: t.vendorBoothId as string | null,
        originalPrice: t.priceCents / 100,
        pendingCashierDiscretionAppliedCents: 0,
        pendingCashierDiscretionAppliedByType: null,
        pendingCashierDiscretionAppliedById: null,
        discretionAppliedCents: 0,
        discretionCap: { currentCents: t.priceCents, originalCents: t.priceCents, maxDiscretionCents: 0 },
        netPriceCents: t.priceCents,
        bulkLine: undefined,
        tagLine: t,
      }) as unknown as LegItem
  );
  return [...plain, ...tagItems];
}

/**
 * Runs the checkout guard exactly once per cart (on the FIRST leg, whichever rail),
 * and atomically locks the cart (PENDING -> IN_PROGRESS) so `addBoothCartItems`
 * rejects further edits from this point on. Idempotent for subsequent legs of the
 * same cart: if the cart is already IN_PROGRESS, this is a no-op (guard already ran).
 * Throws CheckoutGuardError (caller must 403) or a plain Error for cart-state issues.
 */
/**
 * Every booth in the cart that still has something to pay must be able to take a card, BEFORE a shopper is asked for theirs
 * (2026-12-30). This used to surface only after the card was entered, saved and used up, and the cart was then closed. The
 * same rules as authorizeBoothCartSquareLegs, and the sign-in is really resolved (and renewed when due), so one that Square
 * refuses is caught here too. Null when every booth can.
 */
async function findCardRefusal(cart: {
  id: string;
  boothsRepresented: string[];
  cashierBoothId: string | null;
}): Promise<{ vendorBoothId: string; message: string } | null> {
  const [booths, legs] = await Promise.all([
    prisma.vendorBooth.findMany({
      where: { id: { in: cart.boothsRepresented } },
      include: { hub: { select: { organizer: { select: { id: true, squareMerchantId: true, subscriptionTier: true, stripeConnectId: true, stripeOnboarded: true, stripeAccountType: true, squareOnboarded: true, squareLocationId: true } } } } },
    }),
    prisma.boothCartLeg.findMany({
      where: { cartTransactionId: cart.id, status: { in: ['PENDING', 'REQUIRES_CAPTURE', 'CAPTURED'] } },
      select: { vendorBoothId: true },
    }),
  ]);
  const covered = new Set(legs.map((l) => l.vendorBoothId));
  const open = booths.filter((b) => !covered.has(b.id));
  const states = await loadBoothSquareStates(open.map((b) => b.id));
  for (const booth of open) {
    const items = await resolveBoothLegItems(cart.id, cart.boothsRepresented, booth.id);
    if (items.length === 0) continue; // everything from this booth was taken off again
    let state = states.get(booth.id) ?? 'NOT_CONNECTED';
    if (state === 'CONNECTED') {
      try {
        await resolveVendorBoothSquareAccessToken(booth);
      } catch (err) {
        if (!(err instanceof SquareBoothOnboardingIncompleteError)) throw err;
        state = 'RECONNECT';
      }
    }
    const refusal = boothCardRefusal(booth, state);
    if (refusal) return { vendorBoothId: booth.id, message: refusal };

    const feeSplit = await computeLegFeeSplit({
      amountCents: items.reduce((sum, i) => sum + i.netPriceCents, 0),
      revenueSharePercent: currentRevenueShare(booth),
      processor: 'SQUARE',
      hubOwnerOrganizer: booth.hub.organizer,
      cartCashierBoothId: cart.cashierBoothId,
      legOwnerVendorBoothId: booth.id,
      legOwnerIsHubOwnerBooth: booth.isHubOwnerBooth,
    });
    if (feeSplit.blocked) return { vendorBoothId: booth.id, message: feeSplit.reason };
  }
  return null;
}

async function beginCartCheckout(params: {
  cart: { id: string; hubId: string; status: string; boothsRepresented: string[] };
  hubId: string;
  cashierTeamMemberId?: string | null;
  cashierBoothId?: string | null;
  context: string;
}): Promise<void> {
  const { cart, hubId, cashierTeamMemberId, cashierBoothId, context } = params;

  if (cart.status === 'IN_PROGRESS') return; // guard already ran for an earlier leg in this cart

  if (cart.status !== 'PENDING') {
    throw new Error(`CART_NOT_CHARGEABLE:${cart.status}`);
  }

  // FIX (2026-08-31, S-EXT-CRAIGSLIST-QA session, live-confirmed gap): SaleHub.isActive was
  // never checked anywhere in this file -- a closed market's register could still authorize
  // and capture real charges. This is the single choke point for all three payment rails
  // (terminal + QR both call this directly; cash capture calls it too, see
  // captureBoothCartCash below), so one check here closes the gap for all of them at the
  // authorize step. captureBoothCart (the separate post-authorize capture step for the
  // terminal/QR rails) has its own direct check for the narrower authorize->capture window --
  // see its own isActive check below.
  const hubForActiveCheck = await prisma.saleHub.findUnique({ where: { id: hubId }, select: { isActive: true } });
  if (!hubForActiveCheck || !hubForActiveCheck.isActive) {
    throw new CheckoutGuardError('This market has been closed and can no longer accept payments.');
  }

  // Consignor price tags: re-verify before the cart locks and before any money moves.
  await assertCartTagLinesStillValid({ id: cart.id, hubId });

  await assertBoothCartCheckoutAllowed({
    // No buyer id is passed, deliberately -- see the note on the same call inside
    // captureBoothCart. A booth cart has no authenticated shopper identity, and the
    // cashier's assertion about who the shopper is was never evidence of anything.
    hubId,
    cartTransactionId: cart.id,
    boothsRepresented: cart.boothsRepresented,
    cashierTeamMemberId,
    cashierBoothId,
    prisma,
    context,
  });

  // Conditional update — only matches a row still PENDING. A second concurrent
  // call (e.g. two legs racing in) either gets count 1 (it wins the lock, but the
  // guard above already ran redundantly for both — acceptable, guard is read-only
  // and idempotent) or count 0 (someone else already locked it — treat as success,
  // not an error, since the net effect — locked + guard passed — is the same).
  await prisma.boothCartTransaction.updateMany({
    where: { id: cart.id, status: 'PENDING' },
    data: { status: 'IN_PROGRESS' },
  });
}

/**
 * GET /api/organizer/hubs/:hubId/cart/:cartTransactionId/booth-summary
 * Per-booth subtotal breakdown for the cashier's sequential tap UI ("tap for
 * Booth A — $23.00", "tap for Booth B — $41.00", ...) and for the QR rail's
 * per-leg amount resolution. Also reports each booth's onboarding readiness
 * (stripeAccountType === 'standard' && stripeOnboarded) so the frontend can
 * surface a clear error before the cashier starts tapping.
 */
export const getBoothCartSummary = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });

    const booths = await prisma.vendorBooth.findMany({
      where: { id: { in: cart.boothsRepresented } },
      select: { id: true, vendorName: true, boothNumber: true, stripeAccountId: true, stripeAccountType: true, stripeOnboarded: true },
    });

    const legs = await prisma.boothCartLeg.findMany({ where: { cartTransactionId: cart.id } });
    const legsByBooth = new Map(legs.map((l) => [l.vendorBoothId, l]));

    // ADR cashier-discretionary-discount (2026-09-25): cart-level "can this cashier
    // apply a discount AT ALL" flag, so the frontend can decide whether to render the
    // per-item "Discount" control at all without a client-side guess. HUB_OWNER always
    // true; TEAM_MEMBER/BOOTH depend on an enabled CashierDiscretionGrant for this hub.
    const discretionActor = resolveDiscretionActor(req.boothAuth);
    const cashierDiscretionAllowed = await isCashierDiscretionGrantedTo(
      hubId,
      discretionActor.actorType,
      discretionActor.actorTeamMemberId,
      discretionActor.actorBoothId
    );

    const summary = await Promise.all(
      booths.map(async (booth) => {
        const items = await resolveBoothLegItems(cart.id, cart.boothsRepresented, booth.id);
        const subtotalCents = items.reduce((sum, i) => sum + i.netPriceCents, 0);
        const leg = legsByBooth.get(booth.id);
        return {
          vendorBoothId: booth.id,
          vendorName: booth.vendorName,
          boothNumber: booth.boothNumber,
          subtotalCents,
          itemCount: items.length,
          readyForStandardCharge: booth.stripeAccountType === 'standard' && booth.stripeOnboarded && !!booth.stripeAccountId,
          leg: leg ? { legId: leg.id, status: leg.status, rail: leg.rail } : null,
          // ADR cashier-discretionary-discount (2026-09-25): per-item cap/applied state,
          // embedded here so the cashier UI can render the "Discount" stepper's live
          // headroom with no extra round trip.
          items: items.map((i) => ({
            itemId: i.id,
            title: i.title,
            priceCents: i.discretionCap.currentCents,
            originalPriceCents: i.discretionCap.originalCents,
            netPriceCents: i.netPriceCents,
            discretionAppliedCents: i.discretionAppliedCents,
            maxDiscretionCents: i.discretionCap.maxDiscretionCents,
            // ADR-136 Addendum B (#659): set only for a bulk lot line (N cards at the price per 1,000 taken when it was added).
            ...(i.bulkLine ? { bulkLineId: i.bulkLine.lineId, bulkQuantity: i.bulkLine.quantity } : {}),
            // Consignor price tag line: removed by nonce (DELETE .../consignor-tags/:nonce), not by item id.
            ...(i.tagLine ? { tagNonce: i.tagLine.nonce, isConsignorTag: true } : {}),
          })),
        };
      })
    );

    return res.status(200).json({ cartStatus: cart.status, booths: summary, cashierDiscretionAllowed });
  } catch (error) {
    console.error('[getBoothCartSummary] Error:', error);
    return res.status(500).json({ error: 'Failed to load cart summary' });
  }
};

/**
 * GET /api/organizer/hubs/:hubId/cart/:cartTransactionId
 * Itemized cart contents (2026-08-01, refresh-during-sale fix companion) -- lets the
 * frontend hydrate its local `cart` UI state from the server's source of truth
 * (Item rows RESERVED against this cart) on every mount, instead of trusting an
 * in-memory array that a page refresh wipes. Paired with startBoothCart's new
 * find-or-reuse behavior: after a refresh, the reused PENDING cart's items are
 * fetched here and repopulated into the visible cart.
 */
export const getBoothCartContents = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });

    const items = await prisma.item.findMany({
      where: { status: 'RESERVED', boothCartTransactionId: cart.id },
      select: {
        id: true, title: true, price: true, vendorBoothId: true, photoUrls: true,
        // ADR cashier-discretionary-discount (2026-09-25): needed to compute each item's
        // live cap/applied state below, same as resolveBoothLegItems does.
        originalPrice: true, pendingCashierDiscretionAppliedCents: true,
      },
    });
    const booths = cart.boothsRepresented.length
      ? await prisma.vendorBooth.findMany({ where: { id: { in: cart.boothsRepresented } }, select: { id: true, vendorName: true, boothNumber: true } })
      : [];
    const boothById = new Map(booths.map((b) => [b.id, b]));

    // ADR-136 Addendum B (#659): bulk lot lines (N cards each) reserved in this cart.
    const lotLines = await readCartLotLines(cart.id);
    const lotTitleRows = lotLines.length
      ? await prisma.item.findMany({ where: { id: { in: Array.from(new Set(lotLines.map((l) => l.itemId))) } }, select: { id: true, title: true, photoUrls: true } })
      : [];
    const lotItemById = new Map(lotTitleRows.map((r) => [r.id, r]));
    // ADR-136 Addendum E (#659): pack size of each lot line, so a screen can say "2 packs of 1,000 cards". Never fails the cart read.
    let linePackSizes = new Map<string, number | null>();
    if (lotLines.length > 0) {
      try {
        linePackSizes = await loadLotPackSizes(prisma as unknown as BulkLotDb, lotLines.map((l) => l.itemId), false);
      } catch {
        linePackSizes = new Map<string, number | null>();
      }
    }

    // Consignor price tag lines (verified when scanned). Names are looked up live; the lines themselves live on the cart row.
    const tagLines = await readCartTagLines(cart.id);
    const tagConsignors = tagLines.length
      ? await prisma.consignor.findMany({ where: { id: { in: Array.from(new Set(tagLines.map((l) => l.consignorId))) } }, select: { id: true, name: true } })
      : [];
    const tagConsignorName = new Map(tagConsignors.map((c) => [c.id, c.name]));
    const tagBoothRows = tagLines.length
      ? await prisma.vendorBooth.findMany({ where: { id: { in: Array.from(new Set(tagLines.map((l) => l.vendorBoothId))) } }, select: { id: true, vendorName: true, boothNumber: true, isHubOwnerBooth: true } })
      : [];
    const tagBoothById = new Map(tagBoothRows.map((b) => [b.id, b]));

    return res.status(200).json({
      cart: { id: cart.id, hubId: cart.hubId, status: cart.status, totalAmount: cart.totalAmount.toString() },
      consignorTags: tagLines.map((l) => ({
        nonce: l.nonce,
        title: formatTagTitle(l.priceCents),
        consignorName: tagConsignorName.get(l.consignorId) ?? null,
        priceCents: l.priceCents,
        saleId: l.saleId,
        vendorBoothId: l.vendorBoothId,
        boothNumber: tagBoothById.get(l.vendorBoothId)?.boothNumber ?? null,
        vendorName: tagBoothById.get(l.vendorBoothId)?.vendorName ?? null,
        isHouseBooth: !!tagBoothById.get(l.vendorBoothId)?.isHubOwnerBooth,
      })),
      bulkLines: lotLines.map((l) => ({
        lineId: l.lineId,
        itemId: l.itemId,
        title: lotItemById.get(l.itemId)?.title ?? 'Bulk lot',
        photoUrl: lotItemById.get(l.itemId)?.photoUrls?.[0] ?? null,
        quantity: l.quantity,
        lineCents: l.lineCents,
        pricePerThousandCents: l.pricePerThousandCents,
        ...((): { packSize?: number; packs?: number } => {
          const size = linePackSizes.get(l.itemId);
          return typeof size === 'number' && l.quantity % size === 0 ? { packSize: size, packs: l.quantity / size } : {};
        })(),
        vendorBoothId: l.vendorBoothId,
        vendorName: boothById.get(l.vendorBoothId)?.vendorName ?? null,
        boothNumber: boothById.get(l.vendorBoothId)?.boothNumber ?? null,
      })),
      items: items.map((i) => {
        const cap = computeCashierDiscretionCap({ originalPrice: i.originalPrice, price: i.price });
        const discretionAppliedCents = Math.max(0, Math.min(i.pendingCashierDiscretionAppliedCents || 0, cap.maxDiscretionCents));
        return {
          itemId: i.id, title: i.title, price: i.price, photoUrl: i.photoUrls?.[0] ?? null,
          vendorBoothId: i.vendorBoothId,
          vendorName: i.vendorBoothId ? boothById.get(i.vendorBoothId)?.vendorName ?? null : null,
          boothNumber: i.vendorBoothId ? boothById.get(i.vendorBoothId)?.boothNumber ?? null : null,
          // ADR cashier-discretionary-discount (2026-09-25): so a page refresh can
          // rehydrate the "Discount" control's state without a second round trip.
          discretionAppliedCents,
          maxDiscretionCents: cap.maxDiscretionCents,
          netPriceCents: Math.max(0, cap.currentCents - discretionAppliedCents),
        };
      }),
    });
  } catch (error) {
    console.error('[getBoothCartContents] Error:', error);
    return res.status(500).json({ error: 'Failed to load cart contents' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/terminal/connection-token
 * Body: { vendorBoothId }
 * Booth-scoped Terminal connection token — the physical reader needs a fresh token
 * scoped to EACH booth's own connected account before that booth's leg can be
 * tapped (mirrors terminalController.createConnectionToken, but per-booth instead
 * of per-organizer).
 */
export const createBoothCartTerminalConnectionToken = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    const { vendorBoothId } = req.body as { vendorBoothId?: string };
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    if (!vendorBoothId) return res.status(400).json({ error: 'vendorBoothId is required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (!cart.boothsRepresented.includes(vendorBoothId)) {
      return res.status(400).json({ error: 'Booth is not represented in this cart' });
    }

    // Stripe removal (2026-09-12): Stripe's platform account is permanently closed --
    // this Terminal-hardware connection-token flow has no live path left at all
    // (simulated mode included, since simulated PaymentIntents still go through the
    // same closed platform account). There is no Square Terminal integration anywhere
    // in this codebase (confirmed via repo-wide grep), so unlike the checkout flows
    // this sweep converted, there is no drop-in replacement to route to -- blocked
    // outright rather than left to fail unpredictably against a dead account. The
    // booth-lookup + connection-token-create code that used to follow here has been
    // deleted outright, not left as unreachable code.
    return res.status(503).json({
      error: 'Card-reader checkout is temporarily unavailable. Please use QR/in-app checkout or cash instead.',
      code: 'TERMINAL_UNAVAILABLE',
    });
  } catch (error) {
    console.error('[createBoothCartTerminalConnectionToken] Error:', error);
    return res.status(500).json({ error: 'Failed to create Terminal connection token' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/terminal/authorize
 * Body: { vendorBoothId }
 * ADR-020 step 3: creates a `card_present`, `capture_method: 'manual'`
 * PaymentIntent scoped to THIS booth's own `stripeAccountId` for THIS booth's
 * subtotal. The cashier taps the physical card against the reader for the
 * returned clientSecret next (client-side `collectPaymentMethod` +
 * `processPayment`, same SDK calls `pages/organizer/pos.tsx` already uses).
 * Runs the checkout guard + cart lock on the FIRST leg only (see beginCartCheckout).
 */
export const authorizeBoothCartTerminalLeg = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    const { vendorBoothId } = req.body as { vendorBoothId?: string };
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    if (!vendorBoothId) return res.status(400).json({ error: 'vendorBoothId is required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (!cart.boothsRepresented.includes(vendorBoothId)) {
      return res.status(400).json({ error: 'Booth is not represented in this cart' });
    }

    const existingLeg = await prisma.boothCartLeg.findFirst({
      where: { cartTransactionId: cart.id, vendorBoothId, status: { in: ['PENDING', 'REQUIRES_CAPTURE', 'CAPTURED'] } },
    });
    if (existingLeg) {
      return res.status(409).json({ error: 'This booth already has an active leg on this cart', legId: existingLeg.id, status: existingLeg.status });
    }

    // Stripe removal (2026-09-12): Stripe's platform account is permanently closed, and
    // there is no Square Terminal integration anywhere in this codebase (confirmed via
    // repo-wide grep) -- this whole rail (card-present hardware reader, one PaymentIntent
    // per booth on that booth's own Connect account) has no live path left, simulated
    // mode included. Blocked BEFORE beginCartCheckout (the cart-lock side effect the
    // original body ran next) so a doomed Terminal attempt never locks the cart out of
    // the still-working Square/cash rails. The ~150 lines of now-fully-dead per-booth
    // fraud-hold check, live Stripe capability preflight, and PaymentIntent-create logic
    // that used to follow here have been deleted outright, not left as unreachable code --
    // see createBoothCartTerminalConnectionToken above for the fuller rationale.
    return res.status(503).json({
      error: 'Card-reader checkout is temporarily unavailable. Please use QR/in-app checkout or cash instead.',
      code: 'TERMINAL_UNAVAILABLE',
    });
  } catch (error) {
    console.error('[authorizeBoothCartTerminalLeg] Error:', error);
    return res.status(500).json({ error: 'Failed to authorize booth leg' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/qr/setup-intent
 * GONE (2026-09-14) -- Stripe removal (2026-09-12) left this endpoint registered but
 * unable to ever succeed again (Stripe's platform account is permanently closed). It had
 * been returning a 503 with an honest message, but that still ran beginCartCheckout
 * (locking this cart PENDING -> IN_PROGRESS) before failing -- the exact side effect
 * authorizeBoothCartTerminalLeg's own dead-rail block, above, was deliberately written to
 * avoid. Converted here to an immediate 410 Gone with no side effects, matching this
 * codebase's general non-destructive-gate convention (e.g.
 * startVendorBoothFeeBillingSetup / confirmVendorBoothFeeBillingSetup in
 * vendorBoothController.ts) -- kept registered in case any stale client still calls it.
 * Square QR (beginBoothCartSquareCheckout / postBoothCartSquareToken /
 * authorizeBoothCartSquareLegs, below) is the live replacement rail.
 */
export const createBoothCartQrSetupIntent = async (req: BoothAuthRequest, res: Response) => {
  return res.status(410).json({
    error: 'This payment method has been retired; use the Square QR checkout instead.',
    code: 'BOOTH_CART_QR_SETUP_INTENT_GONE',
  });
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/qr/authorize
 * GONE (2026-09-14) -- same supersession as createBoothCartQrSetupIntent above: that step 1
 * endpoint can no longer produce a real setupIntentId, so no legitimate caller can reach
 * this step 2 either. Converted to an immediate 410 Gone, matching this codebase's general
 * non-destructive-gate convention (e.g. startVendorBoothFeeBillingSetup /
 * confirmVendorBoothFeeBillingSetup in vendorBoothController.ts). Square QR
 * (authorizeBoothCartSquareLegs) is the live replacement rail.
 */
export const authorizeBoothCartQrLegs = async (req: BoothAuthRequest, res: Response) => {
  return res.status(410).json({
    error: 'This payment method has been retired; use the Square QR checkout instead.',
    code: 'BOOTH_CART_QR_AUTHORIZE_GONE',
  });
};

// ============================================================================
// Square QR/in-app rail (vendor-booth-cart-checkout dispatch, 2026-09-07)
// ============================================================================
// Square has no server-hosted session object the register can poll directly the way
// Stripe's SetupIntent+clientSecret works (see BoothCartTransaction.squarePendingSourceId's
// own schema comment for the full rationale) -- the shopper's OWN phone page tokenizes the
// card client-side via the Web Payments SDK, then POSTs the resulting one-time sourceId to
// postBoothCartSquareToken below. The register polls getBoothCartSquareTokenStatus, then
// calls authorizeBoothCartSquareLegs once ready. Three-endpoint shape replaces Stripe's
// two-endpoint (setup-intent + qr/authorize) shape because of this session-object gap.

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/square/begin
 * Body: none.
 * Square QR/in-app rail, step 0: runs the checkout guard + cart lock (PENDING ->
 * IN_PROGRESS) exactly once for this cart -- same beginCartCheckout the Terminal
 * and (now-dead) Stripe QR rails' own first authorize call already runs.
 *
 * Stripe removal (2026-09-12), found while verifying this rail after blocking the
 * dead Stripe QR endpoints: this lock step used to happen ONLY as a side effect of
 * calling createBoothCartQrSetupIntent (the Stripe QR rail's first call). The
 * Square QR rail's register-side handler (handleVenueGenerateSquareQr in pos.tsx)
 * never called that endpoint or ran beginCartCheckout any other way -- meaning a
 * cart could never actually reach IN_PROGRESS via the Square rail on its own, and
 * postBoothCartSquareToken / authorizeBoothCartSquareLegs (both of which require
 * IN_PROGRESS) would 409 on every real attempt. This gives the Square QR rail its
 * own explicit lock step instead of silently depending on a Stripe sibling's side
 * effect -- confirmed via repo-wide grep that beginCartCheckout had exactly two
 * callers (createBoothCartQrSetupIntent, captureBoothCartCash) before this change,
 * and grep of pos.tsx confirming handleVenueGenerateSquareQr calls no backend
 * endpoint at all today. Frontend wiring (pos.tsx) is a separate flagged item.
 */
export const beginBoothCartSquareCheckout = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });

    // Before the cart locks, so the cashier can still take cash or take the items off.
    const refusal = await findCardRefusal(cart);
    if (refusal) {
      return res.status(409).json({ error: refusal.message, code: 'BOOTH_SQUARE_NOT_CONNECTED', vendorBoothId: refusal.vendorBoothId });
    }

    try {
      await beginCartCheckout({
        cart,
        hubId,
        cashierTeamMemberId: req.boothAuth.type === 'TEAM_MEMBER' ? req.boothAuth.teamMemberId : null,
        cashierBoothId: req.boothAuth.type === 'BOOTH' ? req.boothAuth.vendorBoothId : null,
        context: 'boothCartSquareBegin',
      });
    } catch (guardError: any) {
      if (guardError instanceof CheckoutGuardError) {
        return res.status(403).json({ error: guardError.message });
      }
      if (typeof guardError?.message === 'string' && guardError.message.startsWith('CART_NOT_CHARGEABLE:')) {
        return res.status(409).json({ error: `Cart cannot be charged (status: ${guardError.message.split(':')[1]})` });
      }
      throw guardError;
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('[beginBoothCartSquareCheckout] Error:', error);
    return res.status(500).json({ error: 'Failed to start Square checkout' });
  }
};


/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/square/token
 * Body: { sourceId }
 * Called by the SHOPPER's own phone page (no booth/team-member auth -- the shopper has no
 * cashier credentials). Scoped by hubId + cartTransactionId + cart.status === 'IN_PROGRESS',
 * the same trust model the existing Stripe QR flow already relies on (a SetupIntent
 * clientSecret embedded in a URL is exactly this same "unguessable id in the URL is the
 * credential" posture -- not a weaker security boundary than what already shipped).
 * Overwrites any previous pending token for this cart (last write wins) -- mirrors Stripe's
 * own "no idempotency check, cashier retries on failure" simplicity for this rail.
 */
export const postBoothCartSquareToken = async (req: AuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    const { sourceId } = req.body as { sourceId?: string };
    if (!sourceId) return res.status(400).json({ error: 'sourceId is required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (cart.status !== 'IN_PROGRESS') {
      return res.status(409).json({ error: `Cart is not ready for card entry (status: ${cart.status})` });
    }

    await prisma.boothCartTransaction.update({
      where: { id: cart.id },
      data: { squarePendingSourceId: sourceId, squarePendingSourceIdSetAt: new Date() },
    });

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('[postBoothCartSquareToken] Error:', error);
    return res.status(500).json({ error: 'Failed to record card token' });
  }
};

/**
 * GET /api/organizer/hubs/:hubId/cart/:cartTransactionId/square/token-status
 * Register-side poll (booth/team-member auth) -- mirrors the existing venueQrStatus 'waiting'
 * poll shape in pos.tsx, Square-flavored. Never returns the raw sourceId itself (not needed
 * by the polling caller, and keeps the token off the wire an extra time before it's consumed).
 */
export const getBoothCartSquareTokenStatus = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    return res.status(200).json({ ready: !!cart.squarePendingSourceId });
  } catch (error) {
    console.error('[getBoothCartSquareTokenStatus] Error:', error);
    return res.status(500).json({ error: 'Failed to check card token status' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/square/authorize
 * Body: none -- reads the pending sourceId from the DB (NOT the request body), so the
 * cashier's own request can never supply/override the shopper's card token (mirrors the
 * Stripe QR rail's own posture: the register never sees or asserts the raw PaymentMethod,
 * only a server-verified clientSecret's resulting confirmation).
 *
 * RESEARCHED SHARED-CARD DESIGN -- see squareVendorBoothCartService.ts's file-header comment
 * for the full evidence trail (Square's Cards API "Shared Card on File" mechanism). Creates
 * the shared card ONCE in FindA.Sale's own platform Square account, then authorizes one
 * real-time Square Payment PER represented booth, each scoped to that booth's own OAuth
 * access token -- same per-booth-is-its-own-merchant-of-record shape as the Stripe QR rail's
 * authorizeBoothCartQrLegs, same whole-cart-fail-and-cancel-already-created-legs policy on
 * any per-booth failure.
 */
export const authorizeBoothCartSquareLegs = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status !== 'IN_PROGRESS') {
      return res.status(409).json({ error: `Cart is not ready for Square authorization (status: ${cart.status})` });
    }
    if (!cart.squarePendingSourceId) {
      return res.status(400).json({ error: 'No card has been entered for this cart yet' });
    }

    // Atomic claim-and-clear -- same conditional-updateMany CAS idiom this file already uses
    // elsewhere (beginCartCheckout's PENDING->IN_PROGRESS, captureBoothCart's capture lock):
    // only one concurrent /square/authorize call can consume a given pending sourceId. A
    // losing racer sees squarePendingSourceId already null and 400s cleanly rather than
    // double-spending the same single-use token against Square twice.
    // Restricted-item card gate (2026-11-06): BEFORE the one-shot card token is claimed, so a blocked cart keeps its token
    // and the cashier can take the blocked items off (or ring them up in cash) and retry. A hub cart mixes several
    // organizers' goods, so the gate runs once per item organizer, read from the database (Sale owner, else
    // Item.organizerId), with that organizer's own suspension. Every item reserved to this cart is covered, whichever
    // booth it sits in.
    {
      const cartItems = await prisma.item.findMany({
        where: { boothCartTransactionId: cart.id, status: 'RESERVED' },
        select: { id: true, price: true, organizerId: true, sale: { select: { organizerId: true } } },
      });
      const byOrganizer = new Map<string, Array<{ itemId: string; amountCents: number }>>();
      for (const it of cartItems) {
        const owner = it.sale?.organizerId ?? it.organizerId;
        if (!owner) {
          return res.status(409).json({ error: 'An item in this cart has no seller on record and cannot be paid by card.', code: 'CARD_PAYMENT_BLOCKED' });
        }
        const list = byOrganizer.get(owner) ?? [];
        list.push({ itemId: it.id, amountCents: Math.max(0, Math.round((it.price ?? 0) * 100)) });
        byOrganizer.set(owner, list);
      }
      for (const [ownerId, lines] of byOrganizer) {
        const total = lines.reduce((sum, l) => sum + l.amountCents, 0);
        const gate = await gateCardCharge({
          processor: 'SQUARE',
          organizerId: ownerId,
          lines,
          cardChargeCents: total,
          context: { path: 'square.pos.boothCart', sessionRef: cart.id },
        });
        if (!gate.ok) return res.status(gate.status).json({ error: gate.body.message, ...gate.body });
      }
    }

    // A connection lost since the QR code was shown: the card token is still unused, nothing was saved or charged.
    const refusal = await findCardRefusal(cart);
    if (refusal) {
      return res.status(409).json({ error: refusal.message, code: 'BOOTH_SQUARE_NOT_CONNECTED', vendorBoothId: refusal.vendorBoothId });
    }

    const claimedSourceId = cart.squarePendingSourceId;
    const claim = await prisma.boothCartTransaction.updateMany({
      where: { id: cart.id, status: 'IN_PROGRESS', squarePendingSourceId: claimedSourceId },
      data: { squarePendingSourceId: null, squarePendingSourceIdSetAt: null },
    });
    if (claim.count !== 1) {
      return res.status(409).json({ error: 'This card token was already used by a concurrent request' });
    }

    let sharedCardId: string;
    try {
      const shared = await createSquareSharedCardForCart({ cartTransactionId: cart.id, sourceId: claimedSourceId });
      sharedCardId = shared.sharedCardId;
    } catch (err: any) {
      console.error('[authorizeBoothCartSquareLegs] Failed to create shared card on file:', err);
      return res.status(400).json({ error: 'Could not save the card for checkout. Please try again.' });
    }

    const booths = await prisma.vendorBooth.findMany({
      where: { id: { in: cart.boothsRepresented } },
      include: { hub: { select: { organizer: { select: { id: true, squareMerchantId: true, subscriptionTier: true, stripeConnectId: true, stripeOnboarded: true, stripeAccountType: true, squareOnboarded: true, squareLocationId: true } } } } },
    });
    const alreadyLegged = await prisma.boothCartLeg.findMany({
      where: { cartTransactionId: cart.id, status: { in: ['PENDING', 'REQUIRES_CAPTURE', 'CAPTURED'] } },
      select: { vendorBoothId: true },
    });
    const alreadyLeggedIds = new Set(alreadyLegged.map((l) => l.vendorBoothId));
    const boothsToCharge = booths.filter((b) => !alreadyLeggedIds.has(b.id));

    const createdLegs: Array<{ legId: string; vendorBoothId: string; squareAccessToken: string; squarePaymentId: string }> = [];
    let failure: { vendorBoothId: string; vendorName: string; message: string } | null = null;

    for (const booth of boothsToCharge) {
      if (!booth.squareOnboarded || !booth.squareAccountId) {
        const message = booth.isHubOwnerBooth
          ? 'Complete your Square account connection in Settings to sell your own items through this register'
          : `Booth "${booth.vendorName}" has not completed Square onboarding`;
        failure = { vendorBoothId: booth.id, vendorName: booth.vendorName, message };
        break;
      }

      // S1198-equivalent guard (2026-09-06 Stripe precedent, ported unconditionally here --
      // same checkoutGuard.ts-adjacent posture as the Terminal/Stripe-QR rails above).
      if (await isPayoutFlaggedForReview('VENDOR_BOOTH', booth.id)) {
        failure = {
          vendorBoothId: booth.id,
          vendorName: booth.vendorName,
          message: `Booth "${booth.vendorName}"'s payments are on hold pending admin review. Contact support@finda.sale for details.`,
        };
        break;
      }

      let boothAccessToken: string;
      try {
        boothAccessToken = await resolveVendorBoothSquareAccessToken(booth);
      } catch (tokenErr) {
        if (tokenErr instanceof SquareBoothOnboardingIncompleteError) {
          failure = { vendorBoothId: booth.id, vendorName: booth.vendorName, message: `Booth "${booth.vendorName}"'s Square account is not fully connected.` };
        } else {
          console.error(`[authorizeBoothCartSquareLegs] resolveVendorBoothSquareAccessToken failed for booth ${booth.id}:`, tokenErr);
          failure = { vendorBoothId: booth.id, vendorName: booth.vendorName, message: "Could not verify the booth's Square account. Please try again." };
        }
        break;
      }

      const items = await resolveBoothLegItems(cart.id, cart.boothsRepresented, booth.id);
      // ADR cashier-discretionary-discount (2026-09-25): netPriceCents is already
      // markdown- AND cashier-discretion-adjusted (server-clamped, freshly recomputed on
      // every read -- see resolveBoothLegItems' own comment). This is the ACTUAL amount
      // charged to the shopper's card for this leg.
      const amountCents = items.reduce((sum, i) => sum + i.netPriceCents, 0);
      if (amountCents < MIN_CARD_SALE_CENTS) { // platform minimum card sale $0.99 (Patrick 2026-10-12)
        failure = { vendorBoothId: booth.id, vendorName: booth.vendorName, message: `Booth "${booth.vendorName}"'s subtotal must be at least $${(MIN_CARD_SALE_CENTS / 100).toFixed(2)} to pay by card` };
        break;
      }

      // ADR-123 §3.2: SQUARE readiness gate now checks the hub owner's OWN Square
      // onboarding status (squareOnboarded/squareLocationId), not Stripe's -- a Square-rail
      // sale with a revenue share owed is blocked here until the hub owner has their own
      // Square account connected, exactly mirroring the Stripe gate's guarantee. Once
      // gated, the actual settlement is now REAL-TIME (app_fee_allocations at authorize
      // time, see authorizeSquareBoothCartLeg below) -- superseding the older comment here
      // that said this only fed a future manual settlement system.
      const feeSplit = await computeLegFeeSplit({
        amountCents,
        revenueSharePercent: currentRevenueShare(booth), // the share at the time of this sale
        processor: 'SQUARE',
        hubOwnerOrganizer: booth.hub.organizer,
        // ADR-127 cashier-bonus/self-checkout-fee-waiver build spec (2026-09-25):
        // cart.cashierBoothId is who is operating the register for the whole cart;
        // booth.id is who owns this particular leg's items.
        cartCashierBoothId: cart.cashierBoothId,
        legOwnerVendorBoothId: booth.id,
        // ADR-127 hacker-pass fix (2026-09-25): the house booth has no boothToken, so
        // cartCashierBoothId can never equal its own id -- pass this so a house-booth
        // leg is waived like self-checkout regardless of who is cashiering.
        legOwnerIsHubOwnerBooth: booth.isHubOwnerBooth,
      });
      if (feeSplit.blocked) {
        failure = { vendorBoothId: booth.id, vendorName: booth.vendorName, message: feeSplit.reason };
        break;
      }

      const claimKey = `claim_square_${cart.id}_${booth.id}`;
      let claimedLeg;
      try {
        claimedLeg = await prisma.boothCartLeg.create({
          data: {
            cartTransactionId: cart.id,
            vendorBoothId: booth.id,
            stripeAccountId: '', // no Stripe account for a SQUARE leg -- column stays non-null legacy-shaped, empty string is this file's existing convention for "not applicable" (see the cash-leg rows above)
            processor: 'SQUARE',
            stripePaymentIntentId: null,
            squarePaymentId: claimKey, // temporary claim placeholder, same CAS idiom as the Stripe rails' claim_ prefix -- overwritten with the real Square payment id below
            amountCents,
            rail: 'QR',
            status: 'PENDING',
            hubOwnerShareAmount: feeSplit.hubOwnerShareCents > 0 ? new Decimal(feeSplit.hubOwnerShareCents / 100) : null,
            platformFeeCents: feeSplit.applicationFeeAmountCents - feeSplit.hubOwnerShareCents,
            // ADR-127 cashier-bonus/self-checkout-fee-waiver build spec (2026-09-25):
            // snapshot who cashiered this leg's cart + the bonus portion of
            // hubOwnerShareAmount above, so the mall has a queryable record of what it
            // owes the cashiering vendor out-of-band.
            cashierBoothId: cart.cashierBoothId,
            cashierBonusCents: feeSplit.cashierBonusCents,
          },
        });
      } catch (claimErr: any) {
        if (claimErr?.code === 'P2002') {
          continue;
        }
        throw claimErr;
      }

      const authResult = await authorizeSquareBoothCartLeg({
        boothAccessToken,
        sharedCardId,
        amountCents,
        appFeeCents: feeSplit.applicationFeeAmountCents,
        cartTransactionId: cart.id,
        vendorBoothId: booth.id,
        hubId,
        // FIXED 2026-09-07 (CI type error, this session): VendorBooth has no squareLocationId
        // column (only Organizer/POSPaymentRequest do) -- authorizeSquareBoothCartLeg's own param
        // is optional and Square's CreatePayment falls back to the merchant's default location
        // when omitted, so this is correctly left unset rather than reading a nonexistent field.
        squareLocationId: null,
        // ADR-123 §3.1: when this leg owes the hub owner a revenue-share cut, route it via
        // app_fee_allocations to the hub owner's OWN connected Square location (already
        // confirmed present + onboarded by computeLegFeeSplit's SQUARE readiness gate above
        // -- this should never be null here when hubOwnerShareCents > 0, and
        // resolveSquareAppFeeParams throws loudly rather than silently dropping the cut if it
        // somehow is).
        hubOwnerShareCents: feeSplit.hubOwnerShareCents,
        hubOwnerSquareLocationId: booth.hub.organizer.squareLocationId,
      });

      if (!authResult.ok) {
        await prisma.boothCartLeg.delete({ where: { id: claimedLeg.id } }).catch((delErr) =>
          console.error(`[authorizeBoothCartSquareLegs] Failed to release claim leg ${claimedLeg.id} after Square error:`, delErr)
        );
        failure = { vendorBoothId: booth.id, vendorName: booth.vendorName, message: authResult.message };
        break;
      }

      // ADR-123 §4/§5 item 4: hubOwnerShareSettledAt records "this leg's hub-owner share
      // was already paid, atomically, as part of this SAME Square payment" -- the Square-path
      // sibling of the Stripe path's real stripeTransferId, but recording a FACT rather than a
      // separate transfer object's id (there is no separate transfer id for Square's real-time
      // allocation path). Only set when the payment actually carried an allocation
      // (hubOwnerShareSettledViaAllocation) -- a leg with no revenue share owed correctly
      // stays null here, same as it stays null on hubOwnerShareAmount.
      const leg = await prisma.boothCartLeg.update({
        where: { id: claimedLeg.id },
        data: {
          squarePaymentId: authResult.paymentId,
          status: authResult.status === 'APPROVED' ? 'REQUIRES_CAPTURE' : 'PENDING',
          hubOwnerShareSettledAt: authResult.hubOwnerShareSettledViaAllocation ? new Date() : null,
        },
      });
      createdLegs.push({ legId: leg.id, vendorBoothId: booth.id, squareAccessToken: boothAccessToken, squarePaymentId: authResult.paymentId });
    }

    if (failure) {
      // Whole-cart-fail: cancel every leg this call just created (free -- none are captured
      // yet), matching the Stripe QR rail's identical cancel policy.
      for (const created of createdLegs) {
        try {
          await cancelSquareBoothCartLeg(created.squareAccessToken, created.squarePaymentId);
        } catch (cancelErr) {
          console.error(`[authorizeBoothCartSquareLegs] Failed to cancel leg ${created.legId} during whole-cart-fail:`, cancelErr);
        }
        await prisma.boothCartLeg.update({ where: { id: created.legId }, data: { status: 'CANCELED' } }).catch(() => {});
      }
      return res.status(402).json({ error: failure.message, vendorBoothId: failure.vendorBoothId, vendorName: failure.vendorName });
    }

    return res.status(200).json({ legs: createdLegs.map(({ legId, vendorBoothId }) => ({ legId, vendorBoothId })) });
  } catch (error) {
    console.error('[authorizeBoothCartSquareLegs] Error:', error);
    return res.status(500).json({ error: 'Failed to authorize Square checkout legs' });
  }
};

/**
 * Record one consignor price tag of a finalized hub cart. Mints the SOLD consignor Item (consignorId, the tag organizer's organizerId, the
 * tag's saleId and the tag's booth as vendorBoothId, which is what reserve-time stamping gives a consigned hub item) and
 * writes its Purchase row in one transaction; a retried finalize finds the same item (sku is keyed on the cart id and nonce) and the
 * Purchase row already there, so nothing is written twice. If the mint itself cannot run after the money was taken (for example the
 * consignor was deleted in the last seconds), a plain Purchase row WITHOUT an item is still written so the payment has a record, and
 * the failure is logged loudly for ops. Returns the new Purchase id, or null when nothing new was written.
 */
async function finalizeCartTagLine(
  cartId: string,
  leg: { processor: string; rail: string; stripePaymentIntentId: string | null; squarePaymentId: string | null; stripeAccountId: string | null },
  line: CartTagLine,
  allTagLines: CartTagLine[],
  sentAppFeeCents: number | null = null
): Promise<string | null> {
  const isSquareLeg = leg.processor === 'SQUARE';
  const isDirectCharge = leg.rail !== 'CASH' && !isSquareLeg && !!leg.stripeAccountId;
  const processorFields = isSquareLeg
    ? { processor: 'SQUARE' as const, squarePaymentId: leg.squarePaymentId }
    : {
        processor: 'STRIPE' as const,
        stripePaymentIntentId: leg.stripePaymentIntentId,
        chargeType: isDirectCharge ? ('DIRECT' as const) : ('DESTINATION' as const),
        ...(isDirectCharge ? { stripeAccountId: leg.stripeAccountId! } : {}),
      };
  const baseRow = {
    userId: null,
    amount: line.priceCents / 100,
    priceOriginalCents: line.priceCents,
    priceBeforeDiscretionCents: line.priceCents,
    ...processorFields,
    source: 'POS' as const,
    status: 'PAID' as const,
    boothCartTransactionId: cartId,
    ...(sentAppFeeCents !== null ? { squareAppFeeSentCents: sentAppFeeCents } : {}), // 2026-10-12: app fee actually sent to Square for this row
  };
  // An earlier attempt may have recorded this tag without an item (see the fallback below). Once this payment has as many rows without an
  // item as there are tags at this price, every one of them is recorded.
  const samePriceTags = allTagLines.filter((t) => t.priceCents === line.priceCents).length;
  const recordedWithoutItem = await prisma.purchase.count({
    where: {
      boothCartTransactionId: cartId,
      itemId: null,
      priceOriginalCents: line.priceCents,
      ...(isSquareLeg ? { squarePaymentId: leg.squarePaymentId } : { stripePaymentIntentId: leg.stripePaymentIntentId }),
    },
  });
  if (recordedWithoutItem >= samePriceTags) return null;
  try {
    return await prisma.$transaction(async (tx) => {
      const { itemId } = await mintTagItemInTx(tx, {
        saleId: line.saleId,
        organizerId: line.organizerId, // the organizer that owns the tag's sale and consignor (NOT the hub owner, unless they are the same)
        vendorBoothId: line.vendorBoothId, // the booth this line was sold on, so refunds, receipts and vendor notices find it like any booth item
        consignorId: line.consignorId,
        priceCents: line.priceCents,
        nonce: line.nonce,
        paymentRef: cartId,
        allowArchived: true, // already verified when scanned and again before checkout; the credit must not be lost to a later archive
      });
      const already = await tx.purchase.findFirst({ where: { itemId, boothCartTransactionId: cartId }, select: { id: true } });
      if (already) return null;
      const purchase = await tx.purchase.create({ data: { ...baseRow, itemId } });
      return purchase.id;
    });
  } catch (err) {
    if (isPurchaseKeyViolation(err)) {
      // 2026-11-05 (schema review #2): a concurrent finalize already wrote this tag line's Purchase row for this payment.
      console.warn(`[finalizeCapturedLegs] tag line (cart ${cartId}, nonce ${line.nonce}) already recorded; skipping.`);
      return null;
    }
    console.error(
      `[finalizeCapturedLegs] CONSIGNOR TAG MINT FAILED after capture (cart ${cartId}, nonce ${line.nonce}, ${line.priceCents} cents) -- writing an item-less Purchase row; ops must credit the consignor by hand:`,
      err
    );
    const ordinal = allTagLines.filter((t) => t.priceCents === line.priceCents).findIndex((t) => t.nonce === line.nonce);
    const existing = await prisma.purchase.count({ where: { boothCartTransactionId: cartId, itemId: null, priceOriginalCents: line.priceCents } });
    if (existing > Math.max(ordinal, 0)) return null;
    const row = await prisma.purchase.create({ data: { ...baseRow, itemId: null } });
    return row.id;
  }
}

/**
 * Shared finalize step for a cart whose legs have already reached a captured state,
 * regardless of HOW they got there -- a real Stripe capture (captureBoothCart, TERMINAL
 * or QR rail) or an immediate cash sale with no Stripe step at all (captureBoothCartCash).
 * Extracted 2026-07-31 so both callers run the exact same Purchase-row creation, stock
 * decrement, cross-channel-removal hooks, per-item receipt, cart-COMPLETED write, itemized
 * cart receipt email, and per-vendor sale notification -- instead of a second hand-copied
 * implementation drifting out of sync with this one.
 *
 * Deliberately does NOT call transferHubOwnerShareForLeg. That fires a real Stripe
 * Transfer out of the PLATFORM's own Stripe balance, and is only ever correct for a leg
 * whose money the platform actually collected via Stripe (an application_fee_amount taken
 * on a real captured PaymentIntent). A CASH leg's amount was never collected through
 * Stripe -- the cashier collected it in person -- so Transferring it would pay the hub
 * owner real platform funds for a sale that generated none on the platform's Stripe
 * balance. captureBoothCart (the real-money path) fires that Transfer itself, in its own
 * loop, AFTER calling this function -- exactly where the original inline code ran it,
 * just now a separate step instead of interleaved with the Purchase-creation loop.
 * captureBoothCartCash never calls transferHubOwnerShareForLeg at all.
 *
 * Safe to call again for a leg that is already finalized: only goods still RESERVED in the cart are looked at, and each
 * Purchase row is unique per payment and item. With `complete: false` (some booths are not paid yet) the paid booths' sales are
 * recorded and the cart stays open for the rest.
 */
async function finalizeCapturedLegs(
  cart: { id: string; boothsRepresented: string[] },
  // findasale-hacker fix (2026-08-09, Direct-charges adversarial pass): widened to include
  // rail + stripeAccountId, both already present on every real BoothCartLeg row passed in by
  // both callers -- needed to correctly label the Purchase rows created below (see comment
  // at the purchase.create call). Widened again (2026-09-07, vendor-booth-cart-checkout
  // dispatch) to include processor + squarePaymentId -- both already present on every real
  // BoothCartLeg row (Wave 0.5 schema), needed to branch the Purchase.create call below.
  legs: Array<{
    id: string;
    vendorBoothId: string;
    stripePaymentIntentId: string | null;
    squarePaymentId: string | null;
    processor: string;
    rail: string;
    stripeAccountId: string | null;
    amountCents?: number | null;
    platformFeeCents?: number | null;
  }>,
  opts: { complete: boolean } = { complete: true }
): Promise<string[]> {
  // Finalize: create Purchase rows (real per-booth PaymentIntent id, or the cash_...
  // placeholder for a cash leg -- stripePaymentIntentId is @unique and non-null either
  // way), mark items SOLD, fire the same downstream hooks the old confirmBoothCart ran.
  const purchaseIds: string[] = [];
  for (const leg of legs) {
    const items = await resolveBoothLegItems(cart.id, cart.boothsRepresented, leg.vendorBoothId);
    // 2026-10-12: a Square leg's platform app fee ACTUALLY SENT (the platform's portion, net of Square's processing cost; the hub
    // owner's share is excluded, same as resolveSquareAppFeeParams) split across the leg's rows by price. Null for non-Square legs.
    let legSentTotalCents: number | null = null;
    if (items.length > 0 && leg.processor === 'SQUARE' && leg.rail !== 'CASH' && leg.platformFeeCents != null && leg.amountCents != null) {
      // Rows an earlier attempt already wrote for this payment keep their share; only the rest is split now.
      const recorded = await prisma.purchase.findMany({ where: { squarePaymentId: leg.squarePaymentId }, select: { squareAppFeeSentCents: true } });
      const recordedCents = recorded.reduce((sum, r) => sum + (r.squareAppFeeSentCents ?? 0), 0);
      legSentTotalCents = Math.max(0, squareAppFeeNetOfProcessingCents(leg.platformFeeCents, leg.amountCents) - recordedCents);
    }
    const legSentShares =
      legSentTotalCents !== null
        ? allocateCentsProportionally(
            legSentTotalCents,
            items.map((it) => (it.tagLine ? it.tagLine.priceCents : it.netPriceCents))
          )
        : null;
    for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
      const item = items[itemIdx];
      const legSentCents = legSentShares ? legSentShares[itemIdx] ?? 0 : null;
      try {
        // Consignor price tag: no stock to sell. Mint the SOLD consignor Item and write its Purchase row in ONE transaction.
        if (item.tagLine) {
          const tagLines = items.filter((x) => x.tagLine).map((x) => x.tagLine!);
          const tagPurchaseId = await finalizeCartTagLine(cart.id, leg, item.tagLine, tagLines, legSentCents);
          if (tagPurchaseId) {
            purchaseIds.push(tagPurchaseId);
            generateReceipt(tagPurchaseId).catch((err) => console.error('[receipt] Failed to generate receipt:', err));
          }
          continue;
        }
        // ADR-136 Addendum B (#659): a bulk lot line. The cards left the lot when the line was added, so there is NO stock write
        // here; the line goes SOLD and its Purchase row (bulkQuantity = cards) is written in one transaction, so a retried finalize
        // cannot write it twice. Refunds read bulkQuantity and give the cards back by count.
        if (item.bulkLine) {
          const lotIsSquareLeg = leg.processor === 'SQUARE';
          const lotIsDirectCharge = leg.rail !== 'CASH' && !lotIsSquareLeg && !!leg.stripeAccountId;
          const lotPurchaseId = await settleCartLotLine(prisma as unknown as CartLotDb, item.bulkLine.lineId, (tx) =>
            tx.purchase.create({
              data: {
                userId: null,
                itemId: item.id,
                amount: item.netPriceCents / 100,
                priceOriginalCents: item.netPriceCents,
                priceBeforeDiscretionCents: item.netPriceCents,
                bulkQuantity: item.bulkLine!.quantity,
                ...(legSentCents !== null ? { squareAppFeeSentCents: legSentCents } : {}),
                processor: lotIsSquareLeg ? 'SQUARE' : 'STRIPE',
                ...(lotIsSquareLeg
                  ? { squarePaymentId: leg.squarePaymentId }
                  : {
                      stripePaymentIntentId: leg.stripePaymentIntentId,
                      chargeType: lotIsDirectCharge ? 'DIRECT' : 'DESTINATION',
                      ...(lotIsDirectCharge ? { stripeAccountId: leg.stripeAccountId! } : {}),
                    }),
                source: 'POS',
                status: 'PAID',
                boothCartTransactionId: cart.id,
              },
            })
          );
          if (lotPurchaseId) {
            purchaseIds.push(lotPurchaseId);
            notifyLotStockChanged(item.id, 'hub cart sale');
            generateReceipt(lotPurchaseId).catch((err) => console.error('[receipt] Failed to generate receipt:', err));
          }
          continue;
        }
        // findasale-hacker fix (2026-08-09, Direct-charges adversarial pass): a non-CASH
        // leg's PaymentIntent was captured with { stripeAccount: leg.stripeAccountId } (see
        // captureBoothCart/QR-rail authorize above) -- a genuine Direct charge on the booth's
        // own connected account, unconditionally, independent of the Direct-charges
        // migration's allowlist (booth-cart legs have always worked this way, ADR-020). A
        // CASH leg (rail === 'CASH') has no real Stripe charge at all (stripePaymentIntentId
        // is a `cash_...` placeholder) -- DESTINATION is left as the (moot but harmless)
        // label there. refundService.ts's refund routing for booth-cart purchases keys off
        // boothCartTransactionId + item.vendorBooth.stripeAccountId, NOT this chargeType/
        // stripeAccountId pair, so this fix is a correctness/audit-trail fix (stops the
        // dispute-closed handler's chargeType/inference mismatch Sentry alert from firing on
        // every real booth-cart dispute) rather than a liability-routing fix.
        const legIsRealDirectCharge = leg.rail !== 'CASH' && leg.processor !== 'SQUARE' && !!leg.stripeAccountId;
        const isSquareLeg = leg.processor === 'SQUARE';
        // NO FEE SNAPSHOT, DELIBERATELY (2026-08-17): this row carries no platformFeeAmount at
        // all — booth-cart economics are settled per booth leg (ADR-020/ADR-090), not through
        // Purchase. There is no fee here to decompose, so the snapshot stays NULL.
        //
        // Square branch (2026-09-07, vendor-booth-cart-checkout dispatch): stripePaymentIntentId
        // stays null and squarePaymentId carries the real Square payment id instead --
        // chargeType (a Stripe Destination/Direct-charge-model concept, ADR-115) is left at its
        // schema default for a Square row; it is never read for a booth-cart purchase regardless
        // of processor (refundService.ts's isBoothCartPurchase branch always short-circuits past
        // the chargeType checks -- confirmed by direct read this dispatch).
        // ADR cashier-discretionary-discount (2026-09-25): resolveBoothLegItems already
        // defensively re-ran computeCashierDiscretionCap against this LIVE item row (see
        // its own comment) -- item.netPriceCents is the actual final per-item price,
        // item.discretionAppliedCents is the (fresh-capped) cents actually applied.
        // priceOriginalCents/priceBeforeDiscretionCents are populated on EVERY booth-cart
        // Purchase row (even when discretion wasn't used), per the ADR's own instruction;
        // the other four stay null unless discretion was actually applied to this item.
        const discretionAppliedCents = item.discretionAppliedCents;
        const priceBeforeDiscretionCents = item.discretionCap.currentCents;
        const cashierDiscretionFields =
          discretionAppliedCents > 0
            ? {
                cashierDiscretionAmountCents: discretionAppliedCents,
                cashierDiscretionPercent:
                  priceBeforeDiscretionCents > 0
                    ? new Decimal(Math.round((discretionAppliedCents / priceBeforeDiscretionCents) * 10000) / 100)
                    : new Decimal(0),
                cashierDiscretionAppliedByType: item.pendingCashierDiscretionAppliedByType ?? null,
                cashierDiscretionAppliedById: item.pendingCashierDiscretionAppliedById ?? null,
              }
            : {};
        // ADR cashier-discretionary-discount (2026-09-25) Dev Instruction 6: Purchase-row
        // creation writes the resolved audit columns AND clears this item's three
        // discretion scratch columns back to null/0 "in the same transaction" -- batched
        // here via prisma.$transaction so the clear can never land without the audit
        // columns it's clearing the STAGING copy of (or vice versa).
        let purchaseId: string | null = null;
        try {
          const [purchase] = await prisma.$transaction([
            prisma.purchase.create({
              data: {
                userId: null, // walk-in POS: no server-derived shopper identity exists (P0 fix, 2026-07-28)
                itemId: item.id,
                amount: item.netPriceCents / 100,
                priceOriginalCents: item.discretionCap.originalCents,
                priceBeforeDiscretionCents,
                ...(legSentCents !== null ? { squareAppFeeSentCents: legSentCents } : {}),
                ...cashierDiscretionFields,
                processor: isSquareLeg ? 'SQUARE' : 'STRIPE',
                ...(isSquareLeg
                  ? { squarePaymentId: leg.squarePaymentId }
                  : {
                      stripePaymentIntentId: leg.stripePaymentIntentId,
                      chargeType: legIsRealDirectCharge ? 'DIRECT' : 'DESTINATION',
                      ...(legIsRealDirectCharge ? { stripeAccountId: leg.stripeAccountId! } : {}),
                    }),
                source: 'POS',
                status: 'PAID',
                boothCartTransactionId: cart.id,
              },
            }),
            prisma.item.update({
              where: { id: item.id },
              data: {
                pendingCashierDiscretionAppliedCents: 0,
                pendingCashierDiscretionAppliedByType: null,
                pendingCashierDiscretionAppliedById: null,
              },
            }),
          ]);
          purchaseId = purchase.id;
          purchaseIds.push(purchase.id);
        } catch (purchaseErr) {
          // 2026-11-05 (schema review #2): this item already has its Purchase row for this leg's payment. It is still RESERVED
          // here, so the earlier attempt stopped before the stock write: finish that part, never a second row.
          if (!isPurchaseKeyViolation(purchaseErr)) throw purchaseErr;
          console.warn(`[finalizeCapturedLegs] item ${item.id} already recorded for cart ${cart.id}; finishing its stock.`);
        }

        // ADR-085 Track B Phase 1 Step 4: atomic, race-safe stock decrement replaces the
        // old unconditional status update. Downstream cross-channel-removal hooks only
        // fire once the item is actually fully sold out (stockSold reached stockTotal) --
        // previously they fired unconditionally on every sale regardless of remaining stock.
        let fullySoldOut: boolean;
        let remainingStock: number;
        try {
          // One transaction: a stock count that moved without its status change would be taken a second time on a retry.
          ({ fullySoldOut, remainingStock } = await prisma.$transaction((tx) => sellItemUnits(item.id, 1, tx)));
        } catch (stockErr: any) {
          if (stockErr instanceof InsufficientStockError) {
            console.error(`[finalizeCapturedLegs] Oversold race on item ${item.id} despite captured payment:`, stockErr.message);
          }
          throw stockErr;
        }

        if (fullySoldOut) {
          endEbayListingIfExists(item.id).catch((err) => console.error('[eBay] Failed to withdraw offer:', err));
          markShopifyItemSold(item.id).catch((err) => console.error('[Shopify] Failed to mark item sold:', err));
          withdrawDiscogsListingIfExists(item.id).catch((err) => console.error('[Discogs] Failed to withdraw listing:', err));
          withdrawReverbListingIfExists(item.id).catch((err) => console.error('[Reverb] Failed to withdraw listing:', err));
          notifyFacebookExportedItemSold(item.id).catch((err) =>
            console.warn(`[FB Nudge] failed for item ${item.id}:`, err.message)
          );
        } else {
          // ADR-087 Phase 4: partial sale — revise eBay listing quantity if linked.
          syncMarketplaceStock(item.id, { fullySoldOut: false, remainingStock }).catch((err) =>
            console.error('[eBay ReviseQty] sync failed for item', item.id, err)
          );
        }
        if (purchaseId) generateReceipt(purchaseId).catch((err) => console.error('[receipt] Failed to generate receipt:', err));
      } catch (err: any) {
        if (isPurchaseKeyViolation(err)) {
          console.warn(`[finalizeCapturedLegs] item ${item.id} already recorded for cart ${cart.id}; skipping.`);
        } else {
          console.error(`[finalizeCapturedLegs] Failed to finalize item ${item.id}:`, err);
        }
      }
    }
  }

  if (opts.complete) {
    await prisma.boothCartTransaction.update({ where: { id: cart.id }, data: { status: 'COMPLETED' } });

    sendBoothCartReceiptEmail(cart.id).catch((err) =>
      console.error('[finalizeCapturedLegs] Failed to send itemized cart receipt email:', err)
    );
  }

  // Tell each vendor their own goods sold. The line above emails the SHOPPER a receipt;
  // until this existed, the vendor whose items just sold was told nothing on any channel.
  // Per LEG, not per cart and not per item: a leg is exactly one vendor's slice of this
  // cart. Fire-and-forget, same as the receipt email above: a captured/completed sale is
  // final at this point (real money for Stripe legs, cash already in the till for CASH
  // legs) and a notification must never delay, fail or roll back it. notifyVendorOfBoothSale
  // never throws and takes a compare-and-swap claim on BoothCartLeg.vendorSaleNotifiedAt
  // before sending, so a retried finalize call cannot email the same vendor twice.
  for (const leg of legs) {
    notifyVendorOfBoothSale(leg.id).catch((err) =>
      console.error(`[finalizeCapturedLegs] Vendor sale notification failed for leg ${leg.id} (non-fatal):`, err)
    );
  }

  return purchaseIds;
}

/**
 * Record the sales of every booth of a cart that was already paid, and close the cart. For a cart that is being cancelled or swept
 * after part of it was paid (see releasePendingCartHold): normally there is nothing left to record.
 */
export async function finalizePaidCartLegs(cartId: string): Promise<string[]> {
  const cart = await prisma.boothCartTransaction.findUnique({ where: { id: cartId }, select: { id: true, boothsRepresented: true } });
  if (!cart) return [];
  const paidLegs = await prisma.boothCartLeg.findMany({ where: { cartTransactionId: cartId, status: 'CAPTURED' } });
  return paidLegs.length > 0 ? finalizeCapturedLegs(cart, paidLegs) : [];
}

/** Booths of the cart that still have something to pay and no captured leg. */
async function findUnpaidBoothIds(cart: { id: string; boothsRepresented: string[] }, paidBoothIds: Set<string>): Promise<string[]> {
  const unpaid: string[] = [];
  for (const boothId of cart.boothsRepresented) {
    if (paidBoothIds.has(boothId)) continue;
    const items = await resolveBoothLegItems(cart.id, cart.boothsRepresented, boothId);
    if (items.reduce((sum, i) => sum + i.netPriceCents, 0) > 0) unpaid.push(boothId);
  }
  return unpaid;
}

/** Plain words for the cashier when a card went through for some booths only. */
async function describePartialPayment(paidBoothIds: string[], unpaidBoothIds: string[]): Promise<string> {
  const booths = await prisma.vendorBooth.findMany({ where: { id: { in: [...paidBoothIds, ...unpaidBoothIds] } }, select: { id: true, vendorName: true } });
  const names = (ids: string[]) => ids.map((id) => booths.find((b) => b.id === id)?.vendorName ?? 'a booth').join(', ');
  if (paidBoothIds.length === 0) return `The card payment did not go through for ${names(unpaidBoothIds)}.`;
  return `Paid: ${names(paidBoothIds)}. Those items are sold. Not paid: ${names(unpaidBoothIds)}. Those items are not sold.`;
}

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/capture
 * ADR-020 step 5 (shared by BOTH rails): once every leg in the cart has
 * successfully authorized, capture all of them — a loop of per-PaymentIntent
 * `/capture` calls, each scoped to that leg's own booth `stripeAccount`. This is
 * the moment the sale actually completes: Purchase rows are created (one per
 * item, `stripePaymentIntentId` = that item's booth's REAL leg PaymentIntent id —
 * no more `${piId}_${itemId}` composite placeholder), items are marked SOLD, and
 * the itemized per-vendor receipt is sent.
 */
export const captureBoothCart = async (req: BoothAuthRequest, res: Response) => {
  // findasale-hacker adversarial pass, 2026-07-08: lockedCartId + releaseCaptureLock
  // are declared outside the try block so every exit path (including the outer catch)
  // can release the CAPTURING lock taken below. See the lock's own comment for why.
  let lockedCartId: string | null = null;
  const releaseCaptureLock = async () => {
    if (!lockedCartId) return;
    await prisma.boothCartTransaction
      .updateMany({ where: { id: lockedCartId, status: 'CAPTURING' }, data: { status: 'IN_PROGRESS' } })
      .catch((err) => console.error('[captureBoothCart] Failed to release capture lock (non-fatal):', err));
  };
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status === 'COMPLETED') {
      return res.status(200).json({ success: true, message: 'Cart already completed' });
    }
    if (cart.status !== 'IN_PROGRESS') {
      return res.status(409).json({ error: `Cart cannot be captured (status: ${cart.status})` });
    }

    // FIX (2026-08-31): beginCartCheckout already checked isActive when this cart's FIRST
    // leg was authorized, but the market could have been closed in the window between that
    // authorize call and this capture call -- re-check here rather than trust the earlier
    // pass is still valid. Direct check (not routed through beginCartCheckout, which is a
    // no-op once the cart is already IN_PROGRESS and would silently skip this).
    const hubForCapture = await prisma.saleHub.findUnique({ where: { id: hubId }, select: { isActive: true } });
    if (!hubForCapture || !hubForCapture.isActive) {
      return res.status(403).json({ error: 'This market has been closed and can no longer accept payments.' });
    }

    // Race-safe capture lock (findasale-hacker adversarial pass, 2026-07-08): atomically
    // claim the IN_PROGRESS -> CAPTURING transition, same conditional-updateMany idiom
    // beginCartCheckout already uses for its PENDING -> IN_PROGRESS lock. Without this,
    // two concurrent /capture calls on the same cart could both pass the status check
    // above, both loop the SAME legs, and interleave captures across legs such that
    // EACH call's captureFailed array ends up non-empty (each racer fails on whichever
    // leg the OTHER racer captured first) -- meaning money gets captured but NEITHER
    // response path reaches the Finalize block that creates Purchase rows / marks items
    // SOLD / sends receipts. This lock ensures only one /capture call is ever inside the
    // capture loop for a given cart at a time. It is reverted back to IN_PROGRESS on
    // every non-success exit path below so legitimate retries after a genuine
    // (non-race) partial failure are never blocked.
    const captureLock = await prisma.boothCartTransaction.updateMany({
      where: { id: cart.id, status: 'IN_PROGRESS' },
      data: { status: 'CAPTURING' },
    });
    if (captureLock.count !== 1) {
      return res.status(409).json({ error: 'This cart is already being captured by another request' });
    }
    lockedCartId = cart.id;

    // Re-run the collusion guard at capture time. cashierTeamMemberId/cashierBoothId are
    // read from the cart row itself (persisted at startBoothCart), not from req.boothAuth,
    // since the cashier who opened the cart may differ from whoever calls /capture.
    //
    // P0 fix (findasale-hacker fix-and-reverify pass, 2026-07-28): the buyer id is no
    // longer accepted here. It came from req.body on a CASHIER-authenticated call and was
    // never validated against any session -- the cashier, i.e. the exact party this guard
    // exists to catch, was asserting the buyer's identity TO the guard. Omitting the field
    // skipped SELF_DEALING / SHARED_DEVICE_FP / SHARED_CARD_FP entirely (checkoutGuard.ts
    // returns early with no buyer id), and setting it to an arbitrary account attributed
    // the purchase there: receipts, order history, loyalty XP, and the first-month refund
    // cap in stripeController.applyFirstMonthRefundCap all key off Purchase.userId.
    // No shopper-authenticated caller exists for these routes, so the server-derived value
    // is "no buyer" -- the walk-in POS case, which is what production already does. The
    // cashier self-dealing check (cashierBoothId in boothsRepresented) still runs
    // unconditionally and is unaffected. See the buyer-side gap noted in checkoutGuard.ts.
    try {
      await assertBoothCartCheckoutAllowed({
        hubId,
        cartTransactionId: cart.id,
        boothsRepresented: cart.boothsRepresented,
        cashierTeamMemberId: cart.cashierTeamMemberId,
        cashierBoothId: cart.cashierBoothId,
        prisma,
        context: 'boothCartCapture',
      });
    } catch (guardError: any) {
      await releaseCaptureLock();
      if (guardError instanceof CheckoutGuardError) {
        return res.status(403).json({ error: guardError.message });
      }
      throw guardError;
    }

    const cartLegs = await prisma.boothCartLeg.findMany({
      where: { cartTransactionId: cart.id, status: { in: ['PENDING', 'REQUIRES_CAPTURE', 'CAPTURED'] } },
    });
    const openLegs = cartLegs.filter((l) => l.status !== 'CAPTURED');
    // Booths an earlier attempt already captured. They are never charged again, only recorded if a Purchase row is missing.
    const paidLegs = cartLegs.filter((l) => l.status === 'CAPTURED');
    const legs: typeof cartLegs = [];
    if (cartLegs.length === 0) {
      await releaseCaptureLock();
      return res.status(400).json({ error: 'No authorized legs to capture on this cart' });
    }

    // Re-verify every open leg's LIVE status before capturing any of them. A leg still 'PENDING' here means its tap hasn't
    // succeeded yet (cashier called authorize but the physical tap didn't complete).
    const notReady: string[] = [];
    // Booth Square-token cache for this request -- resolved at most once per booth even
    // though a leg is re-verified here AND captured in the loop below (avoids two token
    // resolves per Square leg per capture attempt).
    const squareBoothTokenCache = new Map<string, string>();
    async function resolveCachedSquareBoothToken(vendorBoothId: string): Promise<string> {
      const cached = squareBoothTokenCache.get(vendorBoothId);
      if (cached) return cached;
      const booth = await prisma.vendorBooth.findUnique({
        where: { id: vendorBoothId },
        select: { id: true, userId: true, squareAccountId: true, squareOnboarded: true },
      });
      if (!booth) throw new SquareBoothOnboardingIncompleteError(vendorBoothId);
      const token = await resolveVendorBoothSquareAccessToken(booth);
      squareBoothTokenCache.set(vendorBoothId, token);
      return token;
    }
    for (const leg of openLegs) {
      if (leg.processor === 'SQUARE') {
        // Square migration, vendor-booth-cart-checkout dispatch (2026-09-07): mirrors the
        // Stripe branch's live re-verification (never trust the DB-cached leg.status alone),
        // using getSquareBoothCartLegStatus/completeSquareBoothCartLeg's shared token-resolve
        // helper above instead of the Stripe `{ stripeAccount }` per-call option.
        try {
          const boothAccessToken = await resolveCachedSquareBoothToken(leg.vendorBoothId);
          const status = await getSquareBoothCartLegStatus(boothAccessToken, leg.squarePaymentId!);
          if (status === 'COMPLETED') {
            // Captured by an earlier attempt whose answer never reached us.
            await prisma.boothCartLeg.update({ where: { id: leg.id }, data: { status: 'CAPTURED' } });
            paidLegs.push(leg);
          } else if (status === 'APPROVED') legs.push(leg);
          else notReady.push(leg.vendorBoothId);
        } catch (err) {
          console.error(`[captureBoothCart] Failed to retrieve Square leg ${leg.id} for re-verification:`, err);
          notReady.push(leg.vendorBoothId);
        }
        continue;
      }
      // A historical Stripe leg (any non-SQUARE card leg) cannot be verified or captured: Stripe is
      // retired (2026-11-04). Report it as not ready so nothing is captured half-way.
      console.error(`[captureBoothCart] Leg ${leg.id} is a historical Stripe leg; Stripe is retired, so it cannot be captured.`);
      notReady.push(leg.vendorBoothId);
    }
    if (notReady.length > 0) {
      if (paidLegs.length > 0) await finalizeCapturedLegs(cart, paidLegs, { complete: false });
      await releaseCaptureLock();
      return res.status(409).json({
        error: paidLegs.length > 0 ? await describePartialPayment(paidLegs.map((l) => l.vendorBoothId), notReady) : 'Not every booth has authorized yet',
        vendorBoothIds: notReady,
      });
    }

    // All open legs verified as authorized — capture every one. A capture failure at
    // this point is a rare edge (processor outage / the authorization window expired).
    // Money captured on the other legs can't be silently uncaptured, so those booths'
    // sales are recorded right away and the cart stays open for the rest only.
    const captured: typeof legs = [];
    const captureFailed: Array<{ vendorBoothId: string; message: string }> = [];
    for (const leg of legs) {
      try {
        if (leg.processor === 'SQUARE') {
          // Square migration, vendor-booth-cart-checkout dispatch (2026-09-07): CompletePayment
          // (capture) via the SAME booth-token-resolve helper the re-verify loop above just
          // used (cached, so no second token resolve for a leg re-verified this same request).
          const boothAccessToken = await resolveCachedSquareBoothToken(leg.vendorBoothId);
          await completeSquareBoothCartLeg(boothAccessToken, leg.squarePaymentId!);
        } else {
          // Unreachable: the re-verify loop above refuses every non-SQUARE leg (Stripe retired).
          throw new Error('Stripe is retired; this leg cannot be captured.');
        }
        await prisma.boothCartLeg.update({ where: { id: leg.id }, data: { status: 'CAPTURED' } });
        captured.push(leg);
      } catch (err: any) {
        console.error(`[captureBoothCart] Failed to capture leg ${leg.id}:`, err);
        // A lost answer is not a failed capture: ask how the payment stands before calling it one.
        try {
          const live = await getSquareBoothCartLegStatus(await resolveCachedSquareBoothToken(leg.vendorBoothId), leg.squarePaymentId!);
          if (live === 'COMPLETED') {
            await prisma.boothCartLeg.update({ where: { id: leg.id }, data: { status: 'CAPTURED' } });
            captured.push(leg);
            continue;
          }
        } catch (statusErr) {
          console.error(`[captureBoothCart] Could not re-read leg ${leg.id} after a failed capture:`, statusErr);
        }
        captureFailed.push({ vendorBoothId: leg.vendorBoothId, message: err.message || 'Capture failed' });
      }
    }

    const allPaidLegs = [...paidLegs, ...captured];
    const paidBoothIds = Array.from(new Set(allPaidLegs.map((l) => l.vendorBoothId)));
    const unpaidBoothIds = Array.from(new Set([...captureFailed.map((f) => f.vendorBoothId), ...(await findUnpaidBoothIds(cart, new Set(paidBoothIds)))]));
    if (unpaidBoothIds.length > 0) {
      const recordedIds = allPaidLegs.length > 0 ? await finalizeCapturedLegs(cart, allPaidLegs, { complete: false }) : [];
      await releaseCaptureLock();
      // Not a 2xx: the register treats any 2xx here as "the whole sale is paid".
      return res.status(409).json({
        error: await describePartialPayment(paidBoothIds, unpaidBoothIds),
        code: 'BOOTH_CART_PARTLY_PAID',
        captured: paidBoothIds,
        failed: captureFailed,
        vendorBoothIds: unpaidBoothIds,
        purchaseIds: recordedIds,
      });
    }

    // Finalize (2026-07-31: extracted to finalizeCapturedLegs, shared with the cash
    // capture endpoint below) -- creates Purchase rows (real per-booth PaymentIntent id,
    // no composite placeholder), marks items SOLD, fires the same downstream hooks the
    // old confirmBoothCart ran, marks the cart COMPLETED, and sends the itemized shopper
    // receipt + per-vendor sale notifications.
    const purchaseIds = await finalizeCapturedLegs(cart, allPaidLegs);
    lockedCartId = null; // terminal state reached -- no lock left to release

    // Hub-owner revenue share: a Square leg's share was already settled at authorize time through
    // app_fee_allocations (ADR-123). A leg carrying a share that was never settled (it predates ADR-123, or
    // its allocation failed) falls into the bounded manual-payout reconciliation bucket (ADR-123 §3.3/§4).
    for (const leg of captured) {
      if (!leg.hubOwnerShareAmount || Number(leg.hubOwnerShareAmount) <= 0 || leg.hubOwnerShareSettledAt) continue;
      console.log(
        `[captureBoothCart] Leg ${leg.id} carries hubOwnerShareAmount=${leg.hubOwnerShareAmount} with no authorize-time allocation -- ` +
          'it falls into the manual hub-owner payout reconciliation bucket (ADR-123 §3.3/§4).'
      );
    }

    return res.status(200).json({ success: true, itemsSold: purchaseIds.length, purchaseIds });
  } catch (error) {
    console.error('[captureBoothCart] Error:', error);
    await releaseCaptureLock();
    return res.status(500).json({ error: 'Failed to capture cart payment' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/cash/capture
 * Body: { cashReceivedCents: number }
 * Cash rail for venue/multi-vendor carts (2026-07-31, Patrick-approved). Unlike the
 * TERMINAL/QR rails there is no PaymentIntent, no authorize step, and nothing to poll
 * or tap -- the cashier already has the cash in hand when this is called, so every leg
 * goes straight to CAPTURED. No Stripe call is made anywhere in this function.
 *
 * Runs the SAME checkout guard + cart lock (beginCartCheckout) the TERMINAL/QR rails'
 * first authorize call runs, and the SAME race-safe IN_PROGRESS -> CAPTURING capture
 * lock captureBoothCart uses, reused here rather than re-implemented, since this is the
 * cart's only capture attempt (no separate authorize step precedes it).
 *
 * Deliberately does NOT require booth.stripeAccountType === 'standard' && booth.stripeOnboarded
 * the way the TERMINAL/QR rails do before charging a booth's own connected account --
 * a cash sale never touches any booth's Stripe account, so a vendor who never onboarded
 * to Stripe can still ring up a cash sale at this register. Fee math still runs (via
 * computeLegFeeSplit's skipReadinessGate) purely for REPORTING -- the vendor notification
 * quotes what the platform fee and hub-owner revenue share WOULD be, since the organizer
 * and vendor still owe each other that money, just settled outside Stripe.
 *
 * MUST NEVER call transferHubOwnerShareForLeg -- see finalizeCapturedLegs' own comment.
 * A cash leg's amount never lands in the platform's Stripe balance, so there is nothing
 * for that function to Transfer out of; calling it here would pay the hub owner real
 * platform funds for a sale that collected none.
 */
export const captureBoothCartCash = async (req: BoothAuthRequest, res: Response) => {
  let lockedCartId: string | null = null;
  const releaseCaptureLock = async () => {
    if (!lockedCartId) return;
    await prisma.boothCartTransaction
      .updateMany({ where: { id: lockedCartId, status: 'CAPTURING' }, data: { status: 'IN_PROGRESS' } })
      .catch((err) => console.error('[captureBoothCartCash] Failed to release capture lock (non-fatal):', err));
  };
  try {
    const { hubId, cartTransactionId } = req.params;
    const { cashReceivedCents } = req.body as { cashReceivedCents?: number };
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    if (typeof cashReceivedCents !== 'number' || !Number.isFinite(cashReceivedCents) || cashReceivedCents < 0) {
      return res.status(400).json({ error: 'cashReceivedCents is required and must be a non-negative number' });
    }

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status === 'COMPLETED') {
      return res.status(200).json({ success: true, message: 'Cart already completed' });
    }

    // Standard cart-checkout guard/lock reuse (same as the TERMINAL/QR rails' first
    // authorize call) -- runs assertBoothCartCheckoutAllowed exactly once for this cart
    // and atomically flips PENDING -> IN_PROGRESS. No-op if a prior (abandoned) authorize
    // attempt on this same cart already ran it.
    try {
      await beginCartCheckout({
        cart,
        hubId,
        cashierTeamMemberId: req.boothAuth.type === 'TEAM_MEMBER' ? req.boothAuth.teamMemberId : null,
        cashierBoothId: req.boothAuth.type === 'BOOTH' ? req.boothAuth.vendorBoothId : null,
        context: 'boothCartCashCapture',
      });
    } catch (guardError: any) {
      if (guardError instanceof CheckoutGuardError) {
        return res.status(403).json({ error: guardError.message });
      }
      if (typeof guardError?.message === 'string' && guardError.message.startsWith('CART_NOT_CHARGEABLE:')) {
        return res.status(409).json({ error: `Cart cannot be charged (status: ${guardError.message.split(':')[1]})` });
      }
      throw guardError;
    }

    // Race-safe capture lock -- same conditional-updateMany idiom captureBoothCart uses,
    // reused here since a cash cart has no separate authorize step before this call: this
    // IS both the authorize and the capture, all in one request.
    const captureLock = await prisma.boothCartTransaction.updateMany({
      where: { id: cart.id, status: 'IN_PROGRESS' },
      data: { status: 'CAPTURING' },
    });
    if (captureLock.count !== 1) {
      return res.status(409).json({ error: 'This cart is already being captured by another request' });
    }
    lockedCartId = cart.id;

    const booths = await prisma.vendorBooth.findMany({
      where: { id: { in: cart.boothsRepresented } },
      include: { hub: { select: { organizer: { select: { id: true, squareMerchantId: true, subscriptionTier: true, stripeConnectId: true, stripeOnboarded: true, stripeAccountType: true, squareOnboarded: true, squareLocationId: true } } } } },
    });

    // Cash is due only for booths that no card (or earlier cash) leg has paid yet.
    const cartLegs = await prisma.boothCartLeg.findMany({
      where: { cartTransactionId: cart.id, status: { in: ['PENDING', 'REQUIRES_CAPTURE', 'CAPTURED'] } },
    });
    const paidLegs = cartLegs.filter((l) => l.status === 'CAPTURED');
    const openLegs = cartLegs.filter((l) => l.status !== 'CAPTURED');
    const paidBoothIds = new Set(paidLegs.map((l) => l.vendorBoothId));

    // Resolve every represented booth's items + amount BEFORE validating the cash
    // received, so the cashier is told the real total, not a stale cart.totalAmount.
    const boothAmounts: Array<{ booth: (typeof booths)[number]; amountCents: number }> = [];
    let totalCents = 0;
    for (const booth of booths) {
      if (paidBoothIds.has(booth.id)) continue;
      const items = await resolveBoothLegItems(cart.id, cart.boothsRepresented, booth.id);
      // ADR cashier-discretionary-discount (2026-09-25): netPriceCents already reflects
      // markdown + cashier discretion, freshly clamped on this same read -- see
      // resolveBoothLegItems' own comment. Cash has no separate authorize step, so this
      // IS the defensive "capture time" re-run the ADR calls for.
      const amountCents = items.reduce((sum, i) => sum + i.netPriceCents, 0);
      if (amountCents <= 0) continue; // nothing to charge this booth -- no leg needed
      boothAmounts.push({ booth, amountCents });
      totalCents += amountCents;
    }

    if (boothAmounts.length === 0 && paidLegs.length > 0) {
      // Everything was paid already: record what is missing, close the cart, take no cash.
      const recordedIds = await finalizeCapturedLegs(cart, paidLegs);
      lockedCartId = null;
      return res.status(200).json({ success: true, itemsSold: recordedIds.length, purchaseIds: recordedIds, totalCents: 0, cashReceivedCents, changeCents: cashReceivedCents });
    }
    if (boothAmounts.length === 0) {
      await releaseCaptureLock();
      return res.status(400).json({ error: 'The venue cart is empty.' });
    }

    if (cashReceivedCents < totalCents) {
      await releaseCaptureLock();
      return res.status(400).json({
        error: `Cash received ($${(cashReceivedCents / 100).toFixed(2)}) is less than the total due ($${(totalCents / 100).toFixed(2)}).`,
        totalCents,
      });
    }
    const changeCents = cashReceivedCents - totalCents;

    // Give the card holds back before any cash is recorded, so nobody pays twice.
    const foundPaid: typeof openLegs = [];
    let holdStuck = false;
    for (const leg of openLegs) {
      let outcome: Awaited<ReturnType<typeof voidOpenCartLeg>> = 'UNKNOWN';
      try {
        outcome = await voidOpenCartLeg(leg);
      } catch (voidErr) {
        console.error(`[captureBoothCartCash] Could not release the card hold of leg ${leg.id}:`, voidErr);
      }
      if (outcome === 'CAPTURED') foundPaid.push(leg);
      else if (outcome === 'UNKNOWN') holdStuck = true;
    }
    if (foundPaid.length > 0) {
      await finalizeCapturedLegs(cart, foundPaid, { complete: false });
      const foundPaidIds = new Set(foundPaid.map((l) => l.vendorBoothId));
      const dueCents = boothAmounts.filter((b) => !foundPaidIds.has(b.booth.id)).reduce((sum, b) => sum + b.amountCents, 0);
      await releaseCaptureLock();
      return res.status(409).json({
        error: `Part of this cart was already paid by card. No cash was recorded. The cash total is now $${(dueCents / 100).toFixed(2)}.`,
        code: 'BOOTH_CART_PARTLY_PAID',
        totalCents: dueCents,
      });
    }
    if (holdStuck) {
      await releaseCaptureLock();
      return res.status(409).json({
        error: 'The card hold on this cart could not be released, so no cash was recorded. Wait a moment and try again, or cancel this cart and start a new one.',
        code: 'CARD_HOLD_NOT_RELEASED',
      });
    }

    const legRows: Prisma.BoothCartLegUncheckedCreateInput[] = [];
    for (const { booth, amountCents } of boothAmounts) {
      // Cash-only variant: computes platformFeeCents/hubOwnerShareCents for reporting
      // WITHOUT blocking on the hub owner's Stripe onboarding readiness -- see
      // computeLegFeeSplit's skipReadinessGate comment. blocked can never be true here.
      const feeSplit = await computeLegFeeSplit({
        amountCents,
        revenueSharePercent: currentRevenueShare(booth), // the share at the time of this sale
        processor: 'STRIPE', // irrelevant here (skipReadinessGate below), set for consistency/clarity only
        hubOwnerOrganizer: booth.hub.organizer,
        skipReadinessGate: true,
        // ADR-127 cashier-bonus/self-checkout-fee-waiver build spec (2026-09-25):
        // cart.cashierBoothId is who is operating the register for the whole cart;
        // booth.id is who owns this particular leg's items.
        cartCashierBoothId: cart.cashierBoothId,
        legOwnerVendorBoothId: booth.id,
        // ADR-127 hacker-pass fix (2026-09-25): the house booth has no boothToken, so
        // cartCashierBoothId can never equal its own id -- pass this so a house-booth
        // leg is waived like self-checkout regardless of who is cashiering.
        legOwnerIsHubOwnerBooth: booth.isHubOwnerBooth,
      });
      if (feeSplit.blocked) {
        // Unreachable with skipReadinessGate: true, but never silently drop a booth's
        // leg if this ever changes -- fail loudly instead of charging cash for goods
        // that then have no leg/Purchase row recording the sale.
        await releaseCaptureLock();
        return res.status(500).json({ error: `Unexpected fee-split failure for booth "${booth.vendorName}"` });
      }

      legRows.push({
        cartTransactionId: cart.id,
        vendorBoothId: booth.id,
        stripeAccountId: booth.stripeAccountId ?? '',
        // Mirrors terminalController.ts's existing cash-sale placeholder pattern
        // (stripePaymentIntentId is @unique and non-null) -- no real Stripe object
        // backs a cash leg.
        stripePaymentIntentId: `cash_${randomUUID()}`,
        amountCents,
        rail: 'CASH',
        status: 'CAPTURED',
        hubOwnerShareAmount: feeSplit.hubOwnerShareCents > 0 ? new Decimal(feeSplit.hubOwnerShareCents / 100) : null,
        platformFeeCents: feeSplit.applicationFeeAmountCents - feeSplit.hubOwnerShareCents,
        // ADR-127 cashier-bonus/self-checkout-fee-waiver build spec (2026-09-25):
        // snapshot who cashiered this leg's cart + the bonus portion of
        // hubOwnerShareAmount above, so the mall has a queryable record of what it
        // owes the cashiering vendor out-of-band.
        cashierBoothId: cart.cashierBoothId,
        cashierBonusCents: feeSplit.cashierBonusCents,
      });
    }
    // All or none: a leg without the others would read as "this booth has paid" on the next attempt.
    const legs = await prisma.$transaction(legRows.map((data) => prisma.boothCartLeg.create({ data })));

    // Finalize exactly like captureBoothCart does (Purchase rows, stock decrement,
    // cross-channel hooks, receipt, mark cart COMPLETED, notify each vendor) --
    // deliberately WITHOUT the hub-owner Transfer loop captureBoothCart runs right
    // after this same call. See this function's own doc-comment and
    // finalizeCapturedLegs' doc-comment for why that call must never appear here.
    const purchaseIds = await finalizeCapturedLegs(cart, [...paidLegs, ...legs]);
    lockedCartId = null; // terminal state reached -- no lock left to release

    return res.status(200).json({
      success: true,
      itemsSold: purchaseIds.length,
      purchaseIds,
      totalCents,
      cashReceivedCents,
      changeCents,
    });
  } catch (error) {
    console.error('[captureBoothCartCash] Error:', error);
    await releaseCaptureLock();
    return res.status(500).json({ error: 'Failed to record cash sale' });
  }
};

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/cancel
 * ADR-020 step 6, Patrick-approved v1 behavior: whole-cart-cancel-and-restart (NOT
 * partial-capture/split-transaction — that was explicitly rejected). Cancels every
 * uncaptured leg (free — no charge ever appeared, matches Stripe's own Terminal
 * guidance) and releases the cart's reserved items back to AVAILABLE. The cashier
 * starts a NEW cart, omitting whichever vendor's items couldn't be resolved — this
 * endpoint does not attempt to auto-resume or retry the same cart.
 */
export const cancelBoothCart = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status === 'COMPLETED') {
      return res.status(409).json({ error: 'Cart is already completed. Cannot cancel; use refund instead.' });
    }
    if (cart.status === 'FAILED') {
      return res.status(200).json({ success: true, message: 'Cart already cancelled' });
    }
    if (cart.status === 'CAPTURING') {
      // findasale-hacker adversarial pass, 2026-07-08: without this check, a /cancel
      // call racing a concurrent /capture call could try to release/cancel legs the
      // capture loop is actively finalizing -- this closes that window for the entire
      // duration of a capture attempt (see captureBoothCart's capture lock).
      return res.status(409).json({ error: 'Cart is currently being captured. Cannot cancel right now; try again shortly.' });
    }

    // Core release logic (Stripe-leg-cancel + item-release + status-flip-to-FAILED) is
    // extracted into vendorBoothCartLifecycleService.ts (2026-08-01) so the abandonment
    // sweep job can reuse it -- this function keeps only its own HTTP-request-specific
    // guards above (auth, COMPLETED/FAILED/CAPTURING status checks).
    const { cancelledLegIds, paidLegIds } = await releasePendingCartHold(cart);
    if (paidLegIds.length > 0) {
      await finalizePaidCartLegs(cart.id);
      return res.status(200).json({
        success: true,
        cancelledLegIds,
        paidLegIds,
        message: 'Booths that were already paid stay sold. Everything else in the cart was released.',
      });
    }

    return res.status(200).json({ success: true, cancelledLegIds });
  } catch (error) {
    console.error('[cancelBoothCart] Error:', error);
    return res.status(500).json({ error: 'Failed to cancel cart' });
  }
};


/**
 * GET /api/organizer/hubs/:hubId/cart-transactions
 * Organizer-only audit view: cashier, timestamp, booths represented, total.
 */

/**
 * GET /api/organizer/hubs/:hubId/cart/items?q=<string>&vendorBoothId=<optional>
 * Hub-wide item search (2026-07-31). Replaces searchVendorBoothItems (confirmed unused
 * anywhere else in the codebase, deleted rather than deprecated) -- that endpoint was
 * booth-scoped, but venue mode's cashier UI (pos.tsx, ?venue=<hubId>) has no single
 * selectedSaleId to search against (no one sale spans a multi-vendor hub), so "Search
 * by title or SKU" there silently never worked. This searches every CONFIRMED, claimed
 * booth's sellable items at once by title OR sku, optionally narrowed to one booth via
 * vendorBoothId (keeps serving the old QR-fail single-booth-fallback case too). Reuses
 * the exact same ownership-resolution pattern addBoothCartItems uses (CONFIRMED
 * VendorBooth at this hub, owner resolved via Item.organizerId) so the result set is
 * guaranteed to match what would actually be accepted into the cart.
 */
export const searchHubCartItems = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId } = req.params;
    const { q, vendorBoothId } = req.query as { q?: string; vendorBoothId?: string };
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });

    const confirmedBooths = await prisma.vendorBooth.findMany({
      where: {
        hubId,
        status: 'CONFIRMED',
        userId: { not: null },
        ...(vendorBoothId ? { id: vendorBoothId } : {}),
      },
      select: { id: true, userId: true, vendorName: true, boothNumber: true },
    });

    // Fix 2 (2026-08-01): lazily provision the house booth so the hub owner's own
    // items are searchable/sellable here too. Only resolved when it could plausibly
    // matter -- no explicit vendorBoothId filter (a general search should include it),
    // or an explicit filter that found nothing above (it might be asking for the house
    // booth on its very first use, before it exists) -- so an ordinary single-vendor-
    // booth search never pays the extra lookup.
    if (!vendorBoothId || confirmedBooths.length === 0) {
      const houseBooth = await getOrCreateHouseBooth(hubId);
      if (houseBooth && (!vendorBoothId || vendorBoothId === houseBooth.id)) {
        const houseBoothRow = await prisma.vendorBooth.findUnique({
          where: { id: houseBooth.id },
          select: { id: true, userId: true, vendorName: true, boothNumber: true },
        });
        if (houseBoothRow && !confirmedBooths.some((b) => b.id === houseBoothRow.id)) {
          confirmedBooths.push(houseBoothRow);
        }
      }
    }

    // Same generic 404 whether the requested booth doesn't exist, belongs to a
    // different hub, isn't CONFIRMED, or is unclaimed -- no distinct signal leaked,
    // mirrors the old searchVendorBoothItems rejection behavior.
    if (vendorBoothId && confirmedBooths.length === 0) {
      return res.status(404).json({ error: 'Booth not found' });
    }

    // Resolve every booth's claiming User -> Organizer (mirrors addBoothCartItems'
    // owner-resolution pattern) so items can be mapped back to the right booth below.
    const userIds = Array.from(new Set(confirmedBooths.map((b) => b.userId as string)));
    const organizers = userIds.length
      ? await prisma.organizer.findMany({ where: { userId: { in: userIds } }, select: { id: true, userId: true } })
      : [];
    const userIdToOrganizerId = new Map(organizers.map((o) => [o.userId, o.id]));
    const organizerIdToBooth = new Map<string, (typeof confirmedBooths)[number]>();
    for (const booth of confirmedBooths) {
      const organizerId = booth.userId ? userIdToOrganizerId.get(booth.userId) : undefined;
      if (organizerId) organizerIdToBooth.set(organizerId, booth);
    }
    const organizerIds = Array.from(organizerIdToBooth.keys());

    if (organizerIds.length === 0) {
      return res.status(200).json({ items: [] });
    }

    const items = await prisma.item.findMany({
      where: {
        organizerId: { in: organizerIds },
        status: 'AVAILABLE',
        OR: [
          { title: { contains: q ?? '', mode: 'insensitive' as const } },
          { sku: { contains: q ?? '', mode: 'insensitive' as const } },
        ],
      },
      select: { id: true, title: true, sku: true, price: true, photoUrls: true, organizerId: true, stockTotal: true, stockSold: true },
      orderBy: { title: 'asc' },
      take: 50,
    });

    // ADR-136 Addendum B (#659): which results are bulk lots, so the cashier is asked for a number of cards (bulkLines) instead of
    // adding the lot as one item. Never fails the search: a failed lookup means no lot flags (the add itself still refuses a lot
    // sent as a plain item).
    let searchLotIds = new Set<string>();
    try {
      searchLotIds = await findBulkLotItemIds(prisma as unknown as BulkLotDb, items.map((i) => i.id), false);
    } catch {
      searchLotIds = new Set<string>();
    }

    // ADR-136 Addendum E (#659): a lot with a pack size is offered as packs here, not as a free quantity. Never fails the search.
    let searchPackSizes = new Map<string, number | null>();
    if (searchLotIds.size > 0) {
      try {
        searchPackSizes = await loadLotPackSizes(prisma as unknown as BulkLotDb, Array.from(searchLotIds), false);
      } catch {
        searchPackSizes = new Map<string, number | null>();
      }
    }

    return res.status(200).json({
      items: items.map((item) => {
        const booth = item.organizerId ? organizerIdToBooth.get(item.organizerId) : undefined;
        const isLot = searchLotIds.has(item.id);
        const searchPackSize = searchPackSizes.get(item.id);
        return {
          id: item.id,
          title: item.title,
          sku: item.sku,
          price: item.price,
          photoUrls: item.photoUrls,
          vendorBoothId: booth?.id ?? null,
          vendorName: booth?.vendorName ?? null,
          boothNumber: booth?.boothNumber ?? null,
          // For a lot, price is dollars per 1,000 cards and the cart line is a number of cards.
          ...(isLot ? { bulkLot: true, remainingCards: Math.max(0, (item.stockTotal ?? 0) - (item.stockSold ?? 0)) } : {}),
          // Pack lot: the cashier adds whole packs (packLines). `pack` carries the server priced numbers to show.
          ...(isLot && typeof searchPackSize === 'number' ? { pack: packViewForRow({ price: item.price, status: 'AVAILABLE', stockTotal: item.stockTotal, stockSold: item.stockSold }, searchPackSize) } : {}),
        };
      }),
    });
  } catch (error) {
    console.error('[searchHubCartItems] Error:', error);
    return res.status(500).json({ error: 'Failed to search hub items' });
  }
};

export const listBoothCartTransactions = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const { hubId } = req.params;

    const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
    if (!organizer) return res.status(404).json({ error: 'Organizer profile not found' });

    const hub = await prisma.saleHub.findFirst({ where: { id: hubId, organizerId: organizer.id } });
    if (!hub) return res.status(404).json({ error: 'Hub not found' });

    const transactions = await prisma.boothCartTransaction.findMany({
      where: { hubId },
      select: {
        id: true, totalAmount: true, boothsRepresented: true, status: true, createdAt: true,
        cashierTeamMemberId: true, cashierBoothId: true, stripePaymentIntentId: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.status(200).json(
      transactions.map((t) => ({ ...t, totalAmount: t.totalAmount.toString() }))
    );
  } catch (error) {
    console.error('[listBoothCartTransactions] Error:', error);
    return res.status(500).json({ error: 'Failed to list cart transactions' });
  }
};

// ---------------------------------------------------------------------------
// Consignor price tags in a hub cart
// ---------------------------------------------------------------------------

function sendTagError(res: Response, err: ConsignorTagError) {
  return res.status(err.status).json({ error: err.message, ...consignorTagErrorBody(err) });
}

/**
 * POST /api/organizer/hubs/:hubId/cart/:cartTransactionId/consignor-tags
 * Body: { saleId, consignorId, nonce, sig, priceCents }  (the c / n / s / price / sale id read off a scanned consignor tag)
 *
 * This is also the hub register's scan-time verification (the single-sale /pos/consignor-tag/verify authorizes the caller as the sale
 * owner, which a mall cashier is not). Same booth-cart auth as every other hub-cart route (callerOwnsCart), so a mall cashier, a team
 * member, the hub owner or a vendor with register access may scan a tag for any booth, exactly as they may add any booth's items.
 *
 * Verifies the signed tag for the organizer who owns the tag's SALE (flag, signing configured, TEAMS, HMAC, consignor in that organizer's
 * workspace, archived consignor refused for a NEW scan), resolves that organizer's booth in this hub (the house booth when they are the hub
 * owner, else their CONFIRMED booth; 409 TAG_SELLER_NO_BOOTH when they have none), and adds it to the cart as a line on that booth's leg.
 * Answers with the consignor name, price and booth number / vendor name for the cashier to read.
 */
export const addBoothCartConsignorTag = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const saleId = typeof body.saleId === 'string' ? body.saleId : '';
    if (!saleId || saleId.length > 64) {
      return res.status(400).json({ error: 'This price tag is not valid.', message: 'This price tag is not valid.', code: 'TAG_INVALID' });
    }

    const hub = await prisma.saleHub.findUnique({
      where: { id: hubId },
      select: { id: true, isActive: true, organizerId: true },
    });
    if (!hub) return res.status(404).json({ error: 'Hub not found' });
    if (!hub.isActive) return res.status(403).json({ error: 'This market has been closed and can no longer accept payments.' });

    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status !== 'PENDING') return res.status(409).json({ error: `Cart is not open for edits (status: ${cart.status})` });

    let resolvedTag;
    try {
      resolvedTag = await resolveHubTagLine(hub, saleId, toTagLineInput(body));
    } catch (err) {
      if (isConsignorTagError(err)) return sendTagError(res, err);
      throw err;
    }
    const { tag, organizerId: tagOrganizerId, vendorBoothId: tagBoothId } = resolvedTag;

    const line: CartTagLine = {
      consignorId: tag.consignorId,
      nonce: tag.nonce,
      sig: tag.sig,
      priceCents: tag.priceCents,
      saleId,
      organizerId: tagOrganizerId,
      vendorBoothId: tagBoothId,
    };
    const tagBooth = await prisma.vendorBooth.findUnique({
      where: { id: tagBoothId },
      select: { boothNumber: true, vendorName: true, isHubOwnerBooth: true },
    });

    // One transaction under an advisory lock: two scans of the same tag (or a tag racing checkout) cannot both pass.
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'boothcart-tags:' + cart.id}))`;
      const fresh = await tx.boothCartTransaction.findFirst({
        where: { id: cart.id, hubId },
        select: { status: true, boothsRepresented: true, consignorLines: true },
      });
      if (!fresh || fresh.status !== 'PENDING') return { kind: 'NOT_OPEN' as const, status: fresh?.status ?? 'unknown' };
      const existing = parseStoredTagLines((fresh as any).consignorLines ?? null);
      if (existing.some((l) => l.nonce === line.nonce)) return { kind: 'DUPLICATE' as const };
      if (existing.length >= MAX_CART_TAG_LINES) return { kind: 'FULL' as const };
      const updated = await tx.boothCartTransaction.update({
        where: { id: cart.id },
        data: {
          consignorLines: [...existing, line] as any,
          boothsRepresented: Array.from(new Set([...fresh.boothsRepresented, line.vendorBoothId])),
          totalAmount: { increment: line.priceCents / 100 },
        },
      });
      return { kind: 'OK' as const, cart: updated };
    });

    if (outcome.kind === 'NOT_OPEN') return res.status(409).json({ error: `Cart is not open for edits (status: ${outcome.status})` });
    if (outcome.kind === 'DUPLICATE') {
      return res.status(400).json({ error: 'This tag is already in the cart.', message: 'This tag is already in the cart.', code: 'TAG_DUPLICATE' });
    }
    if (outcome.kind === 'FULL') return res.status(409).json({ error: 'This cart already has the maximum number of price tags.', code: 'TAG_CART_FULL' });

    return res.status(200).json({
      cart: outcome.cart,
      line: {
        nonce: line.nonce,
        title: formatTagTitle(line.priceCents),
        consignorName: tag.consignorName,
        priceCents: line.priceCents,
        saleId,
        vendorBoothId: line.vendorBoothId,
        boothNumber: tagBooth?.boothNumber ?? null,
        vendorName: tagBooth?.vendorName ?? null,
        isHouseBooth: !!tagBooth?.isHubOwnerBooth,
      },
    });
  } catch (error) {
    console.error('[addBoothCartConsignorTag] Error:', error);
    return res.status(500).json({ error: 'Failed to add the price tag to the cart' });
  }
};

/**
 * DELETE /api/organizer/hubs/:hubId/cart/:cartTransactionId/consignor-tags/:nonce
 * Takes one price tag out of a still-open cart. Nothing was reserved or minted, so this only edits the cart row.
 */
export const removeBoothCartConsignorTag = async (req: BoothAuthRequest, res: Response) => {
  try {
    const { hubId, cartTransactionId, nonce } = req.params;
    if (!req.boothAuth) return res.status(401).json({ error: 'Booth/team authentication required' });
    const cart = await prisma.boothCartTransaction.findFirst({ where: { id: cartTransactionId, hubId } });
    if (!cart) return res.status(404).json({ error: 'Cart not found' });
    if (!callerOwnsCart(req.boothAuth, cart)) return res.status(403).json({ error: CART_NOT_YOURS_ERROR });
    if (cart.status !== 'PENDING') return res.status(409).json({ error: `Cart is not open for edits (status: ${cart.status})` });

    // Lot lines are read through the safe wrapper (the table may not exist while the flag is off), before the transaction.
    const lotBoothIds = (await readCartLotLines(cart.id)).map((l) => l.vendorBoothId).filter((id): id is string => !!id);

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'boothcart-tags:' + cart.id}))`;
      const fresh = await tx.boothCartTransaction.findFirst({ where: { id: cart.id, hubId }, select: { status: true, consignorLines: true } });
      if (!fresh || fresh.status !== 'PENDING') return { kind: 'NOT_OPEN' as const, status: fresh?.status ?? 'unknown' };
      const existing = parseStoredTagLines((fresh as any).consignorLines ?? null);
      const removed = existing.find((l) => l.nonce === nonce);
      if (!removed) return { kind: 'NOT_FOUND' as const };
      const next = existing.filter((l) => l.nonce !== nonce);
      const plainBooths = await tx.item.findMany({
        where: { boothCartTransactionId: cart.id, status: 'RESERVED' },
        select: { vendorBoothId: true },
        distinct: ['vendorBoothId'],
      });
      const stillRepresented = Array.from(
        new Set([
          ...plainBooths.map((b) => b.vendorBoothId).filter((id): id is string => !!id),
          ...lotBoothIds,
          ...next.map((l) => l.vendorBoothId).filter((id): id is string => !!id),
        ])
      );
      const updated = await tx.boothCartTransaction.update({
        where: { id: cart.id },
        data: { consignorLines: next as any, boothsRepresented: stillRepresented, totalAmount: { decrement: removed.priceCents / 100 } },
      });
      return { kind: 'OK' as const, cart: updated };
    });

    if (outcome.kind === 'NOT_OPEN') return res.status(409).json({ error: `Cart is not open for edits (status: ${outcome.status})` });
    if (outcome.kind === 'NOT_FOUND') return res.status(404).json({ error: 'That price tag is not in this cart.' });
    let updatedCart = outcome.cart;
    if (Number(updatedCart.totalAmount) < 0) {
      updatedCart = await prisma.boothCartTransaction.update({ where: { id: cart.id }, data: { totalAmount: 0 } });
    }
    return res.status(200).json({ removed: true, cart: updatedCart });
  } catch (error) {
    console.error('[removeBoothCartConsignorTag] Error:', error);
    return res.status(500).json({ error: 'Failed to remove the price tag from the cart' });
  }
};
