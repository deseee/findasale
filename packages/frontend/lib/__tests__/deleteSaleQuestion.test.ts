/**
 * The question before a sale is deleted says when people are waiting in its line.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

// lib/api needs axios and a browser; nothing here sends a request
const load = (Module as any)._load;
(Module as any)._load = (request: string, ...rest: unknown[]) => (request === './api' ? { default: {} } : load(request, ...rest));
const { countWaiting, deleteSaleQuestion } = require('../deleteSaleQuestion') as typeof import('../deleteSaleQuestion');

test('only people still waiting count, in both shapes of the answer', () => {
  const entries = [{ status: 'WAITING' }, { status: 'NOTIFIED' }, { status: 'ENTERED' }, { status: 'CANCELLED' }];
  assert.equal(countWaiting(entries), 2);
  assert.equal(countWaiting({ entries }), 2);
  assert.equal(countWaiting(undefined), 0);
});

test('the question names them, and stays as it was without a line', () => {
  assert.equal(deleteSaleQuestion('Maple Street'), `Delete "Maple Street"? This can't be undone.`);
  assert.match(deleteSaleQuestion('Maple Street', 1), /^1 person is waiting in line/);
  assert.match(deleteSaleQuestion('Maple Street', 3), /^3 people are waiting in line[\s\S]*Delete "Maple Street"\?/);
});
