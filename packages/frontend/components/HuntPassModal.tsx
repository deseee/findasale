import React, { useState } from 'react';
import api from '../lib/api';
import { useToast } from './ToastContext';
import { useAuth } from './AuthContext';
import { huntPassIncludedWithRank } from '../lib/huntPass';
import AccessibleModal from './AccessibleModal';
import SquareBillingCardForm from './SquareBillingCardForm';

// Square Plan B recurring billing (2026-09-13): Hunt Pass sign-up is back, on Square Cards
// API + FindA.Sale's own scheduler (jobs/squareBillingChargeJob.ts) instead of the dead
// Stripe Checkout flow (Stripe's platform account, acct_1T3kXhLIWHQCHu75, is permanently
// closed). Card is tokenized in-modal via SquareBillingCardForm, then POSTed as { sourceId }
// to /streaks/subscribe-huntpass, which tokenizes it into a platform-account card-on-file
// and charges it immediately (no trial for Hunt Pass -- see routes/streaks.ts's own
// comment for that assumption). Renewal is handled entirely server-side by the scheduler;
// this modal never sees it again.
const ENABLE_HUNT_PASS_SUBSCRIPTION = true;

interface HuntPassModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

const HuntPassModal = ({ isOpen, onClose, onSuccess }: HuntPassModalProps) => {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showCardForm, setShowCardForm] = useState(false);
  // What the server said when it refused the sign-up, including what became of an earlier unanswered charge
  const [includedMessage, setIncludedMessage] = useState<string | null>(null);
  const { showToast } = useToast();
  const { user } = useAuth();
  // Grandmasters are never sold a Hunt Pass: it is included with the rank.
  const included = includedMessage !== null || huntPassIncludedWithRank(user);
  const price = 4.99;

  const handleTokenized = async (sourceId: string) => {
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      await api.post('/streaks/subscribe-huntpass', { sourceId });
      showToast?.('Hunt Pass activated!', 'success');
      onSuccess();
      onClose();
    } catch (err: any) {
      if (err.response?.data?.code === 'HUNT_PASS_INCLUDED') {
        setIncludedMessage(err.response.data.message ?? '');
        return;
      }
      setErrorMessage(
        err.response?.data?.message ?? 'Could not activate Hunt Pass. Please try again.'
      );
      if (err.response?.data?.code !== 'PAYMENT_UNCONFIRMED') {
        showToast?.('Failed to activate Hunt Pass. Please try again.', 'error');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCardError = (message: string) => {
    setErrorMessage(message);
  };

  if (!isOpen) return null;

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      ariaLabelledBy="hunt-pass-modal-title"
    >
      {/* AccessibleModal is the box: panel, padding and scrolling */}
      <div>
        <div className="flex justify-between items-center mb-5">
          <h2 id="hunt-pass-modal-title" className="text-xl font-bold text-warm-900 dark:text-gray-100">{included ? 'Hunt Pass Included' : 'Upgrade to Hunt Pass'}</h2>
          <button
            onClick={onClose}
            className="text-warm-600 hover:text-warm-900 dark:text-warm-300 dark:hover:text-warm-100 text-2xl leading-none"
            aria-label="Close"
          >
            &times;
          </button>
        </div>

        {/* Benefits */}
        <div className="mb-5 p-4 bg-purple-50 dark:bg-purple-900/20 rounded-lg border border-purple-200 dark:border-purple-700">
          <h3 className="font-semibold text-warm-900 dark:text-warm-100 mb-3">Hunt Pass Benefits</h3>
          <ul className="space-y-2 text-sm text-warm-700 dark:text-warm-200">
            <li className="flex items-start gap-2">
              <span className="text-purple-600 dark:text-purple-300 font-bold">✓</span>
              <span>1.5x XP on almost every action</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-purple-600 dark:text-purple-300 font-bold">✓</span>
              <span>Early access: see Rare and Legendary items before everyone else</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-purple-600 dark:text-purple-300 font-bold">✓</span>
              <span>Early access to flash deals</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-purple-600 dark:text-purple-300 font-bold">✓</span>
              <span>Exclusive Hunt Pass badge</span>
            </li>
          </ul>
        </div>

        {included ? (
          <>
            <p className="mb-5 text-sm text-warm-700 dark:text-warm-200">
              {includedMessage ||
                'Hunt Pass is included free with your Grandmaster rank and does not expire. There is nothing to buy.'}
            </p>
            <button
              type="button"
              onClick={onClose}
              className="w-full py-2 px-4 border border-warm-300 dark:border-gray-600 rounded text-warm-700 dark:text-warm-200 hover:bg-warm-50 dark:hover:bg-gray-700"
            >
              Close
            </button>
          </>
        ) : ENABLE_HUNT_PASS_SUBSCRIPTION ? (
          <>
            {/* Price summary */}
            <div className="mb-5 space-y-1 text-sm">
              <div className="flex justify-between text-warm-600 dark:text-warm-300">
                <span>Monthly price</span>
                <span>${price.toFixed(2)}</span>
              </div>
              <div className="flex justify-between font-bold text-warm-900 dark:text-warm-100 border-t pt-1 mt-1">
                <span>Recurring charge</span>
                <span>${price.toFixed(2)}/month</span>
              </div>
            </div>

            <p className="text-xs text-warm-600 dark:text-warm-300 mb-5">
              Your card is charged today and renews automatically every 30 days. Cancel
              anytime from your profile. By subscribing you agree to our{' '}
              <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline hover:text-warm-900 dark:text-warm-100 dark:hover:text-white">
                Terms of Service
              </a>{' '}
              and{' '}
              <a href="/privacy" target="_blank" rel="noopener noreferrer" className="underline hover:text-warm-900 dark:text-warm-100 dark:hover:text-white">
                Privacy Policy
              </a>.
            </p>

            {errorMessage && (
              <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded text-red-700 dark:text-red-300 text-sm">
                {errorMessage}
              </div>
            )}

            {showCardForm ? (
              <>
                <SquareBillingCardForm
                  submitLabel={`Subscribe, $${price.toFixed(2)}/mo`}
                  isProcessing={isSubmitting}
                  onTokenized={handleTokenized}
                  onError={handleCardError}
                />
                <button
                  type="button"
                  onClick={() => setShowCardForm(false)}
                  disabled={isSubmitting}
                  className="w-full mt-3 py-2 px-4 border border-warm-300 dark:border-gray-600 rounded text-warm-700 dark:text-warm-200 hover:bg-warm-50 dark:hover:bg-gray-700 disabled:opacity-50"
                >
                  Back
                </button>
              </>
            ) : (
              <div className="flex flex-col-reverse sm:flex-row gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isSubmitting}
                  className="py-2 px-4 sm:px-6 border border-warm-300 dark:border-gray-600 rounded text-warm-700 dark:text-warm-200 hover:bg-warm-50 dark:hover:bg-gray-700 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => setShowCardForm(true)}
                  disabled={isSubmitting}
                  className="sm:flex-1 whitespace-nowrap py-2 px-4 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Continue to payment
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="mb-5 p-4 bg-warm-50 dark:bg-gray-700 rounded-lg border border-warm-200 dark:border-gray-600 text-sm text-warm-600 dark:text-warm-300">
              Hunt Pass isn&apos;t available right now. Check back soon.
            </div>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 py-2 px-4 border border-warm-300 dark:border-gray-600 rounded text-warm-700 dark:text-warm-200 hover:bg-warm-50 dark:hover:bg-gray-700"
              >
                Close
              </button>
            </div>
          </>
        )}
      </div>
    </AccessibleModal>
  );
};

export default HuntPassModal;
