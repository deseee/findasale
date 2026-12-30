/**
 * The filters of a /search address and of a saved search. Prices in both are whole cents, on every tab; people type
 * and read dollars. Pure module: no React state, no side effects.
 */
import { SALE_TYPE_OPTIONS, type SearchFilters } from '../components/SearchFilterPanel';
import { conditionFilterLabel } from './shopperCondition';
import { getSubtypesFor } from './sale-subtypes';

// Mirrors the JSON in the SavedSearch model (packages/database/prisma/schema.prisma).
export interface SavedSearchFilters {
  q?: string;
  category?: string;
  radius?: number;
  lat?: number;
  lng?: number;
  priceMin?: number | string | null; // cents
  priceMax?: number | string | null; // cents
  condition?: string;
  saleStatus?: string;
  saleType?: string;
  saleSubtype?: string;
  dateFrom?: string;
  dateTo?: string;
  // Tolerant of legacy shapes that may have stored other keys.
  [key: string]: unknown;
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
  if (filters.saleStatus && filters.saleStatus !== 'all') saved.saleStatus = filters.saleStatus;
  if (filters.saleType) saved.saleType = filters.saleType;
  if (filters.saleSubtype) saved.saleSubtype = filters.saleSubtype;
  if (filters.priceMin !== null) saved.priceMin = filters.priceMin;
  if (filters.priceMax !== null) saved.priceMax = filters.priceMax;
  return saved;
}

/**
 * Build a /search URL from stored filters. Maps the saved filter keys onto the
 * query params that the search page reads (q, priceMin, priceMax, condition,
 * category, saleStatus, saleType, saleSubtype). Unknown/empty keys are skipped so the link stays clean.
 */
export const buildSearchHref = (filters: SavedSearchFilters): string => {
  const params = new URLSearchParams();
  const q = typeof filters.q === 'string' ? filters.q.trim() : '';
  if (q) params.set('q', q);
  if (filters.category) params.set('category', String(filters.category));
  if (filters.condition) params.set('condition', String(filters.condition));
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

/** Human-readable summary of the active filters for display under the name. */
export const describeFilters = (filters: SavedSearchFilters): string => {
  const parts: string[] = [];
  if (filters.q) parts.push(`"${String(filters.q)}"`);
  if (filters.category) parts.push(String(filters.category));
  if (filters.condition) parts.push(conditionFilterLabel(filters.condition));
  if (filters.saleStatus && filters.saleStatus !== 'all') parts.push(String(filters.saleStatus));
  const { saleType, saleSubtype } = filters;
  // A subtype's name says the type too ("Moving Sale")
  if (saleSubtype) parts.push(getSubtypesFor(saleType).find((o) => o.value === saleSubtype)?.label ?? String(saleSubtype));
  else if (saleType) parts.push(SALE_TYPE_OPTIONS.find((o) => o.value === saleType)?.label ?? String(saleType));
  const min = centsToDollars(filters.priceMin);
  const max = centsToDollars(filters.priceMax);
  if (min && max) parts.push(`$${min}–$${max}`);
  else if (min) parts.push(`$${min}+`);
  else if (max) parts.push(`up to $${max}`);
  return parts.length ? parts.join(' · ') : 'All sales';
};
