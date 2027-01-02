/**
 * The search page's filters while a shopper uses them: the Items tab and the address follow each other, and the price
 * boxes of the other tabs follow the filters without getting in the way of typing.
 * Run: npm test   (node:test through tsx)
 */
import { newRoot } from './fixtures/miniDom';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import SearchFilterPanel, { type SearchFilters } from '../../components/SearchFilterPanel';
import ItemSearch from '../../components/ItemSearch';
import { filtersFromQuery, useFilterSync, type ItemSearchFilters } from '../../hooks/useItemSearch';
import { panelFiltersFromQuery } from '../searchFilters';

const act = (React as any).act as (run: () => unknown) => Promise<void>;

const queryOf = (href: string) => {
  const query: Record<string, string | string[]> = {};
  const params = new URL(href, 'https://example.test').searchParams;
  params.forEach((_value, key) => {
    const values = params.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  });
  return query;
};

/** The Items tab's filters over an address, as the search page holds them. A push becomes the address when it lands. */
const openItemsTab = async (start: string) => {
  const pushed: string[] = [];
  let filters!: ItemSearchFilters;
  let setFilters!: (next: ItemSearchFilters) => void;
  let setEnabled!: (on: boolean) => void;
  let setAddress!: (href: string) => void;

  const Tab = () => {
    const [value, setValue] = useState(() => filtersFromQuery(queryOf(start)));
    const [enabled, setOn] = useState(true);
    [filters, setFilters, setEnabled] = [value, setValue, setOn];
    useFilterSync(value, enabled, setValue);
    return null;
  };
  const Page = () => {
    const [query, setQuery] = useState(() => queryOf(start));
    setAddress = (href) => setQuery(queryOf(href));
    const [push] = useState(() => (href: string) => { pushed.push(href); return Promise.resolve(true); });
    return React.createElement(RouterContext.Provider, { value: { isReady: true, query, push } as any }, React.createElement(Tab));
  };
  await act(() => createRoot(newRoot() as any).render(React.createElement(Page)));

  return {
    pushed,
    filters: () => filters,
    change: (next: Partial<ItemSearchFilters>) => act(() => setFilters({ ...filters, ...next })),
    enable: (on: boolean) => act(() => setEnabled(on)),
    /** The address becomes this one: a push of ours lands, or the shopper goes Back or searches again. */
    arrive: (href: string) => act(() => setAddress(href)),
  };
};

test('opening the Items tab pushes nothing, however the address spells its filters', async () => {
  for (const href of ['/search?q=chair', '/search?q=chair&condition=excellent&category=art&category=tools&priceMin=abc&offset=x']) {
    assert.deepEqual((await openItemsTab(href)).pushed, []);
  }
});

test('an Items filter goes to the address once, keeps the other keys, and its landing changes nothing', async () => {
  const tab = await openItemsTab('/search?q=chair&saleType=YARD&saleStatus=active&tag=a&tag=b');
  await tab.change({ priceMin: '20.5' });
  const href = '/search?q=chair&saleType=YARD&saleStatus=active&tag=a&tag=b&priceMin=2050';
  assert.deepEqual(tab.pushed, [href]);
  await tab.arrive(href);
  assert.deepEqual(tab.pushed, [href]);
  assert.equal(tab.filters().priceMin, '20.5'); // as typed, not rewritten
});

test('Back and a new search change the Items filters, and nothing is pushed back', async () => {
  const tab = await openItemsTab('/search?q=chair');
  await tab.change({ category: 'tools', sort: 'newest' });
  await tab.arrive(tab.pushed[0]);
  await tab.arrive('/search?q=chair');
  assert.deepEqual([tab.filters().category, tab.filters().sort], ['', 'relevance']);
  await tab.arrive('/search?q=lamp&category=Art&condition=excellent&saleType=YARD');
  assert.deepEqual([tab.filters().q, tab.filters().category, tab.filters().condition], ['lamp', 'Art', 'USED']);
  assert.equal(tab.pushed.length, 1);

  await tab.change({ sort: 'newest' });
  assert.equal(tab.pushed[1], '/search?q=lamp&category=Art&condition=USED&saleType=YARD&sort=newest');
});

