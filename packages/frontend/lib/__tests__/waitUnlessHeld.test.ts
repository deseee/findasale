/**
 * waitUnlessHeld: the time limit does not run while the organizer still has to answer.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { waitUnlessHeld } from '../waitUnlessHeld';

const after = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
const limit = { limitMs: 40, tickMs: 5, message: 'too long' };

test('gives up after the limit', async () => {
  await assert.rejects(waitUnlessHeld(new Promise(() => {}), () => false, limit), /too long/);
});

test('an open question can take as long as it likes, and the full limit starts after it', async () => {
  let held = true;
  setTimeout(() => (held = false), 100);
  assert.equal(await waitUnlessHeld(after(120, 'item'), () => held, limit), 'item');
  held = true;
  setTimeout(() => (held = false), 100);
  await assert.rejects(waitUnlessHeld(new Promise(() => {}), () => held, limit), /too long/);
});

test('a failure comes through at once', async () => {
  await assert.rejects(waitUnlessHeld(Promise.reject(new Error('no signal')), () => true, limit), /no signal/);
});
