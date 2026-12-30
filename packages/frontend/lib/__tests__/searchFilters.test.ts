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
import SearchFilterPanel, { type SearchFilters } from '../../components/SearchFilterPanel';
import { filtersFromQuery, itemSearchParams, queryWithItemFilters, type SearchFacets } from '../../hooks/useItemSearch';
import {
  buildSearchHref, centsToDollars, describeFilters, dollarsToCents, panelFiltersFromQuery, savedFiltersFor, saleStatusLabel, setTabParam, tabFromQuery,
} from '../searchFilters';

const NO_FILTERS: SearchFilters = {
  priceMin: null, priceMax: null, condition: '', rarity: '', category: '', saleStatus: 'all', sortBy: 'recent', saleType: '', saleSubtype: '',
};
const NO_SALE_FILTERS = { saleType: '', saleSubtype: '', saleStatus: '', sortBy: '' };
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

test('the Items tab asks for the sale type, subtype and status of the address, and for none when there is none', () => {
  const filters = filtersFromQuery({ q: ' chair ', priceMin: '2000' });
  assert.deepEqual(itemSearchParams(filters, { ...NO_SALE_FILTERS, saleType: 'YARD', saleSubtype: 'moving', saleStatus: 'active' }), {
    limit: 20, offset: 0, q: 'chair', saleType: 'YARD', saleSubtype: 'moving', saleStatus: 'active', priceMin: '20',
  });
  assert.equal(itemSearchParams(filters, { ...NO_SALE_FILTERS, saleStatus: 'upcoming' }).saleStatus, 'upcoming');
  for (const saleStatus of ['', 'all', 'over']) {
    assert.deepEqual(itemSearchParams(filters, { ...NO_SALE_FILTERS, saleStatus }), { limit: 20, offset: 0, q: 'chair', priceMin: '20' });
  }
});

test('beside Ending Soon the Items tab leaves out the sales that are over too, in that order until the shopper picks one', () => {
  const asks = (query: Record<string, string>) => {
    const { notOver, sort } = itemSearchParams(filtersFromQuery(query), { ...NO_SALE_FILTERS, sortBy: query.sortBy ?? '' });
    return { notOver, sort };
  };
  assert.deepEqual(asks({ sortBy: 'ending_soon' }), { notOver: 'true', sort: 'ending_soon' });
  assert.deepEqual(asks({ sortBy: 'ending_soon', sort: 'newest' }), { notOver: 'true', sort: 'newest' });
  assert.deepEqual(asks({ sortBy: 'ending_soon', sort: 'relevance' }), { notOver: 'true', sort: undefined });
  for (const query of [{}, { sortBy: 'price_asc' }, { sort: 'ending_soon' }] as Record<string, string>[]) assert.deepEqual(asks(query), { notOver: undefined, sort: undefined });
});

test('the address holds an Items order only when it is not the one it has by itself', () => {
  const soon = { q: 'chair', sortBy: 'ending_soon' };
  const sortFor = (address: Record<string, string>, sort: any) => queryWithItemFilters(address, { ...filtersFromQuery(address), sort }).get('sort');
  assert.equal(sortFor(soon, 'ending_soon'), null);
  assert.equal(sortFor(soon, 'relevance'), 'relevance'); // picked on purpose
  assert.equal(sortFor({ q: 'chair' }, 'relevance'), null);
  assert.equal(filtersFromQuery({ ...soon, sort: 'relevance' }).sort, 'relevance');
});

test('a sale status is named as in the filter panel, and all sales have no name', () => {
  assert.deepEqual(['active', 'upcoming', 'all', '', 'over', undefined].map(saleStatusLabel), ['Active Now', 'Upcoming', '', '', '', '']);
});

test('the Items tab asks for the rarity of the address, beside the sale filters', () => {
  const asked = itemSearchParams(filtersFromQuery({ q: 'chair', rarity: 'rare_or_legendary', sortBy: 'ending_soon' }), { ...NO_SALE_FILTERS, saleStatus: 'active', sortBy: 'ending_soon' });
  assert.deepEqual(asked, { limit: 20, offset: 0, q: 'chair', rarity: 'RARE_OR_LEGENDARY', saleStatus: 'active', notOver: 'true', sort: 'ending_soon' });
  assert.equal('rarity' in itemSearchParams(filtersFromQuery({ q: 'chair', rarity: 'shiny' }), NO_SALE_FILTERS), false);
});

test('the first value counts for a key that is in the address twice, on every tab', () => {
  const twice = (first: string) => [first, 'x'];
  const address = {
    q: twice('chair'), category: twice('art'), condition: twice('USED'), rarity: twice('RARE'), priceMin: twice('2000'), priceMax: twice('5000'), sort: twice('newest'), offset: twice('20'),
    saleStatus: twice('active'), sortBy: twice('ending_soon'), saleType: twice('YARD'), saleSubtype: twice('moving'),
  };
  assert.deepEqual(filtersFromQuery(address), {
    q: 'chair', category: 'art', condition: 'USED', rarity: 'RARE', priceMin: '20', priceMax: '50', sort: 'newest', offset: 20,
  });
  assert.deepEqual(panelFiltersFromQuery(address), {
    priceMin: 2000, priceMax: 5000, condition: 'USED', rarity: 'RARE', category: 'art', saleStatus: 'active', sortBy: 'ending_soon', saleType: 'YARD', saleSubtype: 'moving',
  });
});

