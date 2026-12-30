/**
 * Phase 29: Full-text search page: /search?q=
 * CD2 Phase 3: Adds visual search support via photo upload
 * Searches across published sales and available items with tabbed results.
 * Advanced filters: price range, condition, category, sale status, sort
 */
import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import Link from 'next/link';
import { useInfiniteQuery } from '@tanstack/react-query';
import api from '../lib/api';
import SaleCard from '../components/SaleCard';
import VisualSearchButton from '../components/VisualSearchButton';
import SearchFilterPanel, { SearchFilters } from '../components/SearchFilterPanel';
import SearchSuggestions from '../components/SearchSuggestions';
import EmptyState from '../components/EmptyState';
import { SkeletonGrid } from '../components/SkeletonCards';
// Sprint 4b: FTS item search
import ItemSearch from '../components/ItemSearch';
import FilterSidebar from '../components/FilterSidebar';
import HeldRow from '../components/HeldRow';
import {
  firstValue,
  panelFiltersFromQuery,
  saleStatusLabel,
  saleTypeLabel,
  savedFiltersFor,
  setTabParam,
  tabFromQuery,
  type SearchTab,
} from '../lib/searchFilters';
import ItemSearchResults from '../components/ItemSearchResults';
import ItemCard from '../components/ItemCard'; // Feature 67: Use main ItemCard with social proof
import { getItemImageUrl } from '../lib/imageUtils';
import { MORE_BUTTON } from '../components/moreButton';
import {
  useItemSearch,
  useFilterSync,
  filtersFromQuery,
  queryWithItemFilters,
  type ItemSearchFilters,
} from '../hooks/useItemSearch';
import { usePhotoResults } from '../hooks/usePhotoResults';
import { useAuth } from '../components/AuthContext';
import { useToast } from '../components/ToastContext';
import { Bookmark, X } from 'lucide-react';
import { loginPath } from '../lib/loginArrival';

const SUGGESTED_CATEGORIES = ['Furniture', 'Antiques', 'Clothing', 'Books', 'Tools', 'Jewelry'];

interface SearchPageData {
  query: string;
  sales: any[];
  items: any[]; // one page of them
  totalItems?: number; // all that match; left out when the search was for sales only
  hasMoreSales?: boolean;
  asOf?: string;
}

interface VisualSearchData {
  detectedLabels: string[];
  results: any[];
}

const CATEGORIES = [
  'Furniture', 'Clothing', 'Electronics', 'Books', 'Antiques',
  'Tools', 'Kitchen', 'Art', 'Jewelry', 'Other',
];

