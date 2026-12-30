'use client';

import React, { useState } from 'react';
import api from '../lib/api';
import { useToast } from './ToastContext';
import AccessibleModal from './AccessibleModal';
import { SquarePaymentRequestForm } from './SquarePaymentRequestForm';

interface AlaCartePublishModalProps {
  saleId: string;
  saleName: string;
  isOpen: boolean;
  onClose: () => void;
  onPublishSuccess: () => void; // Called after modal confirms. Caller handles sale status update
  // Publish with no fee. Publishing on SIMPLE is always free; the $9.99 upgrade below is optional.
  onPublishFree: () => void | Promise<void>;
}

const AlaCartePublishModal: React.FC<AlaCartePublishModalProps> = ({
  saleId,
  saleName,
  isOpen,
  onClose,
  onPublishSuccess,
  onPublishFree,
}) => {
  const { showToast } = useToast();
  const [selectedOption, setSelectedOption] = useState<'pro' | 'ala-carte' | null>(null);
  const [purchasing, setPurchasing] = useState(false);
  const [squareError, setSquareError] = useState<string | null>(null);

  // #132 (2026-09-18): Square replacement for the dead Stripe checkout redirect --
  // charges synchronously via a tokenized card (Square Web Payments SDK), then calls
  // the same onPublishSuccess the caller already wires up to PATCH the sale to
  // PUBLISHED (edit-sale/[id].tsx's handleAlaCarteSuccess). Note: the OLD Stripe flow
  // never actually called onPublishSuccess at all (redirected to a Stripe-hosted page
  // whose success_url pointed at a query param the dashboard never read) -- this fixes
  // that gap too, not just the dead payment processor.
  const handleSquareSuccess = async (sourceId: string) => {
    setPurchasing(true);
    setSquareError(null);
    try {
      await api.post(`/sales/${saleId}/ala-carte-checkout`, { sourceId });
      showToast('Upgrade paid! Publishing your sale...', 'success');
      onPublishSuccess();
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to process payment';
      setSquareError(message);
      showToast(message, 'error');
    } finally {
      setPurchasing(false);
    }
  };

  if (!isOpen) return null;

  const handleProClick = () => {
    // Redirect to pricing page
    window.location.href = '/pricing';
  };

  const handleAlaCarteClick = () => {
    setSelectedOption('ala-carte');
    setSquareError(null);
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      ariaLabelledBy="ala-carte-publish-modal-title"
      contentClassName="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto"
    >
      <div className="w-full">
        {/* Header */}
        <div className="bg-gradient-to-r from-amber-50 to-amber-100 dark:from-amber-900/20 dark:to-amber-800/20 px-4 sm:px-6 py-6 sm:py-8 border-b border-amber-200 dark:border-amber-700">
          <h2 id="ala-carte-publish-modal-title" className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-2">
            Ready to publish "{saleName}"?
          </h2>
          <p className="text-gray-600 dark:text-gray-400">
            Publishing is free on the Simple plan. The upgrades below are optional.
          </p>
        </div>

        {/* Content */}
        <div className="p-4 sm:p-6">
          {/* Primary action: publish free. Never gated behind a payment. */}
          <div className="mb-8">
            <button
              type="button"
              onClick={() => { void onPublishFree(); }}
              disabled={purchasing}
              className="w-full px-6 py-3 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white font-semibold rounded-lg transition-colors"
            >
              Publish free
            </button>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400 text-center">
              Or upgrade this sale first:
            </p>
          </div>

          {/* Options */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 mb-8">
            {/* PRO Subscription */}
            <button
              onClick={handleProClick}
              className="p-4 sm:p-6 border-2 border-amber-200 dark:border-amber-700 rounded-lg hover:border-amber-400 dark:hover:border-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/10 transition-all text-left"
            >
              <h3 className="text-xl font-bold text-gray-900 dark:text-gray-100 mb-2">
                Subscribe to PRO
              </h3>
              <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
                $29/month. Up to 3 sales at once + more features
              </p>
              <ul className="text-sm space-y-2 text-gray-700 dark:text-gray-300 mb-6">
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>Run up to 3 sales at once</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>Advanced analytics</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>Sale templates & branding</span>
                </li>
              </ul>
              <div className="inline-block px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-lg transition-colors">
                View Plans →
              </div>
            </button>

            {/* À La Carte */}
            <div
              className={`p-4 sm:p-6 border-2 rounded-lg transition-all text-left ${
                selectedOption === 'ala-carte'
                  ? 'border-green-400 dark:border-green-600 bg-green-50 dark:bg-green-900/10'
                  : 'border-green-200 dark:border-green-700'
              }`}
            >
              <h3 className="text-xl font-bold text-gray-900 dark:text-gray-100 mb-2">
                Pay per sale
              </h3>
              <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
                $9.99 one-time. Optional upgrade for this sale only
              </p>
              <ul className="text-sm space-y-2 text-gray-700 dark:text-gray-300 mb-6">
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>Up to 10 photos per item on this sale (5 on the free plan)</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>500 auto tags for this sale&apos;s items, on top of your 100 a month</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>Flip Report and Virtual Queue for this sale</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-green-600 dark:text-green-400 mt-0.5">✓</span>
                  <span>No recurring charges</span>
                </li>
              </ul>
              {selectedOption !== 'ala-carte' ? (
                <button
                  onClick={handleAlaCarteClick}
                  className="inline-block px-4 py-2 bg-green-600 hover:bg-green-700 text-white font-semibold rounded-lg transition-colors"
                >
                  Upgrade this sale ($9.99)
                </button>
              ) : (
                <div className="space-y-3">
                  {squareError && (
                    <p className="text-sm text-red-600 dark:text-red-400">{squareError}</p>
                  )}
                  <SquarePaymentRequestForm
                    requestId={`ala-carte-${saleId}`}
                    totalAmountCents={999}
                    squareLocationId={process.env.NEXT_PUBLIC_SQUARE_PLATFORM_LOCATION_ID ?? null}
                    onSuccess={handleSquareSuccess}
                    onError={(msg) => setSquareError(msg)}
                    isProcessing={purchasing}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Tip */}
          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-4">
            <p className="text-sm text-amber-900 dark:text-amber-100">
              <strong>Tip:</strong> After 3 à la carte sales, PRO pays for itself.
            </p>
          </div>
        </div>

        {/* Footer */}
        <div className="bg-gray-50 dark:bg-gray-700/50 px-6 py-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-gray-700 dark:text-gray-300 font-medium hover:bg-gray-100 dark:hover:bg-gray-600 rounded-lg transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </AccessibleModal>
  );
};

export default AlaCartePublishModal;
