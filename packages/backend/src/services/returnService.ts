import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { saleTimeZone } from '../utils/saleTimeZone';

/**
 * Return requests: a shopper asks to give an item back, the seller answers Approve or Decline. Nothing here moves money. The
 * seller refunds the purchase on Payouts, as always.
 */

export const DEFAULT_RETURN_WINDOW_HOURS = 48;
/** Where there is no end to count from: a storefront that is always open, or a register shared by booths. */
export const ALWAYS_OPEN_RETURN_WINDOW_DAYS = 30;
/** How long the seller can refund a purchase here: from the purchase, or from the approval of a return asked for in time. */
export const REFUND_WINDOW_DAYS = 30;
/** Square takes no refund of a payment older than a year (developer.squareup.com/docs/payments-api/refund-payments). */
const SQUARE_REFUND_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The first request and two more after a no. */
export const MAX_RETURN_REQUESTS = 3;
export const MAX_RETURN_REASON = 1000;

/** What tells when a purchase was paid (paidAt). */
export const PAID_AT_SELECT = {
  createdAt: true,
  updatedAt: true,
  squareOrderId: true,
  squarePaymentLinkId: true,
  digitalReceipt: { select: { createdAt: true } },
} satisfies Prisma.PurchaseSelect;

/** What the rules below need of a purchase. The receipts and the request itself read the same columns. */
export const RETURN_RULE_SELECT = {
  id: true,
  status: true,
  processor: true,
  ...PAID_AT_SELECT,
  boothCartTransactionId: true,
  boothCartTransaction: { select: { hub: { select: { organizer: { select: { id: true, userId: true, businessName: true, isClaimed: true, isUnmanagedListing: true, timezone: true } } } } } },
  sale: {
    select: {
      title: true, endDate: true, isOngoing: true, returnWindowHours: true, state: true,
      organizer: { select: { id: true, userId: true, businessName: true, isClaimed: true, isUnmanagedListing: true, timezone: true } },
    },
  },
  returnRequests: { select: { id: true, status: true, requestedAt: true, resolvedAt: true }, orderBy: { requestedAt: 'desc' } },
} satisfies Prisma.PurchaseSelect;

type ReturnPurchase = Prisma.PurchaseGetPayload<{ select: typeof RETURN_RULE_SELECT }>;

/** Who sold it. A register shared by booths belongs to the hub's organizer, as it does for refunds (refundController.ts). */
const sellerOf = (p: ReturnPurchase) => (p.boothCartTransactionId ? p.boothCartTransaction?.hub.organizer : p.sale?.organizer) ?? null;

/** The purchases an organizer answers for: the same rule as sellerOf, for a query. */
const soldBy = (organizerId: string): Prisma.PurchaseWhereInput => ({
  OR: [
    { boothCartTransactionId: null, sale: { organizerId } },
    { boothCartTransaction: { hub: { organizerId } } },
  ],
});

type PaidAtFacts = Prisma.PurchaseGetPayload<{ select: typeof PAID_AT_SELECT }>;
type DeadlineFacts = PaidAtFacts & {
  sale: Pick<NonNullable<ReturnPurchase['sale']>, 'endDate' | 'isOngoing' | 'returnWindowHours'> | null;
};

/**
 * When the buyer paid. A purchase is written once it is paid, except an auction win: that one is written when the auction closes,
 * with a Square link the winner pays through later. Its digital receipt is written at the payment. One paid before that was so has
 * only the last change of the row. Both can be later than the payment but never earlier, so no window is cut short.
 */
export function paidAt(p: PaidAtFacts): number {
  if (!p.squareOrderId && !p.squarePaymentLinkId) return p.createdAt.getTime();
  return Math.min(p.updatedAt.getTime(), p.digitalReceipt?.createdAt.getTime() ?? Infinity);
}

/**
 * Until when a return can be asked for: 48 hours after the sale ends, or after the payment if that came later, as for an auction
 * win. An always-open storefront has no real end (its endDate is a placeholder that can be years away) and a register shared by
 * booths has no sale at all: 30 days from the payment. A sale with a window of its own has that one instead.
 */
