import { SquareError } from 'square';
import { getSquarePlatformClient } from '../utils/square';
import { toSquareMoney, buildSquareIdempotencyKey } from './squarePaymentService';
import { addDaysUtc, MS_PER_DAY } from '../utils/billingPeriod'; // 2026-09-30: one UTC-millisecond way to advance periods / deadlines (no local-time setDate)

/**
 * Square Plan B Billing Service (2026-09-13) -- Cards API + FindA.Sale-owned scheduler for
 * PRO/TEAMS organizer subscriptions and Hunt Pass shopper subscriptions.
 *
 * WHY NOT SQUARE'S NATIVE SUBSCRIPTIONS API: confirmed via a live fetch of Square's own docs
 * (developer.squareup.com/docs/subscriptions-api/overview, 2026-09-09) -- "Catalog items sold
 * through subscriptions must be shipped to the customer" is stated as a blanket requirement
 * with no digital/service carve-out. FindA.Sale's PRO/TEAMS tiers and Hunt Pass are pure
 * service subscriptions with nothing to ship, so the native API does not fit. Full detail:
 * claude_docs/feature-notes/square-changeover-remaining-work-scoping-2026-09-09.md Section 2.
 *
 * DESIGN ("Plan B", architect-approved GO): tokenize a card client-side (Square Web Payments
 * SDK), store it as a Card-on-file against a Customer in FindA.Sale's OWN platform Square
 * account (NOT any organizer's connected account -- see utils/square.ts's
 * getSquarePlatformClient() header comment for the platform-vs-merchant client distinction),
 * then a daily cron (jobs/squareBillingChargeJob.ts) charges that stored card when the
 * relevant *CurrentPeriodEnd/*Expiry field says a renewal is due, following the same
 * dunning/grace conventions already established in tierGraceService.ts (7-day grace) rather
 * than inventing a new one.
 *
 * All money-moving functions here are used ONLY by:
 *   - billingController.ts's createSquareBillingSubscription / cancelSquareBillingSubscription
 *     (organizer PRO/TEAMS, authenticated + ownership-scoped to req.user.id's own Organizer row)
 *   - routes/streaks.ts's /subscribe-huntpass / /cancel-huntpass (shopper, scoped to req.user.id)
 *   - jobs/squareBillingChargeJob.ts (the scheduler -- no HTTP surface, DB-driven)
 * Never accepts an organizerId/userId/amount from request input for the actual charge amount
 * -- amounts are always looked up server-side from SQUARE_TIER_PRICE_CENTS / HUNT_PASS_PRICE_CENTS
 * keyed by a tier the server itself validated, never trusted from the client (no mass
 * assignment of price).
 */

export type BillableOrganizerTier = 'PRO' | 'TEAMS';

// ASSUMPTION (flagged to Patrick in the dispatch report, not silently decided): prices mirror
// pricing.tsx's live $29/$79 monthly figures (packages/frontend/pages/pricing.tsx lines ~58,
// ~80). Square Plan B v1 supports MONTHLY billing only -- an annual price for a Square-based
// flow is not defined anywhere in this codebase, and inventing one would violate the
// Schema/Package Read Gate's "don't guess a plausible value" rule, so annual sign-up via
// Square is deliberately not offered yet (existing Stripe annual subscribers, if any real
// ones exist, are unaffected -- this only gates NEW Square sign-ups).
export const SQUARE_TIER_PRICE_CENTS: Record<BillableOrganizerTier, number> = {
  PRO: 2900,
  TEAMS: 7900,
};

/**
 * 2026-09-29 upgrade proration (PRO -> TEAMS while a paid PRO period is still running).
 * Decision: the organizer gets TEAMS immediately and pays the PRICE DIFFERENCE prorated by the
 * days left in the current period (remaining days rounded UP, capped at one interval); the period
 * end does NOT move, and the next renewal bills the full TEAMS price. Returns 0 for a
 * non-upgrade, an unknown tier, or a period that has already ended.
 */
/**
 * Prorates a flat amount by the days remaining in the current billing period (capped at one
 * full interval). Shared by computeUpgradeProrationCents (tier-diff proration) and
 * addTeamSeat's extra-seat charge (workspaceController.ts) -- same arithmetic, different inputs.
 * Returns 0 for a non-positive amount or a period that has already ended.
 */
export function prorateByRemainingDays(amountCents: number, periodEnd: Date, now: Date = new Date()): number {
  if (!(amountCents > 0)) return 0;
  const remainingMs = periodEnd.getTime() - now.getTime();
  if (!(remainingMs > 0)) return 0;
  const remainingDays = Math.min(BILLING_INTERVAL_DAYS, Math.max(1, Math.ceil(remainingMs / MS_PER_DAY)));
  return Math.round((amountCents * remainingDays) / BILLING_INTERVAL_DAYS);
}

