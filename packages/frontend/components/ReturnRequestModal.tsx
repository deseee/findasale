'use client';

import { useState } from 'react';
import AccessibleModal from './AccessibleModal';
import api from '../lib/api';
import { serverMessage } from '../lib/serverMessage';

interface ReturnRequestModalProps {
  purchaseId: string;
  itemTitle: string;
  onClose: () => void;
  onSuccess: () => void;
}

export default function ReturnRequestModal({
  purchaseId,
  itemTitle,
  onClose,
  onSuccess,
}: ReturnRequestModalProps) {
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
      await api.post('/returns/request', { purchaseId, reason: reason.trim() });
      onSuccess();
    } catch (err) {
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
        <h2 id="return-request-modal-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-2">Request Return</h2>
        <p className="text-sm text-gray-600 dark:text-gray-300 mb-6">
          {itemTitle}
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="reason" className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
              Reason for Return
            </label>
            <textarea
              id="reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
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
              className="flex-1 px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 font-medium transition-colors disabled:opacity-50"
              style={{ backgroundColor: '#8FB897' }}
              disabled={isLoading}
            >
              {isLoading ? 'Submitting...' : 'Submit Return'}
            </button>
          </div>
        </form>
      </div>
    </AccessibleModal>
  );
}
