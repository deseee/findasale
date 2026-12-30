/**
 * Organizer Sales Management Page
 *
 * Displays a list of all organizer's sales with status and management links.
 * Authenticates with same guard as other organizer pages.
 */

import React, { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { useOrganizerTier } from '../../hooks/useOrganizerTier';
import { useToast } from '../../components/ToastContext';
import OrganizerSaleCard from '../../components/OrganizerSaleCard';
import Head from 'next/head';
import Link from 'next/link';
import Skeleton from '../../components/Skeleton';
import ConfirmDialog from '../../components/ConfirmDialog';
import { deleteSaleQuestion, peopleInLine } from '../../lib/deleteSaleQuestion';
import { useSalesSummary } from '../../hooks/useConsignorSettlement';

interface Sale {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  startDate?: string;
  endDate?: string;
  description?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  photoUrls?: string[];
  isPinned?: boolean;
  attendanceCount?: number | null;
  organizer?: {
    id: string;
    businessName: string;
  };
}

const OrganizerSalesPage = () => {
  const { user, isLoading: authLoading } = useAuth();
  const { canAccess } = useOrganizerTier();
  const { showToast } = useToast();
  const [isClient, setIsClient] = useState(false);
  const [pinningStates, setPinningStates] = useState<Record<string, boolean>>({});
  const [deleteTarget, setDeleteTarget] = useState<Sale | null>(null);
  const [inLine, setInLine] = useState<{ saleId: string; count: number } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    setIsClient(true);
  }, []);

  // Fetch organizer's sales — hooks must be called before conditional returns
  const { data: sales = [], isLoading: salesLoading, error: salesError, refetch: refetchSales } = useQuery({
    queryKey: ['organizer-sales', user?.id],
    queryFn: async () => {
      const response = await api.get('/sales/mine');
      return response.data.sales || [];
    },
    enabled: !!user?.id && isClient,
  });

  // Consignor payouts: how many sold consignor items are still unpaid, per sale. TEAMS only, so
  // SIMPLE and PRO organizers make no request. A failure just hides the link (no toast).
  const consignorSummaryQuery = useSalesSummary(canAccess('TEAMS') && !!user?.id && isClient);
  const consignorSummary: Record<string, { unsettledCount: number }> = consignorSummaryQuery.data || {};

  // Auth guard — after all hooks
  const needsLogin = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useRedirectWhen(needsLogin, '/login');
  if (needsLogin) return null;

  const isLoading = !isClient || authLoading || salesLoading;

  if (isLoading) {
    return (
      <>
        <Head>
          <title>Manage Sales | FindA.Sale</title>
        </Head>
        <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
          <div className="max-w-6xl mx-auto px-4">
            <Skeleton className="h-10 w-64 mb-4" />
            <Skeleton className="h-6 w-96 mb-8" />
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {[1, 2, 3, 4, 5, 6].map((i) => (
                <Skeleton key={i} className="h-48" />
              ))}
            </div>
          </div>
        </div>
      </>
    );
  }

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'ACTIVE':
      case 'LIVE':
        return 'bg-green-100 dark:bg-green-900 text-green-700 dark:text-green-200';
      case 'DRAFT':
        return 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200';
      case 'COMPLETED':
      case 'CLOSED':
        return 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200';
      default:
        return 'bg-warm-100 dark:bg-warm-900 text-warm-700 dark:text-warm-200';
    }
  };

  const handleTogglePin = async (saleId: string, currentlyPinned: boolean) => {
    setPinningStates(prev => ({ ...prev, [saleId]: true }));
    try {
      const endpoint = currentlyPinned
        ? `/organizers/me/sales/${saleId}/unpin`
        : `/organizers/me/sales/${saleId}/pin`;
      await api.patch(endpoint);

      showToast(currentlyPinned ? 'Sale unpinned' : 'Sale pinned to top', 'success');
      refetchSales();
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to update sale pin status', 'error');
    } finally {
      setPinningStates(prev => ({ ...prev, [saleId]: false }));
    }
  };

  const askToDelete = (sale: Sale) => {
    setDeleteTarget(sale);
    void peopleInLine(sale).then((count) => setInLine({ saleId: sale.id, count }));
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      const response = await api.delete(`/sales/${deleteTarget.id}`);
      if (response.data?.hadActivity) {
        showToast(
          "Sale deleted. It's hidden from your dashboard. Existing purchase and review records are kept.",
          'success'
        );
      } else {
        showToast('Sale deleted', 'success');
      }
      refetchSales();
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to delete sale', 'error');
    } finally {
      setIsDeleting(false);
      setDeleteTarget(null);
    }
  };

  return (
    <>
      <Head>
        <title>Manage Sales | FindA.Sale</title>
        <meta name="description" content="View and manage your sales" />
      </Head>

      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          {/* Header */}
          <div className="mb-8">
            <h1 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-2">
              Manage Sales
            </h1>
            <p className="text-warm-600 dark:text-warm-400">
              View all your sales and manage listings.
            </p>
          </div>

          {/* Create Sale Button */}
          <div className="mb-8">
            <Link
              href="/organizer/create-sale"
              className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-3 px-6 rounded-lg transition-colors"
            >
              + Create New Sale
            </Link>
          </div>

          {/* Error State */}
          {salesError && (
            <div className="mb-8 p-4 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-700 rounded-lg">
              <p className="text-red-700 dark:text-red-200 mb-3">
                Unable to load sales. Please try again.
              </p>
              <button
                onClick={() => refetchSales()}
                className="inline-block bg-red-600 hover:bg-red-700 text-white font-bold py-2 px-4 rounded-lg transition-colors text-sm"
              >
                Retry
              </button>
            </div>
          )}

          {/* Sales Grid */}
          {!salesError && sales.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {sales.map((sale: Sale) => (
                <div key={sale.id} className="flex flex-col">
                  {/* Pin Badge and Card Container */}
                  <div className="relative">
                    <OrganizerSaleCard sale={sale} />
                    {sale.isPinned && (
                      <div className="absolute top-2 right-2 bg-amber-100 dark:bg-amber-900 text-amber-800 dark:text-amber-200 px-2 py-1 rounded text-xs font-semibold">
                        Featured
                      </div>
                    )}
                  </div>
                  {/* Action buttons below card */}
                  <div className="flex gap-2 mt-3 flex-wrap">
                    <button
                      onClick={() => handleTogglePin(sale.id, sale.isPinned || false)}
                      disabled={pinningStates[sale.id]}
                      className={`flex-1 text-center font-semibold py-2 px-4 rounded-lg transition-colors text-sm ${
                        sale.isPinned
                          ? 'bg-amber-100 dark:bg-amber-900 hover:bg-amber-200 dark:hover:bg-amber-800 text-amber-900 dark:text-amber-100'
                          : 'bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300'
                      } disabled:opacity-50`}
                      title={sale.isPinned ? 'Unpin sale from top' : 'Pin sale to top'}
                    >
                      {pinningStates[sale.id] ? '...' : (sale.isPinned ? '📌 Pinned' : '📍 Pin')}
                    </button>
                    <Link
                      href={`/organizer/edit-sale/${sale.id}`}
                      className="flex-1 text-center bg-warm-200 dark:bg-gray-700 hover:bg-warm-300 dark:hover:bg-gray-600 text-warm-900 dark:text-warm-100 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                    >
                      Edit
                    </Link>
                    <Link
                      href={`/organizer/add-items/${sale.id}`}
                      className="flex-1 text-center bg-amber-100 dark:bg-amber-900 hover:bg-amber-200 dark:hover:bg-amber-800 text-amber-900 dark:text-amber-100 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                    >
                      Items
                    </Link>
                    {canAccess('PRO') && (
                      <Link
                        href={`/organizer/sales/${sale.id}/analytics`}
                        className="flex-1 text-center bg-warm-200 dark:bg-gray-700 hover:bg-warm-300 dark:hover:bg-gray-600 text-warm-900 dark:text-warm-100 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                        title="Sales, revenue and shopper activity for this sale"
                      >
                        Analytics
                      </Link>
                    )}
                    <Link
                      href={`/organizer/trails/${sale.id}`}
                      className="flex-1 text-center bg-warm-200 dark:bg-gray-700 hover:bg-warm-300 dark:hover:bg-gray-600 text-warm-900 dark:text-warm-100 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                      title="Build a Treasure Trail that includes this sale"
                    >
                      Trail
                    </Link>
                    {sale.status === 'ENDED' && (
                      <Link
                        href={`/organizer/settlement/${sale.id}`}
                        className="flex-1 text-center bg-green-100 dark:bg-green-900 hover:bg-green-200 dark:hover:bg-green-800 text-green-900 dark:text-green-100 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                      >
                        Settle
                      </Link>
                    )}
                    {canAccess('TEAMS') &&
                      consignorSummary[sale.id] &&
                      consignorSummary[sale.id].unsettledCount > 0 && (
                        <Link
                          href={`/organizer/consignor-settlement/${sale.id}`}
                          className="flex-1 text-center bg-amber-100 dark:bg-amber-900 hover:bg-amber-200 dark:hover:bg-amber-800 text-amber-900 dark:text-amber-100 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                          title="Work out what each consignor is owed for this sale and record what you paid them"
                        >
                          Consignor payouts ({consignorSummary[sale.id].unsettledCount})
                        </Link>
                      )}
                    <button
                      type="button"
                      onClick={() => askToDelete(sale)}
                      className="flex-1 text-center bg-red-50 dark:bg-red-900/40 hover:bg-red-100 dark:hover:bg-red-800 text-red-700 dark:text-red-200 font-semibold py-2 px-4 rounded-lg transition-colors text-sm"
                      title="Delete this sale"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : !salesError ? (
            <div className="text-center py-12">
              <p className="text-warm-600 dark:text-warm-400 mb-6">
                No sales yet. Create your first sale to get started.
              </p>
              <Link
                href="/organizer/create-sale"
                className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-3 px-6 rounded-lg transition-colors"
              >
                Create Your First Sale
              </Link>
            </div>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        isOpen={!!deleteTarget}
        title="Delete Sale"
        message={deleteSaleQuestion(deleteTarget?.title ?? '', deleteTarget && inLine?.saleId === deleteTarget.id ? inLine.count : 0)}
        variant="danger"
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  );
};

export default OrganizerSalesPage;
