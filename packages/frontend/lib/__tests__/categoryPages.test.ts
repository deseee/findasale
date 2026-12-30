/**
 * The category pages: a card's address is short and opens what the card counts, and a category page never says that
 * there is nothing before it knows.
 * Run: npm test   (node:test through tsx)
 */
import { queries, session } from './fixtures/queryAnswers';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import CategoriesIndexPage from '../../pages/categories/index';
import CategoryPage from '../../pages/categories/[category]';

const NOTHING = /No items in this category yet/;
const SKELETON = /animate-pulse/;

const page = (count: number) => ({
  category: 'Coins & Currency',
  items: Array.from({ length: count }, (_, i) => ({ id: `i${i}`, title: `Coin ${i}`, photoUrls: [] })),
  pagination: { total: count, page: 1, pages: 1 },
});
const answered = (count: number, more: object = {}) => ({ data: { pages: [page(count)], pageParams: [1] }, isLoading: false, ...more });

/** The page of one category, with what the server put into it, for an address and an answer. */
const open = (fromServer: number | null, address: { isReady: boolean; also?: string }, answer?: Record<string, unknown>) => {
  queries.asked = [];
  queries.answer = ({ queryKey }) => (queryKey[0] === 'category-items' ? answer : undefined);
  const router = { isReady: address.isReady, query: { category: 'Coins & Currency', ...(address.also ? { also: address.also } : {}) }, asPath: '/' };
  const html = renderToStaticMarkup(
    React.createElement(
      RouterContext.Provider,
      { value: router as any },
      React.createElement(CategoryPage, { initialData: fromServer === null ? undefined : page(fromServer) }),
    ),
  );
  return { html, asked: queries.asked.find(({ queryKey }) => queryKey[0] === 'category-items') };
};

test('before the address is known an empty category is a skeleton, and nothing is asked for', () => {
  for (const fromServer of [0, null]) {
    const { html, asked } = open(fromServer, { isReady: false });
    assert.match(html, SKELETON);
    assert.doesNotMatch(html, NOTHING);
    assert.doesNotMatch(html, /0 items available/);
    assert.equal(asked.enabled, false);
  }
});

test('the items the server put into the page are there from the start', () => {
  const { html } = open(3, { isReady: false });
  assert.match(html, /Coin 2/);
  assert.match(html, /3 items available/);
  assert.doesNotMatch(html, SKELETON);
});

test('while the rest of a card loads there is a skeleton, not an empty page or the count of the first name alone', () => {
  const { html, asked } = open(0, { isReady: true, also: 'Coins & Paper Money' }, answered(0, { isPlaceholderData: true }));
  assert.match(html, SKELETON);
  assert.doesNotMatch(html, NOTHING);
  assert.equal(asked.enabled, true);
  assert.equal(asked.initialData, undefined); // that was for the first name alone
  assert.doesNotMatch(open(3, { isReady: true, also: 'x' }, answered(3, { isPlaceholderData: true })).html, /3 items available/);
});

test('once it is known, the page says what there is', () => {
  assert.match(open(0, { isReady: true }).html, NOTHING);
  assert.match(open(0, { isReady: true, also: 'x' }, answered(0)).html, NOTHING);
  const { html } = open(0, { isReady: true, also: 'x' }, answered(5));
  assert.match(html, /5 items available/);
  assert.doesNotMatch(html, NOTHING);
  assert.match(open(null, { isReady: true }, { isError: true, isLoading: false }).html, /Failed to load items/);
});

test('a member sees the public list only while their own loads, and nothing is asked before it is known who they are', (t) => {
  t.after(() => Object.assign(session, { user: null, isLoading: false }));
  Object.assign(session, { user: null, isLoading: true });
  const unknown = open(3, { isReady: true });
  assert.equal(unknown.asked.enabled, false);
  assert.match(unknown.html, /Coin 2/); // what the server put into the page stays on it
  const nothingYet = open(null, { isReady: true }).html;
  assert.match(nothingYet, SKELETON);
  assert.doesNotMatch(nothingYet, NOTHING);

  Object.assign(session, { user: { id: 'member' }, isLoading: false });
  const { asked } = open(3, { isReady: true, also: 'x' });
  assert.equal(asked.enabled, true);
  const own = open(3, { isReady: true }, answered(3, { isPlaceholderData: true }));
  assert.equal(own.asked.initialData, undefined); // the public list is never kept as theirs
  assert.equal(own.asked.placeholderData.pages[0].items.length, 3);
  assert.doesNotMatch(own.html, /3 items available/); // theirs may hold more
  assert.notDeepEqual(own.asked.queryKey, unknown.asked.queryKey);
});

test('the coins card counts every series by where they are filed, in a short address; a comic with years is its own card', () => {
  const categories: Record<string, number> = { 'Comics:Golden Age (1938-56)': 4, 'Kitchen:Tins': 1, 'Collectibles:Tins': 2 };
  for (let i = 0; i < 60; i++) categories[`Coins & Paper Money:Coins: US:Dollars:Dollar ${i} (19${i + 10}-99)`] = 1;
  categories['Coins & Paper Money'] = 5; // the same shelf as the series: one card, not two that open the same
  queries.answer = () => undefined;
  const html = renderToStaticMarkup(React.createElement(CategoriesIndexPage, { initialData: { categories } }));
  const cards = Array.from(html.matchAll(/<a [^>]*href="(\/categories\/[^"]*)"[^>]*>.*?text-base">([^<]*)<.*?>([\d,]+)(?:<!-- -->)? item/g)).map((m) => m.slice(1));
  assert.deepEqual(cards, [
    ['/categories/Coins%20%26%20Currency?also=Coins%20%26%20Paper%20Money', 'Coins &amp; Currency', '65'],
    ['/categories/Comics%3AGolden%20Age%20(1938-56)', 'Golden Age (1938-56)', '4'],
    ['/categories/Kitchen%3ATins?also=Collectibles%3ATins', 'Tins', '3'],
  ]);
});
