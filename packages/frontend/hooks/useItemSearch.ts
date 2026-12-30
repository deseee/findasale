/**
 * useItemSearch — Sprint 4b
 * React Query hook wrapping GET /api/items/search (FTS endpoint from Sprint 4a).
 * Syncs query params to URL for shareable search links.
 */
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { useEffect } from 'react';
import api from '../lib/api';
import { normalizeConditionFilterValue } from '../lib/shopperCondition';
import { centsToDollars, dollarsToCents } from '../lib/searchFilters';

export interface ItemSearchFilters {
  q: string;
  category: string;
  condition: string;
  priceMin: string; // dollars, as typed and as GET /api/items/search takes them (the address holds cents)
  priceMax: string;
  sort: 'relevance' | 'newest' | 'price_asc' | 'price_desc';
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

export function useItemSearch(filters: ItemSearchFilters) {
  const { q, category, condition, priceMin, priceMax, sort, offset } = filters;

  return useQuery<ItemSearchResponse>({
    queryKey: ['itemSearch', q, category, condition, priceMin, priceMax, sort, offset],
    queryFn: async () => {
      const params: Record<string, string | number> = { limit: LIMIT, offset };

      if (q.trim()) params.q = q.trim();
      if (category) params.category = category;
      if (condition) params.condition = condition;
      if (priceMin) params.priceMin = priceMin;
      if (priceMax) params.priceMax = priceMax;
      if (sort !== 'relevance') params.sort = sort;

      const res = await api.get('/items/search', { params });
      return res.data as ItemSearchResponse;
    },
    staleTime: 5 * 60 * 1000, // 5 min
    placeholderData: (prev) => prev, // keep showing previous results while fetching
  });
}

/** Read initial filters from URL query params */
export function filtersFromQuery(query: Record<string, string | string[] | undefined>): ItemSearchFilters {
  return {
    q: (query.q as string) || '',
    category: (query.category as string) || '',
    // Old bookmarked values (excellent, Very Good, poor ...) read as the condition they mean today.
    condition: normalizeConditionFilterValue(query.condition),
    priceMin: centsToDollars(query.priceMin),
    priceMax: centsToDollars(query.priceMax),
    sort: ((query.sort as string) || 'relevance') as ItemSearchFilters['sort'],
    offset: query.offset ? parseInt(query.offset as string, 10) : 0,
  };
}

/** The /search address for these item filters. Keys the item filters don't own (saleType, saleStatus ...) are kept. */
export function queryWithItemFilters(
  current: Record<string, string | string[] | undefined>,
  filters: ItemSearchFilters,
): URLSearchParams {
  const params = paramsFromQuery(current);
  const own: Record<string, string> = {
    q: filters.q,
    category: filters.category,
    condition: filters.condition,
    priceMin: dollarsToCents(filters.priceMin),
    priceMax: dollarsToCents(filters.priceMax),
    sort: filters.sort !== 'relevance' ? filters.sort : '',
    offset: filters.offset > 0 ? String(filters.offset) : '',
  };
  for (const [key, value] of Object.entries(own)) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  return params;
}

function paramsFromQuery(query: Record<string, string | string[] | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) params.append(key, one);
  }
  return params;
}

/** Sync filters back to URL (shallow push, no full reload) */
export function useFilterSync(filters: ItemSearchFilters, enabled: boolean) {
  const router = useRouter();

  useEffect(() => {
    if (!enabled || !router.isReady) return;

    const queryStr = queryWithItemFilters(router.query, filters).toString();
    if (queryStr === paramsFromQuery(router.query).toString()) return; // the address already says this
    const target = queryStr ? `/search?${queryStr}` : '/search';
    router.push(target, undefined, { shallow: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.q, filters.category, filters.condition, filters.priceMin, filters.priceMax, filters.sort, filters.offset]);
}
