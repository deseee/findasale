import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDateUnconfirmed } from '../saleDates';

test('a sale is unconfirmed by the flat list flag or by the imported listing metadata', () => {
  assert.equal(isDateUnconfirmed({ dateUnconfirmed: true }), true);
  assert.equal(isDateUnconfirmed({ scrapedMetadata: { dateUnconfirmed: true } }), true);
  assert.equal(isDateUnconfirmed({ scrapedMetadata: { dateUnconfirmed: false } }), false);
  assert.equal(isDateUnconfirmed({ scrapedMetadata: null }), false);
  assert.equal(isDateUnconfirmed(undefined), false);
});
