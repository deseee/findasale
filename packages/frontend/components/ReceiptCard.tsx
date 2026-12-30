'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import ReturnRequestModal, { ReturnRequest } from './ReturnRequestModal';
import DisputeForm from './DisputeForm';
import { useAuth } from './AuthContext';
import { getItemImageUrl } from '../lib/imageUtils';

interface ReceiptItem {
  itemTitle: string;
  photoUrl?: string;
  price: number;
  // ADR-020: present when this line item came from a vendor-booth roaming cart —
  // shown under the item title so a multi-booth receipt's per-vendor breakdown is
  // legible (matches the N separate charges the shopper's card statement shows).
  vendorBoothName?: string;
  // Each item is a purchase of its own. Whether it can still be returned is the server's answer (services/returnService.ts),
  // the same one it gives to the request.
  purchaseId?: string;
  canRequestReturn?: boolean;
  returnDeadline?: string;
  returnRefusal?: { code: string; message: string } | null;
  returnRequest?: ReturnRequest | null;
}

const RETURN_STATUS: Record<ReturnRequest['status'], { label: string; className: string }> = {
  PENDING: { label: 'Return requested', className: 'bg-yellow-50 dark:bg-yellow-900/20 text-yellow-800 dark:text-yellow-200' },
  APPROVED: { label: 'Return approved', className: 'bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-200' },
  DENIED: { label: 'Return declined', className: 'bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200' },
};
const when = (date: string) => new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

interface ReceiptCardProps {
  receipt: {
    id: number;
    items: ReceiptItem[];
    total: number;
    // Card-not-present surcharge (2026-09-30): present only on a manually keyed card sale. `total` stays the
    // sale amount; the fee is charged on top and shown as its own line. totalCharged = total + fee.
    cnpSurchargeAmount?: number;
    cnpSurchargeRefundedAmount?: number;
    totalCharged?: number;
    issuedAt: string;
    purchase: {
      id: string;
      amount: number;
      createdAt: string;
      sale?: {
        id: string;
        title: string;
        organizer?: {
          id: string;
          businessName: string;
        };
      };
      item?: {
        id: string;
        title: string;
      };
    };
  };
}

