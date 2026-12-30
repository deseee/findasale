/**
 * FilterSidebar — Sprint 4b
 * Desktop sticky sidebar + mobile drawer for item search filters.
 * Driven by facet data returned by GET /api/items/search.
 */
import React from 'react';
import { SearchFacets, ItemSearchFilters } from '../hooks/useItemSearch';
import { countInCategory } from '../lib/categoryMatch';
import { SHOPPER_CONDITION_FILTER_OPTIONS, normalizeConditionFilterValue } from '../lib/shopperCondition';
import { RARITY_FILTER_OPTIONS } from '../lib/rarityFilter';
import { formatCategoryLabel } from '../lib/itemConstants';

const CATEGORIES = [
  'furniture', 'decor', 'vintage', 'textiles', 'collectibles',
  'art', 'antiques', 'jewelry', 'books', 'tools',
  'electronics', 'clothing', 'home', 'other',
];

const SORT_OPTIONS: { value: ItemSearchFilters['sort']; label: string }[] = [
  { value: 'relevance', label: 'Relevance' },
  { value: 'newest', label: 'Newest First' },
  { value: 'price_asc', label: 'Price: Low → High' },
  { value: 'price_desc', label: 'Price: High → Low' },
];
/** Offered while it is chosen on the other tabs, where it also leaves out the sales that are over. */
const ENDING_SOON = { value: 'ending_soon' as const, label: 'Ending Soon' };

interface FilterSidebarProps {
  filters: ItemSearchFilters;
  facets: SearchFacets | null;
  /** The counts are for the search before this one: shown faded, in the same room, until the new ones are there. */
  facetsAreOld?: boolean;
  /** Offer the order "Ending Soon". */
  endingSoon?: boolean;
  onChange: (next: Partial<ItemSearchFilters>) => void;
  onClear: () => void;
  /** Mobile: whether the drawer is open */
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}

/** What ticking this choice would find. null while the counts are not there yet; none found is 0. */
function countFor(
  facets: SearchFacets | null,
  type: 'categories' | 'conditions',
  name: string,
): number | null {
  if (!facets) return null;
  if (type === 'categories') return countInCategory(facets.categories, name);
  // The server has already added the older condition words to these names
  return facets.conditions.find((f) => f.name === name)?.count ?? 0;
}

const CheckRow = ({
  label,
  value,
  selected,
  count,
  countIsOld,
  onToggle,
}: {
  label: string;
  value: string;
  selected: boolean;
  count: number | null;
  countIsOld: boolean;
  onToggle: () => void;
}) => (
  <label className="flex items-center gap-2 cursor-pointer py-1 group">
    <input
      type="checkbox"
      checked={selected}
      onChange={onToggle}
      className="w-4 h-4 rounded border-warm-300 dark:border-gray-600 text-amber-600 focus:ring-amber-500"
    />
    <span className="flex-1 text-sm text-warm-800 dark:text-gray-200 group-hover:text-warm-900 dark:group-hover:text-gray-100">
      {label}
    </span>
    {count !== null && (
      <span
        className={`text-xs text-warm-600 dark:text-gray-400 transition-opacity ${countIsOld ? 'opacity-30' : ''}`}
        aria-hidden={countIsOld || undefined}
      >
        {count}
      </span>
    )}
  </label>
);

