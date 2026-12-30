/**
 * Sale Detail Page
 *
 * Displays a single sale with its items list and bulk actions.
 * Allows organizers to view, manage, and push items to eBay.
 */

import React, { useState, useCallback, useEffect } from 'react';
import { useRouter } from 'next/router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../../../lib/api';
import { describeBlockedPushes } from '../../../../lib/marketplaceImpact';
import BlockedPushSummary from '../../../../components/BlockedPushSummary';
import { useAuth } from '../../../../components/AuthContext';
import { useRedirectWhen } from '../../../../hooks/useRedirect';
import { useToast } from '../../../../components/ToastContext';
import { useEbayConnection } from '../../../../lib/useEbayConnection';
import { useOrganizerTier } from '../../../../hooks/useOrganizerTier';
import { PostSaleEbayPanel, EbayWeightReviewQueue } from '../../../../components/PostSaleEbayPanel';
import Head from 'next/head';
import Link from 'next/link';
import Skeleton from '../../../../components/Skeleton';
import SaleItemsNudgeBanner from '../../../../components/SaleItemsNudgeBanner'; // guided first-sale flow (2026-10-12)
import { getItemImageUrl } from '../../../../lib/imageUtils';

interface Item {
  id: string;
  title: string;
  price?: number;
  status: string;
  draftStatus?: string;
  photoUrls: string[];
  ebayListingId?: string | null;
  ebayOfferId?: string | null; // S725: drives "Pending Publish" badge + Publish-now button
  ebayNeedsReview?: boolean;
  discogsMatchStatus?: string | null; // ADR-132: 'needs_selection' shows the "Needs your pick" badge
  saleId: string;
}

interface Sale {
  id: string;
  title: string;
  status: string;
  startDate?: string;
  endDate?: string;
  city?: string;
  state?: string;
}

