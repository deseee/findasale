/** Run: npm test (node:test through tsx). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { centsToDollars, dollarsToCents, reverseAuctionFields, reverseAuctionProblem, reverseAuctionSaveProblem } from '../reverseAuction';

test('dollars become whole cents', () => {
  for (const [text, cents] of [['1.50', 150], ['1.5', 150], ['5', 500], ['.25', 25], ['0.29', 29], ['1.1', 110], [' 20 ', 2000], ['0', 0], ['3.', 300], [19.99, 1999]] as const) {
    assert.equal(dollarsToCents(text), cents, String(text));
  }
  for (const bad of ['', '.', null, undefined, '-1', '1.505', '1e2', 'abc']) assert.equal(dollarsToCents(bad), null, String(bad));
  assert.equal(centsToDollars(150), '1.50');
  assert.equal(centsToDollars(null), '');
});

test('the start flag is sent only with both amounts', () => {
  assert.deepEqual(reverseAuctionFields('REVERSE_AUCTION', 150, 2000), { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000 });
  assert.equal(reverseAuctionFields('REVERSE_AUCTION', 0, 2000), null);
  assert.equal(reverseAuctionFields('REVERSE_AUCTION', 150, null), null);
  assert.equal(reverseAuctionFields('FIXED', 150, 2000), null);
});

test('says what is missing', () => {
  assert.equal(reverseAuctionProblem(5000, 150, 2000), null);
  assert.match(reverseAuctionProblem(null, 150, 2000) ?? '', /starting price/);
  assert.match(reverseAuctionProblem(5000, 0, 2000) ?? '', /daily drop/);
  assert.match(reverseAuctionProblem(5000, 150, null) ?? '', /lowest price above/);
  assert.match(reverseAuctionProblem(5000, 150, 5000) ?? '', /below the price/);
});

test('the item form checks a reverse auction only when something about it is set or changed', () => {
  const form = { listingType: 'REVERSE_AUCTION', price: '20', reverseDailyDrop: '1.50', reverseFloorPrice: '20.00' };
  const running = { listingType: 'REVERSE_AUCTION', reverseAuction: true, price: 20, reverseDailyDrop: 150, reverseFloorPrice: 2000 };
  assert.equal(reverseAuctionSaveProblem(form, running), null); // reached its lowest price, nothing changed
  assert.match(reverseAuctionSaveProblem({ ...form, reverseDailyDrop: '2.00' }, running) ?? '', /below the price/);
  const neverStarted = { listingType: 'REVERSE_AUCTION', reverseAuction: false, price: 20, reverseDailyDrop: 5, reverseFloorPrice: 10 };
  assert.equal(reverseAuctionSaveProblem({ ...form, reverseDailyDrop: '', reverseFloorPrice: '' }, neverStarted), null);
  assert.match(reverseAuctionSaveProblem({ ...form, reverseFloorPrice: '' }, neverStarted) ?? '', /lowest price/);
  assert.match(reverseAuctionSaveProblem({ ...form, reverseDailyDrop: '', reverseFloorPrice: '' }, { listingType: 'FIXED' }) ?? '', /daily drop/);
  assert.equal(reverseAuctionSaveProblem({ ...form, listingType: 'FIXED' }, running), null);
});