export function returnDeadline(p: DeadlineFacts): Date {
  const paid = paidAt(p);
  const ends = p.sale && !p.sale.isOngoing ? p.sale.endDate.getTime() : null;
  const hours = p.sale?.returnWindowHours || (ends === null ? ALWAYS_OPEN_RETURN_WINDOW_DAYS * 24 : DEFAULT_RETURN_WINDOW_HOURS);
  return new Date(Math.max(paid, ends ?? paid) + hours * 60 * 60 * 1000);
}

/**
 * Until when the seller can refund this purchase here. A return can be asked for on the last day of its window, and answered
 * after that, so an approval of one that was in time gives 30 days of its own. One asked for too late gives none: until
 * 2026-12-30 an always-open storefront took requests without end.
 */
export function refundDeadline(p: ReturnPurchase): Date {
  const windowEnd = returnDeadline(p);
  const approvals = p.returnRequests.flatMap((r) => (r.status === 'APPROVED' && r.resolvedAt && r.requestedAt <= windowEnd ? [r.resolvedAt.getTime()] : []));
  const bought = p.createdAt.getTime();
  const until = Math.max(bought, ...approvals) + REFUND_WINDOW_DAYS * DAY_MS;
  return new Date(p.processor === 'SQUARE' ? Math.min(until, bought + SQUARE_REFUND_DAYS * DAY_MS) : until);
}

/**
 * The age limit of a refund, for card and cash alike: null while it can be made, else what to tell and what to do instead. The
 * 30 days are a policy, not a limit of the money: every reversal (Square's fee, cash fee, consignor and referral shares)
 * goes by the purchase and not by its age. Only the seller's own refund has the longer limit of an approved return.
 */
export async function refundTooLate(
  p: { id: string; createdAt: Date; processor: string; cashLegAmount: number | null; boothCartTransactionId: string | null },
  initiatedBy: string,
  now: Date = new Date()
): Promise<{ message: string; purchaseAgeDays: number } | null> {
  const age = (now.getTime() - p.createdAt.getTime()) / DAY_MS;
  if (age <= REFUND_WINDOW_DAYS) return null;
  if (initiatedBy === 'organizer') {
    const facts = await prisma.purchase.findUnique({ where: { id: p.id }, select: RETURN_RULE_SELECT });
    if (facts && now <= refundDeadline(facts)) return null;
  }
  const dashboard = `${initiatedBy === 'organizer' && !p.boothCartTransactionId ? 'your' : "the seller's"} Square Dashboard`;
  const instead = p.processor !== 'SQUARE' || age > SQUARE_REFUND_DAYS
    ? 'Give the buyer the money back directly instead.'
    : p.cashLegAmount
      ? `Refund the card part in ${dashboard} instead, and hand back the cash part.`
      : `Refund it in ${dashboard} instead.`;
  return {
    message: `Refunds can only be issued here within ${REFUND_WINDOW_DAYS} days of purchase, or within ${REFUND_WINDOW_DAYS} days after the seller approves a return that was asked for in time. ${instead}`,
    purchaseAgeDays: Math.floor(age),
  };
}

/** Why a request has nothing left to answer, or null while the seller still has the money. */
function settledBecause(status: string): string | null {
  switch (status) {
    case 'PAID': return null;
    case 'REFUNDED': return 'This purchase has already been refunded.';
    case 'REFUNDING': return 'A refund of this purchase is being made right now.';
    case 'DISPUTED': return 'The buyer disputed this payment with their bank, so it is settled there.';
    case 'DISPUTE_LOST': return 'The buyer disputed this payment with their bank and got the money back.';
    default: return 'This purchase cannot be returned right now.';
  }
}

export type ReturnRefusalCode =
  | 'PURCHASE_NOT_FOUND' | 'ALREADY_REFUNDED' | 'PURCHASE_NOT_PAID' | 'SELLER_NOT_REACHABLE'
  | 'RETURN_ALREADY_REQUESTED' | 'RETURN_ALREADY_APPROVED' | 'RETURN_LIMIT_REACHED' | 'RETURN_WINDOW_CLOSED';
export interface ReturnRefusal { code: ReturnRefusalCode; message: string }

/** The same words for a purchase of someone else and one that does not exist. */
const NOT_FOUND: ReturnRefusal = { code: 'PURCHASE_NOT_FOUND', message: 'We could not find that purchase on your account.' };

