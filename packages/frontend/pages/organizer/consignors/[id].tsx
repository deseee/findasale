/**
 * Consignor Detail & Payments Page
 *
 * Shows consignor's items and payment history.
 * Provides a modal to record a payment. You pay consignors yourself; FindA.Sale keeps the
 * numbers and never sends or holds money.
 *
 * TEAMS only. Below TEAMS this renders a static locked placeholder and makes no requests.
 */

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import Link from 'next/link';
import api from '../../../lib/api';
import { useAuth } from '../../../components/AuthContext';
import { useRedirectWhen } from '../../../hooks/useRedirect';
import { useToast } from '../../../components/ToastContext';
import ConfirmDialog from '../../../components/ConfirmDialog';
import ConsignorPayoutModal from '../../../components/ConsignorPayoutModal';
import LockedPlaceholder from '../../../components/consignor-payouts/LockedPlaceholder';
import { useOrganizerTier } from '../../../hooks/useOrganizerTier';
import {
  fmtMoney,
  payoutStatusLabel,
  itemSoldForLabel,
  ratePctLabel,
} from '../../../lib/types/consignorSettlement';
import {
  ConsignorTermsInfo,
  PAYOUT_ACCOUNT_WAITING_LABEL,
  PayoutAccountPending,
  keepsEarlierTerms,
} from '../../../lib/types/consignorTerms';
import { ChevronLeft } from 'lucide-react';

interface Consignor {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  commissionRate: string | number;
  preferredPayoutMethod?: string | null;
  terms?: ConsignorTermsInfo | null;
  payoutAccountPending?: PayoutAccountPending | null;
  items: Array<{
    id: string;
    title: string;
    price: string | number;
    status: string;
    createdAt: string;
    // What the buyer paid, the amount the share is worked out on, and the rate. Null when unknown.
    soldFor?: string | null;
    paidOn?: string | null;
    ratePct?: string | null;
  }>;
  payouts: Array<{
    id: string;
    totalSales: string | number;
    commissionAmount: string | number;
    netPayout: string | number;
    method: string | null;
    status?: string | null;
    paidAt: string | null;
    createdAt: string;
  }>;
}

