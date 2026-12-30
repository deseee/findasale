/**
 * Asks before it refunds a purchase, on Payouts and on Orders. A refusal is told in here and stays until the next try: as a
 * toast it lay over the next dialog.
 */
import React, { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { serverMessage } from '../lib/serverMessage';
import { EARNINGS_KEY, SoldPurchase } from '../hooks/useEarnings';
import { ORGANIZER_RETURNS_KEY } from '../hooks/useOrganizerReturns';
import AccessibleModal from './AccessibleModal';
import { useToast } from './ToastContext';

export default function RefundDialog({ purchase, onClose }: { purchase: SoldPurchase; onClose: () => void }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  // Set at the press itself. A second press comes before the button is drawn as disabled.
  const sending = useRef(false);

  const refund = useMutation({
    mutationFn: () => api.post(`/stripe/refund/${purchase.purchaseId}`),
    onSuccess: (res: any) => {
      // Cash + card split sale: the card part was refunded automatically, the cash part is handed
      // back by the organizer. The server sends the exact amounts in cashRefundMessage.
      const cashRefundMessage: string | undefined = res?.data?.cashRefundMessage;
      const surchargeRefunded = Number(res?.data?.surchargeRefundedAmount) || 0;
      showToast(
        ['Refund issued', surchargeRefunded > 0 && `Card-not-present fee returned: $${surchargeRefunded.toFixed(2)}`, cashRefundMessage]
          .filter(Boolean)
          .join('. '),
        'success'
      );
      onClose();
    },
    onError: () => { sending.current = false; },
    onSettled: () => {
      // The purchase moves from the sold ones to the refund history, and a return request for it is settled.
      for (const queryKey of [EARNINGS_KEY, ['payout-balance'], ['refund-history'], ORGANIZER_RETURNS_KEY]) {
        queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const close = () => { if (!sending.current) onClose(); };
  const send = () => {
    if (sending.current) return;
    sending.current = true;
    refund.mutate();
  };
  const surcharge = purchase.cnpSurchargeAmount ?? 0;

  return (
    <AccessibleModal
      isOpen
      onClose={close}
      ariaLabelledBy="refund-dialog-title"
      contentClassName="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 shadow-xl w-full max-w-md max-h-full overflow-y-auto"
    >
      <div className="flex items-center justify-between pl-5 pr-2 py-2 border-b border-gray-200 dark:border-gray-700">
        <h2 id="refund-dialog-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">Confirm Refund</h2>
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          className="min-h-[44px] min-w-[44px] text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-gray-100 text-xl leading-none"
        >
          ×
        </button>
      </div>
      <div className="p-5 space-y-3 [overflow-wrap:anywhere]">
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Refund <span className="font-semibold">${purchase.salePrice.toFixed(2)}</span> for{' '}
          <span className="font-semibold">{purchase.itemTitle}</span> ({purchase.saleTitle})?
          This reverses the buyer&apos;s charge and cannot be undone.
        </p>
        {surcharge > 0 && (
          <p className="text-sm text-gray-600 dark:text-gray-300">
            This sale also carried a Card-not-present fee of ${surcharge.toFixed(2)}. It is returned to the buyer in proportion to the amount refunded, so a full refund returns all of it.
          </p>
        )}
        {refund.isError && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">
            {serverMessage(refund.error, 'The refund could not be made. Please try again.')}
          </p>
        )}
      </div>
      <div className="flex justify-end gap-3 px-5 pb-5">
        <button
          type="button"
          onClick={close}
          disabled={refund.isPending}
          className="min-h-[44px] px-4 text-sm text-gray-700 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100 disabled:opacity-50 transition-colors"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={send}
          disabled={refund.isPending}
          className="min-h-[44px] px-4 text-sm font-medium bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
        >
          {refund.isPending ? 'Refunding...' : 'Refund'}
        </button>
      </div>
    </AccessibleModal>
  );
}
