/**
 * The filters of the search page as they stand in its address and in a saved search. Prices are whole cents in both, the
 * unit GET /api/search takes; the Items tab and what people read are in dollars.
 */
import { conditionFilterLabel } from './shopperCondition';
import { RARITY_FILTER_OPTIONS, parseRarityFilterValue } from './rarityFilter';

export function dollarsToCents(dollars: string): number | null {
  const amount = dollars.trim() === '' ? NaN : Number(dollars);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

export function centsToDollars(cents: unknown): string {
  const amount = typeof cents === 'number' || (typeof cents === 'string' && cents.trim() !== '') ? Number(cents) : NaN;
  return Number.isFinite(amount) ? String(amount / 100) : '';
}

/** Mirrors SavedSearch.filters (Json) in packages/database/prisma/schema.prisma. */
export interface SavedSearchFilters {
  q?: string;
  category?: string;
  radius?: number;
  lat?: number;
  lng?: number;
  priceMin?: number | string | null;
  priceMax?: number | string | null;
  condition?: string;
  rarity?: string;
  saleStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  // Tolerant of legacy shapes that may have stored other keys.
  [key: string]: unknown;
}

const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

/** What to store for a search: only the filters that are on. */
export function filtersToSave(filters: SavedSearchFilters): SavedSearchFilters {
  const { q, category, condition, rarity, priceMin, priceMax } = filters;
  const saleStatus = filters.saleStatus === 'all' ? '' : filters.saleStatus;
  const wanted: SavedSearchFilters = { q, category, condition, rarity, saleStatus, priceMin, priceMax };
  return Object.fromEntries(Object.entries(wanted).filter(([, value]) => isSet(value)));
}

/** The search page with the stored filters on. Unknown and empty ones are left out so the link stays clean. */
export function savedSearchHref(filters: SavedSearchFilters): string {
  const saved = filtersToSave({
    ...filters,
    q: typeof filters.q === 'string' ? filters.q.trim() : '',
    rarity: parseRarityFilterValue(filters.rarity),
  });
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(saved)) params.set(key, String(value));
  const qs = params.toString();
  return qs ? `/search?${qs}` : '/search';
}

const price = (cents: unknown): string => {
  const dollars = Number(centsToDollars(cents));
  return `$${Number.isInteger(dollars) ? dollars : dollars.toFixed(2)}`;
};

/** Human-readable summary of the active filters for display under the name. */
export function describeSavedSearch(filters: SavedSearchFilters): string {
  const parts: string[] = [];
  if (filters.q) parts.push(`"${String(filters.q)}"`);
  if (filters.category) parts.push(String(filters.category));
  if (filters.condition) parts.push(conditionFilterLabel(filters.condition));
  const rarity = parseRarityFilterValue(filters.rarity);
  const rarityOption = RARITY_FILTER_OPTIONS.find((option) => option.value === rarity);
  if (rarityOption) parts.push(rarityOption.label);
  if (filters.saleStatus && filters.saleStatus !== 'all') parts.push(String(filters.saleStatus));
  const hasMin = isSet(filters.priceMin);
  const hasMax = isSet(filters.priceMax);
  if (hasMin && hasMax) parts.push(`${price(filters.priceMin)} to ${price(filters.priceMax)}`);
  else if (hasMin) parts.push(`${price(filters.priceMin)}+`);
  else if (hasMax) parts.push(`up to ${price(filters.priceMax)}`);
  return parts.length ? parts.join(' · ') : 'All sales';
}
