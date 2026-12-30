/** The rarity filter on the search page takes the same values as the search service. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RARITY_FILTER_OPTIONS, parseRarityFilterValue } from '../rarityFilter';

test('reads the page address, and ignores anything it does not know', () => {
  assert.equal(parseRarityFilterValue('legendary'), 'LEGENDARY');
  assert.equal(parseRarityFilterValue(' RARE_OR_LEGENDARY '), 'RARE_OR_LEGENDARY');
  for (const other of [undefined, '', 'common', ['RARE']]) assert.equal(parseRarityFilterValue(other), '');
});

test('offers exactly the values the backend filters by', () => {
  const backend = readFileSync(join(__dirname, '../../../backend/src/utils/rarityFilter.ts'), 'utf8');
  const list = /RARITY_FILTERS = \[([^\]]*)\]/.exec(backend)?.[1] ?? '';
  const values = (list.match(/'([A-Z_]+)'/g) ?? []).map((value) => value.slice(1, -1));
  assert.deepEqual(RARITY_FILTER_OPTIONS.map((option) => String(option.value)).sort(), values.sort());
});
