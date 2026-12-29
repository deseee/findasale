import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSalePatch, canSplitSale, channelLabel, channelsFromStatusKeys, hasReturns, hasSales, putBackText, undoneText, liveChannels, priceSourceText, saleChannelText, saleFormOf, soldChannelChoices, soldDateText, soldPriceHint, soldPriceText, soldSummaryText,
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
  assert.deepEqual(buildSalePatch(r, { ...form, channel: '', day: '', price: '' }), { patch: { key: 'rec:1', channel: null, soldOn: null, soldPrice: null } });
  assert.deepEqual(buildSalePatch(r, { ...form, price: '15' }), { patch: { key: 'rec:1', soldPrice: 15 } });
  assert.ok('error' in (buildSalePatch(r, { ...form, price: '0' }) ?? {}));
  assert.ok('error' in (buildSalePatch(r, { ...form, price: 'ten' }) ?? {}));
  const six = { ...r, key: 'item:1', quantity: 6, soldPrice: null };
  const one = { ...saleFormOf(six), copies: '1', price: '6' };
  assert.equal(canSplitSale(six), true);
  assert.equal(canSplitSale({ ...six, soldPrice: 12 }), false);
  assert.equal(canSplitSale(r), false);
  assert.deepEqual(buildSalePatch(six, one), { patch: { key: 'item:1', soldPrice: 6, copies: 1 } });
  assert.deepEqual(buildSalePatch(six, { ...one, copies: '6' }), { patch: { key: 'item:1', soldPrice: 6 } });
  assert.equal(buildSalePatch(six, { ...one, price: '' }), null);
  for (const copies of ['0', '7', '1.5', '']) assert.ok('error' in (buildSalePatch(six, { ...one, copies }) ?? {}));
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

const undone = (state: 'CANCELED' | 'RETURNED' | null, notForSale = false) =>
  row({ canceled: true, soldPrice: 27.99, priceSource: 'ORDER_PAGE', undone: { state, at: '2026-10-22T12:00:00.000Z', note: null, notForSale } });

test('an order that was canceled or sent back is not shown as money made', () => {
  assert.equal(undoneText(undone('RETURNED'), 'UTC'), 'Returned and refunded Oct 22 ($27.99)');
  assert.equal(undoneText(undone('RETURNED', true), 'UTC'), 'Returned and refunded Oct 22 ($27.99), not for sale');
  assert.equal(undoneText({ ...undone('CANCELED'), soldPrice: null }, 'UTC'), 'Order canceled Oct 22');
  assert.equal(undoneText(undone(null), 'UTC'), 'Order canceled Oct 22 ($27.99)');
  assert.equal(priceSourceText(undone('RETURNED')), null);
  assert.equal(soldSummaryText({ sales: [row(), undone('RETURNED')], totalSales: 2 }, 5), '1 of 5 sold, 1 canceled or returned');
});

test('says when a copy went back on sale, without counting it as sold', () => {
  const back = { key: 'k', channel: 'VINTED', state: 'CANCELED' as const, at: '2026-10-28T12:00:00.000Z', putBackAt: '2026-12-28T12:00:00.000Z' };
  assert.equal(putBackText(back, 'UTC'), 'Vinted order canceled Oct 28, back on sale since Dec 28');
  assert.equal(hasSales({ status: 'AVAILABLE', soldInfo: { sales: [], totalSales: 0, putBack: [back] } }), false);
  assert.equal(soldSummaryText({ sales: [], totalSales: 0, putBack: [back] }, 12), null);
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
  const only = { status: 'SOLD', soldInfo: { sales: [undone('RETURNED')], totalSales: 1 } };
  const both = { status: 'AVAILABLE', soldInfo: { sales: [row(), undone('RETURNED')], totalSales: 2 } };
  assert.deepEqual([hasSales(only), hasReturns(only), hasSales(both), hasReturns(both), hasReturns({ status: 'SOLD', soldInfo })], [false, true, true, true, false]);
});
