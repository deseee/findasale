'use client';

import { useState } from 'react';
import AccessibleModal from './AccessibleModal';
import api from '../lib/api';
import { serverMessage } from '../lib/serverMessage';

export interface ReturnRequest {
  id: number;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  requestedAt: string;
}

interface ReturnRequestModalProps {
  /** The items of the receipt that can be returned. Each is a purchase of its own. */
  items: Array<{ purchaseId: string; itemTitle: string }>;
  sellerName?: string;
  onClose: () => void;
  /** The seller has the request. The window stays open to say so until it is closed. */
  onSent: (purchaseId: string, request: ReturnRequest) => void;
  /** Refused: what this page shows is out of date. */
  onRefused: () => void;
}

export default function ReturnRequestModal({
  items: currentItems,
  sellerName,
  onClose,
  onSent,
  onRefused,
}: ReturnRequestModalProps) {
  const [items] = useState(currentItems); // the list behind this window is refreshed once the request is sent
  const [purchaseId, setPurchaseId] = useState(items[0].purchaseId);
  const itemTitle = items.find((i) => i.purchaseId === purchaseId)!.itemTitle;
  const [sent, setSent] = useState(false);
  const [reason, setReason] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!reason.trim()) {
      setError('Please provide a reason for the return');
      return;
    }

    setIsLoading(true);

    try {
      const { data } = await api.post('/returns/request', { purchaseId, reason: reason.trim() });
      setSent(true);
      onSent(purchaseId, data.returnRequest);
    } catch (err: any) {
      if (err?.response?.data?.code) onRefused();
      setError(serverMessage(err, 'We could not send your return request. Please try again.'));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AccessibleModal
      isOpen={true}
      onClose={onClose}
      ariaLabelledBy="return-request-modal-title"
    >
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg max-w-md w-full p-6">
        <h2 id="return-request-modal-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-2">
          {sent ? 'Return request sent' : 'Request Return'}
        </h2>

        <div role="status">
          {sent && (
            <p className="text-sm text-gray-700 dark:text-gray-200 mb-6">
              {sellerName || 'The seller'} has your request to return {itemTitle}. You will get their answer by email and in your
              notifications. Until then it shows as &quot;Return requested&quot; on your receipt and under Returns.
            </p>
          )}
        </div>

        {sent ? (
          <button
            type="button"
            autoFocus // the button that had it is gone
            onClick={onClose}
            className="w-full px-4 py-2 bg-green-700 text-white rounded-lg hover:bg-green-800 font-medium transition-colors"
          >
            Done
          </button>
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          {items.length > 1 ? (
            <div>
              <label htmlFor="return-item" className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
                Item to return
              </label>
              <select
                id="return-item"
                value={purchaseId}
                onChange={(e) => setPurchaseId(e.target.value)}
                disabled={isLoading}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded-lg"
              >
                {items.map((i) => <option key={i.purchaseId} value={i.purchaseId}>{i.itemTitle}</option>)}
              </select>
            </div>
          ) : (
            <p className="text-sm text-gray-600 dark:text-gray-300">{itemTitle}</p>
          )}
          <div>
            <label htmlFor="reason" className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
              Reason for Return
            </label>
            <textarea
              id="reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={1000}
              placeholder="Please describe why you'd like to return this item..."
              aria-invalid={!!error}
              aria-describedby={error ? "reason-error" : undefined}
              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent resize-none"
              rows={4}
              disabled={isLoading}
            />
          </div>

          {error && (
            <div id="reason-error" role="alert" className="p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded text-sm text-red-700 dark:text-red-200">
              {error}
            </div>
          )}

          <div className="flex gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 font-medium transition-colors"
              disabled={isLoading}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="flex-1 px-4 py-2 bg-green-700 text-white rounded-lg hover:bg-green-800 font-medium transition-colors disabled:opacity-50"
              disabled={isLoading}
            >
              {isLoading ? 'Submitting...' : 'Submit Return'}
            </button>
          </div>
        </form>
        )}
      </div>
    </AccessibleModal>
  );
}