/** Extra TEAMS seat price: $20/mo flat, not tier-dependent. */
export const ADDITIONAL_SEAT_PRICE_CENTS = 2000;

export interface SeatQuote {
  /** What is charged today: the seat price prorated for the days left in the current period. */
  amountCents: number;
  /** ISO timestamp of the end of the current billing period (the next renewal). */
  renewsOn: string;
  /** What each extra seat adds per month from the next renewal. */
  monthlyCents: number;
}

/**
 * The one place the extra-seat charge is computed, shared by GET /workspace/seat-quote (what the
 * modal shows) and POST /workspace/add-seat (what is actually charged), so the two can never drift.
 */
export function computeSeatQuote(periodEnd: Date, now: Date = new Date()): SeatQuote {
  return {
    amountCents: prorateByRemainingDays(ADDITIONAL_SEAT_PRICE_CENTS, periodEnd, now),
    renewsOn: periodEnd.toISOString(),
    monthlyCents: ADDITIONAL_SEAT_PRICE_CENTS,
  };
}

export function computeUpgradeProrationCents(
  fromTier: BillableOrganizerTier,
  toTier: BillableOrganizerTier,
  periodEnd: Date,
  now: Date = new Date()
): number {
  const diff = (SQUARE_TIER_PRICE_CENTS[toTier] ?? 0) - (SQUARE_TIER_PRICE_CENTS[fromTier] ?? 0);
  if (!(diff > 0)) return 0;
  return prorateByRemainingDays(diff, periodEnd, now);
}

// Hunt Pass: $4.99/mo, confirmed via schema.prisma comment + claude_docs/STATE.md/decisions-log.md.
export const HUNT_PASS_PRICE_CENTS = 499;

export const BILLING_INTERVAL_DAYS = 30; // Square Plan B v1: monthly only, 30-day period.

// ASSUMPTION (flagged): 7-day free trial for a brand-new PRO/TEAMS Square subscription --
// card captured now, first charge deferred until the trial ends -- reusing the SAME 7-day
// number this codebase already uses for its downgrade grace period (tierGraceService.ts's
// triggerGracePeriod) so the trial length is at least consistent with an existing product
// convention rather than invented from nothing. No trial for Hunt Pass: it's a $4.99
// impulse add-on charged immediately at signup, matching how the original (now-dead) Stripe
// Checkout flow worked (no coupon/trial was ever wired for it).
export const ORGANIZER_TRIAL_DAYS = 7;

// ASSUMPTION (flagged): dunning policy for a failed renewal charge -- do NOT revoke access on
// the first failure. Retry every 2 days, up to 3 attempts, inside a 7-day hard grace ceiling
// (same 7-day figure as the trial/downgrade grace above, for one consistent "you have a week"
// story). Only once the grace deadline has passed with no successful charge does access
// actually get revoked (organizer -> SIMPLE tier; Hunt Pass -> deactivated).
export const DUNNING_GRACE_DAYS = 7;
export const DUNNING_RETRY_INTERVAL_DAYS = 2;

export function computeNextRetryAt(from: Date = new Date()): Date {
  return addDaysUtc(from, DUNNING_RETRY_INTERVAL_DAYS);
}

export function computeGraceEndsAt(from: Date = new Date()): Date {
  return addDaysUtc(from, DUNNING_GRACE_DAYS);
}

// Hacker-pass fix (2026-09-13): only a genuine SquareError (an actual decline/response
// from Square) is safe to surface to the end user verbatim -- any OTHER exception here
// (e.g. getPlatformBillingLocationId() throwing because SQUARE_PLATFORM_LOCATION_ID isn't
// set, a network error, a thrown config error) previously fell through to `err.message`
// and would leak internal configuration details ("SQUARE_PLATFORM_LOCATION_ID is not
// set...") straight into the 400 response body a shopper/organizer sees. Non-Square errors
// now always return a generic message; the real error is still logged server-side by every
// caller's console.warn/console.error, so nothing is lost for debugging.
export function extractDeclineMessage(err: unknown): string {
  if (err instanceof SquareError) {
    const first = (err as any).errors?.[0];
    return first?.detail || first?.code || 'Card declined';
  }
  return 'Card could not be processed. Please try again.';
}

function getPlatformBillingLocationId(): string {
  const locationId = process.env.SQUARE_PLATFORM_LOCATION_ID;
  if (!locationId) {
    throw new Error(
      "[squareBillingService] SQUARE_PLATFORM_LOCATION_ID is not set -- required to charge a " +
        "stored billing card against FindA.Sale's platform Square account. Same env var " +
        'squareVendorBoothCartService.ts already depends on; Patrick sets it once from the ' +
        'Square Developer Console (Locations page for the platform application).'
    );
  }
  return locationId;
}

