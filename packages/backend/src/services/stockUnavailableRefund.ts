/**
 * Purchase.refundInitiatedBy value for a refund of a paid item that was no longer in stock when the payment was recorded
 * (2026-12-27). It is written BEFORE Square is called, so a REFUNDING row that carries it is known to be owed a full
 * refund. The rules that follow from it are in squareRefundService.ts. Its own file so callers that only need the value do
 * not load the refund service.
 */
export const STOCK_UNAVAILABLE_REFUND = 'stock_unavailable' as const;