const ConsignorDetailPage: React.FC = () => {
  const router = useRouter();
  const { id } = router.query;
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const { canAccess, tierLoading, tierKnown } = useOrganizerTier();

  const [consignor, setConsignor] = useState<Consignor | null>(null);
  const [loading, setLoading] = useState(true);
  const [showPayoutModal, setShowPayoutModal] = useState(false);
  const [confirmNewLink, setConfirmNewLink] = useState(false);
  const [rotatingLink, setRotatingLink] = useState(false);
  const [confirmAccount, setConfirmAccount] = useState(false);
  const [discardAccount, setDiscardAccount] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<'items' | 'payouts'>('items');

  const fetchConsignor = async () => {
    try {
      setLoading(true);
      const response = await api.get(`/consignors/${id}`);
      setConsignor(response.data);
    } catch (error: any) {
      console.error('Error fetching consignor:', error);
      showToast('Failed to load consignor', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Gate the fetch on TEAMS so SIMPLE and PRO organizers make no request and see no error toast.
    if (id && typeof id === 'string' && canAccess('TEAMS')) {
      fetchConsignor();
    }
  }, [id, canAccess]);

  // Redirect if not authenticated
  const needsLogin = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useRedirectWhen(needsLogin, '/login');
  if (needsLogin) return null;

  const handlePayoutSuccess = () => {
    setShowPayoutModal(false);
    fetchConsignor(); // Refresh to show new payout
  };

  const handleNewPortalLink = async () => {
    setConfirmNewLink(false);
    setRotatingLink(true);
    try {
      await api.post(`/consignors/${id}/rotate-portal-link`);
      showToast('New portal link created. Send it from the Consignors page.', 'success');
    } catch (error: any) {
      showToast(error.response?.data?.error || 'Failed to create a new portal link', 'error');
    } finally {
      setRotatingLink(false);
    }
  };

  // A new payout account is used once it is confirmed: by the consignor through the mailed link, or here when there is
  // no email on file.
  const handlePayoutAccount = async (action: 'confirm' | 'resend' | 'discard', done: string) => {
    setConfirmAccount(false);
    setDiscardAccount(false);
    setAccountBusy(true);
    try {
      await api.post(`/consignors/${id}/payout-account/${action}`, { changeId: consignor?.payoutAccountPending?.id });
      showToast(done, 'success');
    } catch (error: any) {
      showToast(error.response?.data?.error || 'That did not work. Please try again.', 'error');
    } finally {
      setAccountBusy(false);
      fetchConsignor();
    }
  };

  if (authLoading || tierLoading) {
    return <div>Loading...</div>;
  }

  if (!canAccess('TEAMS')) {
    return <LockedPlaceholder tierKnown={tierKnown} />;
  }

  if (loading) {
    return <div>Loading...</div>;
  }

  if (!consignor) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 p-4 md:p-8">
        <div className="max-w-4xl mx-auto">
          <Link
            href="/organizer/consignors"
            className="flex items-center gap-2 text-amber-600 dark:text-amber-400 hover:underline mb-4"
          >
            <ChevronLeft className="w-4 h-4" />
            Back to Consignors
          </Link>
          <p className="text-warm-600 dark:text-warm-400">Consignor not found</p>
        </div>
      </div>
    );
  }

  const terms = consignor.terms;
  const pending = consignor.payoutAccountPending;
  const itemsSold = consignor.items.filter(i => i.status === 'SOLD').length;
  const totalSalesAmount = consignor.items
    .filter(i => i.status === 'SOLD')
    .reduce((sum, i) => sum + Number(i.price), 0);
  // Only payments recorded as paid count. Unpaid, on-hold and cancelled entries are not money paid out.
  const totalPayouted = consignor.payouts
    .filter(p => !p.status || p.status === 'PAID' || (!!p.paidAt && p.status !== 'VOID'))
    .reduce((sum, p) => sum + Number(p.netPayout), 0);

  return (
    <>
      <Head>
        <title>{`${consignor.name ?? ''} | FindA.Sale`}</title>
      </Head>

      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 p-4 md:p-8">
        <div className="max-w-4xl mx-auto">
          {/* Back link */}
          <Link
            href="/organizer/consignors"
            className="flex items-center gap-2 text-amber-600 dark:text-amber-400 hover:underline mb-6"
          >
            <ChevronLeft className="w-4 h-4" />
            Back to Consignors
          </Link>

          {/* Header */}
          <div className="bg-white dark:bg-gray-800 rounded-lg p-6 shadow-sm border border-warm-200 dark:border-gray-700 mb-6">
            <h1 className="text-3xl font-bold text-warm-900 dark:text-white mb-2">
              {consignor.name}
            </h1>
            {consignor.email && <p className="text-warm-600 dark:text-warm-400">{consignor.email}</p>}
            {consignor.phone && <p className="text-warm-600 dark:text-warm-400">{consignor.phone}</p>}
            <p className="text-amber-600 dark:text-amber-400 font-bold mt-2">
              Commission: {terms ? terms.current : `${Number(consignor.commissionRate).toFixed(1)}%`}
            </p>
            {terms && (
              <div className="mt-1 text-sm text-warm-600 dark:text-warm-400">
                {keepsEarlierTerms(terms) && (
                  <p>
                    New split waiting for them to accept: <span className="font-bold">{terms.offered}</span>. Until
                    then new items come in at {terms.current}.
                  </p>
                )}
                <p>
                  {terms.accepted
                    ? `Accepted on ${new Date(terms.accepted.at).toLocaleDateString()}${terms.accepted.terms ? `: ${terms.accepted.terms}` : ''}`
                    : 'Not accepted yet. The consignor accepts in their portal.'}
                </p>
                {terms.waiting && terms.askedAt && <p>Asked by email on {new Date(terms.askedAt).toLocaleDateString()}</p>}
                <p>Each item is paid at the split it came in under.</p>
                {terms.accepted?.text && (
                  <details className="mt-2">
                    <summary className="cursor-pointer font-bold text-amber-700 dark:text-amber-400">
                      Agreement they accepted
                    </summary>
                    <p className="mt-2 whitespace-pre-wrap rounded-lg bg-warm-50 dark:bg-gray-700 p-3 text-warm-700 dark:text-warm-300">
                      {terms.accepted.text.replace(/^#+\s+/gm, '')}
                    </p>
                  </details>
                )}
              </div>
            )}

            <button
              onClick={() => setShowPayoutModal(true)}
              className="mt-4 min-h-[44px] bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg transition-colors"
            >
              Record a payment
            </button>
            <button
              type="button"
              onClick={() => setConfirmNewLink(true)}
              disabled={rotatingLink}
              className="mt-4 ml-3 min-h-[44px] text-sm font-bold text-amber-700 dark:text-amber-400 hover:underline disabled:opacity-50"
            >
              {rotatingLink ? 'Creating link...' : 'New portal link'}
            </button>
          </div>

          {pending && (
            <div className="mb-6 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-4 text-sm text-amber-800 dark:text-amber-300">
              <p className="font-bold">{PAYOUT_ACCOUNT_WAITING_LABEL}</p>
              <p className="mt-1">
                A different Square account was connected on {new Date(pending.requestedAt).toLocaleDateString()}. It is
                not used until it is confirmed.{' '}
                {pending.confirmBy === 'ORGANIZER'
                  ? 'There is no email on file, so check with the consignor in person or by phone, then confirm it here.'
                  : pending.linkSent
                  ? 'We emailed the consignor a link to confirm it.'
                  : 'We could not email the consignor yet. Check their address, then send the link again.'}{' '}
                If you pay this consignor through Square, ask them about it before the next payment.
              </p>
              <div className="mt-3 flex flex-wrap gap-3">
                {pending.confirmBy === 'ORGANIZER' ? (
                  <button
                    type="button"
                    onClick={() => setConfirmAccount(true)}
                    disabled={accountBusy}
                    className="min-h-[44px] bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg transition-colors disabled:opacity-50"
                  >
                    Confirm new account
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handlePayoutAccount('resend', 'Confirmation email sent')}
                    disabled={accountBusy}
                    className="min-h-[44px] bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg transition-colors disabled:opacity-50"
                  >
                    Send the link again
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDiscardAccount(true)}
                  disabled={accountBusy}
                  className="min-h-[44px] px-2 font-bold text-amber-800 dark:text-amber-300 hover:underline disabled:opacity-50"
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          {/* Stats */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <div className="bg-white dark:bg-gray-800 rounded-lg p-4 shadow-sm border border-warm-200 dark:border-gray-700">
              <p className="text-xs font-bold text-warm-500 dark:text-warm-400 uppercase">Items</p>
              <p className="text-2xl font-bold text-warm-900 dark:text-white">
                {consignor.items.length}
              </p>
            </div>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-4 shadow-sm border border-warm-200 dark:border-gray-700">
              <p className="text-xs font-bold text-warm-500 dark:text-warm-400 uppercase">Sold</p>
              <p className="text-2xl font-bold text-green-600 dark:text-green-400">{itemsSold}</p>
            </div>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-4 shadow-sm border border-warm-200 dark:border-gray-700">
              <p className="text-xs font-bold text-warm-500 dark:text-warm-400 uppercase">Total Sales</p>
              <p className="text-2xl font-bold text-blue-600 dark:text-blue-400">
                ${totalSalesAmount.toFixed(2)}
              </p>
            </div>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-4 shadow-sm border border-warm-200 dark:border-gray-700">
              <p className="text-xs font-bold text-warm-500 dark:text-warm-400 uppercase">Paid to consignor</p>
              <p className="text-2xl font-bold text-amber-600 dark:text-amber-400">
                ${totalPayouted.toFixed(2)}
              </p>
            </div>
          </div>

          {/* Tabs */}
          <div className="flex gap-4 border-b border-warm-200 dark:border-gray-700 mb-6">
            <button
              onClick={() => setActiveTab('items')}
              className={`px-4 py-3 font-bold text-sm border-b-2 transition-colors ${
                activeTab === 'items'
                  ? 'border-amber-600 text-amber-600 dark:text-amber-400'
                  : 'border-transparent text-warm-600 dark:text-warm-400 hover:text-warm-900 dark:hover:text-warm-300'
              }`}
            >
              Items ({consignor.items.length})
            </button>
            <button
              onClick={() => setActiveTab('payouts')}
              className={`px-4 py-3 font-bold text-sm border-b-2 transition-colors ${
                activeTab === 'payouts'
                  ? 'border-amber-600 text-amber-600 dark:text-amber-400'
                  : 'border-transparent text-warm-600 dark:text-warm-400 hover:text-warm-900 dark:hover:text-warm-300'
              }`}
            >
              Payments ({consignor.payouts.length})
            </button>
          </div>

          {/* Items Tab */}
          {activeTab === 'items' && (
            <div>
              {consignor.items.length === 0 ? (
                <div className="bg-white dark:bg-gray-800 rounded-lg p-12 text-center border border-warm-200 dark:border-gray-700">
                  <p className="text-warm-600 dark:text-warm-400">No items listed</p>
                </div>
              ) : (
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-warm-200 dark:border-gray-700 overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full">
                      <thead className="bg-warm-50 dark:bg-gray-700 border-b border-warm-200 dark:border-gray-600">
                        <tr>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Title
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Price
                          </th>
                          {['Sold for', 'Share based on', 'Rate'].map(h => (
                            <th
                              key={h}
                              className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase whitespace-nowrap"
                            >
                              {h}
                            </th>
                          ))}
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Status
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Date
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                        {consignor.items.map(item => (
                          <tr
                            key={item.id}
                            className="hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                          >
                            <td className="min-w-[9rem] px-4 py-3 text-sm text-warm-900 dark:text-white font-medium">
                              {item.title}
                            </td>
                            <td className="px-4 py-3 text-sm font-bold text-amber-600 dark:text-amber-400">
                              ${Number(item.price).toFixed(2)}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-700 dark:text-warm-300 whitespace-nowrap">
                              {itemSoldForLabel(item)}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-700 dark:text-warm-300">
                              {item.paidOn ? fmtMoney(item.paidOn) : ''}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-700 dark:text-warm-300">
                              {ratePctLabel(item.ratePct)}
                            </td>
                            <td className="px-4 py-3 text-sm">
                              <span
                                className={`inline-block px-2 py-1 rounded text-xs font-bold ${
                                  item.status === 'SOLD'
                                    ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400'
                                    : item.status === 'AVAILABLE'
                                    ? 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400'
                                    : 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400'
                                }`}
                              >
                                {item.status}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-600 dark:text-warm-400">
                              {new Date(item.createdAt).toLocaleDateString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Payouts Tab */}
          {activeTab === 'payouts' && (
            <div>
              {consignor.payouts.length === 0 ? (
                <div className="bg-white dark:bg-gray-800 rounded-lg p-12 text-center border border-warm-200 dark:border-gray-700">
                  <p className="text-warm-600 dark:text-warm-400">No payments recorded yet</p>
                </div>
              ) : (
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-warm-200 dark:border-gray-700 overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full">
                      <thead className="bg-warm-50 dark:bg-gray-700 border-b border-warm-200 dark:border-gray-600">
                        <tr>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Date
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Total Sales
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Commission
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Payout
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Method
                          </th>
                          <th className="px-4 py-3 text-left text-xs font-bold text-warm-700 dark:text-warm-300 uppercase">
                            Status
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                        {consignor.payouts.map(payout => (
                          <tr
                            key={payout.id}
                            className="hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                          >
                            <td className="px-4 py-3 text-sm text-warm-900 dark:text-white font-medium">
                              {new Date(payout.createdAt).toLocaleDateString()}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-700 dark:text-warm-300">
                              ${Number(payout.totalSales).toFixed(2)}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-700 dark:text-warm-300">
                              ${Number(payout.commissionAmount).toFixed(2)}
                            </td>
                            <td className="px-4 py-3 text-sm font-bold text-green-600 dark:text-green-400">
                              ${Number(payout.netPayout).toFixed(2)}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-600 dark:text-warm-400">
                              {payout.method || 'N/A'}
                            </td>
                            <td className="px-4 py-3 text-sm text-warm-600 dark:text-warm-400">
                              {payout.status ? payoutStatusLabel(payout.status) : 'N/A'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmNewLink}
        title="Create a new portal link?"
        message={`The link ${consignor.name} has now stops working right away. You will need to send them the new one from the Consignors page.`}
        confirmLabel="Create new link"
        onConfirm={handleNewPortalLink}
        onCancel={() => setConfirmNewLink(false)}
      />
      <ConfirmDialog
        isOpen={confirmAccount}
        title="Confirm the new payout account?"
        message={`Only confirm after you checked with ${consignor.name} that they connected it. It replaces the account on file.`}
        confirmLabel="Confirm new account"
        onConfirm={() => handlePayoutAccount('confirm', 'New payout account confirmed')}
        onCancel={() => setConfirmAccount(false)}
      />
      <ConfirmDialog
        isOpen={discardAccount}
        title="Discard the new payout account?"
        message={`The new account is not used and any link we emailed stops working. ${consignor.name} can connect an account again from their portal.`}
        confirmLabel="Discard"
        onConfirm={() => handlePayoutAccount('discard', 'New payout account discarded')}
        onCancel={() => setDiscardAccount(false)}
      />

      {/* Payout Modal */}
      {showPayoutModal && (
        <ConsignorPayoutModal
          consignorId={consignor.id}
          consignorName={consignor.name}
          preferredPayoutMethod={consignor.preferredPayoutMethod}
          email={consignor.email}
          onClose={() => setShowPayoutModal(false)}
          onSuccess={handlePayoutSuccess}
        />
      )}
    </>
  );
};

export default ConsignorDetailPage;