const FiltersContent = ({ filters, facets, facetsAreOld = false, endingSoon, onChange, onClear }: Omit<FilterSidebarProps, 'mobileOpen' | 'onMobileClose'>) => {
  const hasActiveFilters =
    filters.category || filters.condition || filters.rarity || filters.priceMin || filters.priceMax;
  // The other tabs write the category as "Furniture", and have some that aren't in this list
  const category = filters.category.toLowerCase();
  const categories = !category || CATEGORIES.includes(category) ? CATEGORIES : [...CATEGORIES, category];

  return (
    <div className="space-y-5">
      {/* Sort */}
      <div>
        <label htmlFor="item-sort" className="block text-sm font-semibold text-warm-900 dark:text-gray-200 mb-2">
          Sort by
        </label>
        <select
          id="item-sort"
          value={filters.sort}
          onChange={(e) => onChange({ sort: e.target.value as ItemSearchFilters['sort'], offset: 0 })}
          className="w-full text-sm border border-warm-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-800 text-warm-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-amber-500"
        >
          {(endingSoon ? [...SORT_OPTIONS, ENDING_SOON] : SORT_OPTIONS).map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </div>

      <hr className="border-warm-100 dark:border-gray-700" />

      {/* Category */}
      <div>
        <p className="text-sm font-semibold text-warm-900 dark:text-gray-200 mb-2">Category</p>
        {categories.map((cat) => {
          const selected = category === cat;
          return (
            <CheckRow
              key={cat}
              label={formatCategoryLabel(cat)}
              value={cat}
              selected={selected}
              count={countFor(facets, 'categories', cat)}
              countIsOld={facetsAreOld}
              onToggle={() => onChange({ category: selected ? '' : cat, offset: 0 })}
            />
          );
        })}
      </div>

      <hr className="border-warm-100 dark:border-gray-700" />

      {/* Condition */}
      <div>
        <p className="text-sm font-semibold text-warm-900 dark:text-gray-200 mb-2">Condition</p>
        {SHOPPER_CONDITION_FILTER_OPTIONS.map((opt) => {
          // An old bookmarked value (excellent, Very Good, poor ...) selects the condition it stands for today.
          const selected = normalizeConditionFilterValue(filters.condition) === opt.value;
          return (
            <CheckRow
              key={opt.value}
              label={opt.label}
              value={opt.value}
              selected={selected}
              count={countFor(facets, 'conditions', opt.value)}
              countIsOld={facetsAreOld}
              onToggle={() => onChange({ condition: selected ? '' : opt.value, offset: 0 })}
            />
          );
        })}
      </div>

      <hr className="border-warm-100 dark:border-gray-700" />

      {/* Rarity */}
      <div>
        <p className="text-sm font-semibold text-warm-900 dark:text-gray-200 mb-2">Rarity</p>
        {RARITY_FILTER_OPTIONS.map((opt) => (
          <CheckRow
            key={opt.value}
            label={opt.label}
            value={opt.value}
            selected={filters.rarity === opt.value}
            count={null}
            countIsOld={false}
            onToggle={() => onChange({ rarity: filters.rarity === opt.value ? '' : opt.value, offset: 0 })}
          />
        ))}
      </div>

      <hr className="border-warm-100 dark:border-gray-700" />

      {/* Price range */}
      <div>
        <p className="text-sm font-semibold text-warm-900 dark:text-gray-200 mb-2">Price Range</p>
        <div className="flex items-center gap-2">
          <input
            type="number"
            min={0}
            placeholder="Min"
            value={filters.priceMin}
            aria-label="Min" onChange={(e) => onChange({ priceMin: e.target.value, offset: 0 })}

            className="w-full text-sm border border-warm-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 text-warm-800 dark:text-gray-200 placeholder-warm-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-amber-500"
          />
          <span className="text-warm-600 dark:text-gray-400 text-sm">–</span>
          <input
            type="number"
            min={0}
            placeholder="Max"
            value={filters.priceMax}
            aria-label="Max" onChange={(e) => onChange({ priceMax: e.target.value, offset: 0 })}

            className="w-full text-sm border border-warm-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 text-warm-800 dark:text-gray-200 placeholder-warm-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-amber-500"
          />
        </div>
      </div>

      {/* Clear: always here, hidden while there is nothing to clear. If it came and went, the panel would jump under
          the pointer and the next click would land on something else. */}
      <button
        type="button"
        onClick={onClear}
        className={`w-full text-sm text-amber-700 hover:text-amber-900 dark:text-amber-300 dark:hover:text-amber-200 underline text-left transition-colors ${hasActiveFilters ? '' : 'invisible'}`}
      >
        Clear all filters
      </button>
    </div>
  );
};

const FilterSidebar: React.FC<FilterSidebarProps> = ({
  mobileOpen,
  onMobileClose,
  ...content
}) => (
  <>
    {/* Desktop: sticky sidebar */}
    <aside
      className="hidden md:block w-56 flex-shrink-0"
      aria-label="Search filters"
    >
      <div className="sticky top-24 lg:top-20 max-h-[calc(100vh-7rem)] overflow-y-auto bg-white dark:bg-gray-800 rounded-xl border border-warm-100 dark:border-gray-700 p-4 shadow-sm">
        <p className="text-base font-bold text-warm-900 dark:text-gray-200 mb-4">Filters</p>
        <FiltersContent {...content} />
      </div>
    </aside>

    {/* Mobile: full-screen drawer */}
    {mobileOpen && (
      <div
        className="fixed inset-0 z-50 flex flex-col md:hidden"
        role="dialog"
        aria-modal="true"
        aria-label="Search filters"
      >
        {/* Backdrop */}
        <div
          className="absolute inset-0 bg-black/40"
          onClick={onMobileClose}
          aria-hidden="true"
        />
        {/* Drawer */}
        <div className="relative mt-auto bg-white dark:bg-gray-800 rounded-t-2xl max-h-[90vh] flex flex-col">
          <div className="flex items-center justify-between px-4 py-3 border-b border-warm-100 dark:border-gray-700">
            <p className="text-base font-bold text-warm-900 dark:text-gray-200">Filters</p>
            <button
              onClick={onMobileClose}
              aria-label="Close filters"
              className="p-2 text-warm-500 dark:text-gray-400 hover:text-warm-900 dark:hover:text-gray-200 transition-colors"
            >
              ✕
            </button>
          </div>
          <div className="overflow-y-auto px-4 py-4 flex-1">
            <FiltersContent {...content} />
          </div>
          <div className="px-4 py-3 border-t border-warm-100 dark:border-gray-700">
            <button
              onClick={onMobileClose}
              className="w-full bg-amber-600 hover:bg-amber-700 text-white font-semibold py-3 rounded-xl transition-colors"
            >
              Show Results
            </button>
          </div>
        </div>
      </div>
    )}
  </>
);

export default FilterSidebar;
