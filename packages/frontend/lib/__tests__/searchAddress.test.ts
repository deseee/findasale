/** A saved search keeps every filter of the search page, rarity included, and opens the same search again. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { centsToDollars, describeSavedSearch, dollarsToCents, filtersToSave, savedSearchHref } from '../searchAddress';

test('stores only the filters that are on', () => {
  assert.deepEqual(
    filtersToSave({ q: 'lamp', category: '', condition: 'USED', rarity: 'LEGENDARY', saleStatus: 'all', priceMin: 0, priceMax: null }),
    { q: 'lamp', condition: 'USED', rarity: 'LEGENDARY', priceMin: 0 },
  );
});

test('a saved search opens the search page with the same filters', () => {
  const saved = filtersToSave({ q: 'desk lamp', category: 'Home & Garden', rarity: 'RARE_OR_LEGENDARY', saleStatus: 'active', priceMin: 500, priceMax: 7550 });
  const opened = new URL(savedSearchHref(saved), 'https://finda.sale');
  assert.equal(opened.pathname, '/search');
  assert.deepEqual(Object.fromEntries(opened.searchParams), {
    q: 'desk lamp', category: 'Home & Garden', rarity: 'RARE_OR_LEGENDARY', saleStatus: 'active', priceMin: '500', priceMax: '7550',
  });
});

test('leaves out what it does not know', () => {
  assert.equal(savedSearchHref({ q: ' lamp ', rarity: 'shiny', dateFilter: 'x' }), '/search?q=lamp');
  assert.equal(savedSearchHref({}), '/search');
});

test('describes the filters in words and dollars', () => {
  assert.equal(describeSavedSearch({ q: 'lamp', rarity: 'LEGENDARY', priceMin: 500, priceMax: '7550' }), '"lamp" · Legendary · $5 to $75.50');
  assert.equal(describeSavedSearch({ rarity: 'nope', priceMax: 2000 }), 'up to $20');
  assert.equal(describeSavedSearch({}), 'All sales');
});

test('prices are cents in the address and dollars on the Items tab', () => {
  assert.equal(dollarsToCents('19.99'), 1999);
  assert.equal(dollarsToCents(''), null);
  assert.equal(dollarsToCents('abc'), null);
  assert.equal(centsToDollars('1999'), '19.99');
  for (const none of [undefined, null, '', 'abc', ['5']]) assert.equal(centsToDollars(none), '');
});