const SaleDetailPage = () => {
  const router = useRouter();
  const { id } = router.query;
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { isConnected: ebayConnected } = useEbayConnection();
  const { tier } = useOrganizerTier();

  // State tracking eBay push status per item
  const [ebayPushStatus, setEbayPushStatus] = useState<Record<string, 'idle' | 'pushing' | 'listed' | 'error' | 'category_review_needed'>>({});
  // State for post-sale toast
  const [showedPostSaleToast, setShowedPostSaleToast] = useState(false);
  const [postSaleToastDismissed, setPostSaleToastDismissed] = useState(false);
  // Persistent amber summary of items an eBay push held back because they need more information (not a failure).
  const [blockedSummary, setBlockedSummary] = useState<ReturnType<typeof describeBlockedPushes>>(null);

  // Fetch sale details
  const { data: sale, isLoading: saleLoading } = useQuery({
    queryKey: ['sale', id],
    queryFn: async () => {
      const response = await api.get(`/sales/${id}`);
      return response.data as Sale;
    },
    enabled: !!id,
  });

  // Fetch items for this sale
  const { data: items = [], isLoading: itemsLoading, refetch: refetchItems } = useQuery({
    queryKey: ['items', id, 'by-sale'],
    queryFn: async () => {
      // Use organizer-authenticated drafts endpoint: bypasses Hunt Pass rarity
      // filter that hides RARE items the organizer owns within 6h.
      const response = await api.get(`/items/drafts?saleId=${id}&limit=1000`);
      return (response.data.items || response.data) as Item[];
    },
    enabled: !!id,
  });

  // eBay push mutation: S725 sends LIVE only (DRAFT mode killed).
  const ebayPushMutation = useMutation({
    mutationFn: async ({ itemIds }: { itemIds: string[] }) => {
      return api.post(`/ebay/organizer/sales/${id}/ebay-push`, { itemIds });
    },
    onMutate: () => setBlockedSummary(null),
    onSuccess: (response) => {
      const results = response.data.results || [];
      results.forEach((result: any) => {
        if (result.status === 'success') {
          setEbayPushStatus((prev) => ({ ...prev, [result.itemId]: 'listed' }));
          showToast(`Item listed on eBay`, 'success');
        } else if (result.status === 'category_review_needed') {
          setEbayPushStatus((prev) => ({ ...prev, [result.itemId]: 'category_review_needed' }));
          showToast('eBay category needs review. Open item editor to set manually', 'error');
        } else {
          // Needs-more-information blocks (package weight and similar) are not errors: no error state on the card, and the
          // persistent amber summary below covers them.
          if (result.informational) return;
          setEbayPushStatus((prev) => ({ ...prev, [result.itemId]: 'error' }));
          const errorMsg = result.error?.includes('NOT_CONNECTED')
            ? 'eBay not connected'
            : result.error?.includes('POLICIES')
            ? 'eBay policies not configured'
            : result.message || result.error || 'Failed to push item';
          // Needs-more-information blocks (package weight and similar) are a note, not an error.
          showToast(errorMsg, 'error');
        }
      });
      setBlockedSummary(describeBlockedPushes(results, (itemId) => items.find((i) => i.id === itemId)?.title));
      refetchItems();
    },
    onError: (error: any, variables: { itemIds: string[] }) => {
      const msg = error.response?.data?.message || 'Failed to push item to eBay';
      showToast(msg, 'error');
      variables.itemIds.forEach((id) => {
        setEbayPushStatus((prev) => ({ ...prev, [id]: 'error' }));
      });
    },
  });

  // S725: "Publish to eBay now": publishes an existing unpublished Inventory API
  // offer (ebayOfferId set, ebayListingId null) so it goes LIVE without a fresh push.
  const ebayPublishMutation = useMutation({
    mutationFn: async ({ itemId }: { itemId: string }) => {
      return api.post(`/ebay/items/${itemId}/publish`);
    },
    onSuccess: (response, variables) => {
      const data = response.data || {};
      if (data.ebayListingId) {
        setEbayPushStatus((prev) => ({ ...prev, [variables.itemId]: 'listed' }));
        showToast('Published to eBay', 'success');
        refetchItems();
      } else {
        setEbayPushStatus((prev) => ({ ...prev, [variables.itemId]: 'error' }));
        showToast('Publish failed', 'error');
      }
    },
    onError: (error: any, variables: { itemId: string }) => {
      const msg = error.response?.data?.message || 'Failed to publish item to eBay';
      showToast(msg, 'error');
      setEbayPushStatus((prev) => ({ ...prev, [variables.itemId]: 'error' }));
    },
  });

  const handlePushToEbay = useCallback(
    (itemId: string) => {
      if (!ebayConnected) {
        showToast('Connect eBay in Settings first', 'error');
        return;
      }
      if (tier === 'SIMPLE') {
        showToast('eBay selling requires PRO or TEAMS tier', 'error');
        return;
      }
      setEbayPushStatus((prev) => ({ ...prev, [itemId]: 'pushing' }));
      ebayPushMutation.mutate({ itemIds: [itemId] });
    },
    [ebayConnected, tier, ebayPushMutation, showToast]
  );

  const handlePublishNow = useCallback(
    (itemId: string) => {
      setEbayPushStatus((prev) => ({ ...prev, [itemId]: 'pushing' }));
      ebayPublishMutation.mutate({ itemId });
    },
    [ebayPublishMutation]
  );

  // Show post-sale toast when sale is ENDED and has unsold items
  useEffect(() => {
    if (sale && sale.status === 'ENDED' && items && items.length > 0 && !showedPostSaleToast && !postSaleToastDismissed) {
      const toastKey = `post_sale_toast_${id}`;
      const alreadyDismissed = typeof window !== 'undefined' && sessionStorage.getItem(toastKey) === 'true';

      if (!alreadyDismissed) {
        // Use same logic as PostSaleEbayPanel backend (status === 'AVAILABLE') for consistency
        const unsoldWithoutEbay = items.filter(
          (item) => item.status === 'AVAILABLE' && !item.ebayListingId
        ).length;

        if (unsoldWithoutEbay > 0) {
          const handleOpenPanel = () => {
            const panelElement = document.getElementById('post-sale-panel');
            if (panelElement) {
              panelElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          };

          // Custom toast with action button
          showToast(`${unsoldWithoutEbay} item${unsoldWithoutEbay !== 1 ? 's' : ''} didn't sell. Ready to list on eBay?`, 'info');

          setShowedPostSaleToast(true);
          if (typeof window !== 'undefined') {
            sessionStorage.setItem(toastKey, 'true');
          }
        }
      }
    }
  }, [sale, items, id, showedPostSaleToast, postSaleToastDismissed]);

  const needsLogin = !authLoading && (!user || !user.roles?.includes('ORGANIZER'));
  useRedirectWhen(needsLogin, '/login');
  if (needsLogin) return null;

  const isLoading = authLoading || saleLoading || itemsLoading;

  if (isLoading) {
    return (
      <>
        <Head>
          <title>Sale | FindA.Sale</title>
        </Head>
        <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
          <div className="max-w-6xl mx-auto px-4">
            <Skeleton className="h-10 w-64 mb-4" />
            <Skeleton className="h-6 w-96 mb-8" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {[1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-64" />
              ))}
            </div>
          </div>
        </div>
      </>
    );
  }

  if (!sale) {
    return (
      <>
        <Head>
          <title>Sale Not Found | FindA.Sale</title>
        </Head>
        <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
          <div className="max-w-6xl mx-auto px-4">
            <div className="text-center py-12">
              <p className="text-warm-600 dark:text-warm-400 mb-6">Sale not found</p>
              <Link
                href="/organizer/sales"
                className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg"
              >
                Back to Sales
              </Link>
            </div>
          </div>
        </div>
      </>
    );
  }

  const availableItems = items.filter(
    (item) => item.status === 'AVAILABLE' || item.status === 'DRAFT' || !item.status
  );

  return (
    <>
      <Head>
        <title>{`${sale.title ?? ''} | FindA.Sale`}</title>
      </Head>

      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          {/* Header */}
          <div className="mb-6">
            <Link
              href="/organizer/sales"
              className="text-amber-700 hover:text-amber-800 dark:text-amber-400 font-medium mb-4 inline-block"
            >
              ← Back to Sales
            </Link>
            <h1 className="text-3xl font-bold text-warm-900 dark:text-warm-100">{sale.title}</h1>
            <p className="text-warm-600 dark:text-warm-400 mt-2">
              {sale.city && sale.state ? `${sale.city}, ${sale.state}` : 'Location TBA'} · {sale.status === 'ENDED' ? `${items.length} items` : `${availableItems.length} items`}{sale.status === 'ENDED' && availableItems.length === 0 && items.length > 0 ? ' · All items sold!' : ''}
            </p>
          </div>

          {typeof id === 'string' && <SaleItemsNudgeBanner saleId={id} className="mb-6" />}

          {blockedSummary && typeof id === 'string' && (
            <BlockedPushSummary
              text={blockedSummary.text}
              titles={blockedSummary.titles}
              count={blockedSummary.count}
              reviewHref={`/organizer/add-items/${id}`}
              onDismiss={() => setBlockedSummary(null)}
            />
          )}

          {/* Items Grid */}
          {availableItems.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {availableItems.map((item) => (
                <div
                  key={item.id}
                  className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-warm-200 dark:border-gray-700 overflow-hidden hover:shadow-md transition-shadow"
                >
                  {/* Photo */}
                  {item.photoUrls?.[0] && (
                    <div className="aspect-square bg-gray-100 dark:bg-gray-700 overflow-hidden">
                      <img
                        src={getItemImageUrl(item.photoUrls[0]) ?? item.photoUrls[0]}
                        alt={item.title}
                        className="w-full h-full object-cover"
                      />
                    </div>
                  )}

                  {/* Content */}
                  <div className="p-4">
                    <h3 className="font-semibold text-warm-900 dark:text-warm-100 mb-2 line-clamp-2">
                      {item.title}
                    </h3>

                    {item.price && (
                      <p className="text-lg font-bold text-amber-700 dark:text-amber-400 mb-3">
                        ${Number(item.price).toFixed(2)}
                      </p>
                    )}

                    {/* eBay Status Badge: S725 three states: Live / Pending Publish / none */}
                    {item.ebayListingId && (
                      <a
                        href={`https://www.ebay.com/itm/${item.ebayListingId}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mb-3 inline-block bg-green-100 dark:bg-green-900 text-green-700 dark:text-green-200 text-xs font-semibold px-2 py-1 rounded hover:bg-green-200 dark:hover:bg-green-800 transition-colors"
                      >
                        Live on eBay
                      </a>
                    )}
                    {!item.ebayListingId && item.ebayOfferId && (
                      <div className="mb-3 inline-flex items-center gap-2">
                        <span className="inline-block bg-amber-100 dark:bg-amber-900 text-amber-700 dark:text-amber-200 text-xs font-semibold px-2 py-1 rounded">
                          Pending Publish
                        </span>
                        <button
                          onClick={() => handlePublishNow(item.id)}
                          disabled={ebayPushStatus[item.id] === 'pushing'}
                          title="Publish this draft offer live on eBay now"
                          className={`text-xs font-semibold py-1 px-2 rounded transition-colors text-white ${
                            ebayPushStatus[item.id] === 'pushing'
                              ? 'bg-gray-400 cursor-not-allowed'
                              : 'bg-blue-600 hover:bg-blue-700'
                          }`}
                        >
                          {ebayPushStatus[item.id] === 'pushing' ? 'Publishing...' : 'Publish now'}
                        </button>
                      </div>
                    )}
                    {!item.ebayListingId && !item.ebayOfferId && (item.ebayNeedsReview || ebayPushStatus[item.id] === 'category_review_needed') && (
                      <div className="mb-3 inline-block bg-amber-100 dark:bg-amber-900 text-amber-700 dark:text-amber-200 text-xs font-semibold px-2 py-1 rounded">
                        eBay Category Needed
                      </div>
                    )}

                    {item.discogsMatchStatus === 'needs_selection' && (
                      <Link
                        href={`/organizer/edit-item/${item.id}`}
                        title="Pick the matching Discogs release in the item editor"
                        className="mb-3 ml-1 inline-block bg-amber-100 dark:bg-amber-900 text-amber-700 dark:text-amber-200 text-xs font-semibold px-2 py-1 rounded hover:bg-amber-200 dark:hover:bg-amber-800 transition-colors"
                      >
                        Discogs: needs your pick
                      </Link>
                    )}

                    {/* Action Buttons */}
                    <div className="flex gap-2 mt-4">
                      <Link
                        href={`/organizer/edit-item/${item.id}`}
                        className="flex-1 text-center text-sm bg-warm-200 dark:bg-gray-700 hover:bg-warm-300 dark:hover:bg-gray-600 text-warm-900 dark:text-warm-100 font-semibold py-2 px-2 rounded transition-colors"
                      >
                        Edit
                      </Link>

                      {/* Push to eBay: S725 single LIVE button (DRAFT mode killed).
                          Hidden when an unpublished offer already exists; in that case
                          the "Publish now" inline button (in the Pending Publish badge above)
                          handles the publish step. */}
                      {!item.ebayListingId &&
                        !item.ebayOfferId &&
                        tier !== 'SIMPLE' &&
                        ebayConnected &&
                        (ebayPushStatus[item.id] === 'category_review_needed' || item.ebayNeedsReview ? (
                          <button
                            onClick={() => handlePushToEbay(item.id)}
                            disabled={ebayPushStatus[item.id] === 'pushing'}
                            title="Set eBay category in item editor first"
                            className="flex-1 text-sm font-semibold py-2 px-2 rounded transition-colors text-white bg-amber-600 hover:bg-amber-700"
                          >
                            Set Category
                          </button>
                        ) : (
                          <button
                            onClick={() => handlePushToEbay(item.id)}
                            disabled={ebayPushStatus[item.id] === 'pushing'}
                            title="Publish live to eBay immediately"
                            className={`flex-1 text-sm font-semibold py-2 px-2 rounded transition-colors text-white ${
                              ebayPushStatus[item.id] === 'pushing'
                                ? 'bg-gray-400 cursor-not-allowed'
                                : 'bg-blue-600 hover:bg-blue-700'
                            }`}
                          >
                            {ebayPushStatus[item.id] === 'pushing' ? 'Pushing...' : 'Push to eBay'}
                          </button>
                        ))}

                      {/* View on eBay Link */}
                      {item.ebayListingId && (
                        <a
                          href={`https://www.ebay.com/itm/${item.ebayListingId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex-1 text-center text-sm bg-green-700 hover:bg-green-800 text-white font-semibold py-2 px-2 rounded transition-colors"
                        >
                          View on eBay
                        </a>
                      )}

                      {/* Disabled state for SIMPLE tier */}
                      {!item.ebayListingId && !item.ebayOfferId && tier === 'SIMPLE' && (
                        <button
                          disabled
                          title="Upgrade to PRO to use eBay"
                          className="flex-1 text-sm bg-gray-300 dark:bg-gray-600 text-gray-600 dark:text-gray-400 font-semibold py-2 px-2 rounded cursor-not-allowed"
                        >
                          Push to eBay
                        </button>
                      )}

                      {/* Disabled state for no eBay connection */}
                      {!item.ebayListingId && !item.ebayOfferId && !ebayConnected && (
                        <button
                          disabled
                          title="Connect eBay in Settings"
                          className="flex-1 text-sm bg-gray-300 dark:bg-gray-600 text-gray-600 dark:text-gray-400 font-semibold py-2 px-2 rounded cursor-not-allowed"
                        >
                          Push to eBay
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-12 px-4">
              <p className="text-warm-600 dark:text-warm-400">No items in this sale yet</p>
              {items.length === 0 && typeof id === 'string' && (
                <>
                  <p className="mt-1 text-sm text-warm-600 dark:text-warm-400">
                    Add items so shoppers have something to browse.
                  </p>
                  <Link
                    href={`/organizer/add-items/${id}`}
                    className="mt-4 inline-flex items-center justify-center min-h-[44px] px-5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-900"
                  >
                    Add items
                  </Link>
                </>
              )}
            </div>
          )}

          {/* Weight-confirmation review queue (2026-08-08 fix): organizer-wide data
              (any live eBay listing missing a confirmed weight, regardless of which
              sale it belongs to), so it must NOT be gated behind this one sale's
              ENDED status the way the post-sale unsold-items panel below correctly
              is. Previously bundled inside the ENDED-only block, which meant an
              organizer with zero ended sales had no reachable page to confirm
              outstanding weights at all. Gated on ebayConnected only (mirrors the
              other eBay-only UI on this page) -- renders its own graceful
              loading/error/"nothing to review" states, safe to show on any sale. */}
          {sale && ebayConnected && <EbayWeightReviewQueue saleId={id as string} />}

          {/* Post-Sale eBay Push Panel (unsold-items handling: genuinely post-sale) */}
          {sale && sale.status === 'ENDED' && (
            <div id="post-sale-panel">
              <PostSaleEbayPanel saleId={id as string} />
            </div>
          )}
        </div>
      </div>
    </>
  );
};

export default SaleDetailPage;
