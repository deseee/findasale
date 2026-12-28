/**
 * Sold list (2026-12-28): where, when and for how much an item sold.
 * Pure rules first, then the real writers and the correction endpoint against the test Postgres.
 */
jest.mock('../controllers/ebayController', () => ({ endEbayListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/etsyConnector', () => ({ withdrawEtsyListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplaceStockSyncService', () => ({ syncMarketplaceStock: jest.fn(async () => undefined) }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: jest.fn(async () => undefined) }));

import { prisma } from '../lib/prisma';
import { updateItemSale } from '../controllers/itemSaleController';
import { commitFacebookNativeSale } from '../services/facebookNativeSaleService';
import { closePlatformListingRecord } from '../services/platformSoldDetectionService';
import { ebayLineSalePrice } from '../services/ebayOrderState';
import { parseReportedSaleFacts } from '../services/facebookSoldReport';
import {
  buildItemSales, loadItemSales, onSoldItemMadeAvailable, recordItemSale, recordManualSale, releaseManualSaleUnits, voidItemSales, type SoldInfoItem,
} from '../services/itemSaleRecords';
import { parseSaleDay, parseUsdText, runWithSaleFacts, usdAmount } from '../services/saleFacts';

const day = (d: string) => new Date(`${d}T12:00:00.000Z`);
const sold = (over: Partial<SoldInfoItem> = {}): SoldInfoItem => ({ id: 'i1', status: 'SOLD', lastSoldVia: null, stockTotal: 1, stockSold: 1, listingType: 'FIXED', ...over });
const purchase = (over: object = {}) => ({
  id: 'p1', amount: 20, source: 'POS', createdAt: day('2026-11-02'), bulkQuantity: null, deliveryMethod: null, buyerPremiumAmount: null, organizerAbsorbedPremium: null, ...over,
});
const record = (over: object = {}) => ({
  id: 'r1', channel: 'VINTED', soldAt: day('2026-11-03'), soldAtBasis: 'ORDER', soldPrice: '14.00', quantity: 1, externalKey: null, voidedAt: null, createdAt: day('2026-11-03'), ...over,
});
const ebayEvent = (over: object = {}) => ({ ebayOrderId: 'O1', ebayLineItemId: 'L1', quantitySold: 1, bulkQuantity: null, bulkReleasedAt: null, soldAt: day('2026-10-01'), ...over });

describe('buildItemSales', () => {
  it('gives nothing for an item that is on sale, even with an old cancelled eBay order on file', () => {
    expect(buildItemSales(sold({ status: 'AVAILABLE', stockSold: 0 }), { ebay: [ebayEvent()] })).toEqual([]);
  });

  it('never guesses: a sold item with no record says so', () => {
    expect(buildItemSales(sold(), {})).toEqual([
      { key: 'item:i1', channel: null, soldAt: null, soldAtBasis: null, soldPrice: null, priceSource: null, includesShipping: false, quantity: 1, editable: true },
    ]);
  });

  it('uses the lastSoldVia tag for the marketplace only', () => {
    expect(buildItemSales(sold({ lastSoldVia: 'FB_EMAIL_ORDER' }), {})[0]).toMatchObject({ channel: 'FACEBOOK', soldAt: null, soldPrice: null });
    expect(buildItemSales(sold({ lastSoldVia: 'SOMETHING_NEW' }), {})[0].channel).toBeNull();
  });

  it('a FindA.Sale payment is the sale: amount without the buyer premium, not editable', () => {
    expect(buildItemSales(sold(), { purchases: [purchase()] })[0]).toMatchObject({ channel: 'FINDASALE_POS', soldPrice: 20, editable: false, includesShipping: false });
    expect(buildItemSales(sold(), { purchases: [purchase({ source: 'ONLINE', deliveryMethod: 'SHIP' })] })[0]).toMatchObject({ channel: 'FINDASALE', includesShipping: true });
    expect(buildItemSales(sold(), { purchases: [purchase({ amount: 210, buyerPremiumAmount: 10 })] })[0].soldPrice).toBe(200);
    expect(buildItemSales(sold(), { purchases: [purchase({ amount: 200, buyerPremiumAmount: 10, organizerAbsorbedPremium: true })] })[0].soldPrice).toBe(200);
  });

  it('one unit shows one sale, and an eBay order that disagrees with the last sale tag is not it', () => {
    const jobs = [{ id: 'j1', platform: 'VINTED', createdAt: day('2026-11-05') }];
    expect(buildItemSales(sold({ lastSoldVia: 'VINTED' }), { ebay: [ebayEvent()], jobs })).toEqual([
      expect.objectContaining({ key: 'job:j1', channel: 'VINTED', soldAtBasis: 'DETECTED', soldPrice: null }),
    ]);
    expect(buildItemSales(sold({ lastSoldVia: 'FB_NATIVE' }), { ebay: [ebayEvent()] })[0]).toMatchObject({ key: 'item:i1', channel: 'FACEBOOK' });
  });

  it('a saved record replaces the ledger row of the same sale, and a closed one hides it', () => {
    const multi = sold({ stockTotal: 2, stockSold: 2 });
    const ebay = [ebayEvent(), ebayEvent({ ebayLineItemId: 'L2' })];
    const rows = buildItemSales(multi, { ebay, records: [record({ channel: 'EBAY', externalKey: 'ebay:O1:L1' })] });
    expect(rows.map((r) => [r.key, r.soldPrice])).toEqual([['ebay:O1:L1', 14], ['ebay:O1:L2', null]]);
    expect(buildItemSales(sold(), { ebay: [ebayEvent()], records: [record({ externalKey: 'ebay:O1:L1', voidedAt: day('2026-11-04') })] })[0].key).toBe('item:i1');
  });

  it('several copies: every sale newest first, and the units nothing accounts for', () => {
    const rows = buildItemSales(sold({ stockTotal: 5, stockSold: 5, lastSoldVia: 'EBAY' }), {
      purchases: [purchase()], records: [record()], ebay: [ebayEvent()],
    });
    expect(rows.map((r) => [r.channel, r.quantity])).toEqual([['VINTED', 1], ['FINDASALE_POS', 1], ['EBAY', 1], [null, 2]]);
    expect(rows.reduce((n, r) => n + r.quantity, 0)).toBe(5);
  });

  it('copies still in stock: the ones that sold are listed', () => {
    expect(buildItemSales(sold({ status: 'AVAILABLE', stockTotal: 3, stockSold: 1 }), { records: [record()] })).toHaveLength(1);
  });

  it('the row for unrecorded units keeps a key of its own once an earlier one was filled in', () => {
    const rows = buildItemSales(sold({ stockTotal: 3, stockSold: 3 }), { records: [record({ externalKey: 'item:i1', quantity: 2 })] });
    expect(rows.map((r) => [r.key, r.quantity])).toEqual([['item:i1', 2], ['item:i1:2', 1]]);
  });
});

describe('prices and dates from outside', () => {
  it('reads only plain dollar amounts', () => {
    expect([parseUsdText('$1,234.50'), parseUsdText('US$14'), parseUsdText('$5.00')]).toEqual([1234.5, 14, 5]);
    expect([parseUsdText('14,00 €'), parseUsdText('£5'), parseUsdText('CA$5'), parseUsdText('$1.2.3'), parseUsdText('$0.00'), parseUsdText(null)]).toEqual([null, null, null, null, null, null]);
    expect([usdAmount('12.5', 'USD'), usdAmount('12.5', 'EUR'), usdAmount('x', undefined), usdAmount(-3, 'USD')]).toEqual([12.5, null, null, null]);
  });

  it('eBay: the line after discounts, never the total with shipping', () => {
    const usd = (value: string) => ({ value, currency: 'USD' });
    expect(ebayLineSalePrice({ lineItemCost: usd('20.00'), discountedLineItemCost: usd('18.00'), total: usd('27.40') })).toBe(18);
    expect(ebayLineSalePrice({ lineItemCost: usd('20.00'), total: usd('27.40') })).toBe(20);
    expect(ebayLineSalePrice({ total: usd('27.40') })).toBeNull();
  });

  it('a sold day is a real day, not in the future', () => {
    const now = new Date('2026-12-28T15:00:00Z');
    expect(parseSaleDay('2026-12-28', now)?.toISOString()).toBe('2026-12-28T12:00:00.000Z');
    expect(['2026-12-30', '2026-02-30', '1999-01-01', '12/28/2026', 20261228, null].map((d) => parseSaleDay(d, now))).toEqual([null, null, null, null, null, null]);
  });

  it('an extension report without the new fields says nothing', () => {
    expect(parseReportedSaleFacts({ orderId: '1' })).toEqual({ price: null });
    expect(parseReportedSaleFacts({ soldPrice: 12.5, soldOn: '2026-11-03' })).toEqual({ price: 12.5, source: 'ORDER_PAGE', soldAt: day('2026-11-03') });
    expect(parseReportedSaleFacts({ soldPrice: 'free', soldOn: 'yesterday' })).toEqual({ price: null });
  });
});

const RUN = `isr-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const OTHER = `${RUN}-other`;
let n = 0;

async function makeOrganizer(userId: string) {
  await prisma.user.create({ data: { id: userId, email: `${userId}@sold.test`, name: 'Sold Test', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
  await prisma.organizer.create({ data: { id: `${userId}-org`, userId, businessName: 'Sold Test', address: '1 Main St' } });
}

async function makeItem(over: Record<string, unknown> = {}): Promise<string> {
  const id = `${RUN}-item-${++n}`;
  await prisma.item.create({ data: { id, title: `Brass lamp ${n}`, price: 20, organizerId: `${OWNER}-org`, embedding: [], ...over } as any });
  return id;
}

async function salesOf(id: string) {
  const item = await prisma.item.findUniqueOrThrow({ where: { id } });
  return (await loadItemSales([item])).get(id) ?? [];
}

const postTo = (itemId: string, platform: 'VINTED' | 'POSHMARK' | 'FACEBOOK') =>
  prisma.marketplaceListingJob.create({ data: { itemId, action: 'POST', status: 'POSTED', platform } });

async function patch(itemId: string, body: unknown, userId = OWNER) {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await updateItemSale({ params: { id: itemId }, body, user: { id: userId, role: 'ORGANIZER', roles: ['ORGANIZER'] } } as any, res);
  return res;
}

describe('recording and correcting sales (database)', () => {
  beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await makeOrganizer(OWNER);
    await makeOrganizer(OTHER);
  });
  afterAll(async () => {
    await prisma.item.deleteMany({ where: { id: { startsWith: `${RUN}-` } } });
    await prisma.organizer.deleteMany({ where: { userId: { in: [OWNER, OTHER] } } });
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, OTHER] } } });
    await prisma.$disconnect();
  });

  it('a marketplace sale saves the marketplace, the price and the date once', async () => {
    const id = await makeItem();
    await postTo(id, 'POSHMARK');
    await closePlatformListingRecord(id, 'POSHMARK'); // what the sold email path does first
    await runWithSaleFacts({ price: 10, soldAt: day('2026-10-28') }, () => commitFacebookNativeSale(id, 'POSHMARK', { soldOnPlatform: { platform: 'POSHMARK' } }));
    await commitFacebookNativeSale(id, 'POSHMARK', { soldOnPlatform: { platform: 'POSHMARK' } });
    expect(await salesOf(id)).toEqual([
      expect.objectContaining({ channel: 'POSHMARK', soldPrice: 10, soldAt: day('2026-10-28').toISOString(), soldAtBasis: 'ORDER', quantity: 1 }),
    ]);
  });

  it('with no order date or price: the day it was found sold, and no price', async () => {
    const id = await makeItem();
    await commitFacebookNativeSale(id, 'FB_NATIVE', { soldOnPlatform: { platform: 'FACEBOOK' } });
    expect(await salesOf(id)).toEqual([expect.objectContaining({ channel: 'FACEBOOK', soldPrice: null, soldAtBasis: 'DETECTED' })]);
  });

  it('three copies sold in two places: two sales, none counted twice', async () => {
    const id = await makeItem({ stockTotal: 3 });
    await postTo(id, 'VINTED');
    await commitFacebookNativeSale(id, 'VINTED', { soldOnPlatform: { platform: 'VINTED' } });
    await postTo(id, 'FACEBOOK');
    await commitFacebookNativeSale(id, 'FB_NATIVE', { soldOnPlatform: { platform: 'FACEBOOK' } });
    expect((await salesOf(id)).map((s) => s.channel).sort()).toEqual(['FACEBOOK', 'VINTED']);
  });

  it('a cancelled sale does not come back as the next one', async () => {
    const id = await makeItem({ status: 'SOLD', stockSold: 1, lastSoldVia: 'EBAY' });
    await prisma.ebaySoldEvent.create({ data: { itemId: id, ebayListingId: 'L', ebayOrderId: `${RUN}-o`, ebayLineItemId: '1' } });
    expect((await salesOf(id))[0].channel).toBe('EBAY');
    await voidItemSales(id);
    await prisma.item.update({ where: { id }, data: { lastSoldVia: null } });
    expect((await salesOf(id))[0]).toMatchObject({ channel: null, soldAt: null });
  });

  it('hand-marked copies are taken back one at a time, or by the order that proves them', async () => {
    const id = await makeItem({ status: 'SOLD', stockTotal: 3, stockSold: 3 });
    await recordManualSale({ itemId: id, channel: 'IN_PERSON', quantity: 3 });
    await onSoldItemMadeAvailable({ id, stockTotal: 3 }, 1);
    await releaseManualSaleUnits(id, 1);
    await recordItemSale({ itemId: id, channel: 'EBAY', soldAt: day('2026-11-01'), soldAtBasis: 'ORDER', source: 'MARKETPLACE', externalKey: `${RUN}-e` });
    expect((await prisma.itemSaleRecord.findMany({ where: { itemId: id, voidedAt: null }, orderBy: { createdAt: 'asc' } })).map((r) => [r.channel, r.quantity])).toEqual([['IN_PERSON', 1], ['EBAY', 1]]);
  });

  it('the organizer fills in an unknown sale; the item itself is not touched', async () => {
    const id = await makeItem({ status: 'SOLD', stockSold: 1 });
    const res = await patch(id, { key: `item:${id}`, channel: 'CRAIGSLIST', soldOn: '2026-11-03', soldPrice: 15.5 });
    expect(res.statusCode).toBe(200);
    expect(res.body.sales).toEqual([expect.objectContaining({ channel: 'CRAIGSLIST', soldPrice: 15.5, soldAt: day('2026-11-03').toISOString(), soldAtBasis: 'EDITED' })]);
    // One field at a time, and clearing.
    expect((await patch(id, { key: `item:${id}`, soldPrice: null })).body.sales[0]).toMatchObject({ channel: 'CRAIGSLIST', soldPrice: null });
    expect(await prisma.item.findUniqueOrThrow({ where: { id } })).toMatchObject({ price: 20, status: 'SOLD', stockSold: 1, lastSoldVia: null });
  });

  it('refuses someone else, a sale paid through FindA.Sale, unknown sales and bad values', async () => {
    const id = await makeItem({ status: 'SOLD', stockSold: 1 });
    const key = `item:${id}`;
    expect((await patch(id, { key, channel: 'EBAY' }, OTHER)).statusCode).toBe(404);
    expect((await patch(`${id}-missing`, { key, channel: 'EBAY' })).statusCode).toBe(404);
    expect((await patch(id, { key: 'item:someone-elses', channel: 'EBAY' })).statusCode).toBe(404);
    for (const bad of [{ channel: 'AMAZON' }, { channel: 'FINDASALE' }, { soldOn: '2999-01-01' }, { soldPrice: -1 }, { soldPrice: '5' }, { status: 'AVAILABLE' }, { itemId: 'x' }]) {
      expect((await patch(id, { key, ...bad })).statusCode).toBe(400);
    }
    expect(await prisma.itemSaleRecord.count({ where: { itemId: id } })).toBe(0);
    const p = await prisma.purchase.create({ data: { itemId: id, amount: 12, status: 'PAID', source: 'POS' } });
    expect((await patch(id, { key: `purchase:${p.id}`, soldPrice: 1 })).statusCode).toBe(409);
    await prisma.purchase.delete({ where: { id: p.id } });
  });
});
