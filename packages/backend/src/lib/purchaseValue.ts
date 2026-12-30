/**
 * What is left of a purchase after refunds, for everything that rewards one. A partial refund leaves the row PAID, with the
 * running total in refundedAmount, so status alone does not say what the buyer really spent.
 * Keep this file free of imports so any module (and any test mock setup) can load it.
 */

/** A payment of which less than this stands earns nothing. */
export const MIN_PURCHASE_CENTS = 100;

interface PurchaseMoney {
  status?: string | null;
  amount?: unknown;
  refundedAmount?: unknown;
}

const cents = (dollars: unknown): number => Math.round((Number(dollars) || 0) * 100);

/** Cents given back so far. A refunded row counts whole, also one from before refundedAmount was recorded. */
export const refundedCents = (row: PurchaseMoney): number =>
  row.status === 'REFUNDED' ? cents(row.amount) : Math.min(cents(row.amount), Math.max(0, cents(row.refundedAmount)));

/** Cents that were paid and not given back. */
export const keptCents = (row: PurchaseMoney): number => cents(row.amount) - refundedCents(row);
