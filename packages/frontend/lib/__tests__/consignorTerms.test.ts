import test from 'node:test';
import assert from 'node:assert/strict';
import { keepsEarlierTerms, termsAskedMessage } from '../types/consignorTerms';
import { itemSoldForLabel, normalizeStatement, ratePctLabel, soldForLabel } from '../types/consignorSettlement';

test('a statement line keeps what the item sold for beside the amount the share was worked out on', () => {
  const s = normalizeStatement({
    items: [{ title: 'Lamp', listPrice: '100.00', soldFor: '90.00', paidOn: '100.00', ratePct: '60.00', consignorShare: '60.00' }],
  }, 'p1');
  assert.equal(s.items[0].soldFor, 90);
  assert.equal(s.items[0].paidOn, 100);
  assert.equal(s.items[0].ratePct, 60);
});

test('an item without a recorded payment says so instead of showing zero', () => {
  const s = normalizeStatement({ items: [{ title: 'Lamp', listPrice: '100.00', soldFor: null, paidOn: '100.00' }] }, 'p1');
  assert.equal(s.items[0].soldFor, null);
  assert.equal(soldForLabel(s.items[0].soldFor), 'Not recorded');
  assert.equal(soldForLabel('90.00'), '$90.00');
});

test('a sold item without ledger figures stays empty, one without a payment says so', () => {
  assert.equal(itemSoldForLabel({ status: 'SOLD', soldFor: '90.00', ratePct: '60.00' }), '$90.00');
  assert.equal(itemSoldForLabel({ status: 'SOLD', soldFor: null, ratePct: '60.00' }), 'Not recorded');
  assert.equal(itemSoldForLabel({ status: 'SOLD', soldFor: null, ratePct: null }), '');
  assert.equal(itemSoldForLabel({ status: 'AVAILABLE', soldFor: null, ratePct: '60.00' }), '');
});

test('rates read as plain percentages', () => {
  assert.equal(ratePctLabel('70.00'), '70%');
  assert.equal(ratePctLabel(52.5), '52.5%');
  assert.equal(ratePctLabel(null), '');
});

test('the note after a changed split says who still has to act', () => {
  assert.equal(termsAskedMessage(null), null);
  assert.equal(termsAskedMessage({ sent: false, reason: 'NOT_NEEDED' }), null);
  assert.match(termsAskedMessage({ sent: true }) ?? '', /emailed the consignor/);
  assert.match(termsAskedMessage({ sent: false, reason: 'NO_EMAIL' }) ?? '', /portal link together/);
  assert.match(termsAskedMessage({ sent: false, reason: 'ERROR' }) ?? '', /could not email/);
});

test('earlier terms are kept only while a different offer waits', () => {
  const base = { askedAt: null, accepted: null };
  assert.equal(keepsEarlierTerms({ ...base, offered: '50%', current: '70%', waiting: true }), true);
  assert.equal(keepsEarlierTerms({ ...base, offered: '50%', current: '50%', waiting: true }), false);
  assert.equal(keepsEarlierTerms(null), false);
});
