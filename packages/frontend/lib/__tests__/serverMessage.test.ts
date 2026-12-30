import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serverMessage } from '../serverMessage';

const refused = (message?: unknown) => ({ response: { data: { message } } });

test('the message to show is always text', () => {
  assert.equal(serverMessage(refused('Slug already in use'), 'Failed'), 'Slug already in use');
  assert.equal(serverMessage(refused([{ path: ['contactEmail'], message: 'Invalid email' }]), 'Failed'), 'Invalid email');
  assert.equal(serverMessage(refused([{ message: 'A' }, 'B']), 'Failed'), 'A. B');
  for (const err of [refused(), refused(''), refused([]), refused([{ path: [] }]), refused({ a: 1 }), new Error('x'), undefined]) {
    assert.equal(serverMessage(err, 'Failed'), 'Failed');
  }
});