const SearchPage = () => {
  const router = useRouter();
  const { user, isLoading: sessionLoading } = useAuth();
  const { showToast } = useToast();
  const [isSavingSearch, setIsSavingSearch] = useState(false);
  const [tab, setTab] = useState<SearchTab>(() => tabFromQuery(router.isReady ? router.query : {}));
  const openedTab = useRef(tab); // the tab asked for last, ahead of the address
  const { results: visualResults, show: showPhotoResults, clear: clearPhotoResults } = usePhotoResults<VisualSearchData>(user?.id ?? null, sessionLoading);
  const [wordSearches, setWordSearches] = useState(0); // counts the presses on Search, also for the same words again
  const [isMobile, setIsMobile] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  // #455: Notify Me state
  const [notifyEmail, setNotifyEmail] = useState('');
  // idle -> submitting -> success | error. Never shows success unless the server confirmed it.
  const [notifyStatus, setNotifyStatus] = useState<'idle' | 'submitting' | 'success' | 'error'>('idle');
  const [notifyMessage, setNotifyMessage] = useState('');
  // Anonymous alerts are double opt-in: the server accepts the request and emails a confirmation link,
  // so the honest state is "check your email", not "you're all set".
  const [notifyNeedsConfirm, setNotifyNeedsConfirm] = useState(false);

  // Initialize filters from URL query params
  const [filters, setFilters] = useState<SearchFilters>({
    priceMin: null,
    priceMax: null,
    condition: '',
    rarity: '',
    category: '',
    saleStatus: 'all',
    sortBy: 'recent',
    saleType: '',
    saleSubtype: '',
  });

  const q = firstValue(router.query.q).trim();

  // #455: Notify Me handler
  // Logged-in shoppers save to their account waitlist (POST /shopper/waitlist, manageable at
  // /shopper/notify-me); visitors leave an email (POST /search/notify). Both report real outcomes.
  const handleNotifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (notifyStatus === 'submitting') return;
    if (!user && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(notifyEmail.trim())) {
      setNotifyStatus('error');
      setNotifyMessage('Please enter a valid email address.');
      return;
    }
    setNotifyStatus('submitting');
    setNotifyMessage('');
    setNotifyNeedsConfirm(false);
    try {
      if (user) {
        const res = await api.post('/shopper/waitlist', { itemType: q });
        setNotifyMessage(
          res.data?.rearmed
            ? 'Alert turned back on. We will email you at the next match.'
            : "You're on the list. We'll email you when a match is listed."
        );
      } else {
        const res = await api.post('/search/notify', { email: notifyEmail.trim(), query: q });
        if (res.data?.status === 'pending_confirmation') {
          setNotifyNeedsConfirm(true);
          setNotifyMessage(res.data?.message || 'Check your email to confirm your alert. We only start watching once you confirm.');
        } else {
          setNotifyMessage(res.data?.message || "You're on the list. We'll email you when a match is listed.");
        }
      }
      setNotifyStatus('success');
    } catch (err: any) {
      const status = err?.response?.status;
      if (user && status === 409) {
        // Already waiting for this search: that is a success from the shopper's point of view.
        setNotifyMessage("You're already on the list for this search.");
        setNotifyStatus('success');
        return;
      }
      setNotifyMessage(
        err?.response?.data?.message || 'We could not save your alert. Please check your connection and try again.'
      );
      setNotifyStatus('error');
    }
  };

  // A new search starts a fresh Notify Me form.
  useEffect(() => {
    setNotifyStatus('idle');
    setNotifyMessage('');
    setNotifyNeedsConfirm(false);
  }, [q]);

  // Load filters from URL on mount
  useEffect(() => {
    if (!router.isReady) return;

    setFilters(panelFiltersFromQuery(router.query));

    // Detect mobile
    setIsMobile(window.innerWidth < 768);
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [router.isReady, router.query]);

  // Page 1 is the search itself. "Show more sales" adds the next pages of sales only. A change of search, tab or
  // filter is a new key, so it starts at page 1 and a late answer to the old search is never shown.
  // Each later page sends back the time the first one was made for, so a sale that ends in between hides no other.
  const {
    data,
    isPending: isLoading, // also while the session is not known yet
    isError,
    isRefetching,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  } = useInfiniteQuery({
    // Per person: a pass or a rank opens items early, so one member's results are never shown to the next.
    queryKey: ['search-pages', user?.id ?? null, q, tab, filters],
    queryFn: async ({ pageParam }) => {
      const params: any = pageParam.page > 1 ? { q, type: 'sales', ...pageParam } : { q, type: tab };
      if (filters.priceMin !== null) params.priceMin = filters.priceMin;
      if (filters.priceMax !== null) params.priceMax = filters.priceMax;
      if (filters.condition) params.condition = filters.condition;
      if (filters.rarity) params.rarity = filters.rarity;
      if (filters.category) params.category = filters.category;
      if (filters.saleStatus !== 'all') params.saleStatus = filters.saleStatus;
      if (filters.sortBy !== 'recent') params.sortBy = filters.sortBy;
      if (filters.saleType) params.saleType = filters.saleType;
      if (filters.saleSubtype) params.saleSubtype = filters.saleSubtype;

      const res = await api.get('/search', { params });
      return res.data as SearchPageData;
    },
    initialPageParam: { page: 1 } as { page: number; asOf?: string },
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.hasMoreSales ? { page: lastPageParam.page + 1, asOf: lastPage.asOf } : undefined,
    enabled: q.length >= 2 && !sessionLoading, // until then a member's results would be kept as the signed-out ones
    staleTime: 30_000,
  });

  // The last page takes the "Show more sales" button away, and keyboard focus with it. Move focus to the first sale
  // that press added, or to the status line when it added none, unless the shopper has moved on meanwhile.
  const salesGridRef = useRef<HTMLDivElement>(null);
  const salesStatusRef = useRef<HTMLParagraphElement>(null);
  const shownBeforePress = useRef<number | null>(null);
  useEffect(() => {
    shownBeforePress.current = null; // another search: the press was for the old one
  }, [q, tab, filters]);
  useEffect(() => {
    const shown = shownBeforePress.current;
    if (shown === null || isFetchingNextPage) return;
    shownBeforePress.current = null;
    if (hasNextPage || document.activeElement !== document.body) return;
    const firstNew = salesGridRef.current?.children[shown]?.querySelector('a');
    (firstNew ?? salesStatusRef.current)?.focus({ preventScroll: true });
  }, [isFetchingNextPage, hasNextPage]);

  // Update URL when filters change
  const addressMoved = useRef(false); // set when a filter change has just written the address
  const handleFiltersChange = (newFilters: SearchFilters) => {
    setFilters(newFilters);

    const queryParams = new URLSearchParams({ q });
    if (newFilters.priceMin !== null) queryParams.set('priceMin', newFilters.priceMin.toString());
    if (newFilters.priceMax !== null) queryParams.set('priceMax', newFilters.priceMax.toString());
    if (newFilters.condition) queryParams.set('condition', newFilters.condition);
    if (newFilters.rarity) queryParams.set('rarity', newFilters.rarity);
    if (newFilters.category) queryParams.set('category', newFilters.category);
    if (newFilters.saleStatus !== 'all') queryParams.set('saleStatus', newFilters.saleStatus);
    if (newFilters.sortBy !== 'recent') queryParams.set('sortBy', newFilters.sortBy);
    if (newFilters.saleType) queryParams.set('saleType', newFilters.saleType);
    if (newFilters.saleSubtype) queryParams.set('saleSubtype', newFilters.saleSubtype);
    // The Items tab's order stays in the address for when the shopper goes back to it
    const itemSort = firstValue(router.query.sort);
    if (itemSort) queryParams.set('sort', itemSort);
    setTabParam(queryParams, openedTab.current);

    addressMoved.current = true;
    router.push(`/search?${queryParams.toString()}`, undefined, { shallow: true });
  };

  const handleSearch = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const query = (fd.get('q') as string || '').trim();
    if (!query) return;
    setWordSearches((n) => n + 1);

    const queryParams = new URLSearchParams({ q: query });
    if (filters.priceMin !== null) queryParams.set('priceMin', filters.priceMin.toString());
    if (filters.priceMax !== null) queryParams.set('priceMax', filters.priceMax.toString());
    if (filters.condition) queryParams.set('condition', filters.condition);
    if (filters.rarity) queryParams.set('rarity', filters.rarity);
    if (filters.category) queryParams.set('category', filters.category);
    if (filters.saleStatus !== 'all') queryParams.set('saleStatus', filters.saleStatus);
    if (filters.sortBy !== 'recent') queryParams.set('sortBy', filters.sortBy);
    if (filters.saleType) queryParams.set('saleType', filters.saleType);
    if (filters.saleSubtype) queryParams.set('saleSubtype', filters.saleSubtype);
    const itemSort = firstValue(router.query.sort);
    if (itemSort) queryParams.set('sort', itemSort);
    setTabParam(queryParams, openedTab.current);

    router.push(`/search?${queryParams.toString()}`);
  };

  // Save the current query + active filters as a Saved Search.
  // POSTs { name, filters } to match the backend contract (savedSearchController.ts).
  const handleSaveSearch = async () => {
    if (!user) {
      showToast('Sign in to save this search.', 'info');
      router.push(loginPath());
      return;
    }
    if (q.length < 2) {
      showToast('Enter a search first, then save it.', 'info');
      return;
    }

    setIsSavingSearch(true);
    try {
      await api.post('/saved-searches', { name: q, filters: savedFiltersFor(q, filters) });
      showToast('Search saved! View it under Saved Searches.', 'success');
    } catch (error) {
      console.error('Error saving search:', error);
      showToast('Could not save your search. Please try again.', 'error');
    } finally {
      setIsSavingSearch(false);
    }
  };

  // Sprint 4b: FTS item search state (active when tab === 'items')
  const [itemFilters, setItemFilters] = useState<ItemSearchFilters>(() =>
    filtersFromQuery(router.isReady ? (router.query as any) : {})
  );
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  // Sync item filters from URL on mount
  useEffect(() => {
    if (!router.isReady) return;
    setItemFilters(filtersFromQuery(router.query as any));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady]);

  // The other tabs change the address, so the Items tab starts from it. A price still being typed goes into the address
  // now, and useFilterSync hands it over from there.
  const applyTypedPriceRef = useRef<() => void>(null);
  const itemsTabRef = useRef<HTMLButtonElement>(null);
  // The open tab stays in the address, so a reload or a shared link comes back to it.
  const openTab = (next: SearchTab) => {
    if (next === openedTab.current) return;
    openedTab.current = next;
    addressMoved.current = false;
    applyTypedPriceRef.current?.();
    if (!addressMoved.current) {
      // Leaving the Items tab, a filter chosen a moment ago may not be the address yet, so it is written again
      const params = tab === 'items' ? queryWithItemFilters(router.query, itemFilters) : queryWithItemFilters(router.query, filtersFromQuery(router.query));
      router.replace(`/search?${setTabParam(params, next).toString()}`, undefined, { shallow: true });
    }
    if (next === 'items' && tab !== 'items') setItemFilters(filtersFromQuery(router.query));
    setTab(next);
  };

  // Back, a link or a reload brings another tab. Its item filters come from the same address.
  const addressTab = tabFromQuery(router.query);
  useEffect(() => {
    if (!router.isReady || addressTab === openedTab.current) return;
    openedTab.current = addressTab;
    if (addressTab === 'items') setItemFilters(filtersFromQuery(router.query));
    setTab(addressTab);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady, addressTab]);

  const updateItemFilters = (next: Partial<ItemSearchFilters>) =>
    setItemFilters((prev) => ({ ...prev, ...next }));

  const clearItemFilters = () =>
    setItemFilters((prev) => ({ ...prev, category: '', condition: '', rarity: '', priceMin: '', priceMax: '', offset: 0 }));

  const {
    data: itemData,
    isPending: itemLoading,
    isError: itemError,
    isPlaceholderData: itemsAreForOldSearch,
    refetch: itemRefetch,
  } = useItemSearch(itemFilters, {
    saleType: firstValue(router.query.saleType),
    saleSubtype: firstValue(router.query.saleSubtype),
    saleStatus: firstValue(router.query.saleStatus),
    sortBy: firstValue(router.query.sortBy),
  });

  useFilterSync(itemFilters, tab === 'items', setItemFilters);

  const itemHasActiveFilters = !!(itemFilters.category || itemFilters.condition || itemFilters.rarity || itemFilters.priceMin || itemFilters.priceMax);

  const endingSoon = filters.sortBy === 'ending_soon';
  // Chosen on the other tabs, but they narrow the Items tab too, so it says so and lets each one go
  const saleFilterChips: { label: string; without: Partial<SearchFilters> }[] = [
    { label: saleTypeLabel(filters.saleType, filters.saleSubtype), without: { saleType: '', saleSubtype: '' } },
    { label: saleStatusLabel(filters.saleStatus), without: { saleStatus: 'all' as const } },
    // Not only an order: it leaves out the items of sales that are over
    { label: endingSoon ? 'Ending Soon' : '', without: { sortBy: 'recent' as const } },
  ].filter((chip) => chip.label);
  const isShowingVisualResults = !!visualResults;
  // The photo and its results go as soon as the shopper searches by words, changes tab or changes a filter
  const { offset: _page, ...itemSearch } = itemFilters;
  const wordSearch = JSON.stringify([wordSearches, q, tab, filters, itemSearch]);
  // A sale listed between two loads moves the pages along, so the next one can repeat a sale already shown.
  const loadedSales = data?.pages.flatMap((page) => page.sales ?? []) ?? [];
  const sales = loadedSales.filter((sale, i) => loadedSales.findIndex((s) => s.id === sale.id) === i);
  const items = data?.pages[0]?.items;
  const totalItems = data?.pages[0]?.totalItems ?? items?.length;
  const salesCount = sales.length;
  const salesCountLabel = `${salesCount}${hasNextPage ? '+' : ''}`;
  // The Items tab has its own search, so there its own total counts
  const itemsCount = (tab === 'items' ? itemData?.total : totalItems) ?? 0;
  // The Sales tab looks for no items, so its panel says nothing about them
  const panelItemCount = tab === 'sales' ? undefined : totalItems ?? null;
  const nothingFound =
    tab === 'items'
      ? itemData?.total === 0 && !itemError && !itemsAreForOldSearch
      : salesCount === 0 && itemsCount === 0;
  // The "Show more sales" button reports its own failure, beside the sales that are still on the page.
  const searchFailed = isError && !isFetchNextPageError && !isRefetching;

  return (
    <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
      <Head>
        <title>{`${q ? `"${q ?? ''}". Search` : 'Search'}. FindA.Sale`}</title>
        <link rel="canonical" href={`${process.env.NEXT_PUBLIC_SITE_URL || 'https://finda.sale'}${router.asPath.split('?')[0]}${q ? `?q=${encodeURIComponent(q)}` : ''}`} key="canonical" />
        <meta name="description" content={q ? `Search results for ${q} on FindA.Sale` : 'Search sales and items on FindA.Sale'} />
      </Head>

      <main className="container mx-auto px-4 py-8">
        {/* Search bar */}
        <form onSubmit={handleSearch} className="mb-8 relative max-w-2xl mx-auto">
          <VisualSearchButton
            onResults={showPhotoResults}
            onClear={clearPhotoResults}
            wordSearch={wordSearch}
            submit={
              <button
                type="submit"
                className="bg-amber-600 hover:bg-amber-700 text-white font-bold px-4 sm:px-6 py-3 rounded-xl transition-colors"
              >
                Search
              </button>
            }
          >
            <input
              name="q"
              defaultValue={q}
              key={q}
              placeholder="Search sales, items, keywords…"
              aria-label="Search sales and items"
              className="w-full pl-4 pr-14 py-3 border border-warm-300 dark:border-gray-600 rounded-xl focus:outline-none focus:ring-2 focus:ring-amber-500 bg-white dark:bg-gray-800 text-warm-900 dark:text-warm-100"
              autoFocus={!q}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setTimeout(() => setSearchFocused(false), 150)}
            />
          </VisualSearchButton>
          <SearchSuggestions query={q} isOpen={searchFocused && !q} onSelectSuggestion={(suggestion) => {
            router.push(`/search?q=${encodeURIComponent(suggestion)}`);
          }} />
        </form>

        {/* Save Search: lets shoppers store the current query + filters for later */}
        {q && q.length >= 2 && (
          <div className="mb-6 flex flex-wrap items-center justify-center gap-3 max-w-2xl mx-auto">
            <button
              type="button"
              onClick={handleSaveSearch}
              disabled={isSavingSearch}
              className="inline-flex items-center gap-2 px-4 py-2 bg-white dark:bg-gray-800 border border-amber-300 dark:border-amber-700 hover:border-amber-500 dark:hover:border-amber-500 text-amber-700 dark:text-amber-300 text-sm font-semibold rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Bookmark className="w-4 h-4" />
              {isSavingSearch ? 'Saving…' : 'Save Search'}
            </button>
            {user && (
              <Link
                href="/shopper/saved-searches"
                className="text-sm text-warm-600 dark:text-warm-400 hover:text-amber-600 dark:hover:text-amber-400 transition-colors"
              >
                View saved searches
              </Link>
            )}
          </div>
        )}

        {/* Error message: shows when main search API fails */}
        {q && q.length >= 2 && searchFailed && (
          <div className="mb-6 p-4 bg-red-50 dark:bg-red-900/20 border border-red-300 dark:border-red-700 rounded-lg text-center">
            <p className="text-red-800 dark:text-red-300 font-semibold mb-3">Search failed. Please check your connection and try again.</p>
            <button onClick={() => refetch()} className="bg-red-600 hover:bg-red-700 text-white font-semibold px-4 py-2 rounded-lg transition-colors text-sm">Try again</button>
          </div>
        )}

        {/* Mobile filter panel: hidden on items tab (uses FilterSidebar drawer instead) */}
        {q && q.length >= 2 && isMobile && tab !== 'items' && (
          <SearchFilterPanel
            filters={filters}
            onFiltersChange={handleFiltersChange}
            categories={CATEGORIES}
            resultCount={panelItemCount}
            isMobile={true}
            applyTypedPriceRef={applyTypedPriceRef}
          />
        )}

        {/* Visual search results */}
        {isShowingVisualResults && (
          <>
            <div className="mb-6">
              <h2 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-3">Visual Search Results</h2>
              {visualResults!.detectedLabels.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-4">
                  {visualResults!.detectedLabels.map((label) => (
                    <span
                      key={label}
                      className="inline-flex items-center gap-1 px-3 py-1 bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300 text-sm rounded-full"
                    >
                      🏷️ {label}
                    </span>
                  ))}
                </div>
              )}
              {visualResults!.results.length > 0 && (
                <p className="text-sm text-warm-600 dark:text-warm-400 mb-4">
                  Found {visualResults!.results.length} item{visualResults!.results.length !== 1 ? 's' : ''} matching your photo
                </p>
              )}
            </div>

            {visualResults!.results.length > 0 ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 mb-12">
                {visualResults!.results.map((item: any) => (
                  <ItemCard key={item.id} item={item} />
                ))}
              </div>
            ) : (
              <div className="text-center py-8 mb-12">
                <p className="text-warm-600 dark:text-warm-400">No items found matching your photo. Try searching by text.</p>
              </div>
            )}

            {q && (
              <div className="border-t border-warm-200 dark:border-gray-700 pt-8">
                <p className="text-sm text-warm-600 dark:text-warm-400 mb-4">Or continue with your text search:</p>
              </div>
            )}
          </>
        )}

        {/* Two-column layout: desktop sidebar always visible, results gated by query length */}
        <HeldRow className="flex gap-6">
          {/* Desktop filter sidebar: FTS facets on items tab, generic panel elsewhere */}
          {!isMobile && tab === 'items' ? (
            <FilterSidebar
              filters={itemFilters}
              facets={itemData?.facets ?? null}
              facetsAreOld={itemsAreForOldSearch}
              endingSoon={endingSoon}
              onChange={updateItemFilters}
              onClear={clearItemFilters}
            />
          ) : !isMobile ? (
            <SearchFilterPanel
              filters={filters}
              onFiltersChange={handleFiltersChange}
              categories={CATEGORIES}
              resultCount={panelItemCount}
              isMobile={false}
              applyTypedPriceRef={applyTypedPriceRef}
            />
          ) : null}

          {/* Main content area: results gated by query. Beside the panel it sticks too, so results that are shorter than
              the row (see HeldRow) stay on the screen. */}
          <div className="flex-1 min-w-0 md:self-start md:sticky md:top-24 lg:top-20">
            {/* Empty / short query state: inside flex so sidebar stays top-aligned */}
            {!q && !visualResults?.results.length && (
              <div className="text-center py-16">
                <p className="text-warm-600 dark:text-warm-400 text-lg mb-6">What are you looking for?</p>
                <div className="flex flex-wrap justify-center gap-2">
                  {SUGGESTED_CATEGORIES.map((cat) => (
                    <Link
                      key={cat}
                      href={`/categories/${cat.toLowerCase()}`}
                      className="px-4 py-2 bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 hover:border-amber-400 dark:hover:border-amber-500 text-warm-700 dark:text-warm-300 rounded-full text-sm transition-colors shadow-sm"
                    >
                      {cat}
                    </Link>
                  ))}
                </div>
              </div>
            )}

            {q && q.length < 2 && (
              <p className="text-center text-warm-600 dark:text-warm-400 py-8">Please enter at least 2 characters.</p>
            )}

            {q && q.length >= 2 && (
              <>
                {/* Tabs */}
                <div className="flex gap-6 mb-6 border-b border-warm-200 dark:border-gray-700">
                  {(['all', 'sales', 'items'] as SearchTab[]).map((t) => (
                    <button
                      key={t}
                      ref={t === 'items' ? itemsTabRef : undefined}
                      onClick={() => openTab(t)}
                      className={`pb-2 scroll-mt-28 font-medium capitalize transition-colors ${
                        tab === t
                          ? 'border-b-2 border-amber-600 text-amber-600'
                          : 'text-warm-600 dark:text-warm-400 hover:text-warm-900 dark:hover:text-warm-200'
                      }`}
                    >
                      {t}
                      {/* A tab only knows the counts it has searched for */}
                      {!isLoading && t === 'sales' && tab !== 'items' && ` (${salesCountLabel})`}
                      {!(tab === 'items' ? itemLoading : isLoading) && t === 'items' && tab !== 'sales' && (
                        <span
                          className={`transition-opacity ${tab === 'items' && itemsAreForOldSearch ? 'opacity-30' : ''}`}
                          aria-hidden={(tab === 'items' && itemsAreForOldSearch) || undefined}
                        >
                          {` (${itemsCount})`}
                        </span>
                      )}
                    </button>
                  ))}
                </div>

                {isLoading && tab !== 'items' ? (
                  <SkeletonGrid count={6} variant="sale" columns="grid-cols-2 md:grid-cols-3" />
                ) : (
                  <>
                    {/* Sales */}
                    {(tab === 'all' || tab === 'sales') && (
                      <section className="mb-10">
                        {tab === 'all' && (
                          <h2 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-4">
                            Sales <span className="text-warm-600 dark:text-warm-400 font-normal">({salesCountLabel})</span>
                          </h2>
                        )}
                        {salesCount > 0 ? (
                          <>
                            {salesCount > 1 && (
                              <div className="mb-4 p-3 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700/50 rounded-lg">
                                <button
                                  onClick={() => {
                                    // Search results carry a city, not a street address, so the route goes city to city.
                                    const stops = Array.from(
                                      new Set(sales.filter((s: any) => s.city && s.state).map((s: any) => `${s.city}, ${s.state}`))
                                    ).slice(0, 10);

                                    if (stops.length > 0) {
                                      // Maps needs a destination; with no origin it starts from where the shopper is
                                      const params = new URLSearchParams({ api: '1', destination: stops[stops.length - 1] });
                                      if (stops.length > 1) params.set('waypoints', stops.slice(0, -1).join('|'));
                                      window.open(`https://www.google.com/maps/dir/?${params.toString()}`, '_blank');
                                    }
                                  }}
                                  className="w-full px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium flex items-center justify-center gap-2 transition-colors text-sm"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h14a2 2 0 002-2v-6a2 2 0 00-2-2h-2a2 2 0 00-2 2v6m-6-10l3-3m0 0l3 3m-3-3v10" />
                                  </svg>
                                  Plan Route for All Sales
                                </button>
                              </div>
                            )}
                            <div ref={salesGridRef} className="grid grid-cols-2 md:grid-cols-3 gap-4">
                              {sales.map((sale: any) => (
                                <SaleCard key={sale.id} sale={sale} />
                              ))}
                            </div>
                            {hasNextPage && (
                              <div className="mt-6 text-center">
                                {isFetchNextPageError && !isFetchingNextPage && (
                                  <p role="alert" className="mb-3 text-sm text-red-700 dark:text-red-300">
                                    Could not load more sales. Please try again.
                                  </p>
                                )}
                                {/* aria-disabled, not disabled: a keyboard user keeps their place while it loads */}
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isFetchingNextPage) return;
                                    shownBeforePress.current = salesCount;
                                    fetchNextPage();
                                  }}
                                  aria-disabled={isFetchingNextPage}
                                  className={`${MORE_BUTTON} ${isFetchingNextPage ? 'opacity-50 cursor-not-allowed' : ''}`}
                                >
                                  {isFetchingNextPage ? 'Loading more sales...' : 'Show more sales'}
                                </button>
                              </div>
                            )}
                            <p ref={salesStatusRef} role="status" tabIndex={-1} className="sr-only">
                              {isFetchingNextPage ? 'Loading more sales' : `Showing ${salesCount} sales`}
                            </p>
                          </>
                        ) : (
                          <p className="text-warm-600 dark:text-warm-400 text-sm py-4">No sales found for "{q}".</p>
                        )}
                      </section>
                    )}

                    {/* Items: Sprint 4b: FTS-powered on items tab, generic on all tab */}
                    {tab === 'all' && (
                      <section>
                        <h2 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-4">
                          Items <span className="text-warm-600 dark:text-warm-400 font-normal">({itemsCount})</span>
                        </h2>
                        {items && items.length > 0 ? (
                          <>
                            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                              {items.map((item: any) => (
                                <ItemCard key={item.id} item={item} />
                              ))}
                            </div>
                            {itemsCount > items.length && (
                              <div className="mt-6 text-center">
                                <button
                                  type="button"
                                  onClick={() => {
                                    openTab('items');
                                    // This button goes away with the tab. The focus moves up to the tab, and the page with it.
                                    itemsTabRef.current?.focus();
                                  }}
                                  className={MORE_BUTTON}
                                >
                                  See all {itemsCount} items
                                </button>
                              </div>
                            )}
                          </>
                        ) : (
                          <p className="text-warm-600 dark:text-warm-400 text-sm py-4">No items found for &ldquo;{q}&rdquo;.</p>
                        )}
                      </section>
                    )}

                    {tab === 'items' && (
                      <section>
                        {/* FTS search bar + mobile filter toggle */}
                        <div className="mb-4">
                          <ItemSearch
                            value={itemFilters.q}
                            onChange={(v) => updateItemFilters({ q: v })}
                            onDebouncedChange={(v) => updateItemFilters({ q: v, offset: 0 })}
                            onFilterToggle={() => setMobileFiltersOpen(true)}
                            hasActiveFilters={itemHasActiveFilters}
                            placeholder="Search items… (chair, vintage, lamp)"
                          />
                        </div>

                        {saleFilterChips.length > 0 && (
                          <div className="mb-4 flex flex-wrap gap-2">
                            {saleFilterChips.map(({ label, without }) => (
                              <button
                                key={label}
                                type="button"
                                onClick={() => handleFiltersChange({ ...filters, ...without })}
                                aria-label={`Remove the filter ${label}`}
                                className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-full border border-warm-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-sm text-warm-900 dark:text-warm-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
                              >
                                {label}
                                <X className="w-4 h-4" aria-hidden="true" />
                              </button>
                            ))}
                          </div>
                        )}

                        {/* Mobile filter drawer: on a wide screen the sidebar on the left has these filters */}
                        {isMobile && (
                          <FilterSidebar
                            filters={itemFilters}
                            facets={itemData?.facets ?? null}
                            facetsAreOld={itemsAreForOldSearch}
                            endingSoon={endingSoon}
                            onChange={updateItemFilters}
                            onClear={clearItemFilters}
                            mobileOpen={mobileFiltersOpen}
                            onMobileClose={() => setMobileFiltersOpen(false)}
                          />
                        )}

                        {/* FTS results */}
                        <ItemSearchResults
                          items={itemData?.data ?? []}
                          total={itemData?.total ?? 0}
                          limit={itemData?.limit ?? 20}
                          offset={itemData?.offset ?? 0}
                          isLoading={itemLoading}
                          isOld={itemsAreForOldSearch}
                          isError={itemError}
                          query={itemFilters.q}
                          onPageChange={(newOffset) => {
                            updateItemFilters({ offset: newOffset });
                            itemsTabRef.current?.scrollIntoView(); // a new page of items is read from its top
                          }}
                          onRetry={() => itemRefetch()}
                        />
                      </section>
                    )}

                    {/* All empty */}
                    {nothingFound && (
                      <div>
                        <EmptyState
                          icon="🔍"
                          heading={`We couldn't find "${q}"`}
                          subtext="Try browsing by category or checking back soon. New sales are being listed all the time."
                        />
                        <div className="flex flex-wrap justify-center gap-2 mt-6">
                          {SUGGESTED_CATEGORIES.map((cat) => (
                            <Link
                              key={cat}
                              href={`/categories/${cat.toLowerCase()}`}
                              className="px-3 py-1 bg-warm-200 dark:bg-gray-700 hover:bg-warm-300 dark:hover:bg-gray-600 text-warm-700 dark:text-warm-300 rounded-full text-sm transition-colors"
                            >
                              {cat}
                            </Link>
                          ))}
                        </div>
                        {/* #455: Notify Me Waitlist */}
                        <div className="mt-8 p-5 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg max-w-md mx-auto">
                          <h3 className="font-semibold text-blue-900 dark:text-blue-100 mb-1">🔔 Get notified when this appears</h3>
                          <p className="text-sm text-blue-700 dark:text-blue-300 mb-3">We&apos;ll email you once when a matching sale or item is listed.</p>
                          {notifyStatus === 'success' ? (
                            <div role="status" aria-live="polite">
                              <p className="text-green-700 dark:text-green-300 font-medium">{notifyNeedsConfirm ? 'Check your email to confirm' : `✓ ${notifyMessage}`}</p>
                              {notifyNeedsConfirm && (
                                <p className="text-sm text-blue-700 dark:text-blue-300 mt-1">{notifyMessage} If it does not arrive in a few minutes, check your spam folder.</p>
                              )}
                              {user && (
                                <Link href="/shopper/notify-me" className="text-sm text-blue-700 dark:text-blue-300 underline">
                                  Manage your alerts
                                </Link>
                              )}
                            </div>
                          ) : (
                            <form onSubmit={handleNotifySubmit} className="flex flex-col sm:flex-row gap-2" noValidate>
                              {!user && (
                                <input
                                  type="email"
                                  value={notifyEmail}
                                  onChange={e => setNotifyEmail(e.target.value)}
                                  placeholder="your@email.com"
                                  aria-label="Your email address"
                                  className="flex-1 px-3 py-2 text-sm border border-blue-300 dark:border-blue-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
                                  required
                                />
                              )}
                              <button
                                type="submit"
                                disabled={notifyStatus === 'submitting'}
                                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-lg transition disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {notifyStatus === 'submitting' ? 'Saving...' : user ? 'Notify me' : 'Notify Me'}
                              </button>
                            </form>
                          )}
                          {notifyStatus === 'error' && notifyMessage && (
                            <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{notifyMessage}</p>
                          )}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </HeldRow>
      </main>
    </div>
  );
};

export default SearchPage;
