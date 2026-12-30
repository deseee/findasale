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

test('a text in error counts, a code does not, and a rate limit may answer with the text alone', () => {
  const answered = (status: number, data: unknown) => ({ response: { status, data } });
  assert.equal(serverMessage(answered(429, { error: 'Too many requests. Please wait.' }), 'Failed'), 'Too many requests. Please wait.');
  assert.equal(serverMessage(answered(409, { error: 'TERMS_CHANGED', message: 'The terms changed.' }), 'Failed'), 'The terms changed.');
  assert.equal(serverMessage(answered(400, { error: 'NO_VENDOR_BOOTH' }), 'Failed'), 'Failed');
  assert.equal(serverMessage(answered(429, 'Too many requests submitted.'), 'Failed'), 'Too many requests submitted.');
  assert.equal(serverMessage(answered(429, '<html> <body>Busy</body></html>'), 'Failed'), 'Failed');
  assert.equal(serverMessage(answered(502, 'Bad Gateway'), 'Failed'), 'Failed');
});
