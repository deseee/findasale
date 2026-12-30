/**
 * One set of filters across the search page: the /search address, the Items tab, Save Search and the re-run link.
 * Prices in the address and in a saved search are cents on every tab; the Items tab and its API take dollars.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import FilterSidebar from '../../components/FilterSidebar';
import type { SearchFilters } from '../../components/SearchFilterPanel';
import { filtersFromQuery, queryWithItemFilters } from '../../hooks/useItemSearch';
import { buildSearchHref, centsToDollars, describeFilters, dollarsToCents, savedFiltersFor } from '../searchFilters';

const NO_FILTERS: SearchFilters = {
  priceMin: null, priceMax: null, condition: '', category: '', saleStatus: 'all', sortBy: 'recent', saleType: '', saleSubtype: '',
};
const queryOf = (href: string) => Object.fromEntries(new URL(href, 'https://example.test').searchParams);

test('cents and dollars convert both ways, and no price stays no price', () => {
  assert.deepEqual(['2000', 2050, '0', 5].map(centsToDollars), ['20', '20.50', '0', '0.05']);
  assert.deepEqual([undefined, null, '', 'abc'].map(centsToDollars), ['', '', '', '']);
  assert.deepEqual(['20', '20.5', '19.99', '0', '', 'abc'].map(dollarsToCents), ['2000', '2050', '1999', '0', '', '']);
});

test('the Items tab reads the cents in the address as dollars', () => {
  const filters = filtersFromQuery({ q: 'chair', priceMin: '2000', priceMax: '9950' });
  assert.equal(filters.priceMin, '20');
  assert.equal(filters.priceMax, '99.50');
});

test('Min $20 on the Items tab is 2000 in the address, and $20 again after a reload', () => {
  const params = queryWithItemFilters({ q: 'chair' }, { ...filtersFromQuery({ q: 'chair' }), priceMin: '20' });
  assert.equal(params.get('priceMin'), '2000');
  assert.equal(filtersFromQuery(Object.fromEntries(params)).priceMin, '20');
});

test('changing an Items tab filter keeps the address keys of the other tabs', () => {
  const address = { q: 'chair', saleType: 'YARD', saleSubtype: 'moving', saleStatus: 'active', sortBy: 'ending_soon', tag: ['a', 'b'] };
  const params = queryWithItemFilters(address, { ...filtersFromQuery(address), category: 'tools', sort: 'newest', offset: 20 });
  assert.equal(
    params.toString(),
    'q=chair&saleType=YARD&saleSubtype=moving&saleStatus=active&sortBy=ending_soon&tag=a&tag=b&category=tools&sort=newest&offset=20',
  );
});

test('clearing the Items tab filters takes only those keys out of the address', () => {
  const address = { q: 'chair', category: 'tools', condition: 'USED', priceMin: '2000', priceMax: '5000', sort: 'newest', offset: '20', saleType: 'YARD' };
  assert.equal(queryWithItemFilters(address, filtersFromQuery({ q: 'chair' })).toString(), 'q=chair&saleType=YARD');
});

test('a category from the other tabs is ticked on the Items tab', () => {
  const html = renderToStaticMarkup(
    React.createElement(FilterSidebar, { filters: filtersFromQuery({ category: 'Furniture' }), facets: null, onChange: () => undefined, onClear: () => undefined }),
  );
  assert.equal((html.match(/checked=""/g) || []).length, 1);
});

test('Save Search stores every filter that narrows the search, prices in cents, and the re-run link gives them back', () => {
  const filters: SearchFilters = {
    ...NO_FILTERS, priceMin: 2000, priceMax: 9950, condition: 'USED', category: 'Furniture', saleStatus: 'active', saleType: 'YARD', saleSubtype: 'moving',
  };
  const saved = savedFiltersFor('oak chair', filters);
  assert.deepEqual(saved, {
    q: 'oak chair', category: 'Furniture', condition: 'USED', saleStatus: 'active', saleType: 'YARD', saleSubtype: 'moving', priceMin: 2000, priceMax: 9950,
  });
  assert.deepEqual(queryOf(buildSearchHref(saved)), {
    q: 'oak chair', category: 'Furniture', condition: 'USED', saleStatus: 'active', saleType: 'YARD', saleSubtype: 'moving', priceMin: '2000', priceMax: '9950',
  });
  assert.deepEqual(savedFiltersFor('chair', NO_FILTERS), { q: 'chair' });
});

test('a row saved before still opens the same search, whichever page saved it', () => {
  assert.equal(buildSearchHref({ q: 'lamp', priceMin: 2000 }), '/search?q=lamp&priceMin=2000');
  assert.equal(buildSearchHref({ q: 'lamp', dateFilter: 'all', saleType: 'YARD' }), '/search?q=lamp&saleType=YARD');
  assert.equal(buildSearchHref({}), '/search');
});

test('the saved list shows prices in dollars and names the sale type', () => {
  assert.equal(describeFilters({ q: 'lamp', priceMin: 2000, priceMax: 9950 }), '"lamp" \u00b7 $20\u2013$99.50');
  assert.equal(describeFilters({ priceMin: '2000' }), '$20+');
  assert.equal(describeFilters({ priceMax: 5000 }), 'up to $50');
  assert.equal(describeFilters({ saleType: 'RETAIL' }), 'Resale');
  assert.equal(describeFilters({ saleType: 'YARD', saleSubtype: 'moving' }), 'Moving Sale');
  assert.equal(describeFilters({}), 'All sales');
});
