import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { saleTimeZone } from '../utils/saleTimeZone';

/**
 * Return requests: a shopper asks to give an item back, the seller answers Approve or Decline. Nothing here moves money. The
 * seller refunds the purchase on Payouts, as always.
 */

export const DEFAULT_RETURN_WINDOW_HOURS = 48;
export const MAX_RETURN_REASON = 1000;

/** What the rules below need of a purchase. The receipts and the request itself read the same columns. */
export const RETURN_RULE_SELECT = {
  id: true,
  status: true,
  createdAt: true,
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

/**
 * Until when a return can be asked for: the sale's return window (48 hours unless the sale has its own) after the sale ends.
 * A storefront that is always open has no real end, its endDate is a placeholder that can be years away, so there the window
 * starts at the purchase. So it does for something bought after the end, like an auction win.
 */
export function returnDeadline(p: { createdAt: Date; sale: { endDate: Date; isOngoing: boolean; returnWindowHours: number | null } | null }): Date {
  const from = p.sale && !p.sale.isOngoing ? Math.max(p.sale.endDate.getTime(), p.createdAt.getTime()) : p.createdAt.getTime();
  return new Date(from + (p.sale?.returnWindowHours || DEFAULT_RETURN_WINDOW_HOURS) * 60 * 60 * 1000);
}

export type ReturnRefusalCode =
  | 'PURCHASE_NOT_FOUND' | 'ALREADY_REFUNDED' | 'PURCHASE_NOT_PAID' | 'SELLER_NOT_REACHABLE'
  | 'RETURN_ALREADY_REQUESTED' | 'RETURN_ALREADY_APPROVED' | 'RETURN_WINDOW_CLOSED';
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

/** The seller's answer. Only the organizer who sold it, and only once: the update itself checks both. */
export const resolveReturn = async (id: number, status: 'APPROVED' | 'DENIED', organizerId: string): Promise<ResolveReturnResult> => {
  const mine: Prisma.ReturnRequestWhereInput = { id, purchase: soldBy(organizerId) };
  const { count } = await prisma.returnRequest.updateMany({
    where: { ...mine, status: 'PENDING' },
    data: { status, resolvedAt: new Date() },
  });
  const request = await prisma.returnRequest.findFirst({
    where: mine,
    select: { status: true, purchase: { select: { ...RETURN_RULE_SELECT, userId: true, item: { select: { title: true } } } } },
  });
  if (!request) return { ok: false, status: 404, message: 'Return request not found' };
  if (count === 0) {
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

/** Every return request on this organizer's sales: open ones first, then the latest answers. */
export const listOrganizerReturns = async (organizerId: string) => {
  const where: Prisma.ReturnRequestWhereInput = { purchase: soldBy(organizerId) };
  const [rows, pendingCount] = await Promise.all([
    prisma.returnRequest.findMany({
      where,
      orderBy: [{ resolvedAt: { sort: 'desc', nulls: 'first' } }, { requestedAt: 'desc' }],
      take: 100,
      select: {
        id: true, reason: true, status: true, requestedAt: true, resolvedAt: true,
        purchase: {
          select: {
            id: true, amount: true, status: true, createdAt: true, saleId: true, guestName: true,
            item: { select: { title: true } }, sale: { select: { title: true } }, user: { select: { name: true } },
          },
        },
      },
    }),
    prisma.returnRequest.count({ where: { ...where, status: 'PENDING' } }),
  ]);
  return {
    pendingCount,
    returnRequests: rows.map(({ purchase: p, ...r }) => ({
      ...r,
      purchaseId: p.id,
      itemTitle: itemName(p),
      saleTitle: p.sale?.title ?? null,
      buyerName: p.user?.name || p.guestName || 'A shopper',
      price: p.amount,
      purchasedAt: p.createdAt,
      refunded: p.status === 'REFUNDED',
      onPayouts: p.saleId !== null, // Payouts lists the purchases of a sale, each with its Refund button
    })),
  };
};
