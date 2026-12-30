/**
 * What counts as a purchase that proves a referral, for the first-purchase bonus (services/referralRewardService.ts) and
 * the purchase tranches (services/referralTrancheService.ts):
 *  - PAID (a refunded or disputed payment proves nothing), $1 or more, and not a test transaction;
 *  - paid through a card processor: a sale an organizer recorded by hand is not verified by anybody;
 *  - not at a sale that the buyer or the referrer runs, themself or on its organizer's team.
 * One payment is one purchase, however many items were in the cart.
 */
import { prisma } from '../lib/prisma';
import { organizerIdsRunBy } from '../utils/saleStaffAccess';

/** Payment references our own code makes up: cash, test and QR rows. No processor stands behind them. */
export const SYNTHETIC_PAYMENT_REF = /^(cash_|sq_test_|pos_)/;
const MIN_PURCHASE_DOLLARS = 1;

export interface ProvenPurchase {
  /** The rows of this payment, oldest first. */
  purchaseIds: string[];
  paidAt: Date;
}

/** The buyer's proven purchases, oldest first. Throws on a database error. */
export async function provenPurchases(buyerId: string, referrerId: string): Promise<ProvenPurchase[]> {
  const [rows, buyerRuns, referrerRuns] = await Promise.all([
    prisma.purchase.findMany({
      where: { userId: buyerId, status: 'PAID', isTestTransaction: false },
      select: {
        id: true, amount: true, createdAt: true, squarePaymentId: true, stripePaymentIntentId: true,
        sale: { select: { organizerId: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    organizerIdsRunBy(buyerId),
    organizerIdsRunBy(referrerId),
  ]);
  const payments = new Map<string, ProvenPurchase & { dollars: number }>();
  for (const row of rows) {
    const ref = row.squarePaymentId ?? row.stripePaymentIntentId;
    if (!ref || SYNTHETIC_PAYMENT_REF.test(ref)) continue;
    const organizerId = row.sale?.organizerId;
    if (organizerId && (buyerRuns.has(organizerId) || referrerRuns.has(organizerId))) continue;
    const payment: ProvenPurchase & { dollars: number } = payments.get(ref) ?? { purchaseIds: [], paidAt: row.createdAt, dollars: 0 };
    payment.purchaseIds.push(row.id);
    payment.dollars += Number(row.amount);
    payments.set(ref, payment);
  }
  return [...payments.values()]
    .filter(({ dollars }) => dollars >= MIN_PURCHASE_DOLLARS)
    .map(({ purchaseIds, paidAt }) => ({ purchaseIds, paidAt }));
}
