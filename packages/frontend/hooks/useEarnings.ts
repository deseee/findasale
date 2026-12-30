import { useMemo } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import api from '../lib/api';

/** Every list of sold purchases starts with this: the dashboard's too, so one refresh covers them all. */
export const EARNINGS_KEY = ['earnings-breakdown'];

export interface SoldPurchase {
  purchaseId: string;
  itemTitle: string;
  saleTitle: string;
  purchaseDate: string;
  salePrice: number;
  // Card-not-present surcharge (2026-09-30): only on a manually keyed card sale. Charged on top of salePrice, not revenue;
  // returned in proportion to the amount refunded.
  cnpSurchargeAmount?: number;
  cnpSurchargeRefundedAmount?: number;
}

interface Page<Item> {
  items: Item[];
  /** Where the older ones start, or null when there are none. */
  nextBefore?: string | null;
  cashFeeBalance?: number;
  cashFeeBalanceUpdatedAt?: string;
}

/** The organizer's sold purchases, the latest first, 100 at a time. Payouts and Orders show the same list and refund from it. */
export function useEarnings<Item extends SoldPurchase>(enabled: boolean) {
  const query = useInfiniteQuery({
    queryKey: [...EARNINGS_KEY, 'pages'],
    queryFn: async ({ pageParam }) =>
      (await api.get('/stripe/earnings', pageParam ? { params: { before: pageParam } } : undefined)).data as Page<Item>,
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    enabled,
    staleTime: 2 * 60_000,
  });
  const pages = query.data?.pages;
  // An older purchase with an approved return is on the first page already, and comes again with its own page
  const items = useMemo(() => {
    const byId = new Map<string, Item>();
    for (const item of (pages ?? []).flatMap((page) => page.items ?? [])) byId.set(item.purchaseId, item);
    return Array.from(byId.values()).sort((a, b) => Date.parse(b.purchaseDate) - Date.parse(a.purchaseDate));
  }, [pages]);
  return {
    items,
    first: pages?.[0],
    isLoading: query.isLoading,
    /** The list itself did not load. When only older ones did not, the button for them says so. */
    isError: query.isError && !pages,
    hasOlder: query.hasNextPage,
    showOlder: () => { if (!query.isFetchingNextPage) void query.fetchNextPage(); },
    isLoadingOlder: query.isFetchingNextPage,
    olderFailed: query.isFetchNextPageError,
  };
}
