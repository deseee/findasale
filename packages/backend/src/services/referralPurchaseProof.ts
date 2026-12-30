/**
 * What counts as a purchase that proves a referral, for the first-purchase bonus (services/referralRewardService.ts) and
 * the purchase tranches (services/referralTrancheService.ts):
 *  - PAID (a refunded or disputed payment proves nothing), with $1 or more of it not refunded, and not a test transaction;
 *  - paid through a card processor: a sale an organizer recorded by hand is not verified by anybody;
 *  - not at a sale that the buyer or the referrer runs, themself or on its organizer's team.
 * One payment is one purchase, however many items were in the cart.
 * XP is only paid for a settled one, paid SETTLE_DAYS ago, so that a payment refunded the next day never pays anyone. (A
 * later refund takes the XP back, and the rank it brought: xpService takeBackRefundedPurchaseXp.)
 */
import { prisma } from '../lib/prisma';
import { MIN_PURCHASE_CENTS, keptCents } from '../lib/purchaseValue';
import { organizerIdsRunBy } from '../utils/saleStaffAccess';
import { PAID_AT_SELECT, paidAt as paymentTime } from './returnService';

/** Payment references our own code makes up: cash, test and QR rows. No processor stands behind them. */
export const SYNTHETIC_PAYMENT_REF = /^(cash_|sq_test_|pos_)/;
/** How long a purchase has to stand before it pays referral XP. */
export const SETTLE_DAYS = 14;
const SETTLE_MS = SETTLE_DAYS * 24 * 60 * 60 * 1000;

export interface ProvenPurchase {
  /** The payment reference its rows share. */
  ref: string;
  /** The paid rows of this payment, oldest first. */
  purchaseIds: string[];
  /** When it was paid. An auction win is written when the auction closes and paid later. */
  paidAt: Date;
}

/** What the processor calls the payment behind a purchase row. */
export const paymentRef = (row: { squarePaymentId: string | null; stripePaymentIntentId: string | null }) =>
  row.squarePaymentId ?? row.stripePaymentIntentId;

export const settlesAt = (purchase: ProvenPurchase): Date => new Date(purchase.paidAt.getTime() + SETTLE_MS);

/** Prisma User where-fragment for the daily jobs: someone with a purchase old enough to look at with settledPurchases (it was
 * paid when it was written, or later). */
export const hasSettledPurchaseWhere = (now: Date = new Date()) => ({
  purchases: { some: { status: 'PAID', isTestTransaction: false, createdAt: { lte: new Date(now.getTime() - SETTLE_MS) } } },
});

/** The buyer's proven purchases, the first one paid first. Throws on a database error. */
export async function provenPurchases(buyerId: string, referrerId: string): Promise<ProvenPurchase[]> {
  const [rows, buyerRuns, referrerRuns] = await Promise.all([
    prisma.purchase.findMany({
      where: { userId: buyerId, status: 'PAID', isTestTransaction: false },
      select: {
        ...PAID_AT_SELECT, id: true, amount: true, refundedAmount: true, squarePaymentId: true, stripePaymentIntentId: true,
        sale: { select: { organizerId: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    organizerIdsRunBy(buyerId),
    organizerIdsRunBy(referrerId),
  ]);
  const payments = new Map<string, ProvenPurchase & { cents: number }>();
  for (const row of rows) {
    const ref = paymentRef(row);
    if (!ref || SYNTHETIC_PAYMENT_REF.test(ref)) continue;
    const organizerId = row.sale?.organizerId;
    if (organizerId && (buyerRuns.has(organizerId) || referrerRuns.has(organizerId))) continue;
    const paidAt = new Date(paymentTime(row));
    const payment: ProvenPurchase & { cents: number } = payments.get(ref) ?? { ref, purchaseIds: [], paidAt, cents: 0 };
    payment.purchaseIds.push(row.id);
    if (paidAt > payment.paidAt) payment.paidAt = paidAt;
    payment.cents += keptCents(row);
    payments.set(ref, payment);
  }
  return [...payments.values()]
    .filter(({ cents }) => cents >= MIN_PURCHASE_CENTS)
    .map(({ ref, purchaseIds, paidAt }) => ({ ref, purchaseIds, paidAt }))
    .sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());
}

/** The proven purchases that have stood for SETTLE_DAYS, the first one paid first: the ones that pay. Throws on a database error. */
export async function settledPurchases(buyerId: string, referrerId: string): Promise<ProvenPurchase[]> {
  const now = Date.now();
  return (await provenPurchases(buyerId, referrerId)).filter((purchase) => settlesAt(purchase).getTime() <= now);
}