export default function ReceiptCard({ receipt }: ReceiptCardProps) {
  const [showReturnModal, setShowReturnModal] = useState(false);
  const [showDisputeForm, setShowDisputeForm] = useState(false);
  const { user } = useAuth();

  const queryClient = useQueryClient();
  // Sent from here just now: shown at once, also when the fresh receipts don't load.
  const [sent, setSent] = useState<Record<string, ReturnRequest>>({});
  const items = receipt.items.map((item) => {
    const own = item.purchaseId ? sent[item.purchaseId] : undefined;
    // Once the receipts have it too, theirs counts: it can have an answer by now.
    return own && item.returnRequest?.id !== own.id ? { ...item, canRequestReturn: false, returnRefusal: null, returnRequest: own } : item;
  });
  const returnable = items.filter((item) => item.purchaseId && item.canRequestReturn) as Array<ReceiptItem & { purchaseId: string }>;
  const requested = items.filter((item) => item.returnRequest);
  // Why nothing here can be returned, said once. What was asked for already says so itself.
  const refusal = returnable.length === 0 ? items.find((item) => item.returnRefusal && !item.returnRequest)?.returnRefusal : undefined;
  const refreshReturns = () => {
    queryClient.invalidateQueries({ queryKey: ['my-receipts'] });
    queryClient.invalidateQueries({ queryKey: ['my-returns'] });
  };

  return (
    <>
      <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-sm p-6">
        {/* Header */}
        <div className="flex items-start justify-between mb-4">
          <div>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
              {receipt.purchase.sale?.title || 'Sale Receipt'}
            </h3>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              {new Date(receipt.issuedAt).toLocaleDateString()}
            </p>
          </div>
          <span className="inline-block bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300 px-3 py-1 rounded-full text-sm font-medium">
            Receipt
          </span>
        </div>

        {/* Items */}
        <div className="space-y-3 mb-6">
          {receipt.items.map((item, idx) => (
            <div key={idx} className="flex items-center gap-4 pb-3 border-b border-gray-100 dark:border-gray-700 last:border-0">
              {item.photoUrl && (
                <img
                  key={item.photoUrl}
                  src={getItemImageUrl(item.photoUrl) ?? item.photoUrl}
                  alt={item.itemTitle}
                  className="w-12 h-12 object-cover rounded"
                />
              )}
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{item.itemTitle}</p>
                {item.vendorBoothName && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 truncate">{item.vendorBoothName}</p>
                )}
              </div>
              <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                ${item.price.toFixed(2)}
              </p>
            </div>
          ))}
        </div>

        {/* Total */}
        <div className="border-t-2 border-gray-200 dark:border-gray-700 pt-4 pb-6">
          {(receipt.cnpSurchargeAmount ?? 0) > 0 && (
            <div className="mb-2 space-y-1">
              <div className="flex items-center justify-between text-sm text-gray-600 dark:text-gray-400">
                <span>Card-not-present fee</span>
                <span>${(receipt.cnpSurchargeAmount ?? 0).toFixed(2)}</span>
              </div>
              {(receipt.cnpSurchargeRefundedAmount ?? 0) > 0 && (
                <div className="flex items-center justify-between text-sm text-gray-600 dark:text-gray-400">
                  <span>Card-not-present fee refunded</span>
                  <span>-${(receipt.cnpSurchargeRefundedAmount ?? 0).toFixed(2)}</span>
                </div>
              )}
            </div>
          )}
          <div className="flex items-center justify-between">
            <span className="text-base font-semibold text-gray-900 dark:text-gray-100">Total</span>
            <span className="text-lg font-bold text-gray-900 dark:text-gray-100">
              ${(receipt.totalCharged ?? receipt.total).toFixed(2)}
            </span>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="space-y-2">
          {requested.map(({ purchaseId, itemTitle, returnRequest }) => (
            <p key={purchaseId} className={`w-full px-4 py-2 rounded-lg text-sm text-center ${RETURN_STATUS[returnRequest!.status].className}`}>
              <span className="font-medium">{RETURN_STATUS[returnRequest!.status].label}</span>
              {items.length > 1 && <>: {itemTitle}</>} ({new Date(returnRequest!.requestedAt).toLocaleDateString()})
            </p>
          ))}

          {returnable.length > 0 && (
            <>
              <button
                onClick={() => setShowReturnModal(true)}
                className="w-full px-4 py-2 bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300 border border-green-200 dark:border-green-800 rounded-lg hover:bg-green-100 dark:hover:bg-green-900/30 transition-colors font-medium text-sm"
              >
                Request Return
              </button>
              {returnable[0].returnDeadline && (
                <p className="text-xs text-gray-600 dark:text-gray-400 text-center">You can ask until {when(returnable[0].returnDeadline)}.</p>
              )}
            </>
          )}

          {refusal && (
            <p className="text-sm text-gray-600 dark:text-gray-400 text-center py-2">{refusal.message}</p>
          )}

          {receipt.purchase.sale?.organizer && (
            <Link
              href={`/organizers/${receipt.purchase.sale.organizer.id}`}
              className="block w-full px-4 py-2 bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800 rounded-lg hover:bg-amber-100 dark:hover:bg-amber-900/30 transition-colors font-medium text-sm text-center"
            >
              ⭐ Review this organizer
            </Link>
          )}

          {!showDisputeForm && (
            <button
              onClick={() => setShowDisputeForm(true)}
              className="w-full px-4 py-2 border border-amber-300 dark:border-amber-700 text-amber-600 dark:text-amber-400 rounded-lg hover:bg-amber-50 dark:hover:bg-amber-900/20 transition-colors font-medium text-sm"
            >
              ⚠ Report Issue
            </button>
          )}
        </div>
      </div>

      {/* Return Request Modal */}
      {showReturnModal && (
        <ReturnRequestModal
          items={returnable}
          sellerName={receipt.purchase.sale?.organizer?.businessName}
          onClose={() => setShowReturnModal(false)}
          onSent={(purchaseId, request) => {
            setSent((before) => ({ ...before, [purchaseId]: request }));
            refreshReturns();
          }}
          onRefused={refreshReturns}
        />
      )}

      {/* Dispute Form */}
      {showDisputeForm && (
        <DisputeForm
          itemId={receipt.purchase.item?.id || ''}
          itemTitle={receipt.purchase.item?.title || 'Item'}
          orderId={receipt.purchase.id}
          saleId={receipt.purchase.sale?.id || ''}
          userEmail={user?.email || ''}
          onSuccess={() => {
            setShowDisputeForm(false);
            // Optionally refresh or show success message
          }}
          onCancel={() => setShowDisputeForm(false)}
        />
      )}
    </>
  );
}
