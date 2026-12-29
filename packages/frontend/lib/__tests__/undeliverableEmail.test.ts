/**
 * undeliverableEmail: the resend route's "we can't deliver to this address" answer.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { undeliverableEmailMessage } from '../undeliverableEmail';

test('the server message is shown as is', () => {
  const error = { response: { status: 422, data: { code: 'EMAIL_UNDELIVERABLE', message: 'Use a different email.' } } };
  assert.equal(undeliverableEmailMessage(error), 'Use a different email.');
});

test('a missing message still says what to do', () => {
  assert.match(undeliverableEmailMessage({ response: { data: { code: 'EMAIL_UNDELIVERABLE' } } }) ?? '', /different email/);
});

test('every other failure keeps the usual wording', () => {
  for (const error of [null, undefined, new Error('Network Error'), { response: { status: 429, data: { message: 'Too many requests' } } }]) {
    assert.equal(undeliverableEmailMessage(error), null);
  }
});