test('the open tab stays in the address, beside every filter', () => {
  assert.deepEqual([tabFromQuery({}), tabFromQuery({ tab: 'items' }), tabFromQuery({ tab: ['sales', 'items'] }), tabFromQuery({ tab: 'maps' })], ['all', 'items', 'sales', 'all']);
  const address = { q: 'chair', saleType: 'YARD', rarity: 'RARE' };
  const items = setTabParam(queryWithItemFilters(address, filtersFromQuery(address)), 'items');
  assert.deepEqual(queryOf(`/search?${items}`), { ...address, tab: 'items' });
  // A filter chosen on the Items tab keeps the tab, and going back to All leaves the filter
  const filtered = queryWithItemFilters(queryOf(`/search?${items}`), { ...filtersFromQuery(address), category: 'tools' });
  assert.equal(filtered.get('tab'), 'items');
  assert.deepEqual(queryOf(`/search?${setTabParam(filtered, 'all')}`), { ...address, category: 'tools' });
});

test('a category from the other tabs is ticked on the Items tab, also one it does not list', () => {
  for (const category of ['Furniture', 'Kitchen']) {
    const html = renderToStaticMarkup(
      React.createElement(FilterSidebar, { filters: filtersFromQuery({ category }), facets: null, onChange: () => undefined, onClear: () => undefined }),
    );
    assert.equal((html.match(/checked=""/g) || []).length, 1, category);
  }
});

const sidebar = (query: Record<string, string>, facets: SearchFacets | null = null, more: { facetsAreOld?: boolean; endingSoon?: boolean } = {}) =>
  renderToStaticMarkup(
    React.createElement(FilterSidebar, {
      filters: filtersFromQuery(query), facets, ...more, onChange: () => undefined, onClear: () => undefined, mobileOpen: true, onMobileClose: () => undefined,
    }),
  );
const panel = (filters: Partial<SearchFilters>, resultCount?: number | null) =>
  renderToStaticMarkup(
    React.createElement(SearchFilterPanel, { filters: { ...NO_FILTERS, ...filters }, onFiltersChange: () => undefined, resultCount }),
  );
/** The tags of some markup, without what they say or how they look. */
const shape = (html: string) => (html.match(/<\/?[a-z0-9]+/g) || []).join('');

test('the clear button is always in the markup, and only hidden while there is nothing to clear', () => {
  const clear = (html: string) => Array.from(html.matchAll(/<button type="button" class="([^"]*)">Clear (?:all filters|Filters)</g)).map((m) => m[1].split(' ').includes('invisible'));
  assert.deepEqual(clear(sidebar({})), [true, true]); // the sidebar and the drawer
  assert.deepEqual(clear(panel({})), [true]);
  for (const one of ['priceMin', 'priceMax', 'category', 'condition', 'rarity']) assert.deepEqual(clear(sidebar({ [one]: one === 'condition' ? 'USED' : one === 'rarity' ? 'RARE' : '100' })), [false, false], one);
  for (const one of [{ priceMin: 0 }, { priceMax: 100 }, { category: 'Art' }, { condition: 'USED' }, { rarity: 'LEGENDARY' as const }, { saleStatus: 'active' as const }, { saleType: 'YARD' }]) assert.deepEqual(clear(panel(one)), [false]);
});

test('a typed price adds nothing to a panel and takes nothing out of it', () => {
  assert.equal(shape(sidebar({ priceMin: '2000', priceMax: '5000' })), shape(sidebar({})));
  assert.equal(shape(panel({ priceMin: 2000, priceMax: 5000 }, null)), shape(panel({}, 12))); // null: the new count is on its way
});

test('the panel says how many items there are, keeps the room while it waits, and says nothing where items are not looked for', () => {
  assert.match(panel({}, 12), />12 items found with these filters</);
  assert.match(panel({}, 1), />1 item found with these filters</);
  assert.match(panel({}, null), /<p class="[^"]*">\u00a0<\/p>/);
  assert.doesNotMatch(panel({}), /found|\u00a0/);
});