/**
 * Create a Square Customer + Card-on-file in FindA.Sale's OWN platform Square account from a
 * client-tokenized sourceId. Mirrors squareVendorBoothCartService.ts's
 * createSquareSharedCardForCart -- same platform-client pattern, repurposed for recurring
 * billing (one persistent Customer+Card reused across every renewal, unlike the booth-cart's
 * one-shot-per-cart Customer object).
 */
export async function createPlatformBillingCard(params: {
  referenceId: string; // organizerId or userId -- ties the Square Customer back to our own record
  sourceId: string;
  note: string;
  /** Optional human-readable name for the Square Customer (e.g. the organizer's business name). */
  displayName?: string | null;
}): Promise<{ customerId: string; cardId: string }> {
  const client = getSquarePlatformClient();

  // Square rejects a customer with none of given_name / family_name / company_name /
  // email_address / phone_number ("At least one of ... is required for a customer", confirmed
  // against the Square sandbox 2026-10-12), so always send a name. companyName carries the
  // organizer's business name when the caller has one, else a neutral label tied to referenceId.
  const customerName = (params.displayName || '').trim() || `FindA.Sale billing ${params.referenceId}`;
  const customerResponse = await client.customers.create({
    referenceId: params.referenceId,
    companyName: customerName.slice(0, 255),
    note: params.note,
  });
  const customerId = (customerResponse as any)?.customer?.id;
  if (!customerId) {
    throw new Error('[squareBillingService] Square CreateCustomer (platform account) returned no customer id');
  }

  const cardResponse = await client.cards.create({
    idempotencyKey: buildSquareIdempotencyKey(['billing-card', params.referenceId, params.sourceId]),
    sourceId: params.sourceId,
    card: {
      customerId,
      referenceId: params.referenceId,
    } as any,
  } as any);
  const cardId = (cardResponse as any)?.card?.id;
  if (!cardId) {
    throw new Error('[squareBillingService] Square CreateCard (platform account) returned no card id');
  }

  return { customerId, cardId };
}

export interface ChargeStoredCardParams {
  customerId: string;
  cardId: string;
  amountCents: number;
  idempotencyParts: Array<string | number>;
  note: string;
  referenceId: string;
  /**
   * 2026-09-29: when true, ONLY a payment whose status is exactly COMPLETED counts as success
   * (APPROVED, which Square can return for a not-yet-captured payment, is treated as a failure).
   * Organizer subscription charges (subscribe endpoint + renewal job) set this: a tier or period
   * is only ever granted against a COMPLETED payment id. Default false keeps the older
   * COMPLETED-or-APPROVED behavior for the Hunt Pass callers.
   */
  requireCompleted?: boolean;
}
export interface ChargeStoredCardSuccess {
  ok: true;
  paymentId: string;
  status: string;
}
export interface ChargeStoredCardFailure {
  ok: false;
  message: string;
  /** Square's first error code (e.g. CARD_DECLINED, NOT_FOUND) when the failure came from Square. */
  code?: string;
  /** True when Square gave no answer (lost connection, timeout, server error): the card may or may not have been charged. */
  unanswered?: true;
}

/** What to tell someone whose stored-card charge got no answer. Sent with 502 PAYMENT_UNCONFIRMED. */
export const unconfirmedBillingMessage = (notDone: string): string =>
  `We got no answer about your payment, so we do not know yet if your card was charged. Please check your card before you pay again. ${notDone} If you try again here after 10 minutes, we repeat this same payment, so you are not charged twice.`;

/**
 * User-safe wording for a failed stored-card charge, keyed by Square's error code. Square's own
 * `detail` text (e.g. "Did not find matching card") is for logs and Sentry only, never for users.
 */
export function friendlyChargeFailureMessage(code?: string | null): string {
  switch (code) {
    case 'NOT_FOUND':
    case 'INVALID_CARD':
    case 'INVALID_CARD_DATA':
    case 'CARD_NOT_SUPPORTED':
      return 'We could not find a usable card on your subscription. Please update your payment method on your subscription page and try again.';
    case 'CARD_EXPIRED':
    case 'EXPIRATION_FAILURE':
      return 'The card on your subscription has expired. Please update your payment method on your subscription page and try again.';
    case 'INSUFFICIENT_FUNDS':
      return 'Your card was declined for insufficient funds. Please try again or update your payment method on your subscription page.';
    case 'CARD_DECLINED':
    case 'GENERIC_DECLINE':
    case 'CARD_DECLINED_VERIFICATION_REQUIRED':
    case 'CVV_FAILURE':
    case 'ADDRESS_VERIFICATION_FAILURE':
    case 'TRANSACTION_LIMIT':
    case 'PAYMENT_LIMIT_EXCEEDED':
    case 'NOT_COMPLETED':
      return 'Your card was declined. Please try again or update your payment method on your subscription page.';
    default:
      return 'We could not charge your card. Please try again, or update your payment method on your subscription page.';
  }
}
export type ChargeStoredCardResult = ChargeStoredCardSuccess | ChargeStoredCardFailure;

