/**
 * Confirm a new payout account (PUBLIC, no login). Reached from the link mailed to a consignor.
 *
 * Opening the page changes nothing: only the button does, so a mail program that opens links to check them cannot
 * confirm. The code works once and expires; the server decides. It is taken out of the address bar right away.
 */

import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import api from '../../lib/api';
import { serverMessage } from '../../lib/serverMessage';

type PageState = 'loading' | 'ready' | 'saving' | 'confirmed' | 'not-valid';

const ConfirmPayoutAccountPage: React.FC = () => {
  const router = useRouter();
  const [state, setState] = useState<PageState>('loading');
  const [active, setActive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const codeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!router.isReady || codeRef.current) return;
    const { code } = router.query;
    if (typeof code !== 'string' || !code) {
      setState('not-valid');
      return;
    }
    codeRef.current = code;
    setState('ready');
    router.replace('/consignor/confirm-payout-account', undefined, { shallow: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady]);

  const handleConfirm = async () => {
    setState('saving');
    setError(null);
    try {
      const response = await api.post(
        '/consignors/payout-account/confirm',
        { code: codeRef.current },
        { rateLimitToast: false }
      );
      setActive(response.data?.active !== false);
      setState('confirmed');
    } catch (err: any) {
      if (err.response?.data?.code === 'LINK_NOT_VALID') {
        setState('not-valid');
        return;
      }
      setError(serverMessage(err, 'Could not confirm right now. Please try again.'));
      setState('ready');
    }
  };

  return (
    <>
      <Head>
        <title>Confirm your payout account | FindA.Sale</title>
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="no-referrer" />
      </Head>

      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white dark:bg-gray-800 rounded-xl shadow-lg p-8" aria-live="polite">
          {state === 'loading' && <p className="text-warm-600 dark:text-warm-400">Loading...</p>}

          {(state === 'ready' || state === 'saving') && (
            <>
              <h1 className="text-xl font-bold text-warm-900 dark:text-white mb-2">Confirm your new payout account</h1>
              <p className="text-sm text-warm-700 dark:text-warm-300 mb-3">
                A different Square account was connected for your payouts. Confirm only if you connected it yourself.
              </p>
              <p className="text-sm text-warm-700 dark:text-warm-300 mb-5">
                If it was not you, close this page and tell your organizer. The new account is not used unless it is confirmed.
              </p>
              <button
                onClick={handleConfirm}
                disabled={state === 'saving'}
                className="w-full px-5 py-3 min-h-[44px] rounded-lg text-sm font-bold bg-amber-600 hover:bg-amber-700 disabled:opacity-60 disabled:cursor-not-allowed text-white transition-colors"
              >
                {state === 'saving' ? 'Confirming...' : 'Confirm new account'}
              </button>
              {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
            </>
          )}

          {state === 'confirmed' && (
            <>
              <h1 className="text-xl font-bold text-warm-900 dark:text-white mb-2">Your new payout account is confirmed</h1>
              <p className="text-sm text-warm-700 dark:text-warm-300">
                {active
                  ? 'Your organizer can now pay you through this account. You can close this page.'
                  : 'Square says the account is not fully active yet. Sign in at squareup.com and finish the steps Square asks for. You can close this page.'}
              </p>
            </>
          )}

          {state === 'not-valid' && (
            <>
              <h1 className="text-xl font-bold text-warm-900 dark:text-white mb-2">This link does not work any more</h1>
              <p className="text-sm text-warm-700 dark:text-warm-300">
                It was used already, was replaced by a newer one, or has expired. Open the link in the newest email, or ask for a new one from your consignor portal.
              </p>
            </>
          )}
        </div>
      </div>
    </>
  );
};

export default ConfirmPayoutAccountPage;
