/**
 * SearchFilterPanel component for advanced search filtering.
 * Displays desktop sidebar and mobile slide-down UI with collapsible filters.
 */
import React, { useState, useRef, useEffect, useImperativeHandle } from 'react';
import { getSubtypesFor, SALE_TYPE_OPTIONS } from '../lib/sale-subtypes';
import { centsToDollars, dollarsToCents } from '../lib/searchFilters';
import { SHOPPER_CONDITION_FILTER_OPTIONS, normalizeConditionFilterValue } from '../lib/shopperCondition';
import { RARITY_FILTER_OPTIONS, parseRarityFilterValue, type RarityFilterValue } from '../lib/rarityFilter';

export interface SearchFilters {
  priceMin: number | null;
  priceMax: number | null;
  condition: string;
  rarity: RarityFilterValue;
  category: string;
  saleStatus: 'all' | 'active' | 'upcoming';
  sortBy: 'recent' | 'price_asc' | 'price_desc' | 'ending_soon';
  saleType: string;
  saleSubtype?: string;
}

interface SearchFilterPanelProps {
  filters: SearchFilters;
  onFiltersChange: (filters: SearchFilters) => void;
  /** Items found. null while that isn't known: the line keeps its room. Left out: no line. */
  resultCount?: number | null;
  categories?: string[];
  isMobile?: boolean;
  /** Set to a function that applies a price still being typed at once, for before the panel goes away. */
  applyTypedPriceRef?: React.Ref<() => void>;
}

const CONDITION_OPTIONS = [{ value: '', label: 'Any' }, ...SHOPPER_CONDITION_FILTER_OPTIONS];

const DEFAULT_CATEGORIES = [
  'Furniture',
  'Clothing',
  'Electronics',
  'Books',
  'Antiques',
  'Tools',
  'Kitchen',
  'Art',
  'Jewelry',
  'Other',
];

const SORT_OPTIONS = [
  { value: 'recent', label: 'Most Recent' },
  { value: 'price_asc', label: 'Price: Low to High' },
  { value: 'price_desc', label: 'Price: High to Low' },
  { value: 'ending_soon', label: 'Ending Soon' },
];

/** What a price box shows for a price in cents. What was typed stays when it already means that price ("20.5"). */
const priceBox = (box: string, cents: number | null) =>
  dollarsToCents(box) === String(cents ?? '') ? box : centsToDollars(cents);

