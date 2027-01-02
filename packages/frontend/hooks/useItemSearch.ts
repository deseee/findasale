/**
 * useItemSearch — Sprint 4b
 * React Query hook wrapping GET /api/items/search (FTS endpoint from Sprint 4a).
 * Syncs query params to URL for shareable search links.
 */
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { useEffect, useRef } from 'react';
import api from '../lib/api';
import { normalizeConditionFilterValue } from '../lib/shopperCondition';
import { parseRarityFilterValue, type RarityFilterValue } from '../lib/rarityFilter';
import { centsToDollars, dollarsToCents, firstValue, saleStatusLabel, type AddressQuery } from '../lib/searchFilters';
import { useAuth } from '../components/AuthContext';

export interface ItemSearchFilters {
  q: string;
  category: string;
  condition: string;
  rarity: RarityFilterValue;
  priceMin: string; // dollars, as typed and as GET /api/items/search takes them (the address holds cents)
  priceMax: string;
  sort: 'relevance' | 'newest' | 'price_asc' | 'price_desc' | 'ending_soon';
  offset: number;
}

export interface ItemSearchResult {
  id: string;
  title: string;
  price: number | null;
  photoUrls: string[];
  category: string | null;
  condition: string | null;
  conditionGrade?: string | null;
  rarity?: string | null;
  saleId: string;
  organizerId: string;
  businessName: string;
  relevanceScore?: number;
}

export interface SearchFacets {
  categories: { name: string; count: number }[];
  conditions: { name: string; count: number }[];
  priceRange: { min: number; max: number } | null;
}

export interface ItemSearchResponse {
  data: ItemSearchResult[];
  total: number;
  limit: number;
  offset: number;
  facets: SearchFacets;
}

const LIMIT = 20;

/** The other tabs' filters, as the address has them. */
type SaleFilters = { saleType: string; saleSubtype: string; saleStatus: string; sortBy: string };

const ENDING_SOON = 'ending_soon';

/** The order while the shopper hasn't picked one on the Items tab: as on the other tabs when that is ending soon. */
const defaultSort = (query: AddressQuery): ItemSearchFilters['sort'] =>
  firstValue(query.sortBy) === ENDING_SOON ? ENDING_SOON : 'relevance';

/** What GET /api/items/search is asked. */
export function itemSearchParams(filters: ItemSearchFilters, saleFilters: SaleFilters): Record<string, string | number> {
  const { q, category, condition, rarity, priceMin, priceMax, sort, offset } = filters;
  const { saleType, saleSubtype, saleStatus, sortBy } = saleFilters;
  const params: Record<string, string | number> = { limit: LIMIT, offset };

  if (q.trim()) params.q = q.trim();
  if (category) params.category = category;
  if (condition) params.condition = condition;
  if (rarity) params.rarity = rarity;
  if (saleType) params.saleType = saleType;
  if (saleSubtype) params.saleSubtype = saleSubtype;
  if (saleStatusLabel(saleStatus)) params.saleStatus = saleStatus;
  if (sortBy === ENDING_SOON) params.notOver = 'true'; // the other tabs leave out sales that are over then
  if (priceMin) params.priceMin = priceMin;
  if (priceMax) params.priceMax = priceMax;
  if (sort !== 'relevance') params.sort = sort;
  return params;
}

export function useItemSearch(filters: ItemSearchFilters, saleFilters: SaleFilters) {
  const params = itemSearchParams(filters, saleFilters);
  // Results are personal (a pass or a rank opens items early), so one person's list is never shown to the next.
  const { user, isLoading: sessionLoading } = useAuth();

  return useQuery<ItemSearchResponse>({
    queryKey: ['itemSearch', user?.id ?? null, params],
    queryFn: async () => {
      const res = await api.get('/items/search', { params });
      return res.data as ItemSearchResponse;
    },
    enabled: !sessionLoading, // until then a member's list would be kept as the signed-out one
    staleTime: 5 * 60 * 1000, // 5 min
    // Keep showing the previous results while fetching, unless someone else signed in meanwhile
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === (user?.id ?? null) ? prev : undefined),
  });
}

/** Read initial filters from URL query params */
export function filtersFromQuery(query: AddressQuery): ItemSearchFilters {
  const sort = firstValue(query.sort);
  return {
    q: firstValue(query.q),
    category: firstValue(query.category),
    // Old bookmarked values (excellent, Very Good, poor ...) read as the condition they mean today.
    condition: normalizeConditionFilterValue(firstValue(query.condition)),
    rarity: parseRarityFilterValue(firstValue(query.rarity)),
    priceMin: centsToDollars(firstValue(query.priceMin)),
    priceMax: centsToDollars(firstValue(query.priceMax)),
    // Ending soon is offered here only while the other tabs have it
    sort: (sort && sort !== ENDING_SOON ? sort : defaultSort(query)) as ItemSearchFilters['sort'],
    offset: parseInt(firstValue(query.offset), 10) || 0,
  };
}

/** The address keys the item filters own. '' for a key that is left out. */
const ownKeys = (filters: ItemSearchFilters, address: AddressQuery): Record<string, string> => ({
  q: filters.q,
  category: filters.category,
  condition: filters.condition,
  rarity: filters.rarity,
  priceMin: dollarsToCents(filters.priceMin),
  priceMax: dollarsToCents(filters.priceMax),
  sort: filters.sort !== defaultSort(address) ? filters.sort : '',
  offset: filters.offset > 0 ? String(filters.offset) : '',
});

/** The /search address for these item filters. Keys the item filters don't own (saleType, saleStatus ...) are kept. */
export function queryWithItemFilters(current: AddressQuery, filters: ItemSearchFilters): URLSearchParams {
  const params = paramsFromQuery(current);
  for (const [key, value] of Object.entries(ownKeys(filters, current))) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  return params;
}

function paramsFromQuery(query: AddressQuery): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) params.append(key, one);
  }
  return params;
}

/**
 * Keep the filters and the address saying the same. A change of the filters goes to the address (shallow push, no full
 * reload); a change of the address from anywhere else (Back, a new search) goes to onAddressChange.
 */
export function useFilterSync(
  filters: ItemSearchFilters,
  enabled: boolean,
  onAddressChange: (filters: ItemSearchFilters) => void,
) {
  const router = useRouter();
  const address = paramsFromQuery(router.query).toString();
  const own = ownKeys(filters, router.query);
  const seen = useRef(address);
  const onTheWay = useRef<string[]>([]); // pushed here, and not the address yet

  useEffect(() => {
    const moved = address !== seen.current;
    seen.current = address;
    const pushed = onTheWay.current.lastIndexOf(address);
    if (moved) onTheWay.current = pushed < 0 ? [] : onTheWay.current.slice(pushed + 1);
    if (!enabled || !router.isReady) return;

    const asked = filtersFromQuery(router.query);
    if (JSON.stringify(ownKeys(asked, router.query)) === JSON.stringify(own)) return; // they already say the same
    if (moved && pushed < 0) {
      onAddressChange(asked);
      return;
    }
    const queryStr = queryWithItemFilters(router.query, filters).toString();
    if (queryStr === onTheWay.current[onTheWay.current.length - 1]) return;
    onTheWay.current.push(queryStr);
    router.push(queryStr ? `/search?${queryStr}` : '/search', undefined, { shallow: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, enabled, router.isReady, ...Object.values(own)]);
}
