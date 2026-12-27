import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { executeVerifiedSquareRefund } from './squareRefundService';
import { STOCK_UNAVAILABLE_REFUND } from './stockUnavailableRefund';
import { describeItems, notifyOversoldSettlement } from './oversoldPaymentRefundService';

/**
 * unfulfilledPurchaseRefundService.ts (2026-12-27)
 *
 * An online Square checkout charges the card first and takes the unit from stock second. When someone else took the last
 * unit in between, the buyer has a Purchase row and no item, and is owed the full amount of that row.
 *
 * This moves no money itself. It marks the row as owed (REFUNDING plus STOCK_UNAVAILABLE_REFUND), calls the existing
 * purchase refund (executeVerifiedSquareRefund: deterministic idempotency key, no stock given back because none was
 * taken) and tells both sides. If the refund does not go through now, the marked row is retried by
 * reconcileStuckSquareRefunds on the POS reconcile cron.
 *
 * Same switch as the other automatic refunds: SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED=1 sends nothing and asks the
 * organizer to refund by hand.
 */

export interface UnfulfilledPurchaseRow {
  id: string;
  /** Dollars the buyer paid for this row. */
  amount: number;
  itemTitle: string;
}

export interface RefundUnfulfilledPurchasesInput {
  rows: UnfulfilledPurchaseRow[];
  saleId: string;
  organizerUserId: string | null | undefined;
  shopper: { userId: string | null; email: string | null; name: string | null };
  /** True when other items on the same payment were sold normally. */
  partiallyFulfilled: boolean;
}

export interface RefundUnfulfilledPurchasesResult {
  refundedCents: number;
  /** Owed but not sent yet (retried automatically, or by hand when automatic refunds are off). */
  pendingCents: number;
}

const toCents = (dollars: number): number => Math.round((Number(dollars) || 0) * 100);

export async function refundUnfulfilledPurchases(input: RefundUnfulfilledPurchasesInput): Promise<RefundUnfulfilledPurchasesResult> {
  const autoRefundDisabled = process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED === '1';
  const refunded: UnfulfilledPurchaseRow[] = [];
  const pending: UnfulfilledPurchaseRow[] = [];

  for (const row of input.rows) {
    try {
      // Durable first: from here the row is known to be owed its money, whatever happens to this process.
      await prisma.purchase.updateMany({
        where: { id: row.id, status: 'PAID' },
        data: { status: 'REFUNDING', refundInitiatedBy: STOCK_UNAVAILABLE_REFUND },
      });
      if (autoRefundDisabled) {
        pending.push(row);
        continue;
      }
      await executeVerifiedSquareRefund(row.id, row.amount, STOCK_UNAVAILABLE_REFUND);
      refunded.push(row);
    } catch (err) {
      console.error(`[unfulfilledPurchaseRefund] refund of purchase ${row.id} did not complete; it will be retried:`, err);
      pending.push(row);
    }
  }

  const refundedCents = refunded.reduce((sum, r) => sum + toCents(r.amount), 0);
  const pendingCents = pending.reduce((sum, r) => sum + toCents(r.amount), 0);

  // notifyOversoldSettlement never throws.
  const tell = (rows: UnfulfilledPurchaseRow[], cents: number, status: 'REFUNDED' | 'MANUAL') =>
    notifyOversoldSettlement({
      result: { status, refundCents: cents, reason: 'ITEM_NO_LONGER_AVAILABLE', autoRefundDisabled },
      settlement: { refundCardCents: cents, cashToReturnCents: 0, fullRefund: !input.partiallyFulfilled, cardShares: [] },
      titles: rows.map((r) => r.itemTitle),
      processor: 'SQUARE',
      ref: rows[0].id,
      partiallyFulfilled: input.partiallyFulfilled,
      organizerUserId: input.organizerUserId,
      organizerLink: `/organizer/sales/${input.saleId}`,
      shopper: { ...input.shopper, link: input.shopper.userId ? `/purchases/${rows[0].id}` : null },
    });

  if (refunded.length > 0) await tell(refunded, refundedCents, 'REFUNDED');
  if (pending.length > 0 && autoRefundDisabled) await tell(pending, pendingCents, 'MANUAL');
  if (pending.length > 0 && !autoRefundDisabled) {
    // Not the "please refund it yourself" copy: the sweep keeps trying, and a second refund by hand would pay twice.
    const what = describeItems(pending.map((r) => r.itemTitle));
    const money = `$${(pendingCents / 100).toFixed(2)}`;
    const notices = [
      input.organizerUserId
        ? {
            userId: input.organizerUserId,
            type: 'payment_reconciliation',
            title: 'Refund in progress: item no longer available',
            body: `A shopper paid, but ${what} was no longer available. The ${money} refund has not gone through yet and is being retried automatically. If your Square dashboard still shows no refund tomorrow, refund it there. Ref ${pending[0].id}.`,
            link: `/organizer/sales/${input.saleId}`,
          }
        : null,
      input.shopper.userId
        ? {
            userId: input.shopper.userId,
            type: 'payment_refunded',
            title: 'Your refund is on the way',
            body: `${what} was no longer available, so ${money} is being refunded to your card. If you do not see it in a few days, contact the organizer.`,
            link: `/purchases/${pending[0].id}`,
          }
        : null,
    ];
    for (const notice of notices) {
      if (!notice) continue;
      try {
        await createNotification({ ...notice, channel: 'OPERATIONAL' });
      } catch (err) {
        console.warn('[unfulfilledPurchaseRefund] notification failed:', err);
      }
    }
  }

  return { refundedCents, pendingCents };
}