const SearchFilterPanel: React.FC<SearchFilterPanelProps> = ({
  filters,
  onFiltersChange,
  resultCount,
  categories = DEFAULT_CATEGORIES,
  isMobile = false,
  applyTypedPriceRef,
}) => {
  const [isOpen, setIsOpen] = useState(!isMobile);
  const [priceMinInput, setPriceMinInput] = useState(centsToDollars(filters.priceMin));
  const [priceMaxInput, setPriceMaxInput] = useState(centsToDollars(filters.priceMax));
  const debounceTimer = useRef<NodeJS.Timeout | null>(null);
  const typedPrice = useRef<Partial<Pick<SearchFilters, 'priceMin' | 'priceMax'>>>({}); // typed, not in the filters yet
  const latest = useRef({ filters, onFiltersChange });
  latest.current = { filters, onFiltersChange };

  /** Every change goes on top of the filters as they are now, together with a price still being typed. */
  const change = (next: Partial<SearchFilters>) => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    const typed = typedPrice.current;
    typedPrice.current = {};
    latest.current.onFiltersChange({ ...latest.current.filters, ...typed, ...next });
  };

  const applyTypedPrice = () => {
    if (Object.keys(typedPrice.current).length > 0) change({});
  };
  useImperativeHandle(applyTypedPriceRef, () => applyTypedPrice);

  const typePrice = (key: 'priceMin' | 'priceMax', dollars: string) => {
    const cents = dollarsToCents(dollars);
    typedPrice.current[key] = cents ? Math.max(0, Number(cents)) : null;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(applyTypedPrice, 500);
  };

  // The boxes follow the filters (a link, Back, another tab), but not over a price that is being typed
  useEffect(() => {
    if (typedPrice.current.priceMin === undefined) setPriceMinInput((box) => priceBox(box, filters.priceMin));
    if (typedPrice.current.priceMax === undefined) setPriceMaxInput((box) => priceBox(box, filters.priceMax));
  }, [filters.priceMin, filters.priceMax]);

  // A shopper who has left the page isn't brought back by a price they were typing
  useEffect(() => () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
  }, []);

  // Count active filters
  const activeFilterCount = [
    filters.priceMin !== null || filters.priceMax !== null ? 1 : 0,
    filters.condition ? 1 : 0,
    filters.rarity ? 1 : 0,
    filters.category ? 1 : 0,
    filters.saleStatus !== 'all' ? 1 : 0,
    filters.saleType ? 1 : 0,
    filters.saleSubtype ? 1 : 0,
  ].reduce((a, b) => a + b, 0);

  const handlePriceMinChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setPriceMinInput(e.target.value);
    typePrice('priceMin', e.target.value);
  };

  const handlePriceMaxChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setPriceMaxInput(e.target.value);
    typePrice('priceMax', e.target.value);
  };

  const handleConditionChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    change({ condition: e.target.value });
  };

  const handleCategoryChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    change({ category: e.target.value });
  };

  const handleSaleStatusChange = (status: 'all' | 'active' | 'upcoming') => {
    change({ saleStatus: status });
  };

  const handleSortChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    change({ sortBy: e.target.value as any });
  };

  const handleSaleTypeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    change({ saleType: e.target.value, saleSubtype: '' });
  };

  const handleSaleSubtypeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    change({ saleSubtype: e.target.value });
  };

  const handleClearFilters = () => {
    setPriceMinInput('');
    setPriceMaxInput('');
    change({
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
  };

  // The Items tab writes the category as "furniture", and has some that aren't in this list
  const category = categories.find((cat) => cat.toLowerCase() === filters.category.toLowerCase()) ?? filters.category;

  const filterContent = (
    <div className="space-y-6">
      {/* Price Range */}
      <div>
        <h3 className="font-semibold text-warm-900 dark:text-gray-200 mb-3">Price Range</h3>
        <div className="flex gap-2">
          <div className="flex-1">
            <label htmlFor="price-min" className="sr-only">Minimum price</label>
            <input
              id="price-min"
              type="number"
              placeholder="Min $"
              value={priceMinInput}
              onChange={handlePriceMinChange}
              className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
              min="0"
              aria-label="Minimum price"
            />
          </div>
          <div className="flex-1">
            <label htmlFor="price-max" className="sr-only">Maximum price</label>
            <input
              id="price-max"
              type="number"
              placeholder="Max $"
              value={priceMaxInput}
              onChange={handlePriceMaxChange}
              className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
              min="0"
              aria-label="Maximum price"
            />
          </div>
        </div>
      </div>

      {/* Condition */}
      <div>
        <label htmlFor="condition-select" className="font-semibold text-warm-900 dark:text-gray-200 mb-3 block">Condition</label>
        <select
          id="condition-select"
          value={normalizeConditionFilterValue(filters.condition)}
          onChange={handleConditionChange}
          className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
        >
          {CONDITION_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Rarity */}
      <div>
        <label htmlFor="rarity-select" className="font-semibold text-warm-900 dark:text-gray-200 mb-3 block">Item Rarity</label>
        <select
          id="rarity-select"
          value={filters.rarity}
          onChange={(e) => change({ rarity: parseRarityFilterValue(e.target.value) })}
          className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
        >
          <option value="">Any</option>
          {RARITY_FILTER_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Category */}
      <div>
        <label htmlFor="category-select" className="font-semibold text-warm-900 dark:text-gray-200 mb-3 block">Category</label>
        <select
          id="category-select"
          value={category}
          onChange={handleCategoryChange}
          className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
        >
          <option value="">All Categories</option>
          {category && !categories.includes(category) && (
            <option value={category}>{category.charAt(0).toUpperCase() + category.slice(1)}</option>
          )}
          {categories.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>
      </div>

      {/* Sale Type */}
      <div>
        <label htmlFor="saletype-select" className="font-semibold text-warm-900 dark:text-gray-200 mb-3 block">Sale Type</label>
        <select
          id="saletype-select"
          value={filters.saleType}
          onChange={handleSaleTypeChange}
          className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
        >
          {SALE_TYPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Sale Subtype -- only shown when the selected sale type has subtypes */}
      {getSubtypesFor(filters.saleType).length > 0 && (
        <div>
          <label htmlFor="salesubtype-select" className="font-semibold text-warm-900 dark:text-gray-200 mb-3 block">Subtype</label>
          <select
            id="salesubtype-select"
            value={filters.saleSubtype || ''}
            onChange={handleSaleSubtypeChange}
            className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
          >
            <option value="">All Subtypes</option>
            {getSubtypesFor(filters.saleType).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Sale Status */}
      <div>
        <h3 className="font-semibold text-warm-900 dark:text-gray-200 mb-3">Sale Status</h3>
        <div className="space-y-2">
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="radio"
              name="saleStatus"
              checked={filters.saleStatus === 'all'}
              onChange={() => handleSaleStatusChange('all')}
              className="w-4 h-4"
            />
            <span className="text-sm text-warm-900 dark:text-gray-200">All Sales</span>
          </label>
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="radio"
              name="saleStatus"
              checked={filters.saleStatus === 'active'}
              onChange={() => handleSaleStatusChange('active')}
              className="w-4 h-4"
            />
            <span className="text-sm text-warm-900 dark:text-gray-200">Active Now</span>
          </label>
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="radio"
              name="saleStatus"
              checked={filters.saleStatus === 'upcoming'}
              onChange={() => handleSaleStatusChange('upcoming')}
              className="w-4 h-4"
            />
            <span className="text-sm text-warm-900 dark:text-gray-200">Upcoming</span>
          </label>
        </div>
      </div>

      {/* Sort */}
      <div>
        <label htmlFor="sortby-select" className="font-semibold text-warm-900 dark:text-gray-200 mb-3 block">Sort By</label>
        <select
          id="sortby-select"
          value={filters.sortBy}
          onChange={handleSortChange}
          className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm bg-white dark:bg-gray-700 text-warm-900 dark:text-warm-100"
        >
          {SORT_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Clear Filters: always here, hidden while there is nothing to clear, so the panel doesn't jump while it is used */}
      <button
        type="button"
        onClick={handleClearFilters}
        className={`w-full px-4 py-2 border border-warm-300 dark:border-gray-600 hover:bg-warm-100 dark:hover:bg-gray-700 text-warm-700 dark:text-warm-300 font-medium rounded-lg transition-colors text-sm ${activeFilterCount > 0 ? '' : 'invisible'}`}
      >
        Clear Filters
      </button>
    </div>
  );

  const itemsFound = resultCount === null ? '\u00a0' : `${resultCount} item${resultCount !== 1 ? 's' : ''} found`;

  // Desktop sidebar
  if (!isMobile) {
    return (
      <div className="w-64 flex-shrink-0 pr-6">
        <div className="sticky top-24 lg:top-20 max-h-[calc(100vh-7rem)] overflow-y-auto -mx-1 px-1">
          <h2 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-6">Filters</h2>
          {filterContent}
          {resultCount !== undefined && (
            <p className="text-xs text-warm-500 dark:text-warm-400 mt-6">
              {itemsFound}{resultCount !== null && ' with these filters'}
            </p>
          )}
        </div>
      </div>
    );
  }

  // Mobile slide-down panel
  return (
    <div className="mb-6">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="w-full px-4 py-3 bg-white dark:bg-gray-800 border border-warm-300 dark:border-gray-600 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors flex items-center justify-between text-warm-900 dark:text-warm-100 font-medium"
      >
        <div className="flex items-center gap-2">
          <span>Filters</span>
          {activeFilterCount > 0 && (
            <span className="inline-flex items-center justify-center w-5 h-5 bg-amber-600 text-white text-xs rounded-full font-bold">
              {activeFilterCount}
            </span>
          )}
        </div>
        <span className={`transition-transform ${isOpen ? 'rotate-180' : ''}`}>▼</span>
      </button>

      {isOpen && (
        <div className="mt-4 p-4 bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg space-y-4">
          {filterContent}
          {resultCount !== undefined && (
            <p className="text-xs text-warm-500 dark:text-warm-400">
              {itemsFound}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default SearchFilterPanel;
