/**
 * The search page as a whole, with the answers of the server given: Ending Soon goes along to the Items tab and can be
 * removed there, and counts of the search before are not shown as current.
 * Run: npm test   (node:test through tsx)
 */
import { newRoot } from './fixtures/miniDom';
import { queries } from './fixtures/queryAnswers';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import SearchPage from '../../pages/search';

const act = (React as any).act as (run: () => unknown) => Promise<void>;
type Node = ReturnType<typeof newRoot>;
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem: () => undefined },
  self: { setTimeout: () => 0, clearTimeout: () => undefined }, // a link waits for an idle moment, which never comes
});
const textOf = (node: Node): string => node.nodeValue + node.childNodes.map(textOf).join('');

const openSearch = async (start: string, items: Record<string, unknown> = {}) => {
  const answer = { data: { data: [], total: 37, limit: 20, offset: 0, facets: { categories: [{ name: 'Home', count: 7 }], conditions: [], priceRange: null } }, isLoading: false, ...items };
  queries.answer = ({ queryKey }) =>
    queryKey[0] === 'itemSearch' ? answer
      : queryKey[0] === 'search-pages' ? { data: { pages: [{ sales: [], items: [{ id: 'a', title: 'Lamp', photoUrls: [] }], totalItems: 37 }] }, isLoading: false }
        : { data: undefined, isLoading: false };
  const queryOf = (href: string) => Object.fromEntries(new URL(href, 'https://example.test').searchParams);
  const pushed: string[] = [];
  const replaced: string[] = [];
  const Page = () => {
    const [href, setHref] = useState(start);
    const [push] = useState(() => (to: string) => { pushed.push(to); setHref(to); return Promise.resolve(true); });
    const [replace] = useState(() => (to: string) => { replaced.push(to); setHref(to); return Promise.resolve(true); });
    const [routers] = useState(() => new Map<string, unknown>());
    if (!routers.has(href)) routers.set(href, { isReady: true, query: queryOf(href), asPath: href, push, replace, prefetch: () => Promise.resolve() });
    return React.createElement(RouterContext.Provider, { value: routers.get(href) as any }, React.createElement(SearchPage));
  };
  const container = newRoot();
  await act(() => createRoot(container as any).render(React.createElement(Page)));
  const buttons = (label: RegExp) => container.all((node) => node.nodeName === 'BUTTON' && label.test(textOf(node)));
  return {
    pushed,
    replaced,
    container,
    buttons,
    press: (label: RegExp) => act(() => { queries.asked = []; buttons(label)[0].fire('onClick', {}); }),
    /** What the Items tab asked for last. */
    asked: () => queries.asked.filter(({ queryKey }) => queryKey[0] === 'itemSearch').at(-1).queryKey[2],
  };
};

test('See all items beside Ending Soon opens the same items in that order, and removing it drops only that', async () => {
  const page = await openSearch('/search?q=lamp&sortBy=ending_soon&saleStatus=active&category=art');
  await page.press(/^See all 37 items$/);
  assert.deepEqual(page.asked(), { limit: 20, offset: 0, q: 'lamp', category: 'art', saleStatus: 'active', notOver: 'true', sort: 'ending_soon' });
  assert.equal(page.buttons(/^Active Now$/).length, 1);
  assert.deepEqual(page.replaced, ['/search?q=lamp&sortBy=ending_soon&saleStatus=active&category=art&tab=items']); // a reload comes back to it

  await page.press(/^Ending Soon$/);
  assert.deepEqual(page.pushed, ['/search?q=lamp&category=art&saleStatus=active&tab=items']);
  assert.deepEqual(page.asked(), { limit: 20, offset: 0, q: 'lamp', category: 'art', saleStatus: 'active' });
  assert.equal(page.buttons(/^Ending Soon$/).length, 0);
  assert.equal(page.buttons(/^Active Now$/).length, 1);
});

test('while the next results load, the counts of the search before are faded and keep their room', async () => {
  const faded = async (isPlaceholderData: boolean) => {
    const page = await openSearch('/search?q=lamp', { isPlaceholderData });
    await page.press(/^items/);
    const tab = page.buttons(/^items/)[0];
    assert.equal(textOf(tab), 'items (37)');
    const counts = [tab.childNodes.at(-1)!, ...page.container.all((node) => node.nodeName === 'SPAN' && /^text-xs text-warm-600/.test(String(node.className ?? node.attributes.class ?? '')))];
    assert.ok(counts.length > 10);
    return new Set(counts.map((node) => /opacity-30/.test(String(node.className ?? node.attributes.class))));
  };
  assert.deepEqual(await faded(false), new Set([false]));
  assert.deepEqual(await faded(true), new Set([true]));
});

test('a chosen rarity goes along to the Items tab and into the address, and removing Ending Soon keeps it', async () => {
  const page = await openSearch('/search?q=lamp&rarity=LEGENDARY&sortBy=ending_soon');
  await page.press(/^See all 37 items$/);
  assert.deepEqual(page.asked(), { limit: 20, offset: 0, q: 'lamp', rarity: 'LEGENDARY', notOver: 'true', sort: 'ending_soon' });
  await page.press(/^Ending Soon$/);
  assert.deepEqual(page.pushed, ['/search?q=lamp&rarity=LEGENDARY&tab=items']);
  assert.deepEqual(page.asked(), { limit: 20, offset: 0, q: 'lamp', rarity: 'LEGENDARY' });
});

test('the page opens on the tab of the address', async () => {
  const page = await openSearch('/search?q=lamp&tab=items');
  assert.equal(page.buttons(/^See all/).length, 0);
  assert.deepEqual([page.pushed, page.replaced], [[], []]);
});
