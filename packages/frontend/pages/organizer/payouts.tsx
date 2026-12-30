/**
 * V2: Organizer Payouts Page
 *
 * Shows how payouts work for the organizer's payment processor (Square settles to the bank on its own
 * schedule), the cash fee balance, the earnings breakdown and refund history. The old Stripe balance,
 * payout-schedule and on-demand payout controls were removed with Stripe (retired 2026-11-04).
 */

import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { ORGANIZER_RETURNS_KEY } from '../../hooks/useOrganizerReturns';
import { useToast } from '../../components/ToastContext';
import Head from 'next/head';
import Link from 'next/link';
import styles from '../../styles/payouts.module.css';

import { calculateInclusiveCommission, formatInclusiveFeeRate, describeInclusiveRates, MINIMUM_TRANSACTION_FEE_LABEL } from '../../lib/platformFees';
type Interval = 'daily' | 'weekly' | 'monthly' | 'manual';

const OrganizerPayoutsPage = () => {
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();

  const [refundModalItem, setRefundModalItem] = useState<EarningsItem | null>(null);
  const [refundError, setRefundError] = useState('');

  // ─── Data fetching ───────────────────────────────────────────────────────────

  const { data: balance, isLoading: balanceLoading } = useQuery({
    queryKey: ['payout-balance'],
    queryFn: async () => {
      const res = await api.get('/stripe/balance');
      // The server answers processor 'SQUARE' with an explanatory message (Square has no on-demand
      // balance API for a connected app), or 400 when no processor is connected yet.
      return res.data as {
        processor: 'SQUARE';
        available: number | null;
        pending: number | null;
        message?: string;
      };
    },
    enabled: !!user?.id,
  });

  const { data: schedule, isLoading: scheduleLoading } = useQuery({
    queryKey: ['payout-schedule'],
    queryFn: async () => {
      const res = await api.get('/stripe/payout-schedule');
      return res.data as {
        processor: 'SQUARE';
        interval: Interval | null;
        weeklyAnchor: string | null;
        monthlyAnchor: number | null;
        message?: string;
      };
    },
    enabled: !!user?.id,
  });

  // Feature #9: Item-level earnings breakdown
  interface EarningsItem {
    purchaseId: string;
    itemTitle: string;
    saleTitle: string;
    purchaseDate: string;
    salePrice: number;
    platformFee: number;
    // Processor-fee mislabeling fix (2026-09-09): fee is now per-row processor-aware -- see
    // payoutController.ts's EarningsBreakdownItem for the full rationale.
    processor: 'STRIPE' | 'SQUARE';
    // Legacy: card processing is now included in platformFee. Kept optional so an older server response still parses.
    processorFee?: number;
    processorFeeLabel?: string;
    netPayout: number;
    // Card-not-present surcharge (2026-09-30): only on a manually keyed card sale. Charged on top of
    // salePrice, not revenue; returned in proportion to the amount refunded.
    cnpSurchargeAmount?: number;
    cnpSurchargeRefundedAmount?: number;
    // ADR-110 Decision Flag 3: buyer's ship-to address for a native-checkout physical
    // shipment. Undefined/absent when this purchase didn't request shipping.
    shippingAddressLine1?: string | null;
    shippingAddressLine2?: string | null;
    shippingCity?: string | null;
    shippingState?: string | null;
    shippingZip?: string | null;
    // ADR-115 Phase 2: present once a real Shippo label has been bought for this order.
    shippingLabelUrl?: string | null;
    shippingTrackingNumber?: string | null;
    shippingCarrier?: string | null;
    shippingLabelPurchasedAt?: string | null;
  }
  interface EarningsTotals {
    grossRevenue: number;
    totalPlatformFees: number;
    totalProcessorFees?: number;
    totalNetPayout: number;
  }

  const { data: earnings, isLoading: earningsLoading, isError: earningsError } = useQuery({
    queryKey: ['earnings-breakdown'],
    queryFn: async () => {
      const res = await api.get('/stripe/earnings');
      return res.data as {
        items: EarningsItem[];
        totals: EarningsTotals;
        count: number;
        note: string;
        cashFeeBalance?: number;
        cashFeeBalanceUpdatedAt?: string;
      };
    },
    enabled: !!user?.id,
    staleTime: 2 * 60_000,
  });

  // Refund History (2026-07-29): organizer-facing trace of refunds against their own sales.
  // getEarningsBreakdown above hardcodes status: 'PAID', so a REFUNDED purchase silently
  // disappears from the Earnings Breakdown table: this card is where it shows up instead.
  interface RefundHistoryItem {
    purchaseId: string;
    itemTitle: string;
    saleTitle: string;
    originalAmount: number;
    refundedAmount: number | null;
    refundedAt: string | null;
    refundInitiatedBy: string | null;
    cnpSurchargeRefundedAmount?: number;
  }

  const { data: refundHistory, isLoading: refundHistoryLoading, isError: refundHistoryError } = useQuery({
    queryKey: ['refund-history'],
    queryFn: async () => {
      const res = await api.get('/stripe/refunds');
      return res.data as { items: RefundHistoryItem[]; count: number };
    },
    enabled: !!user?.id,
    staleTime: 2 * 60_000,
  });

  // Feature #11: Referral discount status
  const { data: organizerProfile } = useQuery({
    queryKey: ['organizer-me'],
    queryFn: async () => {
      const res = await api.get('/organizers/me');
      return res.data as { referralDiscountActive: boolean; referralDiscountExpiry: string | null };
    },
    enabled: !!user?.id,
    staleTime: 5 * 60_000,
  });

  // ─── Mutations ───────────────────────────────────────────────────────────────

  const refundMutation = useMutation({
    mutationFn: (purchaseId: string) => api.post(`/stripe/refund/${purchaseId}`),
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ['earnings-breakdown'] });
      queryClient.invalidateQueries({ queryKey: ['payout-balance'] });
      // Without this, the refunded purchase vanishes from Earnings Breakdown (correct,
      // that list is status:'PAID' only) but does NOT appear in Refund History until its
      // 2-minute staleTime lapses or the page is manually refreshed: the UI would silently
      // fail to reflect the refund it just issued.
      queryClient.invalidateQueries({ queryKey: ['refund-history'] });
      queryClient.invalidateQueries({ queryKey: ORGANIZER_RETURNS_KEY }); // a return request for it is settled now
      // Cash + card split sale: the card part was refunded automatically, the cash part is handed
      // back by the organizer. The server sends the exact amounts in cashRefundMessage.
      const cashRefundMessage: string | undefined = res?.data?.cashRefundMessage;
      const surchargeRefunded: number = Number(res?.data?.surchargeRefundedAmount) || 0;
      const surchargeNote = surchargeRefunded > 0 ? `Card-not-present fee returned: $${surchargeRefunded.toFixed(2)}.` : '';
      showToast(
        cashRefundMessage
          ? `Refund issued. ${surchargeNote ? `${surchargeNote} ` : ''}${cashRefundMessage}`
          : surchargeNote
            ? `Refund issued. ${surchargeNote}`
            : 'Refund issued',
        'success'
      );
      setRefundModalItem(null);
      setRefundError('');
    },
    onError: (err: any) => {
      const msg = err.response?.data?.message || 'Failed to issue refund';
      setRefundError(msg);
      showToast(msg, 'error');
    },
  });

  const needsLogin = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useRedirectWhen(needsLogin, '/login');
  if (needsLogin) return null;

  // ─── Handlers ────────────────────────────────────────────────────────────────

  // ─── Helper: Check if cash fee is stale (> 30 days) ────────────────────────

  const isCashFeeStale = (): boolean => {
    if (!earnings?.cashFeeBalanceUpdatedAt) return false;
    const updated = new Date(earnings.cashFeeBalanceUpdatedAt);
    const now = new Date();
    const daysDiff = (now.getTime() - updated.getTime()) / (1000 * 60 * 60 * 24);
    return daysDiff > 30;
  };

  // ─── Render ──────────────────────────────────────────────────────────────────

  if (authLoading) return <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center">Loading…</div>;

  const cashFeeBalance = earnings?.cashFeeBalance ?? 0;
  // Balance/schedule responses both carry `processor` once loaded. Square has no on-demand
  // balance/schedule/payout equivalent (see payoutController.ts's file-header note), so the page
  // explains that instead. Anything else means no processor is connected yet.
  const processor: 'SQUARE' | null = balance?.processor ?? schedule?.processor ?? null;
  const isSquareOnly = processor === 'SQUARE';

  return (
    <>
      <Head>
        <title>Payouts - FindA.Sale</title>
      </Head>

      <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
        {/* Header */}
        <div className="bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-4 py-4">
          <div className="max-w-5xl mx-auto flex items-center gap-3">
            <Link href="/organizer/dashboard" className="text-gray-500 hover:text-gray-600 dark:text-gray-400 text-sm">
              ← Dashboard
            </Link>
            <span className="text-gray-300">/</span>
            <h1 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Payouts</h1>
          </div>
        </div>

        <div className="max-w-5xl mx-auto px-4 py-8 space-y-6">

          {/* Error banner */}
          {earningsError && (
            <div className="rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 p-4 text-sm text-red-700 dark:text-red-400">
              Something went wrong loading your payout data. Please refresh to try again.
            </div>
          )}

          {/* Feature #11: Referral discount banner */}
          {organizerProfile?.referralDiscountActive && organizerProfile.referralDiscountExpiry && (
            <div className="bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-xl p-4 flex items-start gap-3">
              <span className="text-green-600 dark:text-green-400 text-lg mt-0.5">🎉</span>
              <div>
                <p className="text-sm font-semibold text-green-800 dark:text-green-200">Referral discount active, 0% platform fee</p>
                <p className="text-xs text-green-700 dark:text-green-300 mt-0.5">
                  Your platform fee is waived until{' '}
                  <strong>{new Date(organizerProfile.referralDiscountExpiry).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</strong>
                  {' '}as a thank-you for the organizer referral.
                </p>
              </div>
            </div>
          )}

          {/* Payouts card */}
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
            <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-4">
              {isSquareOnly ? 'Square Payouts' : 'Payouts'}
            </h2>
            {balanceLoading || scheduleLoading ? (
              <p className="text-gray-500 dark:text-gray-400 text-sm">Loading payout details…</p>
            ) : isSquareOnly ? (
              <div className="max-w-3xl space-y-3 text-sm text-gray-600 dark:text-gray-300">
                <p>{balance?.message}</p>
                {schedule?.message && <p>{schedule.message}</p>}
              </div>
            ) : (
              <div className="max-w-3xl space-y-3 text-sm text-gray-600 dark:text-gray-300">
                <p>
                  Card payments on FindA.Sale run through Square. Connect your Square account to take card
                  payments; Square then pays your sales out to your bank automatically.
                </p>
                <Link
                  href="/organizer/settings?tab=payments"
                  className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors"
                >
                  Connect Square
                </Link>
              </div>
            )}
          </div>

          {/* Cash Fee Balance card: shown only when balance > 0 */}
          {cashFeeBalance > 0 && (
            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
              <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-4">
                Cash Fee Balance
              </h2>
              <div className="space-y-4">
                <div>
                  <p className="text-3xl font-bold text-amber-600 dark:text-amber-400">
                    ${cashFeeBalance.toFixed(2)}
                  </p>
                  {/* Explainer added 2026-08-17: the number alone does not say what it is or
                      why it exists. Cash and in-person sales are money FindA.Sale never
                      handles, so the commission on them cannot come out of a card charge —
                      it collects here and is netted out of the next payout instead. */}
                  <p className="max-w-3xl text-sm text-gray-600 dark:text-gray-300 mt-2">
                    Commission on cash, Venmo, and Zelle sales you rang up on the FindA.Sale POS. We never
                    touched that money, so we collect our share from your next card sale on FindA.Sale instead.
                    Sales made outside FindA.Sale carry no fee. A $100 cash sale
                    at the in-person rate ({formatInclusiveFeeRate('SIMPLE', 'IN_PERSON')} on SIMPLE, {formatInclusiveFeeRate('PRO', 'IN_PERSON')} on PRO and TEAMS,
                    no minimum) adds ${calculateInclusiveCommission(100, 'SIMPLE', 'IN_PERSON').toFixed(2)} on SIMPLE
                    or ${calculateInclusiveCommission(100, 'PRO', 'IN_PERSON').toFixed(2)} on PRO and TEAMS here.
                  </p>
                  {earnings?.cashFeeBalanceUpdatedAt && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                      Last updated: {new Date(earnings.cashFeeBalanceUpdatedAt).toLocaleDateString()}
                    </p>
                  )}
                </div>

                {/* 30-day stale warning */}
                {isCashFeeStale() && (
                  <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 p-3">
                    <p className="text-sm text-amber-800 dark:text-amber-200">
                      <span className="font-semibold">⚠️ Cash fee balance hasn't been cleared in 30+ days.</span> It will be collected from your next card sale on FindA.Sale.
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Earnings Breakdown: Feature #9 */}
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
            <div className="flex items-center justify-between mb-1">
              <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                Earnings Breakdown
              </h2>
              <a
                href={`/api/earnings/pdf?year=${new Date().getFullYear()}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center min-h-[44px] text-xs text-blue-600 dark:text-blue-400 hover:underline"
              >
                Download {new Date().getFullYear()} PDF
              </a>
            </div>
            <p className="max-w-3xl text-xs text-gray-500 dark:text-gray-400 mb-4">
              Item-level breakdown of your sold items. The platform fee includes card processing, so there is
              no separate processing charge. SIMPLE pays {describeInclusiveRates('SIMPLE')}; PRO and TEAMS pay{' '}
              {describeInclusiveRates('PRO')}. Every card sale has a {MINIMUM_TRANSACTION_FEE_LABEL} minimum fee.
            </p>

            {earningsLoading ? (
              <p className="text-gray-500 dark:text-gray-400 text-sm">Loading earnings…</p>
            ) : !earnings || earnings.count === 0 ? (
              <p className="text-gray-500 dark:text-gray-400 text-sm">No completed sales yet.</p>
            ) : (
              <>
                {/* Summary totals */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 mb-5">
                  {[
                    { label: 'Gross Revenue', value: earnings.totals.grossRevenue, color: 'text-gray-900 dark:text-gray-100' },
                    { label: 'Platform Fees (card processing included)', value: -earnings.totals.totalPlatformFees, color: 'text-red-600 dark:text-red-400' },
                    // Card processing is inside the platform fee. Any legacy separate processor fee the server still
                    // reports is added back here so the net shown is gross minus the inclusive fee only.
                    { label: 'Est. Net Payout', value: earnings.totals.totalNetPayout + (earnings.totals.totalProcessorFees || 0), color: 'text-green-600 dark:text-green-400' },
                  ].map(({ label, value, color }) => (
                    <div key={label} className="rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-3 text-center">
                      <p className={`text-lg font-bold ${color}`}>
                        {value < 0 ? '-' : ''}${Math.abs(value).toFixed(2)}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{label}</p>
                    </div>
                  ))}
                </div>

                {/* Item table. Where there is no room for the columns each item is a block of its own (payouts.module.css), so a
                    name is never cut and no column slides over the figures. The roles keep it a table there too. */}
                <div className={`${styles.box} overflow-x-auto`}>
                  <table className={`${styles.table} w-full text-sm`} role="table" aria-label="Earnings by item">
                    <thead className={styles.head} role="rowgroup">
                      <tr className="border-b border-gray-100 dark:border-gray-700" role="row">
                        {['Item', 'Sale', 'Date', 'Price', 'Platform fee', 'Net', 'Action'].map((name, i) => (
                          <th key={name} role="columnheader" className={`text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pr-4 last:pr-0 ${i < 3 ? 'text-left' : 'text-right'}`}>{name}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className={styles.body} role="rowgroup">
                      {earnings.items.map((item) => (
                        <React.Fragment key={item.purchaseId}>
                          <tr className={`${styles.item} ${item.shippingZip ? '' : 'border-b border-gray-100 dark:border-gray-700'} hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors`} role="row">
                            <td className={`${styles.name} text-gray-800 dark:text-gray-200`} role="cell">{item.itemTitle}</td>
                            <td className={`${styles.sale} text-gray-600 dark:text-gray-300`} role="cell">{item.saleTitle}</td>
                            <td className={`${styles.date} text-gray-600 dark:text-gray-300 text-xs whitespace-nowrap`} role="cell">
                              {new Date(item.purchaseDate).toLocaleDateString()}
                            </td>
                            <td className={`${styles.figure} ${styles.price} text-gray-800 dark:text-gray-200 font-medium`} role="cell" data-label="Price">
                              ${item.salePrice.toFixed(2)}
                            </td>
                            <td className={`${styles.figure} ${styles.fee} text-red-600 dark:text-red-400`} role="cell" data-label="Platform fee">
                              −${item.platformFee.toFixed(2)}
                            </td>
                            <td className={`${styles.figure} ${styles.net} text-green-700 dark:text-green-400 font-semibold`} role="cell" data-label="Net">
                              ${(item.netPayout + (item.processorFee || 0)).toFixed(2)}
                            </td>
                            <td className={styles.action} role="cell">
                              <button
                                type="button"
                                onClick={() => { setRefundModalItem(item); setRefundError(''); }}
                                aria-label={`Refund ${item.itemTitle}`}
                                className="min-h-[44px] min-w-[44px] px-3 text-sm font-medium bg-red-600 hover:bg-red-700 text-white rounded transition-colors"
                              >
                                Refund
                              </button>
                            </td>
                          </tr>
                          {/* ADR-110 Decision Flag 3: read-only ship-to address, shown only for
                              purchases that requested native-checkout shipping. */}
                          {item.shippingZip && (
                            <tr className={`${styles.note} border-b border-gray-100 dark:border-gray-700`} role="row">
                              <td colSpan={7} className="pb-2" role="cell">
                                <p className="text-xs text-gray-600 dark:text-gray-400 break-words">
                                  📦 Ship to: {[item.shippingAddressLine1, item.shippingAddressLine2, item.shippingCity, item.shippingState].filter(Boolean).join(', ')} {item.shippingZip}
                                </p>
                                {/* ADR-115 Phase 3 (2026-09-05): Buy Shipping Label moved to the
                                    Orders page -- Payouts stays a financial ledger, Orders is
                                    where fulfillment actions live now (REPLACE decision, Patrick
                                    confirmed). Still shown read-only here once purchased, since
                                    that's genuinely earnings-relevant context. */}
                                {item.shippingLabelPurchasedAt ? (
                                  <p className="text-xs text-green-600 dark:text-green-400 mt-1">
                                    ✔ Label purchased ({item.shippingCarrier}), tracking{' '}
                                    <span className="font-mono">{item.shippingTrackingNumber}</span>
                                    {item.shippingLabelUrl && (
                                      <>
                                        {' '}
                                        <a
                                          href={item.shippingLabelUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="underline hover:text-green-700 dark:hover:text-green-300"
                                        >
                                          View label
                                        </a>
                                      </>
                                    )}
                                  </p>
                                ) : (
                                  <Link
                                    href="/organizer/orders"
                                    className="inline-flex items-center min-h-[44px] text-xs text-blue-600 dark:text-blue-400 hover:underline"
                                  >
                                    Manage shipping →
                                  </Link>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>

                {earnings.count >= 100 && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-3 text-center">
                    Showing your latest 100 items and any older one with a return approved in the last 30 days. Download the PDF for full history.
                  </p>
                )}
              </>
            )}
          </div>

          {/* Refund History (2026-07-29): trace for purchases refunded via the organizer
              Refund button, an admin refund, or dispute resolution. Status flips PAID ->
              REFUNDED and would otherwise vanish from Earnings Breakdown above with zero
              record anywhere in the product. */}
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
            <h2 className="text-sm font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">
              Refund History
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
              Purchases refunded from your sales, including who initiated the refund.
            </p>

            {refundHistoryLoading ? (
              <p className="text-gray-500 dark:text-gray-400 text-sm">Loading refund history…</p>
            ) : refundHistoryError ? (
              <p className="text-red-500 text-sm">Something went wrong loading refund history. Please refresh to try again.</p>
            ) : !refundHistory || refundHistory.count === 0 ? (
              <p className="text-gray-500 dark:text-gray-400 text-sm">No refunds yet.</p>
            ) : (
              <div className="overflow-x-auto -mx-6 px-6">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-100 dark:border-gray-700">
                      <th className="text-left text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pr-3">Item</th>
                      <th className="text-left text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pr-3 hidden sm:table-cell">Sale</th>
                      <th className="text-right text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pr-3">Original Amount</th>
                      <th className="text-right text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pr-3">Refunded Amount</th>
                      <th className="text-left text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pr-3 hidden md:table-cell">Date</th>
                      <th className="text-left text-xs font-medium text-gray-500 dark:text-gray-400 pb-2 pl-3 hidden sm:table-cell">Initiated By</th>
                    </tr>
                  </thead>
                  <tbody>
                    {refundHistory.items.map((r) => (
                      <tr key={r.purchaseId} className="border-b border-gray-50 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">
                        <td className="py-2 pr-3 text-gray-800 dark:text-gray-200 min-w-[7rem] [overflow-wrap:anywhere]">{r.itemTitle}</td>
                        <td className="py-2 pr-3 text-gray-500 dark:text-gray-400 hidden sm:table-cell min-w-[7rem] [overflow-wrap:anywhere]">{r.saleTitle}</td>
                        <td className="py-2 pr-3 text-right text-gray-800 dark:text-gray-200 whitespace-nowrap">
                          ${r.originalAmount.toFixed(2)}
                        </td>
                        <td className="py-2 pr-3 text-right text-red-500 dark:text-red-400 font-medium whitespace-nowrap">
                          ${(r.refundedAmount ?? r.originalAmount).toFixed(2)}
                          {(r.cnpSurchargeRefundedAmount ?? 0) > 0 && (
                            <span className="block text-xs font-normal text-gray-500 dark:text-gray-400">
                              + ${(r.cnpSurchargeRefundedAmount ?? 0).toFixed(2)} Card-not-present fee
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-3 text-gray-500 dark:text-gray-400 text-xs hidden md:table-cell whitespace-nowrap">
                          {r.refundedAt ? new Date(r.refundedAt).toLocaleDateString() : 'N/A'}
                        </td>
                        <td className="py-2 pl-3 text-gray-500 dark:text-gray-400 text-xs hidden sm:table-cell capitalize whitespace-nowrap">
                          {r.refundInitiatedBy === 'stock_unavailable' ? 'Item sold out' : r.refundInitiatedBy ?? 'N/A'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

        </div>
      </div>

      {/* Refund Confirmation Modal */}
      {refundModalItem && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 shadow-xl w-full max-w-md">
            <div className="flex items-center justify-between p-5 border-b border-gray-200 dark:border-gray-700">
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                Confirm Refund
              </h2>
              <button
                onClick={() => { if (!refundMutation.isPending) { setRefundModalItem(null); setRefundError(''); } }}
                className="text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-xl leading-none"
              >
                ×
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                Refund <span className="font-semibold">${refundModalItem.salePrice.toFixed(2)}</span> for{' '}
                <span className="font-semibold">{refundModalItem.itemTitle}</span> ({refundModalItem.saleTitle})?
                This reverses the buyer's charge and cannot be undone.
              </p>
              {(refundModalItem.cnpSurchargeAmount ?? 0) > 0 && (
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  This sale also carried a Card-not-present fee of ${(refundModalItem.cnpSurchargeAmount ?? 0).toFixed(2)}. It is returned to the buyer in proportion to the amount refunded, so a full refund returns all of it.
                </p>
              )}
              {refundError && (
                <p className="text-sm text-red-600 dark:text-red-400">{refundError}</p>
              )}
            </div>
            <div className="flex justify-end gap-3 px-5 pb-5">
              <button
                onClick={() => { if (!refundMutation.isPending) { setRefundModalItem(null); setRefundError(''); } }}
                disabled={refundMutation.isPending}
                className="px-4 py-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 disabled:opacity-50 transition-colors"
              >
                Cancel
              </button>
              <button
                disabled={refundMutation.isPending}
                onClick={() => { if (refundModalItem) refundMutation.mutate(refundModalItem.purchaseId); }}
                className="px-4 py-2 text-sm font-medium bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
              >
                {refundMutation.isPending ? 'Refunding…' : 'Refund'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default OrganizerPayoutsPage;
