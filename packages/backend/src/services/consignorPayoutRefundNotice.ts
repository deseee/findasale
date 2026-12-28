import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { writeEvent } from './consignorLedgerService';

/**
 * A sale that was already paid out to a consignor is refunded (fully or partly) or disputed afterwards.
 * The payout record stays as it is: FindA.Sale never moves consignor money, so whether to ask for it back or take it
 * off the next payment is between the organizer and the consignor. This writes an event on the payout and tells the
 * workspace owner in the app. Called wherever a refund or dispute is finalized. Never throws.
 */
export async function noteRefundAfterPaidPayout(purchaseId: string): Promise<void> {
  try {
    const lines = await prisma.consignorPayoutItem.findMany({
      where: { purchaseId, activeItemKey: { not: null }, payout: { status: { in: ['PAID', 'COMPLETED'] } } },
      select: {
        payoutId: true,
        itemId: true,
        consignorId: true,
        workspaceId: true,
        titleSnapshot: true,
        consignorShare: true,
        consignor: { select: { name: true } },
        payout: { select: { settlementBatchId: true, status: true } },
      },
    });
    if (lines.length === 0) return;
    const purchase = await prisma.purchase.findUnique({
      where: { id: purchaseId },
      select: { status: true, amount: true, refundedAmount: true },
    });
    if (!purchase) return;

    const disputed = purchase.status === 'DISPUTED' || purchase.status === 'DISPUTE_LOST';
    const refunded = Number(purchase.refundedAmount) || 0;
    if (!disputed && !(refunded > 0)) return;
    let what = `the buyer was partly refunded ($${refunded.toFixed(2)} of $${Number(purchase.amount).toFixed(2)})`;
    if (purchase.status === 'DISPUTE_LOST') what = 'the payment dispute was lost';
    else if (disputed) what = 'the buyer disputed the payment';
    else if (purchase.status === 'REFUNDED') what = `the buyer was refunded $${refunded.toFixed(2)}`;

    for (const line of lines) {
      const share = Number(line.consignorShare).toFixed(2);
      await writeEvent(prisma, {
        payoutId: line.payoutId,
        batchId: line.payout.settlementBatchId,
        consignorId: line.consignorId,
        workspaceId: line.workspaceId,
        type: disputed ? 'PURCHASE_DISPUTED' : 'PURCHASE_REFUNDED',
        fromStatus: line.payout.status,
        toStatus: line.payout.status,
        amount: disputed ? purchase.amount : refunded,
        note: `After this payout was recorded as paid, ${what} for "${line.titleSnapshot}". The payout record was not changed.`,
        metadata: { purchaseId, itemId: line.itemId, purchaseStatus: purchase.status, consignorShare: share },
      });
      const workspace = await prisma.organizerWorkspace.findUnique({
        where: { id: line.workspaceId },
        select: { owner: { select: { userId: true } } },
      });
      if (!workspace) continue;
      await createNotification({
        userId: workspace.owner.userId,
        type: 'consignor_payout',
        title: `${disputed ? 'Dispute' : 'Refund'} on a sale already paid to a consignor`,
        body: `You already recorded paying ${line.consignor.name} $${share} for "${line.titleSnapshot}", and now ${what}. The payout record has not changed. Decide with them whether to adjust their next payment.`,
        link: `/organizer/consignors/${line.consignorId}`,
        channel: 'OPERATIONAL',
      });
    }
  } catch (err) {
    console.error(`[noteRefundAfterPaidPayout] could not record the change for purchase ${purchaseId} (non-fatal):`, err);
  }
}