test('each filter shows what ticking it would find: longer names added up, 0 for none, nothing before the counts are there', () => {
  const facets: SearchFacets = {
    categories: [{ name: 'Collectibles', count: 5 }, { name: 'Collectibles:Comics', count: 20 }, { name: 'Home & Garden:Lamps', count: 7 }, { name: 'Articles', count: 3 }],
    conditions: [{ name: 'USED', count: 32 }, { name: 'Very Good', count: 3 }], // a tick on Used does not find the last one
    priceRange: null,
  };
  const counts = (html: string) => Object.fromEntries(Array.from(html.matchAll(/<span class="flex-1[^>]*>([^<]+)<\/span>(?:<span[^>]*>(\d+)<)?/g)).map((m) => [m[1], m[2]]));
  const shown = counts(sidebar({}, facets));
  assert.deepEqual([shown.Collectibles, shown.Home, shown.Art, shown.Clothing], ['25', '7', '0', '0']);
  assert.deepEqual([shown.Used, shown.New], ['32', '0']);
  assert.ok('Legendary' in shown && shown.Legendary === undefined); // the server counts no rarities
  assert.deepEqual(Array.from(new Set(Object.values(counts(sidebar({}))))), [undefined]);
});

test('counts of the search before are faded and not read out, and nothing moves for them', () => {
  const facets: SearchFacets = { categories: [{ name: 'Home', count: 7 }], conditions: [{ name: 'USED', count: 32 }], priceRange: null };
  const countTags = (html: string) => Array.from(html.matchAll(/<span class="text-xs[^"]*"[^>]*>\d+</g)).map((m) => m[0]);
  const [now, old] = [sidebar({}, facets), sidebar({}, facets, { facetsAreOld: true })];
  assert.equal(countTags(old).length, countTags(now).length);
  assert.ok(countTags(old).length > 0);
  for (const tag of countTags(old)) assert.match(tag, /opacity-30.*aria-hidden="true"/);
  for (const tag of countTags(now)) assert.doesNotMatch(tag, /opacity-30|aria-hidden/);
  assert.equal(shape(old), shape(now));
  assert.equal(old.replace(/<[^>]*>/g, ''), now.replace(/<[^>]*>/g, ''));
});

test('the sidebar offers the order Ending Soon only while the other tabs have it', () => {
  const orders = (html: string) => Array.from(html.matchAll(/<option value="([^"]*)"( selected="")?/g)).map((m) => m[1] + (m[2] ? '*' : ''));
  assert.ok(!orders(sidebar({})).join().includes('ending_soon'));
  assert.ok(orders(sidebar({ sortBy: 'ending_soon' }, null, { endingSoon: true })).includes('ending_soon*'));
  assert.ok(orders(sidebar({ sortBy: 'ending_soon', sort: 'newest' }, null, { endingSoon: true })).includes('newest*'));
});

test('Save Search stores every filter that narrows the search, prices in cents, and the re-run link gives them back', () => {
  const filters: SearchFilters = {
    ...NO_FILTERS, priceMin: 2000, priceMax: 9950, condition: 'USED', rarity: 'LEGENDARY', category: 'Furniture', saleStatus: 'active', saleType: 'YARD', saleSubtype: 'moving',
  };
  const saved = savedFiltersFor('oak chair', filters);
  assert.deepEqual(saved, {
    q: 'oak chair', category: 'Furniture', condition: 'USED', rarity: 'LEGENDARY', saleStatus: 'active', saleType: 'YARD', saleSubtype: 'moving', priceMin: 2000, priceMax: 9950, pricesIn: 'cents',
  });
  assert.deepEqual(queryOf(buildSearchHref(saved)), {
    q: 'oak chair', category: 'Furniture', condition: 'USED', rarity: 'LEGENDARY', saleStatus: 'active', saleType: 'YARD', saleSubtype: 'moving', priceMin: '2000', priceMax: '9950',
  });
  assert.deepEqual(savedFiltersFor('chair', NO_FILTERS), { q: 'chair' });
});

test('a row saved before still opens the same search, whichever page saved it', () => {
  assert.equal(buildSearchHref({ q: 'lamp', priceMin: 2000 }), '/search?q=lamp&priceMin=2000');
  assert.equal(buildSearchHref({ q: 'lamp', dateFilter: 'all', saleType: 'YARD' }), '/search?q=lamp&saleType=YARD');
  assert.equal(buildSearchHref({ q: 'lamp', rarity: 'shiny' }), '/search?q=lamp');
  assert.equal(buildSearchHref({}), '/search');
});

test('the saved list shows prices in dollars and names the sale type', () => {
  assert.equal(describeFilters({ q: 'lamp', priceMin: 2000, priceMax: 9950 }), '"lamp" \u00b7 $20\u2013$99.50');
  assert.equal(describeFilters({ priceMin: '2000' }), '$20+');
  assert.equal(describeFilters({ priceMax: 5000 }), 'up to $50');
  assert.equal(describeFilters({ q: 'lamp', rarity: 'LEGENDARY', priceMin: 500 }), '"lamp" \u00b7 Legendary \u00b7 $5+');
  assert.equal(describeFilters({ rarity: 'nope' }), 'All sales');
  assert.equal(describeFilters({ saleType: 'RETAIL' }), 'Resale');
  assert.equal(describeFilters({ saleType: 'YARD', saleSubtype: 'moving' }), 'Moving Sale');
  assert.equal(describeFilters({}), 'All sales');
});