/**
 * Charges a previously-stored platform-account card-on-file. Single-step autocomplete:true
 * (unlike squarePosPaymentAdapter's delayed-capture two-step) -- there is no shopper present
 * to complete a second step for an unattended scheduler charge, and this mirrors the same
 * single-step mode squarePaymentService.ts's createSquareCharge already uses for the online
 * checkout surface (see that file's own comment for why autocomplete:true is the right
 * choice when nothing needs a manual-capture window).
 */
export async function chargeStoredCard(params: ChargeStoredCardParams): Promise<ChargeStoredCardResult> {
  const client = getSquarePlatformClient();
  try {
    const response = await client.payments.create({
      idempotencyKey: buildSquareIdempotencyKey(params.idempotencyParts.map(String)),
      sourceId: params.cardId,
      customerId: params.customerId,
      amountMoney: toSquareMoney(params.amountCents),
      locationId: getPlatformBillingLocationId(),
      autocomplete: true,
      referenceId: params.referenceId.slice(0, 40),
      note: params.note,
    } as any);
    const payment = (response as any)?.payment;
    const statusOk = payment?.status === 'COMPLETED' || (!params.requireCompleted && payment?.status === 'APPROVED');
    if (!payment?.id || !statusOk) {
      return { ok: false, message: 'Card declined', code: 'NOT_COMPLETED' };
    }
    return { ok: true, paymentId: payment.id, status: payment.status };
  } catch (err) {
    const message = extractDeclineMessage(err);
    // Log the RAW error server-side (full detail, e.g. a missing-env-var config error)
    // even though `message` returned to the caller is deliberately generic for anything
    // that isn't a genuine Square decline -- see extractDeclineMessage's own comment.
    console.warn(`[squareBillingService] chargeStoredCard decline/error (ref ${params.referenceId}):`, err);
    const code = err instanceof SquareError ? ((err as any).errors?.[0]?.code as string | undefined) : undefined;
    // Only a 4xx from Square is an answer. Anything else leaves open whether the card was charged.
    const answered = err instanceof SquareError && Number((err as any).statusCode) < 500;
    return { ok: false, message, code, ...(answered ? {} : { unanswered: true as const }) };
  }
}

/**
 * Asks Square what became of a stored-card charge it never answered. READS ONLY: nothing is created or sent again.
 * `since` is when the charge was recorded as unanswered. Null: Square has no such payment. A payment that failed, was
 * canceled or was refunded in full is NOT_CHARGED. Throws when Square cannot be read to the end, or while the payment
 * is still open. Same approach as findVendorBoothFeePayment.
 */
export async function findStoredCardPayment(
  charge: ChargeStoredCardParams,
  since: Date
): Promise<{ outcome: 'PAID'; paymentId: string } | { outcome: 'NOT_CHARGED' } | null> {
  const page: any = await getSquarePlatformClient().payments.list({
    beginTime: new Date(since.getTime() - 15 * 60 * 1000).toISOString(),
    locationId: getPlatformBillingLocationId(),
    limit: 100,
    sortOrder: 'DESC',
  });
  let read = 0;
  let notCharged = false;
  for await (const payment of page) {
    if (++read > 5000) throw new Error('Too many payments to look through');
    if (payment?.referenceId !== charge.referenceId.slice(0, 40)) continue;
    // Other charges of the same person carry the same reference: they have another customer or another note.
    if (payment.customerId && payment.customerId !== charge.customerId) continue;
    if (payment.note && payment.note !== charge.note) continue;
    if (payment.status === 'COMPLETED' || payment.status === 'APPROVED') {
      if (Number(payment.refundedMoney?.amount ?? 0) < charge.amountCents) return { outcome: 'PAID', paymentId: payment.id };
    } else if (payment.status !== 'FAILED' && payment.status !== 'CANCELED') {
      throw new Error(`Payment ${payment.id} is still ${payment.status}`);
    }
    notCharged = true;
  }
  return notCharged ? { outcome: 'NOT_CHARGED' } : null;
}
