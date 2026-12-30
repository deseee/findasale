/**
 * steadyTap: a tap answers only the question it was meant for.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SETTLE_MS, SteadyTap } from '../steadyTap';

test('the second half of a double tap does not answer the next question', () => {
  const taps = new SteadyTap();
  taps.show('a', 0);
  taps.press();
  assert.equal(taps.accepts(5000), true);
  taps.show('b', 5000); // takes the same place at once
  taps.press();
  assert.equal(taps.accepts(5120), false);
  taps.show('b', 5200); // rendering again changes nothing
  taps.press();
  assert.equal(taps.accepts(5000 + SETTLE_MS), true);
});

test('a press that began on one question never answers another', () => {
  const taps = new SteadyTap();
  taps.show('a', 0);
  taps.press();
  taps.show('b', 1000);
  assert.equal(taps.accepts(9000), false);
  assert.equal(taps.accepts(9000), true, 'a key press has no press before it');
  taps.show(null, 9000);
  assert.equal(taps.accepts(20000), false);
});
