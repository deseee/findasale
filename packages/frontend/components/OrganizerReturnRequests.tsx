/**
 * Return requests on the Orders page: what shoppers asked to give back, with Approve and Decline. An answer goes to the shopper
 * by email and in the app. It moves no money: the refund is made on Payouts, as for any other purchase.
 */
import React, { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { serverMessage } from '../lib/serverMessage';
import { ORGANIZER_RETURNS_KEY, OrganizerReturn, useOrganizerReturns } from '../hooks/useOrganizerReturns';
import { useToast } from './ToastContext';

type Answer = 'APPROVED' | 'DENIED';
const STATUS = {
  PENDING: { label: 'Waiting for your answer', className: 'bg-amber-100 dark:bg-amber-900 text-amber-800 dark:text-amber-100' },
  APPROVED: { label: 'Approved', className: 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-100' },
  DENIED: { label: 'Declined', className: 'bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-gray-100' },
};
const REFUNDED = { label: 'Refunded', className: STATUS.APPROVED.className };
const SETTLED = { label: 'No answer needed', className: STATUS.DENIED.className };
const badge = (r: OrganizerReturn) => (r.refunded ? REFUNDED : r.settled && r.status === 'PENDING' ? SETTLED : STATUS[r.status]);
const day = (date: string) => new Date(date).toLocaleDateString();
const BUTTON = 'px-3 py-1.5 text-sm font-medium rounded transition-colors disabled:opacity-50';
const PLAIN = `${BUTTON} border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-700`;

export default function OrganizerReturnRequests({ enabled }: { enabled: boolean }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<{ id: number; answer: Answer } | null>(null);
  const { data, isLoading, isError } = useOrganizerReturns(enabled);

  const resolve = useMutation({
    mutationFn: ({ id, answer }: { id: number; answer: Answer }) => api.patch(`/returns/${id}/resolve`, { status: answer }),
    onSuccess: (_res, { answer }) => showToast(answer === 'APPROVED' ? 'Return approved. The shopper has been told.' : 'Return declined. The shopper has been told.', 'success'),
    onError: (err) => showToast(serverMessage(err, 'Your answer could not be saved. Please try again.'), 'error'),
    onSettled: () => {
      setAsking(null);
      queryClient.invalidateQueries({ queryKey: ORGANIZER_RETURNS_KEY });
    },
  });

  const row = (r: OrganizerReturn) => (
    <li key={r.id} className="border-b last:border-0 border-gray-100 dark:border-gray-700 py-4 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100 break-words">{r.itemTitle}</p>
          <p className="text-xs text-gray-600 dark:text-gray-400 break-words">
            ${r.price.toFixed(2)} · {r.buyerName} · asked {day(r.requestedAt)}
            {r.saleTitle && ` · ${r.saleTitle}`}
          </p>
        </div>
        <span className={`flex-shrink-0 px-2 py-0.5 rounded-full text-xs font-medium ${badge(r).className}`}>{badge(r).label}</span>
      </div>
      <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-line break-words">Reason: {r.reason}</p>
      {r.settled ? (
        <p className="text-xs text-gray-600 dark:text-gray-400">{r.settled}</p>
      ) : r.status === 'APPROVED' && (
        <p className="text-xs text-gray-600 dark:text-gray-400">
          Approved {r.resolvedAt && day(r.resolvedAt)}. The money has not been sent back by this.{' '}
          {!r.onPayouts
            ? 'Refund it in your Square Dashboard, or hand back the cash.'
            : r.refundUntil && new Date(r.refundUntil) < new Date()
            ? `It could be refunded on Payouts until ${day(r.refundUntil)}. Refund it in your Square Dashboard now, or hand back the cash.`
            : <>Refund it with the Refund button on <Link href="/organizer/payouts" className="underline text-amber-700 dark:text-amber-400">Payouts</Link>{r.refundUntil && ` until ${day(r.refundUntil)}`}.</>}
        </p>
      )}
      {r.status === 'PENDING' && !r.settled && (asking?.id === r.id ? (
        <div className="rounded-lg bg-gray-50 dark:bg-gray-700 p-3 space-y-3" role="group" aria-label={`Answer the return of ${r.itemTitle}`}>
          <p className="text-sm text-gray-800 dark:text-gray-100">
            {asking.answer === 'APPROVED'
              ? 'Approve this return? The shopper is told by email. This does not refund them: you do that yourself on Payouts, within 30 days.'
              : 'Decline this return? The shopper is told by email.'}{' '}
            You can answer only once.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => resolve.mutate(asking)}
              disabled={resolve.isPending}
              className={`${BUTTON} text-white ${asking.answer === 'APPROVED' ? 'bg-green-700 hover:bg-green-800' : 'bg-red-700 hover:bg-red-800'}`}
            >
              {resolve.isPending ? 'Saving...' : asking.answer === 'APPROVED' ? 'Yes, approve' : 'Yes, decline'}
            </button>
            <button type="button" onClick={() => setAsking(null)} disabled={resolve.isPending} className={PLAIN}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setAsking({ id: r.id, answer: 'APPROVED' })}
            disabled={resolve.isPending}
            className={`${BUTTON} text-white bg-green-700 hover:bg-green-800`}
          >
            Approve
          </button>
          <button type="button" onClick={() => setAsking({ id: r.id, answer: 'DENIED' })} disabled={resolve.isPending} className={PLAIN}>Decline</button>
        </div>
      ))}
    </li>
  );

  return (
    <section id="returns" className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6 scroll-mt-24">
      <h2 className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide mb-1">
        Return requests{data && data.pendingCount > 0 ? ` (${data.pendingCount} waiting)` : ''}
      </h2>
      <p className="text-xs text-gray-600 dark:text-gray-400 mb-2">
        Shoppers can ask until 48 hours after your sale ends (or after they pay, if that is later), or 30 days after they buy from an
        always-open storefront. You decide each one. Approving does not send money back: you make the refund yourself on{' '}
        <Link href="/organizer/payouts" className="underline text-amber-700 dark:text-amber-400">Payouts</Link>.
      </p>
      {isLoading ? (
        <p className="text-sm text-gray-600 dark:text-gray-400">Loading return requests...</p>
      ) : isError || !data ? (
        <p className="text-sm text-red-700 dark:text-red-300">Your return requests could not be loaded. Please refresh to try again.</p>
      ) : data.returnRequests.length === 0 ? (
        <p className="text-sm text-gray-600 dark:text-gray-400">No return requests.</p>
      ) : (
        <ul>{data.returnRequests.map(row)}</ul>
      )}
    </section>
  );
}
