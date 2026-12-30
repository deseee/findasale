/**
 * The category names beside the counts: what a name covers, and that the count is what the search finds for it.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { categoryHref, categoryMatches, coinsPath, countInCategory, pickedCategoryMatches } from '../categoryMatch';

const STORED = [
  'Home', 'HOME', 'Home & Garden', 'Home & Garden:Lamps', 'Home:Lamps', 'Homewares', 'Clothing', 'Clothing, Shoes & Accessories',
  'Art', 'Art & Decor', 'Articles', 'Collectibles', 'Collectibles:Comics', 'Collectibles & Art', 'Tools & Hardware', 'Home &amp; Garden', '', ' Home', 'Tins', 'Tins ',
];

test('a name covers itself and the longer names that start with it', () => {
  const covered = (name: string) => STORED.filter((stored) => categoryMatches(name, stored));
  assert.deepEqual(covered('home'), ['Home', 'HOME', 'Home & Garden', 'Home & Garden:Lamps', 'Home:Lamps', 'Home &amp; Garden']);
  assert.deepEqual(covered('clothing'), ['Clothing', 'Clothing, Shoes & Accessories']);
  assert.deepEqual(covered('art'), ['Art', 'Art & Decor']);
  assert.deepEqual(covered('Home & Garden'), ['Home & Garden', 'Home & Garden:Lamps']);
  assert.deepEqual(covered('Tins '), ['Tins ']); // stored with a space: its own card, its own items
  assert.equal(categoryMatches('home', null), false);
});

test('the same rule as the search on the server', () => {
  const { categoryPatterns } = require('../../../backend/src/utils/categoryFilter');
  const like = (pattern: string) =>
    new RegExp(`^${pattern.replace(/\\?[^]/g, (c) => (c === '%' ? '[^]*' : c === '_' ? '[^]' : c.slice(-1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))}$`, 'i');
  for (const name of [...STORED.filter((stored) => stored.trim()), 'home', 'art', 'h_me', '%', 'a\\b']) {
    for (const stored of [...STORED, 'a\\b:c']) {
      const found = categoryPatterns(name).some((pattern: string) => like(pattern).test(stored));
      assert.equal(categoryMatches(name, stored), found, `${name} / ${stored}`);
    }
  }
});

test('a count adds up every stored category a name covers, each once', () => {
  const rows = [
    { name: 'Collectibles', count: 5 }, { name: 'Collectibles:Comics', count: 20 }, { name: 'collectibles', count: 1 }, { name: 'Art & Decor', count: 3 }, { name: 'Articles', count: 9 },
  ];
  assert.equal(countInCategory(rows, 'collectibles'), 26);
  assert.equal(countInCategory(rows, 'art'), 3);
  assert.equal(countInCategory(rows, 'books'), 0);
  assert.equal(countInCategory(rows, 'Collectibles', 'Collectibles:Comics', 'art'), 29);
});

test('a card opens every stored category it counts, and names none twice', () => {
  assert.equal(categoryHref('Home & Garden'), '/categories/Home%20%26%20Garden');
  const href = categoryHref('Kitchen:Tins', 'Collectibles:Tins', 'kitchen:tins', 'Kitchen:Tins:Small', 'Collectibles:Tins');
  assert.equal(href, '/categories/Kitchen%3ATins?also=Collectibles%3ATins');
  assert.equal(categoryHref('Tins', 'Kitchen:Tins:Small', 'Kitchen:Tins'), '/categories/Tins?also=Kitchen%3ATins'); // the wider name comes later
  assert.equal(categoryHref('Coins & Currency', 'Coins'), '/categories/Coins%20%26%20Currency?also=Coins'); // the page keeps its name
  const several = new URL(categoryHref('a', 'b, c', 'd & e'), 'https://example.test');
  assert.deepEqual(several.searchParams.get('also')!.split('|'), ['b, c', 'd & e']);
});

test('coin series go by where they are filed, and a name filed elsewhere is no coin', () => {
  assert.equal(coinsPath('Coins & Paper Money:Coins: US:Dollars:Morgan (1878-1921)'), 'Coins & Paper Money');
  assert.equal(coinsPath('Collectibles:Coins:Eisenhower (1971-78)'), 'Collectibles:Coins');
  assert.equal(coinsPath('Eisenhower (1971-78)'), 'Eisenhower (1971-78)'); // filed nowhere
  assert.equal(coinsPath('Comics:Golden Age (1938-56)'), null);
});

test('the coins card has a short address, and its count is what the address opens', () => {
  const series = Array.from({ length: 60 }, (_, i) => `Coins & Paper Money:Coins: US:Series ${i}:Dollar ${i} (18${i + 10}-99)`);
  const names = ['Coins & Currency', ...series.map((name) => coinsPath(name)!)];
  const href = categoryHref(names[0], ...names.slice(1));
  assert.equal(href, '/categories/Coins%20%26%20Currency?also=Coins%20%26%20Paper%20Money');
  const rows = [...series, 'Coins & Paper Money:Paper Money: US', 'Comics'].map((name) => ({ name, count: 2 }));
  assert.equal(countInCategory(rows, ...names), 122);
  assert.equal(countInCategory(rows, 'Coins & Currency', 'Coins & Paper Money'), 122); // what the server is asked for
});

test('on a sale page a row of the dropdown is one stored category, and a tag covers the longer names', () => {
  const stored = ['Home', 'HOME', 'Home:Lamps', 'Home & Garden', 'Articles', null];
  const shown = (picked: string | null, picks: 'tags' | 'dropdown') => stored.filter((name) => pickedCategoryMatches(picked, name, picks));
  assert.deepEqual(shown('home', 'dropdown'), ['Home', 'HOME']);
  assert.deepEqual(shown('home', 'tags'), ['Home', 'HOME', 'Home:Lamps', 'Home & Garden']);
  assert.deepEqual(shown(null, 'dropdown'), stored);
  // The rows of the dropdown share the items out: each item with a category is under one row
  const rows = Array.from(new Set(stored.flatMap((name) => (name ? [name.toLowerCase()] : []))));
  assert.equal(rows.reduce((sum, row) => sum + shown(row, 'dropdown').length, 0), 5);
});
