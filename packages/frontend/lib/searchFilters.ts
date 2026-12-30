/**
 * The filters of a /search address and of a saved search. Prices in both are whole cents, on every tab; people type
 * and read dollars. Pure module: no React state, no side effects.
 */
import type { SearchFilters } from '../components/SearchFilterPanel';
import { conditionFilterLabel, normalizeConditionFilterValue } from './shopperCondition';
import { parseRarityFilterValue, RARITY_FILTER_OPTIONS } from './rarityFilter';
import { getSubtypesFor, SALE_TYPE_OPTIONS } from './sale-subtypes';

// Mirrors the JSON in the SavedSearch model (packages/database/prisma/schema.prisma).
export interface SavedSearchFilters {
  q?: string;
  category?: string;
  radius?: number;
  lat?: number;
  lng?: number;
  priceMin?: number | string | null; // cents
  priceMax?: number | string | null; // cents
  pricesIn?: 'cents';
  condition?: string;
  rarity?: string;
  saleStatus?: string;
  saleType?: string;
  saleSubtype?: string;
  dateFrom?: string;
  dateTo?: string;
  // Tolerant of legacy shapes that may have stored other keys.
  [key: string]: unknown;
}

export type AddressQuery = Record<string, string | string[] | undefined>;

/** An address can hold a key more than once; the first value counts. '' when there is none. */
export const firstValue = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) || '';

export type SearchTab = 'all' | 'sales' | 'items';

/** The open tab in a /search address. Without one, or with one we don't know, it is All. */
export const tabFromQuery = (query: AddressQuery): SearchTab => {
  const tab = firstValue(query.tab);
  return tab === 'sales' || tab === 'items' ? tab : 'all';
};

/** Writes the open tab into an address. All is left out, so a plain search keeps its short address. */
export function setTabParam(params: URLSearchParams, tab: SearchTab): URLSearchParams {
  if (tab === 'all') params.delete('tab');
  else params.set('tab', tab);
  return params;
}

/** The filters of the All and Sales tabs in a /search address. */
export function panelFiltersFromQuery(query: AddressQuery): SearchFilters {
  const cents = (key: string) => {
    const price = parseInt(firstValue(query[key]), 10);
    return Number.isNaN(price) ? null : price;
  };
  return {
    priceMin: cents('priceMin'),
    priceMax: cents('priceMax'),
    // Old bookmarked values (excellent, Very Good, poor ...) read as the condition they mean today.
    condition: normalizeConditionFilterValue(firstValue(query.condition)),
    rarity: parseRarityFilterValue(firstValue(query.rarity)),
    category: firstValue(query.category),
    saleStatus: (firstValue(query.saleStatus) || 'all') as SearchFilters['saleStatus'],
    sortBy: (firstValue(query.sortBy) || 'recent') as SearchFilters['sortBy'],
    saleType: firstValue(query.saleType),
    saleSubtype: firstValue(query.saleSubtype),
  };
}

/** Cents as plain dollars: 2000 is "20", 2050 is "20.50". '' when there is no price. */
export function centsToDollars(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return '';
  const cents = Math.round(Number(raw));
  if (!Number.isFinite(cents)) return '';
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/** Typed dollars as whole cents: "20" is "2000". '' when there is no price. */
export function dollarsToCents(raw: string): string {
  const dollars = parseFloat(raw);
  return Number.isFinite(dollars) ? String(Math.round(dollars * 100)) : '';
}

/** What Save Search stores for a query and the filters that are on. */
export function savedFiltersFor(q: string, filters: SearchFilters): SavedSearchFilters {
  const saved: SavedSearchFilters = { q };
  if (filters.category) saved.category = filters.category;
  if (filters.condition) saved.condition = filters.condition;
  if (filters.rarity) saved.rarity = filters.rarity;
  if (filters.saleStatus && filters.saleStatus !== 'all') saved.saleStatus = filters.saleStatus;
  if (filters.saleType) saved.saleType = filters.saleType;
  if (filters.saleSubtype) saved.saleSubtype = filters.saleSubtype;
  if (filters.priceMin !== null) saved.priceMin = filters.priceMin;
  if (filters.priceMax !== null) saved.priceMax = filters.priceMax;
  // Tells these prices from old saved ones, which could be dollars (withPricesInCents in savedSearchController.ts)
  if (filters.priceMin !== null || filters.priceMax !== null) saved.pricesIn = 'cents';
  return saved;
}

/**
 * Build a /search URL from stored filters. Maps the saved filter keys onto the
 * query params that the search page reads (q, priceMin, priceMax, condition,
 * category, rarity, saleStatus, saleType, saleSubtype). Unknown/empty keys are skipped so the link stays clean.
 */
export const buildSearchHref = (filters: SavedSearchFilters): string => {
  const params = new URLSearchParams();
  const q = typeof filters.q === 'string' ? filters.q.trim() : '';
  if (q) params.set('q', q);
  if (filters.category) params.set('category', String(filters.category));
  if (filters.condition) params.set('condition', String(filters.condition));
  const rarity = parseRarityFilterValue(filters.rarity);
  if (rarity) params.set('rarity', rarity);
  if (filters.saleStatus && filters.saleStatus !== 'all') {
    params.set('saleStatus', String(filters.saleStatus));
  }
  if (filters.saleType) params.set('saleType', String(filters.saleType));
  if (filters.saleSubtype) params.set('saleSubtype', String(filters.saleSubtype));
  if (filters.priceMin !== undefined && filters.priceMin !== null && filters.priceMin !== '') {
    params.set('priceMin', String(filters.priceMin));
  }
  if (filters.priceMax !== undefined && filters.priceMax !== null && filters.priceMax !== '') {
    params.set('priceMax', String(filters.priceMax));
  }
  const qs = params.toString();
  return qs ? `/search?${qs}` : '/search';
};

/** The name of a sale type filter. A subtype's name says the type too ("Moving Sale"). '' when there is none. */
export const saleTypeLabel = (saleType?: string, saleSubtype?: string): string => {
  if (saleSubtype) return getSubtypesFor(saleType).find((o) => o.value === saleSubtype)?.label ?? String(saleSubtype);
  if (saleType) return SALE_TYPE_OPTIONS.find((o) => o.value === saleType)?.label ?? String(saleType);
  return '';
};

/** The name of a sale status filter, as the filter panel has it. '' for all sales, and for a status there isn't. */
export const saleStatusLabel = (saleStatus?: string): string =>
  saleStatus === 'active' ? 'Active Now' : saleStatus === 'upcoming' ? 'Upcoming' : '';

/** Human-readable summary of the active filters for display under the name. */
export const describeFilters = (filters: SavedSearchFilters): string => {
  const parts: string[] = [];
  if (filters.q) parts.push(`"${String(filters.q)}"`);
  if (filters.category) parts.push(String(filters.category));
  if (filters.condition) parts.push(conditionFilterLabel(filters.condition));
  const rarity = parseRarityFilterValue(filters.rarity);
  const rarityOption = RARITY_FILTER_OPTIONS.find((option) => option.value === rarity);
  if (rarityOption) parts.push(rarityOption.label);
  if (filters.saleStatus && filters.saleStatus !== 'all') parts.push(String(filters.saleStatus));
  const type = saleTypeLabel(filters.saleType, filters.saleSubtype);
  if (type) parts.push(type);
  const min = centsToDollars(filters.priceMin);
  const max = centsToDollars(filters.priceMax);
  if (min && max) parts.push(`$${min}–$${max}`);
  else if (min) parts.push(`$${min}+`);
  else if (max) parts.push(`up to $${max}`);
  return parts.length ? parts.join(' · ') : 'All sales';
};
