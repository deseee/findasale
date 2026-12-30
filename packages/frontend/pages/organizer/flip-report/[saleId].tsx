'use client';

import React, { useMemo } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import { useOrganizerTier } from '../../../hooks/useOrganizerTier';
import { useFlipReport } from '../../../hooks/useFlipReport';
import Skeleton from '../../../components/Skeleton';
import TierGate from '../../../components/TierGate';
import ReturnToInventoryPanel from '../../../components/ReturnToInventoryPanel';
import { formatSaleDate, NUMERIC_DATE } from '../../../lib/saleDates';

/** Decode HTML entities from eBay category names and AI-generated strings.
 * Uses the browser textarea trick (handles all entities incl. numeric &#233;).
 * SSR fallback handles common named + decimal numeric refs. */
function decodeHtml(str: string | null | undefined): string {
  if (!str) return '';
  if (typeof document === 'undefined') {
    // SSR fallback: named entities + decimal numeric character references
    return str
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
  }
  const el = document.createElement('textarea');
  el.innerHTML = str;
  return el.value;
}

export default function FlipReportPage() {
  const router = useRouter();
  const { saleId } = router.query;
  const { canAccess, tierLoading } = useOrganizerTier();
  // The server decides access per sale: PRO/TEAMS, or a SIMPLE organizer's own sale with the paid $9.99 upgrade
  // (backend lib/saleProFeatures.ts). So the report is requested for every tier once auth has loaded, and a
  // 403 TIER_REQUIRED answer shows the upgrade card instead of the generic error.
  const { data: flipReport, isLoading, error } = useFlipReport(
    !tierLoading ? (saleId as string | null) : null
  );
  const lockedByPlan = (error as any)?.response?.status === 403 && (error as any)?.response?.data?.code === 'TIER_REQUIRED';

  // Show minimal loader while router is hydrating
  if (!saleId) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4">
        <div className="max-w-7xl mx-auto text-center">
          <p className="text-gray-600 dark:text-gray-400">Loading...</p>
        </div>
      </div>
    );
  }

  // Show TierGate when the server says this sale's plan does not include the Flip Report, before any
  // error/empty state can surface.
  if (!tierLoading && lockedByPlan) {
    return (
      <>
        <Head>
          <title>Flip Report - FindA.Sale</title>
        </Head>
        <TierGate requiredTier="PRO" featureName="Flip Report" description="See exactly what sold, at what price, and what to price next time. Included with PRO and TEAMS, or with the optional $9.99 upgrade for a single sale.">
          <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4 sm:px-6 lg:px-8" />
        </TierGate>
      </>
    );
  }

  if (isLoading || tierLoading) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4 sm:px-6 lg:px-8">
        <div className="max-w-7xl mx-auto">
          <Skeleton className="h-10 w-64 mb-8" />
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
            {[1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-32" />
            ))}
          </div>
          <Skeleton className="h-64 mb-8" />
          <Skeleton className="h-64" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4 sm:px-6 lg:px-8">
        <div className="max-w-4xl mx-auto text-center">
          <h1 className="text-3xl font-bold text-gray-900 dark:text-gray-100 mb-4">Error</h1>
          <p className="text-gray-600 dark:text-gray-400">Unable to load flip report. Please try again.</p>
          <button onClick={() => router.back()} className="mt-4 text-blue-600 hover:text-blue-800 font-semibold">
            Go Back
          </button>
        </div>
      </div>
    );
  }

  if (!flipReport) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4 sm:px-6 lg:px-8">
        <div className="max-w-4xl mx-auto text-center">
          <svg className="w-16 h-16 mx-auto mb-4 text-gray-300 dark:text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100 mb-2">No flip report data available yet.</h2>
          <p className="text-gray-600 dark:text-gray-400">This sale may not have been completed, or data is still being processed.</p>
        </div>
      </div>
    );
  }

  const formatCurrency = (value: number) => `$${value.toFixed(2)}`;
  const saleDates = { ...flipReport, startDate: flipReport.saleStartDate, endDate: flipReport.saleEndDate };

  return (
    <>
      <Head>
        <title>{`Flip Report: ${flipReport.saleTitle ?? ''}`}</title>
        <meta name="description" content={`Post-sale analytics report for ${flipReport.saleTitle}`} />
      </Head>

      <TierGate unlocked requiredTier="PRO" featureName="Flip Report" description="See exactly what sold, at what price, and what to price next time. Included with PRO and TEAMS, or with the optional $9.99 upgrade for a single sale.">
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4 sm:px-6 lg:px-8 print:bg-white dark:bg-gray-800">
        <div className="max-w-7xl mx-auto">
          {/* Header */}
          <div className="flex justify-between items-center mb-8 print:mb-6">
            <div>
              <h1 className="text-4xl font-bold text-gray-900 dark:text-gray-100 mb-2">{flipReport.saleTitle}</h1>
              <p className="text-gray-600 dark:text-gray-400 text-sm">
                {formatSaleDate(saleDates, 'startDate', NUMERIC_DATE)}, {formatSaleDate(saleDates, 'endDate', NUMERIC_DATE)}
              </p>
            </div>
            <button
              onClick={() => window.print()}
              className="bg-sage-600 hover:bg-sage-700 text-white font-semibold py-2 px-4 rounded-lg print:hidden"
            >
              📄 Print Report
            </button>
          </div>

          {/* Stats Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
            {/* Sell-Through Rate */}
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
              <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Sell-Through Rate</h3>
              <p className="text-4xl font-bold text-gray-900 dark:text-gray-100 mb-1">{flipReport.sellThroughRate.toFixed(1)}%</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">of items sold</p>
            </div>

            {/* Total Revenue */}
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
              <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Total Revenue</h3>
              <p className="text-3xl font-bold text-gray-900 dark:text-gray-100 mb-1">{formatCurrency(flipReport.totalRevenue)}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">from all sales</p>
            </div>

            {/* Items Sold */}
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
              <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Items Sold</h3>
              <p className="text-4xl font-bold text-gray-900 dark:text-gray-100 mb-1">{flipReport.itemsSold}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">out of {flipReport.itemsSold + flipReport.itemsUnsold}</p>
            </div>

            {/* Items Unsold */}
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
              <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Items Unsold</h3>
              <p className="text-4xl font-bold text-gray-900 dark:text-gray-100 mb-1">{flipReport.itemsUnsold}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">available/reserved</p>
            </div>
          </div>

          {/* ROI Summary Cards: Feature #407: only show when at least one item has costBasis */}
          {flipReport.itemsWithCostBasis > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
                <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Total Invested</h3>
                <p className="text-3xl font-bold text-gray-900 dark:text-gray-100 mb-1">{formatCurrency(flipReport.totalCostBasis)}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">cost basis for {flipReport.itemsWithCostBasis} sold items</p>
              </div>
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
                <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Total Revenue</h3>
                <p className="text-3xl font-bold text-gray-900 dark:text-gray-100 mb-1">{formatCurrency(flipReport.totalRevenue)}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">from all sales</p>
              </div>
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
                <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Net Profit</h3>
                <p className={`text-3xl font-bold mb-1 ${flipReport.totalProfit >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                  {flipReport.totalProfit >= 0 ? '+' : ''}{formatCurrency(flipReport.totalProfit)}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">revenue minus cost basis</p>
              </div>
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
                <h3 className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Avg ROI</h3>
                <p className={`text-3xl font-bold mb-1 ${flipReport.avgRoi !== null && flipReport.avgRoi >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                  {flipReport.avgRoi !== null ? `${flipReport.avgRoi >= 0 ? '+' : ''}${flipReport.avgRoi.toFixed(1)}%` : 'N/A'}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">per item with cost basis</p>
              </div>
            </div>
          )}

          {/* Category Breakdown */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 mb-8 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
            <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-4">Category Breakdown</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-900 print:bg-gray-100">
                  <tr>
                    <th className="px-4 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Category</th>
                    <th className="px-4 py-2 text-center font-semibold text-gray-700 dark:text-gray-300">Total</th>
                    <th className="px-4 py-2 text-center font-semibold text-gray-700 dark:text-gray-300">Sold</th>
                    <th className="px-4 py-2 text-center font-semibold text-gray-700 dark:text-gray-300">Rate</th>
                    <th className="px-4 py-2 text-right font-semibold text-gray-700 dark:text-gray-300">Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {flipReport.categoryBreakdown.map((cat) => (
                    <tr key={cat.category} className="hover:bg-gray-50 dark:hover:bg-gray-700 dark:bg-gray-900 print:hover:bg-transparent">
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-gray-100">{decodeHtml(cat.category)}</td>
                      <td className="px-4 py-3 text-center text-gray-700 dark:text-gray-300">{cat.total}</td>
                      <td className="px-4 py-3 text-center text-gray-700 dark:text-gray-300">{cat.sold}</td>
                      <td className="px-4 py-3 text-center text-gray-700 dark:text-gray-300">
                        <span className="font-semibold text-sage-600 dark:text-sage-300">
                          {cat.total > 0 ? ((cat.sold / cat.total) * 100).toFixed(1) : 0}%
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-gray-100">{formatCurrency(cat.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Top Performers */}
          {flipReport.topPerformers.length > 0 && (
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 mb-8 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
              <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-4">Top Performers</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-900 print:bg-gray-100">
                    <tr>
                      <th className="px-4 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">#</th>
                      <th className="px-4 py-2 text-left font-semibold text-gray-700 dark:text-gray-300">Item</th>
                      <th className="px-4 py-2 text-right font-semibold text-gray-700 dark:text-gray-300">Sale Price</th>
                      <th className="px-4 py-2 text-right font-semibold text-gray-700 dark:text-gray-300">Cost</th>
                      <th className="px-4 py-2 text-right font-semibold text-gray-700 dark:text-gray-300">Profit</th>
                      <th className="px-4 py-2 text-right font-semibold text-gray-700 dark:text-gray-300">ROI</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                    {flipReport.topPerformers.map((item, idx) => (
                      <tr key={item.id} className="hover:bg-gray-50 dark:hover:bg-gray-700">
                        <td className="px-4 py-3 text-2xl font-bold text-gray-400">#{idx + 1}</td>
                        <td className="px-4 py-3">
                          <p className="font-semibold text-gray-900 dark:text-gray-100">{item.title}</p>
                          <p className="text-xs text-gray-500 dark:text-gray-400">{decodeHtml(item.category) || 'Uncategorized'}</p>
                        </td>
                        <td className="px-4 py-3 text-right font-bold text-sage-600 dark:text-sage-300">
                          {formatCurrency(item.finalPrice)}
                        </td>
                        <td className="px-4 py-3 text-right text-gray-500 dark:text-gray-400">
                          {item.costBasis !== null ? formatCurrency(item.costBasis) : <span className="text-gray-300 dark:text-gray-600">N/A</span>}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold">
                          {item.profit !== null ? (
                            <span className={item.profit >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}>
                              {item.profit >= 0 ? '+' : ''}{formatCurrency(item.profit)}
                            </span>
                          ) : <span className="text-gray-300 dark:text-gray-600">N/A</span>}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold">
                          {item.roi !== null ? (
                            <span className={item.roi >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}>
                              {item.roi >= 0 ? '+' : ''}{item.roi.toFixed(1)}%
                            </span>
                          ) : <span className="text-gray-300 dark:text-gray-600">N/A</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Pricing Insights */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 mb-8 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
            <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-4">Pricing Insights</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div className="text-center">
                <p className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Average Asking Price</p>
                <p className="text-3xl font-bold text-gray-900 dark:text-gray-100">{formatCurrency(flipReport.pricingInsights.averageAskingPrice)}</p>
              </div>
              <div className="text-center">
                <p className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Average Sale Price</p>
                <p className="text-3xl font-bold text-gray-900 dark:text-gray-100">{formatCurrency(flipReport.pricingInsights.averageSalePrice)}</p>
              </div>
              <div className="text-center">
                <p className="text-gray-600 dark:text-gray-400 text-sm font-semibold mb-2">Price Reduction Rate</p>
                <p className="text-3xl font-bold text-gray-900 dark:text-gray-100">{flipReport.pricingInsights.priceDropRate.toFixed(1)}%</p>
              </div>
            </div>
          </div>

          {/* Recommendations */}
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 print:border print:border-gray-300 dark:border-gray-600 print:shadow-none">
            <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-4">Recommendations</h2>
            <ul className="space-y-3">
              {flipReport.recommendations.map((rec, idx) => {
                let iconBgColor = '#3E6E53'; // default positive (sage-600)
                let icon = '✓';

                if (rec.type === 'warning') {
                  iconBgColor = '#F59E0B'; // amber/warning
                  icon = '!';
                } else if (rec.type === 'neutral') {
                  iconBgColor = '#6B7280'; // gray
                  icon = '→';
                }

                return (
                  <li key={idx} className="flex gap-3">
                    <span
                      className="flex-shrink-0 w-6 h-6 rounded-full flex items-center justify-center text-white font-semibold text-sm"
                      style={{ backgroundColor: iconBgColor }}
                    >
                      {icon}
                    </span>
                    <p className="text-gray-700 dark:text-gray-300">{decodeHtml(rec.text)}</p>
                  </li>
                );
              })}
            </ul>
          </div>

          {/* Feature #300: Return to Inventory: show when there are unsold items. PRO only: the destination is
              Persistent Inventory (PRO), which the $9.99 single-sale upgrade does not include. */}
          {flipReport.unsoldItems.length > 0 && canAccess('PRO') && (
            <div className="mt-8 print:hidden">
              <ReturnToInventoryPanel
                saleId={flipReport.saleId}
                saleType={flipReport.saleType}
                unsoldItems={flipReport.unsoldItems.map((item) => ({
                  id: item.id,
                  title: item.title,
                  price: item.askingPrice,
                  category: decodeHtml(item.category),
                }))}
              />
            </div>
          )}

          {/* Print Styles */}
          <style jsx>{`
            @media print {
              body {
                background: white;
              }
              .print\\:hidden {
                display: none;
              }
              .print\\:border {
                border: 1px solid #e5e7eb;
              }
              .print\\:shadow-none {
                box-shadow: none;
              }
              .print\\:bg-white dark:bg-gray-800 {
                background-color: white;
              }
              .print\\:bg-gray-100 {
                background-color: #f3f4f6;
              }
              .print\\:hover\\:bg-transparent:hover {
                background-color: transparent !important;
              }
              .print\\:border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-warm-100 {
                border-color: #d1d5db;
              }
            }
          `}</style>
        </div>
      </div>
      </TierGate>
    </>
  );
}
