import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSalePatch, channelLabel, channelsFromStatusKeys, liveChannels, saleFormOf, soldChannelChoices, soldDateText, soldPriceText, soldSummaryText,
  type ItemSaleRow,
} from '../soldDetails';

const row = (over: Partial<ItemSaleRow> = {}): ItemSaleRow => ({
  key: 'rec:1', channel: 'VINTED', soldAt: '2026-12-03T12:00:00.000Z', soldAtBasis: 'ORDER', soldPrice: 12.5, includesShipping: false, quantity: 1, editable: true, ...over,
});

test('names the marketplace, or says it was not recorded', () => {
  assert.equal(channelLabel('EBAY'), 'eBay');
  assert.equal(channelLabel(null), 'Not recorded');
});

test('the date says how it is known', () => {
  assert.equal(soldDateText(row(), 'America/Detroit'), 'Dec 3, 2026');
  assert.equal(soldDateText(row({ soldAtBasis: 'DETECTED' }), 'America/Detroit'), 'Found sold Dec 3, 2026');
  assert.equal(soldDateText(row({ soldAtBasis: 'MARKED' }), 'America/Detroit'), 'Marked sold Dec 3, 2026');
  assert.equal(soldDateText(row({ soldAt: null })), 'Date not recorded');
});

test('the asking price is never shown as the sold price', () => {
  assert.equal(soldPriceText(row(), 20), 'Sold for $12.50');
  assert.equal(soldPriceText(row({ includesShipping: true }), 20), 'Sold for $12.50 with shipping');
  assert.equal(soldPriceText(row({ quantity: 2 })), 'Sold for $12.50 in all');
  assert.equal(soldPriceText(row({ soldPrice: null }), 20), 'Sold price not recorded, listed at $20.00');
  assert.equal(soldPriceText(row({ soldPrice: null }), null), 'Sold price not recorded');
});

test('several copies get a count, a single copy does not', () => {
  assert.equal(soldSummaryText({ sales: [row()], totalSales: 1 }, 1), null);
  assert.equal(soldSummaryText({ sales: [row(), row({ quantity: 2 })], totalSales: 2 }, 5), '3 of 5 sold');
  assert.equal(soldSummaryText({ sales: [row()], totalSales: 40 }, 500), '40 sales, newest 1 shown');
});

test('the choices start with where the items are live, then in person and other', () => {
  const live = liveChannels([{ channelStatus: { ebay: 'PUBLISHED', vinted: 'ELIGIBLE', gumtreeAu: 'PUBLISHED' } }, { channelStatus: null }, { channelStatus: { facebook: 'PUBLISHED_INELIGIBLE' } }]);
  assert.deepEqual(live, ['EBAY', 'FACEBOOK', 'GUMTREE_AU']);
  const { first, more } = soldChannelChoices(live);
  assert.deepEqual(first, ['EBAY', 'FACEBOOK', 'GUMTREE_AU', 'IN_PERSON', 'OTHER']);
  assert.ok(more.includes('VINTED') && !more.includes('EBAY'));
  assert.deepEqual(soldChannelChoices([]).first, ['IN_PERSON', 'OTHER']);
  assert.deepEqual(channelsFromStatusKeys(['ebay', 'nonsense']), ['EBAY']);
});

test('a correction sends only what changed', () => {
  const r = row();
  const form = saleFormOf(r);
  assert.equal(buildSalePatch(r, form), null);
  assert.deepEqual(buildSalePatch(r, { ...form, channel: 'EBAY' }), { patch: { key: 'rec:1', channel: 'EBAY' } });
  assert.deepEqual(buildSalePatch(r, { channel: '', day: '', price: '' }), { patch: { key: 'rec:1', channel: null, soldOn: null, soldPrice: null } });
  assert.deepEqual(buildSalePatch(r, { ...form, price: '15' }), { patch: { key: 'rec:1', soldPrice: 15 } });
  assert.ok('error' in (buildSalePatch(r, { ...form, price: '0' }) ?? {}));
  assert.ok('error' in (buildSalePatch(r, { ...form, price: 'ten' }) ?? {}));
});

test('"outside FindA.Sale" is not a marketplace choice, so it is left alone unless one is picked', () => {
  const r = row({ channel: 'OFF_PLATFORM' });
  assert.equal(buildSalePatch(r, saleFormOf(r)), null);
});