/** Why a return of this purchase cannot be asked for now, or null when it can. The caller has checked whose purchase it is. */
export function returnRefusal(p: ReturnPurchase, now: Date = new Date()): ReturnRefusal | null {
  if (p.status === 'REFUNDED') return { code: 'ALREADY_REFUNDED', message: 'This purchase has already been refunded.' };
  if (p.status !== 'PAID') {
    return { code: 'PURCHASE_NOT_PAID', message: 'This purchase cannot be returned right now. Email support@finda.sale if you need help with it.' };
  }
  const seller = sellerOf(p);
  if (!seller || !seller.isClaimed || seller.isUnmanagedListing) {
    return { code: 'SELLER_NOT_REACHABLE', message: 'We cannot reach this seller through FindA.Sale. Email support@finda.sale and we will help you with the return.' };
  }
  if (p.returnRequests.some((r) => r.status === 'APPROVED')) {
    return { code: 'RETURN_ALREADY_APPROVED', message: 'The seller has already approved the return of this purchase.' };
  }
  if (p.returnRequests.some((r) => r.status === 'PENDING')) {
    return { code: 'RETURN_ALREADY_REQUESTED', message: 'You have already asked to return this purchase. The seller has your request.' };
  }
  if (p.returnRequests.length >= MAX_RETURN_REQUESTS) {
    return { code: 'RETURN_LIMIT_REACHED', message: `The seller has declined the return of this purchase ${MAX_RETURN_REQUESTS} times, so you cannot ask again. If something is wrong with the item, use Report Issue on your receipt.` };
  }
  const deadline = returnDeadline(p);
  if (now > deadline) {
    const day = deadline.toLocaleDateString('en-US', { dateStyle: 'long', timeZone: saleTimeZone(p.sale?.state, seller.timezone) });
    return { code: 'RETURN_WINDOW_CLOSED', message: `The return window for this purchase closed on ${day}. If something is wrong with the item, use Report Issue on your receipt.` };
  }
  return null;
}

/** What a receipt shows about returning this purchase, so that the page and the server never disagree. */
export function returnState(p: ReturnPurchase, now: Date = new Date()) {
  const refusal = returnRefusal(p, now);
  return {
    refunded: p.status === 'REFUNDED',
    canRequestReturn: refusal === null,
    returnDeadline: returnDeadline(p),
    returnRefusal: refusal,
    returnRequest: p.returnRequests[0] ?? null,
  };
}

const itemName = (p: { item?: { title: string } | null; sale?: { title: string } | null }) =>
  p.item?.title ?? (p.sale?.title ? `Purchase from ${p.sale.title}` : 'Purchase');
const RETURNS_TAB = '/shopper/history?view=receipts&tab=returns';

/** In the app and by email, like every other notice of an order. It never fails or holds up the request it is about. */
function notify(input: Omit<Parameters<typeof createNotification>[0], 'channel' | 'sendEmail'>): void {
  void createNotification({ ...input, channel: 'OPERATIONAL', sendEmail: true }).catch((err) =>
    console.error(`[return] Could not send the ${input.type} notice to user ${input.userId}:`, err));
}

export type RequestReturnResult =
  | { ok: true; returnRequest: { id: number; status: string; requestedAt: Date } }
  | { ok: false; refusal: ReturnRefusal };

export const requestReturn = async (purchaseId: string, reason: string, userId: string): Promise<RequestReturnResult> => {
  const result = await prisma.$transaction(async (tx) => {
    // One at a time per purchase, so a second click or a retry finds the first request and the seller hears of it once.
    await tx.$queryRaw`SELECT "id" FROM "Purchase" WHERE "id" = ${purchaseId} AND "userId" = ${userId} FOR UPDATE`;
    const purchase = await tx.purchase.findFirst({
      where: { id: purchaseId, userId },
      select: { ...RETURN_RULE_SELECT, amount: true, item: { select: { title: true } }, user: { select: { name: true } } },
    });
    if (!purchase) return { ok: false as const, refusal: NOT_FOUND };
    const refusal = returnRefusal(purchase);
    if (refusal) return { ok: false as const, refusal };
    const returnRequest = await tx.returnRequest.create({
      data: { purchaseId, reason },
      select: { id: true, status: true, requestedAt: true },
    });
    return { ok: true as const, returnRequest, purchase };
  });
  if (!result.ok) return result;

  const { returnRequest, purchase } = result;
  const title = itemName(purchase);
  notify({
    userId: sellerOf(purchase)!.userId,
    type: 'return_requested',
    title: `Return request: ${title}`,
    body: `${purchase.user?.name || 'A shopper'} asked to return "${title}" ($${purchase.amount.toFixed(2)}). Reason: "${reason}" Approve or decline it on your Orders page. No money moves until you refund the purchase yourself.`,
    link: '/organizer/orders#returns',
  });
  return { ok: true, returnRequest };
};

