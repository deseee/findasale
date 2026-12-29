/**
 * Command Center Dashboard
 *
 * Multi-sale overview for TEAMS organizers.
 * Route: /organizer/command-center
 * Tier gating: TEAMS minimum (PRO/SIMPLE redirected to /organizer/pricing)
 */

import React, { useState, useMemo } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { useOrganizerTier } from '../../hooks/useOrganizerTier';
import { useCommandCenter } from '../../hooks/useCommandCenter';
import { useOrganizerActivityFeed } from '../../hooks/useOrganizerActivityFeed';
import { useToast } from '../../components/ToastContext';
import CommandCenterCard from '../../components/CommandCenterCard';
import SaleStatusWidget from '../../components/SaleStatusWidget';
import LiveFeedWidget from '../../components/LiveFeedWidget';
import OrganizerActivityFeedCard from '../../components/OrganizerActivityFeedCard';
import SaleHealthMiniCard from '../../components/SaleHealthMiniCard';
import WeatherAlertCard from '../../components/WeatherAlertCard';
import Skeleton from '../../components/Skeleton';
import TierGate from '../../components/TierGate';

type StatusFilter = 'active' | 'upcoming' | 'recent' | 'all';

const CommandCenterPage = () => {
  const { user, isLoading: authLoading } = useAuth();
  const { canAccess } = useOrganizerTier();
  const { showToast } = useToast();
  const [selectedStatus, setSelectedStatus] = useState<StatusFilter>('active');

  const { data, isLoading, error, refetch } = useCommandCenter(selectedStatus);

  // Get sale IDs for activity feed query
  const saleIds = useMemo(() => (data?.sales || []).map((s) => s.id), [data?.sales]);
  const { data: activityData, isLoading: activityLoading } = useOrganizerActivityFeed(saleIds.length > 0 ? saleIds : undefined);

  // Show loading spinner during auth check
  const needsLogin = !user || !user.roles?.includes('ORGANIZER');
  useRedirectWhen(!authLoading && needsLogin, '/login');

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-warm-50 dark:bg-gray-900">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-amber-600 mx-auto mb-4"></div>
          <p className="text-warm-600 dark:text-gray-400">Loading...</p>
        </div>
      </div>
    );
  }

  // Redirect if not authenticated or not organizer
  if (needsLogin) return null;

  // Handle API errors
  if (error) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          <Link href="/organizer/dashboard" className="text-amber-600 hover:underline text-sm mb-4 inline-block">
            ← Dashboard
          </Link>
          <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-6">
            <p className="text-red-700 dark:text-red-200 font-semibold mb-4">Failed to load Command Center</p>
            <button
              onClick={() => refetch()}
              className="bg-red-600 hover:bg-red-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors"
            >
              Try Again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          <div className="mb-8">
            <Skeleton className="h-8 w-64 mb-2" />
            <Skeleton className="h-4 w-80" />
          </div>
          {/* Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
            {[1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-32" />)}
          </div>
          {/* Activity Feed & Weather */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 mb-8">
            <div className="lg:col-span-2">
              <Skeleton className="h-64" />
            </div>
            <div>
              <Skeleton className="h-64" />
            </div>
          </div>
          {/* Quick Actions */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
            {[1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-20" />)}
          </div>
          {/* Sale Health Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
            {[1, 2, 3].map((i) => <Skeleton key={i} className="h-40" />)}
          </div>
          {/* Sale Cards */}
          <div className="space-y-8">
            {[1, 2].map((i) => <Skeleton key={i} className="h-64" />)}
          </div>
        </div>
      </div>
    );
  }

  const summary = data?.summary;
  const sales = data?.sales || [];

  return (
    <>
      <Head>
        <title>Command Center - FindA.Sale</title>
      </Head>

      <TierGate requiredTier="TEAMS" featureName="Command Center" description="Multi-sale overview dashboard with real-time status, quick actions, and performance metrics across all your sales.">
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 overflow-x-hidden">
        <div className="bg-white dark:bg-gray-800 border-b border-warm-200 dark:border-gray-700 px-4 py-4 mb-8">
          <div className="max-w-6xl mx-auto flex items-center gap-3">
            <Link href="/organizer/dashboard" className="text-warm-400 hover:text-warm-600 dark:text-gray-400 dark:hover:text-gray-300 text-sm">
              ← Dashboard
            </Link>
            <span className="text-warm-300 dark:text-gray-600">/</span>
            <h1 className="text-lg font-semibold text-warm-900 dark:text-gray-100">Command Center</h1>
          </div>
        </div>

        <div className="max-w-6xl mx-auto px-4 py-8">
          <div className="mb-8">
            <h2 className="text-3xl font-bold text-warm-900 dark:text-gray-100 mb-2">Multi-Sale Command Center</h2>
            <p className="text-warm-600 dark:text-gray-400">View all your active sales and manage across multiple listings at once.</p>
          </div>

          {summary && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6">
                <p className="text-warm-600 dark:text-gray-400 text-xs font-semibold uppercase tracking-wide mb-2">Active Sales</p>
                <p className="text-3xl font-bold text-warm-900 dark:text-gray-100">{summary.totalActiveSales}</p>
                <p className="text-xs text-warm-500 dark:text-gray-400 mt-2">Currently live</p>
              </div>
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6">
                <p className="text-warm-600 dark:text-gray-400 text-xs font-semibold uppercase tracking-wide mb-2">Total Items</p>
                <p className="text-3xl font-bold text-warm-900 dark:text-gray-100">{summary.totalItems}</p>
                <p className="text-xs text-warm-500 dark:text-gray-400 mt-2">Across all sales</p>
              </div>
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6">
                <p className="text-warm-600 dark:text-gray-400 text-xs font-semibold uppercase tracking-wide mb-2">Total Revenue</p>
                <p className="text-3xl font-bold text-green-700 dark:text-green-400">${summary.totalRevenue.toFixed(2)}</p>
                <p className="text-xs text-warm-500 dark:text-gray-400 mt-2">From all sales</p>
              </div>
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6">
                <p className="text-warm-600 dark:text-gray-400 text-xs font-semibold uppercase tracking-wide mb-2">Pending Actions</p>
                <p className={`text-3xl font-bold ${summary.totalPendingActions > 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}>
                  {summary.totalPendingActions}
                </p>
                <p className="text-xs text-warm-500 dark:text-gray-400 mt-2">Across all sales</p>
              </div>
            </div>
          )}

          {/* Technical Alerts & Team Coverage Row */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
            {/* Technical Alerts */}
            <div>
              {data?.technicalAlerts && data.technicalAlerts.length > 0 ? (
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6">
                  <h3 className="text-lg font-semibold text-warm-900 dark:text-gray-100 mb-4">Technical Alerts</h3>
                  <div className="space-y-3">
                    {data.technicalAlerts.map((alert) => (
                      <Link
                        key={`${alert.saleId}-${alert.alertType}`}
                        href={`/organizer/sales/${alert.saleId}/manage`}
                        className="block p-3 rounded-lg border-l-4 transition-colors hover:bg-warm-50 dark:hover:bg-gray-700"
                        style={{
                          borderLeftColor:
                            alert.alertType === 'SALE_STARTING_SOON'
                              ? '#f59e0b'
                              : alert.alertType === 'EXPIRING_HOLDS'
                              ? '#f59e0b'
                              : '#ef4444',
                          backgroundColor:
                            alert.alertType === 'SALE_STARTING_SOON'
                              ? '#fffbeb'
                              : alert.alertType === 'EXPIRING_HOLDS'
                              ? '#fffbeb'
                              : '#fef2f2',
                        }}
                      >
                        <p className={`font-semibold text-sm ${
                          alert.alertType === 'SALE_STARTING_SOON'
                            ? 'text-amber-900 dark:text-amber-200'
                            : alert.alertType === 'EXPIRING_HOLDS'
                            ? 'text-amber-900 dark:text-amber-200'
                            : 'text-red-900 dark:text-red-200'
                        }`}>
                          {alert.saleTitle}
                        </p>
                        <p className={`text-xs mt-1 ${
                          alert.alertType === 'SALE_STARTING_SOON'
                            ? 'text-amber-700 dark:text-amber-300'
                            : alert.alertType === 'EXPIRING_HOLDS'
                            ? 'text-amber-700 dark:text-amber-300'
                            : 'text-red-700 dark:text-red-300'
                        }`}>
                          {alert.detail}
                        </p>
                      </Link>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6 flex flex-col items-center justify-center min-h-[140px]">
                  <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-green-100 dark:bg-green-900/30 mb-3">
                    <svg className="w-6 h-6 text-green-600 dark:text-green-400" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                    </svg>
                  </div>
                  <p className="text-warm-900 dark:text-gray-100 font-semibold">All systems go</p>
                  <p className="text-warm-600 dark:text-gray-400 text-sm mt-1">No technical issues detected</p>
                </div>
              )}
            </div>

            {/* Team Coverage */}
            <div>
              {data?.teamMembers && data.teamMembers.length > 0 ? (
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6">
                  <h3 className="text-lg font-semibold text-warm-900 dark:text-gray-100 mb-4">Team Coverage</h3>
                  <div className="space-y-3">
                    {data.teamMembers.map((member) => (
                      <div key={member.id} className="flex items-center gap-3 p-2 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700">
                        <div className="w-10 h-10 rounded-full bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center text-white text-sm font-semibold">
                          {member.businessName.charAt(0).toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-warm-900 dark:text-gray-100 truncate">{member.businessName}</p>
                          <p className="text-xs text-warm-500 dark:text-gray-400">{member.role}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-6 text-center">
                  <p className="text-warm-600 dark:text-gray-400 text-sm mb-3">No workspace set up yet</p>
                  <Link
                    href="/organizer/workspace"
                    className="inline-block bg-amber-600 hover:bg-amber-700 text-white text-sm font-medium py-2 px-4 rounded-lg transition-colors"
                  >
                    Set Up Workspace
                  </Link>
                </div>
              )}
            </div>
          </div>

          {/* Live Activity Feed & Weather Row */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 mb-8">
            {/* Activity Feed (spans 2 cols on lg) */}
            <div className="lg:col-span-2">
              <OrganizerActivityFeedCard
                activities={activityData?.activities || []}
                isLoading={activityLoading}
              />
            </div>

            {/* Weather Alert Card (spans 1 col on lg) */}
            <div>
              <WeatherAlertCard city="Grand Rapids" />
            </div>
          </div>

          {/* Sale Health Overview - Show mini cards for active sales */}
          {selectedStatus === 'active' && sales.length > 0 && (
            <>
              <h3 className="text-lg font-semibold text-warm-900 dark:text-gray-100 mb-4">Active Sale Health</h3>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
                {sales.map((sale) => (
                  <SaleHealthMiniCard key={sale.id} sale={sale} />
                ))}
              </div>
            </>
          )}

          <div className="flex gap-2 mb-8 border-b border-warm-200 dark:border-gray-700">
            {(['active', 'upcoming', 'recent', 'all'] as const).map((status) => (
              <button
                key={status}
                onClick={() => setSelectedStatus(status)}
                className={`pb-3 px-1 font-medium capitalize border-b-2 transition-colors ${
                  selectedStatus === status
                    ? 'border-amber-600 text-amber-600 dark:text-amber-400'
                    : 'border-transparent text-warm-600 hover:text-warm-900 dark:text-gray-400 dark:hover:text-gray-200'
                }`}
              >
                {status === 'all' ? 'All' : status.charAt(0).toUpperCase() + status.slice(1)}
              </button>
            ))}
          </div>

          {sales.length > 0 ? (
            <div className="space-y-8">
              {sales.map((sale) => (
                <div key={sale.id}>
                  <div className="mb-4">
                    <CommandCenterCard sale={sale} />
                  </div>
                  {sale.status === 'PUBLISHED' &&
                    new Date(sale.startDate) <= new Date() &&
                    new Date(sale.endDate) >= new Date() && (
                      <>
                        <div className="mb-4">
                          <SaleStatusWidget saleId={sale.id} />
                        </div>
                        <div className="mb-4">
                          <LiveFeedWidget saleId={sale.id} />
                        </div>
                      </>
                    )}
                </div>
              ))}
            </div>
          ) : (
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md dark:shadow-gray-900/50 p-12 text-center">
              <p className="text-warm-600 dark:text-gray-400 mb-6">
                {selectedStatus === 'active' && 'No active sales right now. Create one to get started.'}
                {selectedStatus === 'upcoming' && 'No upcoming sales. Schedule a sale to see it here.'}
                {selectedStatus === 'recent' && 'No recent sales. Your completed sales will appear here.'}
                {selectedStatus === 'all' && 'No sales yet. Create your first sale to begin.'}
              </p>
              <Link
                href="/organizer/dashboard"
                className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
              >
                Go to Dashboard
              </Link>
            </div>
          )}
        </div>
      </div>
      </TierGate>
    </>
  );
};

export default CommandCenterPage;
