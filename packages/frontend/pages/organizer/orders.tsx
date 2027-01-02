/**
 * ADR-115 Phase 3 -- Organizer Orders Page
 *
 * The one place a sold item that needs organizer action (ship it, hand it over in
 * person, or refund it) actually lives. Before this page, "Buy Shipping Label" only
 * existed on Payouts -- a financial ledger, not a fulfillment tool -- and there was no
 * Orders/Fulfillment page anywhere in the product (confirmed via a full audit of every
 * packages/frontend/pages/organizer/*.tsx file, 2026-09-05). Spec:
 * claude_docs/ux-spotchecks/order-fulfillment-and-shipping-price-validation-2026-09-05.md
 *
 * Reuses the SAME /stripe/earnings endpoint payouts.tsx and dashboard.tsx already call
 * (no new backend query) -- this page just reads two fields (deliveryMethod, pickedUpAt)
 * that endpoint already returns, added alongside this build. Buy Shipping Label moves
 * here from Payouts (REPLACE decision, Patrick confirmed 2026-09-05); Refund is
 * available on BOTH pages, a deliberate Patrick-directed exception to the UX skill's
 * No-Redundancy default -- refunds are relevant both when reconciling earnings
 * (Payouts) and when handling a specific order gone wrong (Orders).
 */

import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { EARNINGS_KEY, SoldPurchase, useEarnings } from '../../hooks/useEarnings';
import { useToast } from '../../components/ToastContext';
import OrganizerReturnRequests from '../../components/OrganizerReturnRequests';
import RefundDialog from '../../components/RefundDialog';
import ShowOlder from '../../components/ShowOlder';
import Head from 'next/head';
import Link from 'next/link';

interface OrderItem extends SoldPurchase {
  deliveryMethod?: string | null;
  // SHIP fields
  shippingAddressLine1?: string | null;
  shippingAddressLine2?: string | null;
  shippingCity?: string | null;
  shippingState?: string | null;
  shippingZip?: string | null;
  shippingLabelUrl?: string | null;
  shippingTrackingNumber?: string | null;
  shippingCarrier?: string | null;
  shippingLabelPurchasedAt?: string | null;
  // LOCAL_PICKUP field
  pickedUpAt?: string | null;
}