export type ResolveReturnResult = { ok: true } | { ok: false; status: 404 | 409; message: string };

/** The seller's answer. Only the organizer who sold it, only once, and not when the money has gone back: the update checks all three. */
export const resolveReturn = async (id: number, status: 'APPROVED' | 'DENIED', organizerId: string): Promise<ResolveReturnResult> => {
  const mine: Prisma.ReturnRequestWhereInput = { id, purchase: soldBy(organizerId) };
  const { count } = await prisma.returnRequest.updateMany({
    where: { id, status: 'PENDING', purchase: { ...soldBy(organizerId), status: 'PAID' } },
    data: { status, resolvedAt: new Date() },
  });
  const request = await prisma.returnRequest.findFirst({
    where: mine,
    select: { status: true, purchase: { select: { ...RETURN_RULE_SELECT, userId: true, item: { select: { title: true } } } } },
  });
  if (!request) return { ok: false, status: 404, message: 'Return request not found' };
  if (count === 0) {
    if (request.status === 'PENDING') {
      const reason = settledBecause(request.purchase.status) ?? 'Your answer could not be saved. Please try again.';
      return { ok: false, status: 409, message: `${reason} The shopper was not sent an answer.` };
    }
    return { ok: false, status: 409, message: `This return request was already ${request.status === 'APPROVED' ? 'approved' : 'declined'}.` };
  }

  const { purchase } = request;
  if (purchase.userId) {
    const title = itemName(purchase);
    const seller = sellerOf(purchase)?.businessName || 'The seller';
    const approved = status === 'APPROVED';
    notify({
      userId: purchase.userId,
      type: 'return_resolved',
      title: approved ? `Return approved: ${title}` : `Return declined: ${title}`,
      body: approved
        ? `${seller} approved your request to return "${title}". They make the refund themselves, so message them to agree how you hand the item back.`
        : `${seller} declined your request to return "${title}". If something is wrong with the item, use Report Issue on your receipt.`,
      link: RETURNS_TAB,
    });
  }
  return { ok: true };
};

const LISTED_RETURNS = 100;

/** The return requests on this organizer's sales: every one that waits for an answer, then the latest up to 100 in all. */
export const listOrganizerReturns = async (organizerId: string) => {
  const list = {
    select: {
      id: true, reason: true, status: true, requestedAt: true, resolvedAt: true,
      purchase: {
        select: { ...RETURN_RULE_SELECT, amount: true, saleId: true, guestName: true, item: { select: { title: true } }, user: { select: { name: true } } },
      },
    },
    orderBy: [{ resolvedAt: { sort: 'desc', nulls: 'first' } }, { requestedAt: 'desc' }],
  } satisfies Prisma.ReturnRequestFindManyArgs;
  const open = await prisma.returnRequest.findMany({ ...list, where: { status: 'PENDING', purchase: { ...soldBy(organizerId), status: 'PAID' } } });
  const rest = await prisma.returnRequest.findMany({
    ...list,
    where: { id: { notIn: open.map((r) => r.id) }, purchase: soldBy(organizerId) },
    take: Math.max(0, LISTED_RETURNS - open.length),
  });
  return {
    pendingCount: open.length,
    returnRequests: [...open, ...rest].map(({ purchase: p, ...r }) => ({
      ...r,
      purchaseId: p.id,
      itemTitle: itemName(p),
      saleTitle: p.sale?.title ?? null,
      buyerName: p.user?.name || p.guestName || 'A shopper',
      price: p.amount,
      purchasedAt: p.createdAt,
      refunded: p.status === 'REFUNDED',
      settled: settledBecause(p.status), // nothing to answer or refund any more, and why
      onPayouts: p.saleId !== null, // Payouts lists the purchases of a sale, each with its Refund button
      refundUntil: r.status === 'APPROVED' ? refundDeadline(p) : null,
    })),
  };
};
