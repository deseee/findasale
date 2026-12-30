/** The estimate count on appraisal cards. Run: npm test (node:test through tsx) */
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCountText } from '../appraisalCount';

test('says how many estimates there are', () => {
  assert.equal(estimateCountText(0), 'No estimates yet');
  assert.equal(estimateCountText(1), '1 estimate');
  assert.equal(estimateCountText(7), '7 estimates');
});

test('a missing number never leaves a bare "estimates" and is not called zero', () => {
  for (const missing of [undefined, null, NaN, '3']) {
    assert.equal(estimateCountText(missing), 'Estimate count unavailable');
  }
});
