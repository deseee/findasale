/**
 * BulkOperationErrorModal
 *
 * Displays error details from bulk operations.
 * Shows per-item errors and reasons why items were skipped.
 */

import React from 'react';
import AccessibleModal from './AccessibleModal';

interface BulkOperationErrorModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  errors?: Array<{ itemId: string; reason: string }>;
  itemCount?: number;
  onClose: () => void;
}

const BulkOperationErrorModal: React.FC<BulkOperationErrorModalProps> = ({
  isOpen,
  title,
  message,
  errors,
  itemCount,
  onClose,
}) => {
  if (!isOpen) return null;

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      ariaLabelledBy="bulk-operation-error-modal-title"
    >
      <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-md mx-4 shadow-xl max-h-[80vh] overflow-y-auto border-l-4 border-l-red-600">
        {/* Header */}
        <h3 id="bulk-operation-error-modal-title" className="text-lg font-bold text-red-900 dark:text-red-400 mb-2">{title}</h3>

        {/* Message */}
        <p className="text-warm-700 dark:text-warm-300 mb-4 text-sm">{message}</p>

        {/* Item Count Summary */}
        {itemCount !== undefined && (
          <p className="text-sm text-warm-600 dark:text-warm-400 mb-4">
            {itemCount} item{itemCount !== 1 ? 's' : ''} skipped
          </p>
        )}

        {/* Errors List */}
        {errors && errors.length > 0 && (
          <div className="mb-4 p-3 bg-red-50 rounded border border-red-200">
            <p className="text-xs font-semibold text-red-700 mb-2">Reasons:</p>
            <ul className="space-y-1 text-xs text-red-700">
              {errors.slice(0, 10).map((error, idx) => (
                <li key={idx} className="leading-snug">
                  <span className="font-medium">{error.itemId}:</span> {error.reason}
                </li>
              ))}
            </ul>
            {errors.length > 10 && (
              <p className="text-xs text-red-600 mt-2">
                ... and {errors.length - 10} more
              </p>
            )}
          </div>
        )}

        {/* Close Button */}
        <div className="flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700 font-semibold transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </AccessibleModal>
  );
};

export default BulkOperationErrorModal;