const OrganizerOrdersPage = () => {
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();

  const [showCompleted, setShowCompleted] = useState(false);
  const [refunding, setRefunding] = useState<OrderItem | null>(null);

  const orders = useEarnings<OrderItem>(!!user?.id);

  const buyLabelMutation = useMutation({
    mutationFn: (purchaseId: string) => api.post(`/stripe/purchases/${purchaseId}/buy-shipping-label`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: EARNINGS_KEY });
      showToast('Shipping label purchased', 'success');
    },
    onError: (err: any) => {
      showToast(err.response?.data?.message || 'Failed to purchase shipping label', 'error');
    },
  });

  const markPickedUpMutation = useMutation({
    mutationFn: (purchaseId: string) => api.post(`/stripe/purchases/${purchaseId}/mark-picked-up`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: EARNINGS_KEY });
      showToast('Marked picked up', 'success');
    },
    onError: (err: any) => {
      showToast(err.response?.data?.message || 'Failed to mark this order picked up', 'error');
    },
  });

  const needsLogin = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useRedirectWhen(needsLogin, '/login');
  if (needsLogin) return null;

  const { items } = orders;
  const needsAction = items.filter(
    (i) =>
      (i.deliveryMethod === 'SHIP' && !i.shippingLabelPurchasedAt) ||
      (i.deliveryMethod === 'LOCAL_PICKUP' && !i.pickedUpAt)
  );
  const completed = items.filter(
    (i) =>
      (i.deliveryMethod === 'SHIP' && !!i.shippingLabelPurchasedAt) ||
      (i.deliveryMethod === 'LOCAL_PICKUP' && !!i.pickedUpAt)
  );

  const renderRow = (item: OrderItem) => (
    <div
      key={item.purchaseId}
      className="border-b border-gray-100 dark:border-gray-700 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium text-gray-800 dark:text-gray-200 [overflow-wrap:anywhere]">{item.itemTitle}</p>
        <p className="text-xs text-gray-600 dark:text-gray-300">
          {item.saleTitle} · ${item.salePrice.toFixed(2)} · {new Date(item.purchaseDate).toLocaleDateString()}
        </p>
        {item.deliveryMethod === 'SHIP' && item.shippingZip && (
          <p className="text-xs text-gray-600 dark:text-gray-300 mt-1">
            📦 Ship to: {[item.shippingAddressLine1, item.shippingAddressLine2, item.shippingCity, item.shippingState]
              .filter(Boolean)
              .join(', ')}{' '}
            {item.shippingZip}
          </p>
        )}
        {item.deliveryMethod === 'SHIP' && item.shippingLabelPurchasedAt && (
          <p className="text-xs text-green-700 dark:text-green-400 mt-1">
            ✔ Label purchased ({item.shippingCarrier}), tracking{' '}
            <span className="font-mono">{item.shippingTrackingNumber}</span>
            {item.shippingLabelUrl && (
              <>
                {' '}
                <a href={item.shippingLabelUrl} target="_blank" rel="noopener noreferrer" className="underline hover:text-green-700 dark:hover:text-green-300">
                  View label
                </a>
              </>
            )}
          </p>
        )}
        {item.deliveryMethod === 'LOCAL_PICKUP' && item.pickedUpAt && (
          <p className="text-xs text-green-700 dark:text-green-400 mt-1">
            ✔ Picked up {new Date(item.pickedUpAt).toLocaleDateString()}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        {item.deliveryMethod === 'SHIP' && !item.shippingLabelPurchasedAt && (
          <button
            type="button"
            onClick={() => buyLabelMutation.mutate(item.purchaseId)}
            disabled={buyLabelMutation.isPending}
            className="min-h-[44px] px-3 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded transition-colors disabled:opacity-50"
          >
            {buyLabelMutation.isPending && buyLabelMutation.variables === item.purchaseId ? 'Buying label…' : 'Buy Shipping Label'}
          </button>
        )}
        {item.deliveryMethod === 'LOCAL_PICKUP' && !item.pickedUpAt && (
          <button
            type="button"
            onClick={() => markPickedUpMutation.mutate(item.purchaseId)}
            disabled={markPickedUpMutation.isPending}
            className="min-h-[44px] px-3 text-sm font-medium bg-green-700 hover:bg-green-800 text-white rounded transition-colors disabled:opacity-50"
          >
            {markPickedUpMutation.isPending && markPickedUpMutation.variables === item.purchaseId ? 'Marking…' : 'Mark Picked Up'}
          </button>
        )}
        <button
          type="button"
          onClick={() => setRefunding(item)}
          aria-label={`Refund ${item.itemTitle}`}
          className="min-h-[44px] px-3 text-sm font-medium bg-red-600 hover:bg-red-700 text-white rounded transition-colors"
        >
          Refund
        </button>
      </div>
    </div>
  );

  return (
    <>
      <Head>
        <title>Orders - FindA.Sale</title>
      </Head>

      <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
        <div className="bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-4 py-4">
          <div className="max-w-2xl mx-auto flex items-center gap-3">
            <Link href="/organizer/dashboard" className="text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-gray-100 text-sm">
              ← Dashboard
            </Link>
            <span aria-hidden="true" className="text-gray-500 dark:text-gray-300">/</span>
            <h1 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Orders</h1>
          </div>
        </div>

        <div className="max-w-2xl mx-auto px-4 py-8 space-y-6">
          {orders.isError && (
            <div className="rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 p-4 text-sm text-red-700 dark:text-red-300">
              Something went wrong loading your orders. Please refresh to try again.
            </div>
          )}

          <OrganizerReturnRequests enabled={!!user?.id} />

          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
            <h2 className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide mb-1">
              Needs Action
            </h2>
            <p className="text-xs text-gray-600 dark:text-gray-300 mb-4">
              Sold items waiting on you: ship it, hand it over, or refund it.
            </p>

            {orders.isLoading ? (
              <p className="text-gray-600 dark:text-gray-300 text-sm">Loading orders…</p>
            ) : needsAction.length === 0 ? (
              <p className="text-gray-600 dark:text-gray-300 text-sm">{orders.hasOlder ? `None of your latest ${items.length} sales needs action.` : 'Nothing needs action right now.'}</p>
            ) : (
              <div>{needsAction.map(renderRow)}</div>
            )}
          </div>

          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
            <button
              type="button"
              onClick={() => setShowCompleted((v) => !v)}
              aria-expanded={showCompleted}
              className="w-full min-h-[44px] flex items-center justify-between text-left"
            >
              <span className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide">
                Completed ({completed.length})
              </span>
              <span className="text-gray-600 dark:text-gray-300 text-xs">{showCompleted ? 'Hide' : 'Show'}</span>
            </button>
            {showCompleted && (
              completed.length === 0 ? (
                <p className="text-gray-600 dark:text-gray-300 text-sm mt-4">No completed orders yet.</p>
              ) : (
                <div className="mt-4">{completed.map(renderRow)}</div>
              )
            )}
          </div>

          {orders.hasOlder && (
            <div>
              <p className="text-xs text-gray-600 dark:text-gray-300 text-center">
                These are the orders among your latest {items.length} sales. Older ones can need action too.
              </p>
              <ShowOlder list={orders} />
            </div>
          )}
        </div>
      </div>

      {refunding && <RefundDialog key={refunding.purchaseId} purchase={refunding} onClose={() => setRefunding(null)} />}
    </>
  );
};

export default OrganizerOrdersPage;