test('removing Ending Soon gives the Items tab its own order back, and one the shopper picked stays', async () => {
  const tab = await openItemsTab('/search?q=chair&sortBy=ending_soon&category=art');
  assert.equal(tab.filters().sort, 'ending_soon');
  await tab.arrive('/search?q=chair&category=art');
  assert.deepEqual([tab.filters().sort, tab.filters().category], ['relevance', 'art']);
  assert.deepEqual(tab.pushed, []);

  await tab.arrive('/search?q=chair&sortBy=ending_soon');
  await tab.change({ sort: 'relevance' });
  assert.deepEqual(tab.pushed, ['/search?q=chair&sortBy=ending_soon&sort=relevance']);
  await tab.arrive(tab.pushed[0]);
  await tab.arrive('/search?q=chair&sort=relevance');
  assert.equal(tab.filters().sort, 'relevance');
  assert.equal(tab.pushed.length, 1);
});

test('typing ahead of the address is not undone when the earlier letters land', async () => {
  const tab = await openItemsTab('/search?q=ch');
  await tab.change({ q: 'cha' });
  await tab.change({ q: 'chai' });
  assert.deepEqual(tab.pushed, ['/search?q=cha', '/search?q=chai']);
  await tab.arrive('/search?q=cha');
  assert.equal(tab.filters().q, 'chai');
  await tab.arrive('/search?q=chai');
  assert.equal(tab.filters().q, 'chai');
  assert.equal(tab.pushed.length, 2);
  // The same address again, this time from Back
  await tab.arrive('/search?q=cha');
  assert.equal(tab.filters().q, 'cha');
  assert.equal(tab.pushed.length, 2);
});

test('on another tab the address is left alone', async () => {
  const tab = await openItemsTab('/search?q=chair');
  await tab.enable(false);
  await tab.change({ category: 'tools' });
  await tab.arrive('/search?q=lamp');
  assert.deepEqual(tab.pushed, []);
  assert.equal(tab.filters().q, 'chair');
});

test('a word still being typed on the Items tab does not come back after Back', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const searched: string[] = [];
  const container = newRoot();
  const typing = createRoot(container as any);
  let setValue!: (value: string) => void;
  const Box = () => {
    const [value, set] = useState('ch');
    setValue = set;
    return React.createElement(ItemSearch, { value, onChange: set, onDebouncedChange: (q) => searched.push(q) });
  };
  await act(() => typing.render(React.createElement(Box)));
  const input = container.byId('item-search-input');
  await act(() => input.fire('onChange', { target: { value: 'cha' } }));
  await act(() => mock.timers.tick(300));
  assert.deepEqual(searched, ['cha']);
  await act(() => input.fire('onChange', { target: { value: 'chai' } }));
  await act(() => setValue('cha'));
  await act(() => mock.timers.tick(300));
  assert.deepEqual(searched, ['cha']);
});

/** The filter panel of the All and Sales tabs over filters the test can change. */
const openPanel = async (t: { after: (run: () => void) => void }, query: Record<string, string | string[]> = {}) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const container = newRoot();
  const root = createRoot(container as any);
  const applyTypedPriceRef: { current: (() => void) | null } = { current: null };
  const changes: SearchFilters[] = [];
  let filters!: SearchFilters;
  let setFilters!: (next: SearchFilters) => void;
  const Page = () => {
    [filters, setFilters] = useState<SearchFilters>(() => panelFiltersFromQuery({}));
    const onFiltersChange = (next: SearchFilters) => { changes.push(next); setFilters(next); };
    return React.createElement(SearchFilterPanel, { filters, onFiltersChange, applyTypedPriceRef });
  };
  await act(() => root.render(React.createElement(Page)));
  const follow = (next: Record<string, string | string[]>) => act(() => setFilters(panelFiltersFromQuery(next)));
  if (Object.keys(query).length > 0) await follow(query); // the address is read after the first render
  return {
    changes,
    follow,
    filters: () => filters,
    box: (id: string) => container.byId(id).value,
    options: (id: string) => container.byId(id).options.map((option) => option.childNodes[0].nodeValue),
    selected: (id: string) => container.byId(id).options.filter((option) => option.selected).map((option) => option.childNodes[0].nodeValue),
    enter: (id: string, value: string) => act(() => container.byId(id).fire('onChange', { target: { value } })),
    wait: (ms: number) => act(() => mock.timers.tick(ms)),
    applyTyped: () => act(() => applyTypedPriceRef.current?.()),
    close: () => act(() => root.unmount()),
  };
};

