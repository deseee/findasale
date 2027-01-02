/**
 * V2: Organizer Payouts Page
 *
 * Shows how payouts work for the organizer's payment processor (Square settles to the bank on its own
 * schedule), the cash fee balance, the earnings breakdown and refund history. The old Stripe balance,
 * payout-schedule and on-demand payout controls were removed with Stripe (retired 2026-11-04).
 */

import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { useEarnings, SoldPurchase } from '../../hooks/useEarnings';
import RefundDialog from '../../components/RefundDialog';
import ShowOlder from '../../components/ShowOlder';
import Head from 'next/head';
import Link from 'next/link';
import styles from '../../styles/payouts.module.css';

import { calculateInclusiveCommission, formatInclusiveFeeRate, describeInclusiveRates, MINIMUM_TRANSACTION_FEE_LABEL } from '../../lib/platformFees';
type Interval = 'daily' | 'weekly' | 'monthly' | 'manual';

const OrganizerPayoutsPage = () => {
  const { user, isLoading: authLoading } = useAuth();
  const [refunding, setRefunding] = useState<SoldPurchase | null>(null);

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
  interface EarningsItem extends SoldPurchase {
    platformFee: number;
    // Processor-fee mislabeling fix (2026-09-09): fee is now per-row processor-aware -- see
    // payoutController.ts's EarningsBreakdownItem for the full rationale.
    processor: 'STRIPE' | 'SQUARE';
    // Legacy: card processing is now included in platformFee. Kept optional so an older server response still parses.
    processorFee?: number;
    processorFeeLabel?: string;
    netPayout: number;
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
  const earnings = useEarnings<EarningsItem>(!!user?.id);
  // Of the sales in the list, so they stay right when older ones are added to it
  const sum = (amount: (item: EarningsItem) => number) => earnings.items.reduce((cents, item) => cents + Math.round(amount(item) * 100), 0) / 100;
  const { cashFeeBalance = 0, cashFeeBalanceUpdatedAt } = earnings.first ?? {};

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

  const needsLogin = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useRedirectWhen(needsLogin, '/login');
  if (needsLogin) return null;

  // ─── Handlers ────────────────────────────────────────────────────────────────

  // ─── Helper: Check if cash fee is stale (> 30 days) ────────────────────────

  const isCashFeeStale = (): boolean => {
    if (!cashFeeBalanceUpdatedAt) return false;
    const updated = new Date(cashFeeBalanceUpdatedAt);
    const now = new Date();
    const daysDiff = (now.getTime() - updated.getTime()) / (1000 * 60 * 60 * 24);
    return daysDiff > 30;
  };

  // ─── Render ──────────────────────────────────────────────────────────────────

  if (authLoading) return <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center">Loading…</div>;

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
            <Link href="/organizer/dashboard" className="text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-gray-100 text-sm">
              ← Dashboard
            </Link>
            <span aria-hidden="true" className="text-gray-600 dark:text-gray-300">/</span>
            <h1 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Payouts</h1>
          </div>
        </div>

        <div className="max-w-5xl mx-auto px-4 py-8 space-y-6">

          {/* Error banner */}
          {earnings.isError && (
            <div className="rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 p-4 text-sm text-red-700 dark:text-red-300">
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
            <h2 className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide mb-4">
              {isSquareOnly ? 'Square Payouts' : 'Payouts'}
            </h2>
            {balanceLoading || scheduleLoading ? (
              <p className="text-gray-600 dark:text-gray-300 text-sm">Loading payout details…</p>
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
              <h2 className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide mb-4">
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
                  {cashFeeBalanceUpdatedAt && (
                    <p className="text-xs text-gray-600 dark:text-gray-300 mt-1">
                      Last updated: {new Date(cashFeeBalanceUpdatedAt).toLocaleDateString()}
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
              <h2 className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide">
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
            <p className="max-w-3xl text-xs text-gray-600 dark:text-gray-300 mb-4">
              Item-level breakdown of your sold items. The platform fee includes card processing, so there is
              no separate processing charge. SIMPLE pays {describeInclusiveRates('SIMPLE')}; PRO and TEAMS pay{' '}
              {describeInclusiveRates('PRO')}. Every card sale has a {MINIMUM_TRANSACTION_FEE_LABEL} minimum fee.
            </p>

            {earnings.isLoading ? (
              <p className="text-gray-600 dark:text-gray-300 text-sm">Loading earnings…</p>
            ) : earnings.items.length === 0 ? (
              !earnings.isError && <p className="text-gray-600 dark:text-gray-300 text-sm">No completed sales yet.</p>
            ) : (
              <>
                {/* Summary totals */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 mb-5">
                  {[
                    { label: 'Gross Revenue', value: sum((i) => i.salePrice), color: 'text-gray-900 dark:text-gray-100' },
                    { label: 'Platform Fees (card processing included)', value: -sum((i) => i.platformFee), color: 'text-red-600 dark:text-red-300' },
                    // Card processing is inside the platform fee. Any legacy separate processor fee the server still
                    // reports is added back here so the net shown is gross minus the inclusive fee only.
                    { label: 'Est. Net Payout', value: sum((i) => i.netPayout + (i.processorFee || 0)), color: 'text-green-700 dark:text-green-400' },
                  ].map(({ label, value, color }) => (
                    <div key={label} className="rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-3 text-center">
                      <p className={`text-lg font-bold ${color}`}>
                        {value < 0 ? '-' : ''}${Math.abs(value).toFixed(2)}
                      </p>
                      <p className="text-xs text-gray-600 dark:text-gray-300 mt-0.5">{label}</p>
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
                          <th key={name} role="columnheader" className={`text-xs font-medium text-gray-600 dark:text-gray-300 pb-2 pr-4 last:pr-0 ${i < 3 ? 'text-left' : 'text-right'}`}>{name}</th>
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
                            <td className={`${styles.figure} ${styles.fee} text-red-600 dark:text-red-300`} role="cell" data-label="Platform fee">
                              −${item.platformFee.toFixed(2)}
                            </td>
                            <td className={`${styles.figure} ${styles.net} text-green-700 dark:text-green-400 font-semibold`} role="cell" data-label="Net">
                              ${(item.netPayout + (item.processorFee || 0)).toFixed(2)}
                            </td>
                            <td className={styles.action} role="cell">
                              <button
                                type="button"
                                onClick={() => setRefunding(item)}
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
                                <p className="text-xs text-gray-600 dark:text-gray-300 break-words">
                                  📦 Ship to: {[item.shippingAddressLine1, item.shippingAddressLine2, item.shippingCity, item.shippingState].filter(Boolean).join(', ')} {item.shippingZip}
                                </p>
                                {/* ADR-115 Phase 3 (2026-09-05): Buy Shipping Label moved to the
                                    Orders page -- Payouts stays a financial ledger, Orders is
                                    where fulfillment actions live now (REPLACE decision, Patrick
                                    confirmed). Still shown read-only here once purchased, since
                                    that's genuinely earnings-relevant context. */}
                                {item.shippingLabelPurchasedAt ? (
                                  <p className="text-xs text-green-700 dark:text-green-400 mt-1">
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

                {earnings.hasOlder && (
                  <p className="text-xs text-gray-600 dark:text-gray-300 mt-3 text-center">
                    Your latest {earnings.items.length} sales, with any older one whose return was approved in the last 30 days. The totals above are of these.
                  </p>
                )}
                <ShowOlder list={earnings} />
              </>
            )}
          </div>

          {/* Refund History (2026-07-29): trace for purchases refunded via the organizer
              Refund button, an admin refund, or dispute resolution. Status flips PAID ->
              REFUNDED and would otherwise vanish from Earnings Breakdown above with zero
              record anywhere in the product. */}
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-6">
            <h2 className="text-sm font-medium text-gray-600 dark:text-gray-300 uppercase tracking-wide mb-1">
              Refund History
            </h2>
            <p className="text-xs text-gray-600 dark:text-gray-300 mb-4">
              Purchases refunded from your sales, including who initiated the refund.
            </p>

            {refundHistoryLoading ? (
              <p className="text-gray-600 dark:text-gray-300 text-sm">Loading refund history…</p>
            ) : refundHistoryError ? (
              <p className="text-red-700 dark:text-red-300 text-sm">Something went wrong loading refund history. Please refresh to try again.</p>
            ) : !refundHistory || refundHistory.count === 0 ? (
              <p className="text-gray-600 dark:text-gray-300 text-sm">No refunds yet.</p>
            ) : (
              <div className={`${styles.box} overflow-x-auto`}>
                <table className={`${styles.table} w-full text-sm`} role="table" aria-label="Refunds">
                  <thead className={styles.head} role="rowgroup">
                    <tr className="border-b border-gray-100 dark:border-gray-700" role="row">
                      {['Item', 'Sale', 'Original amount', 'Refunded amount', 'Date', 'Initiated by'].map((name, i) => (
                        <th key={name} role="columnheader" className={`text-xs font-medium text-gray-600 dark:text-gray-300 pb-2 pr-4 last:pr-0 ${i < 2 ? 'text-left' : 'text-right'}`}>{name}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className={styles.body} role="rowgroup">
                    {refundHistory.items.map((r) => (
                      <tr key={r.purchaseId} className={`${styles.item} ${styles.refund} border-b border-gray-100 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors`} role="row">
                        <td className={`${styles.name} text-gray-800 dark:text-gray-200`} role="cell">{r.itemTitle}</td>
                        <td className={`${styles.sale} text-gray-600 dark:text-gray-300`} role="cell">{r.saleTitle}</td>
                        <td className={`${styles.figure} ${styles.price} text-gray-800 dark:text-gray-200`} role="cell" data-label="Original amount">
                          ${r.originalAmount.toFixed(2)}
                        </td>
                        <td className={`${styles.figure} ${styles.net} text-red-700 dark:text-red-300 font-medium`} role="cell" data-label="Refunded amount">
                          ${(r.refundedAmount ?? r.originalAmount).toFixed(2)}
                          {(r.cnpSurchargeRefundedAmount ?? 0) > 0 && (
                            <span className="block whitespace-normal text-xs font-normal text-gray-600 dark:text-gray-300">
                              + ${(r.cnpSurchargeRefundedAmount ?? 0).toFixed(2)} Card-not-present fee
                            </span>
                          )}
                        </td>
                        <td className={`${styles.figure} ${styles.date} text-gray-600 dark:text-gray-300 text-xs`} role="cell" data-label="Date">
                          {r.refundedAt ? new Date(r.refundedAt).toLocaleDateString() : 'N/A'}
                        </td>
                        <td className={`${styles.figure} ${styles.by} text-gray-600 dark:text-gray-300 text-xs capitalize`} role="cell" data-label="Initiated by">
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

      {refunding && <RefundDialog key={refunding.purchaseId} purchase={refunding} onClose={() => setRefunding(null)} />}
    </>
  );
};

export default OrganizerPayoutsPage;
