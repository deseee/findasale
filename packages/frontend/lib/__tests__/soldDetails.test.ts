import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSalePatch, channelLabel, channelsFromStatusKeys, hasSales, liveChannels, priceSourceText, saleChannelText, saleFormOf, soldChannelChoices, soldDateText, soldPriceHint, soldPriceText, soldSummaryText,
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

test('says where the sold price came from', () => {
  assert.equal(priceSourceText(row({ priceSource: 'ORDER_PAGE' })), 'from the Vinted order');
  assert.equal(priceSourceText(row({ priceSource: 'ORDER_API', channel: 'EBAY' })), 'from the eBay order');
  assert.equal(priceSourceText(row({ priceSource: 'ORDER_EMAIL', channel: 'POSHMARK' })), 'from the Poshmark sale email');
  assert.equal(priceSourceText(row({ priceSource: 'ORGANIZER' })), 'entered by you');
  assert.equal(priceSourceText(row({ channel: 'FINDASALE_POS', editable: false })), 'from the payment');
  assert.equal(priceSourceText(row({ soldPrice: null, priceSource: 'ORDER_PAGE' })), null);
  assert.equal(priceSourceText(row()), null);
});

test('hints the listing price as the listing price, and not for several copies', () => {
  assert.equal(soldPriceHint({ quantity: 1 }, 25), 'Listed at $25.00');
  assert.equal(soldPriceHint({ quantity: 3 }, 25), 'Not recorded');
  assert.equal(soldPriceHint({ quantity: 1 }), 'Not recorded');
});

test('a day we only know as the latest one says so', () => {
  assert.equal(soldDateText(row({ soldAt: '2026-08-23T12:00:00.000Z', soldAtBasis: 'BY' }), 'UTC'), 'Sold on or before Aug 23, 2026');
});

test('a canceled order is not shown as money made', () => {
  const r = row({ canceled: true, soldPrice: 27.99, priceSource: 'ORDER_PAGE' });
  assert.equal(soldPriceText(r, 40), 'Order canceled ($27.99), so you may still have it');
  assert.equal(soldPriceText({ ...r, soldPrice: null }), 'Order canceled, so you may still have it');
  assert.equal(priceSourceText(r), null);
});

test('names the marketplace a register buyer came from, bundle shares and chat prices', () => {
  assert.equal(saleChannelText(row({ channel: 'FACEBOOK', paidVia: 'FINDASALE_POS' })), 'Facebook Marketplace, paid at the FindA.Sale register');
  assert.equal(saleChannelText(row({ channel: 'FACEBOOK', paidVia: 'FINDASALE' })), 'Facebook Marketplace, paid through FindA.Sale checkout');
  assert.equal(saleChannelText(row({ channel: null })), 'Marketplace not recorded');
  assert.equal(priceSourceText(row({ priceSource: 'ORDER_SHARE' })), 'its share of a Vinted bundle');
  assert.equal(priceSourceText(row({ priceSource: 'CHAT', channel: 'FACEBOOK' })), 'from the Facebook chat');
});

test('the Sold tab has sold items and items with stock left that sold some copies', () => {
  const soldInfo = { sales: [row()], totalSales: 1 };
  assert.equal(hasSales({ status: 'SOLD' }), true);
  assert.equal(hasSales({ status: 'AVAILABLE', soldInfo }), true);
  assert.equal(hasSales({ status: 'AVAILABLE', soldInfo: null }), false);
  assert.equal(hasSales(undefined), false);
});