test('the price boxes show the prices of a link, and follow Back', async (t) => {
  const panel = await openPanel(t, { priceMin: '2000', priceMax: '9950' });
  assert.deepEqual([panel.box('price-min'), panel.box('price-max')], ['20', '99.50']);
  await panel.follow({ priceMax: '5000' });
  assert.deepEqual([panel.box('price-min'), panel.box('price-max')], ['', '50']);
  assert.deepEqual(panel.changes, []);
});

test('a price box is left alone while the shopper types, and after', async (t) => {
  const panel = await openPanel(t);
  await panel.enter('price-min', '2');
  await panel.wait(500);
  await panel.enter('price-min', '20.5');
  await panel.follow({ priceMin: '900' }); // the address changes meanwhile
  assert.equal(panel.box('price-min'), '20.5');
  await panel.wait(500);
  assert.equal(panel.filters().priceMin, 2050);
  await panel.follow({ priceMin: '2050' });
  assert.equal(panel.box('price-min'), '20.5');
  await panel.follow({ priceMin: '900' }); // done typing, so Back shows again
  assert.equal(panel.box('price-min'), '9');
});

test('Min, Max and another filter within half a second all count', async (t) => {
  const panel = await openPanel(t);
  await panel.enter('price-min', '20');
  await panel.enter('price-max', '50');
  await panel.enter('category-select', 'Tools');
  await panel.wait(1000);
  assert.equal(panel.changes.length, 1);
  assert.deepEqual([panel.filters().priceMin, panel.filters().priceMax, panel.filters().category], [2000, 5000, 'Tools']);
});

test('a rarity chosen while a price is being typed keeps both', async (t) => {
  const panel = await openPanel(t);
  await panel.enter('price-min', '20');
  await panel.enter('rarity-select', 'LEGENDARY');
  assert.deepEqual([panel.filters().priceMin, panel.filters().rarity], [2000, 'LEGENDARY']);
  await panel.wait(1000);
  assert.equal(panel.changes.length, 1);
  await panel.enter('rarity-select', '');
  assert.deepEqual([panel.filters().priceMin, panel.filters().rarity], [2000, '']);
});

test('opening another tab applies a price still being typed, once', async (t) => {
  const panel = await openPanel(t);
  await panel.applyTyped();
  assert.equal(panel.changes.length, 0);
  await panel.enter('price-min', '20');
  await panel.applyTyped();
  assert.equal(panel.filters().priceMin, 2000);
  await panel.wait(1000);
  assert.equal(panel.changes.length, 1);
});

test('leaving the page drops a price still being typed', async (t) => {
  const panel = await openPanel(t);
  await panel.enter('price-min', '20');
  await panel.close();
  await panel.wait(1000);
  assert.equal(panel.changes.length, 0);
});

test('a category from the Items tab shows on the other tabs', async (t) => {
  const panel = await openPanel(t, { category: 'furniture' });
  assert.deepEqual(panel.selected('category-select'), ['Furniture']);
  assert.equal(panel.options('category-select').filter((name) => name === 'Furniture').length, 1);
  await panel.follow({ category: 'decor' }); // one the panel doesn't list
  assert.deepEqual(panel.selected('category-select'), ['Decor']);
  await panel.follow({});
  assert.deepEqual(panel.selected('category-select'), ['All Categories']);
});
