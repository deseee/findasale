/**
 * Sold prices from the marketplaces' own orders (2026-12-28). The matching rules first, then real rows in the test Postgres.
 */
jest.mock('../controllers/ebayController', () => ({ endEbayListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/etsyConnector', () => ({ withdrawEtsyListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplaceStockSyncService', () => ({ syncMarketplaceStock: jest.fn(async () => undefined) }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: jest.fn(async () => undefined) }));

import { prisma } from '../lib/prisma';
import { getWantedSaleOrders, reportChatSales, reportSaleOrders } from '../controllers/saleOrdersController';
import { deleteItemSale } from '../controllers/itemSaleController';
import { syncItemStock } from '../services/inventoryStockSync';
import { editItemSale, loadItemSales, recordItemSale, voidItemSales, type ItemSaleRow } from '../services/itemSaleRecords';
import {
  applySaleOrders, fillOlderApiSales, fillPricesByOrder, noteLatestSoldDays, planSaleFills, splitBundle, wantedSaleOrders, type ImportItem, type SaleOrder,
} from '../services/saleOrderImport';
import { planChatSale, type ChatSale } from '../services/facebookChatSales';
import { getInventoryItems } from '../services/itemInventoryService';
import { ebaySaleOrders, oneMailPerOrder, readMailedSale } from '../services/saleOrderBackfill';
import { soldEmailSourceHash } from '../services/soldEmailSourceGuard';

const day = (d: string) => new Date(`${d}T12:00:00.000Z`);
const sale = (over: Partial<ItemSaleRow> = {}): ItemSaleRow => ({
  key: 'job:j1', channel: 'VINTED', soldAt: day('2026-11-05').toISOString(), soldAtBasis: 'DETECTED', soldPrice: null, priceSource: null,
  includesShipping: false, quantity: 1, editable: true, ...over,
});
const item = (over: Partial<ImportItem> = {}): ImportItem => ({
  id: 'i1', title: 'Brass Banker Lamp, Green Shade', status: 'SOLD', createdAt: day('2026-09-01'), stockTotal: 1, stockSold: 1, listingType: 'FIXED',
  sales: [sale()], listedOn: new Set(['VINTED']), remoteIds: new Set(), emailSales: new Map(), ...over,
});
const order = (over: Partial<SaleOrder> = {}): SaleOrder => ({ channel: 'VINTED', orderId: 'conv-1', title: 'Brass Banker Lamp, Green Shade', price: 12, source: 'ORDER_PAGE', ...over });
const plan = (items: ImportItem[], orders: SaleOrder[], used: string[] = []) => planSaleFills(items, orders, new Set(used));

describe('planSaleFills', () => {
  it('one order, one sale: price, source and order are kept', () => {
    expect(plan([item()], [order()])).toEqual({
      fills: [{ itemId: 'i1', key: 'job:j1', quantity: 1, channel: 'VINTED', orderKey: 'VINTED:conv-1', soldPrice: 12, priceSource: 'ORDER_PAGE', soldAt: null,
        shown: { soldAt: day('2026-11-05').toISOString(), soldAtBasis: 'DETECTED' } }],
      outcomes: ['filled'],
    });
  });

  it('the order brings its own day, but not over a day the organizer set', () => {
    expect(plan([item()], [order({ soldAt: day('2026-11-04') })]).fills[0].soldAt).toEqual(day('2026-11-04'));
    const edited = item({ sales: [sale({ soldAtBasis: 'EDITED' })] });
    expect(plan([edited], [order({ soldAt: day('2026-11-04') })]).fills[0].soldAt).toBeNull();
  });

  it('never replaces a price, and says when the two disagree', () => {
    const priced = item({ sales: [sale({ soldPrice: 10, priceSource: 'ORGANIZER' })] });
    expect(plan([priced], [order()])).toEqual({ fills: [], outcomes: ['other_price'] });
    expect(plan([priced], [order({ price: 10 })])).toEqual({ fills: [], outcomes: ['known'] });
  });

  it('leaves alone what could mean two things', () => {
    // Two orders for one sale.
    expect(plan([item()], [order(), order({ orderId: 'conv-2', price: 15 })])).toEqual({ fills: [], outcomes: ['unclear', 'unclear'] });
    // Two items with one title, both sold there.
    expect(plan([item(), item({ id: 'i2', sales: [sale({ key: 'job:j2' })] })], [order()]).outcomes).toEqual(['unclear']);
    // A bundle has one price for several things.
    expect(plan([item({ title: 'Bundle 4 items' })], [order({ title: 'Bundle 4 items' })]).outcomes).toEqual(['unclear']);
    expect(plan([item()], [order({ title: '2 items in bundle' })]).outcomes).toEqual(['unclear']);
  });

  it('two items share a title: the order is the one that sold there', () => {
    const other = item({ id: 'i2', sales: [sale({ key: 'job:j2', channel: 'EBAY' })] });
    expect(plan([item(), other], [order()]).fills.map((f) => f.itemId)).toEqual(['i1']);
    expect(plan([item(), item({ id: 'i2', status: 'AVAILABLE', sales: [] })], [order()]).fills.map((f) => f.itemId)).toEqual(['i1']);
  });

  it('another marketplace, another item, an older order: nothing', () => {
    expect(plan([item({ sales: [sale({ channel: 'EBAY' })] })], [order()]).outcomes).toEqual(['elsewhere']);
    expect(plan([item({ status: 'AVAILABLE', stockSold: 0, sales: [] })], [order()]).outcomes).toEqual(['for_sale']); // sold there, still for sale here
    expect(plan([item()], [order({ title: 'Brass Banker Lamp' })]).outcomes).toEqual(['no_item']);
    expect(plan([item()], [order({ soldAt: day('2026-06-01') })]).outcomes).toEqual(['no_item']); // before the item came here
    expect(plan([item()], [order({ soldAt: day('2026-12-01') })]).fills).toEqual([]); // after it was found sold
  });

  it('a cut or Poshmark-worded title still names one item, a short or shared start does not', () => {
    const long = item({ title: 'Nintendo Wii Messenger Bag, Official Travel Carry Case with Strap and Game Pockets, Blue', sales: [sale({ channel: 'POSHMARK' })] });
    const cut = 'Nintendo Wii Messenger Bag, Official Travel Carry Case with...';
    expect(plan([long], [order({ channel: 'POSHMARK', title: cut })]).outcomes).toEqual(['filled']);
    expect(plan([long], [order({ channel: 'POSHMARK', title: 'Nintendo Wii...' })]).outcomes).toEqual(['no_item']);
    expect(plan([long, item({ id: 'i2', title: `${long.title} II`, sales: [sale({ key: 'x', channel: 'POSHMARK' })] })], [order({ channel: 'POSHMARK', title: cut })]).outcomes).toEqual(['unclear']);
    const cart = item({ title: 'Star Raiders Atari Cartridge', sales: [sale({ channel: 'POSHMARK' })] });
    expect(plan([cart], [order({ channel: 'POSHMARK', title: 'Star Raiders Atari Cart' })]).outcomes).toEqual(['filled']);
  });

  it('the listing id or the email that made the sale decides before the title', () => {
    const byId = item({ title: 'Renamed since', remoteIds: new Set(['MERCARI:m55']), sales: [sale({ channel: 'MERCARI' })] });
    expect(plan([byId], [order({ channel: 'MERCARI', remoteListingId: 'm55' })]).fills[0].itemId).toBe('i1');
    const key = 'sold-email:Vinted:<a@b>';
    const twins = [
      item({ stockTotal: 2, stockSold: 2, sales: [sale({ key: 'job:a' }), sale({ key: 'job:b' })], emailSales: new Map([[soldEmailSourceHash(key), 'job:b']]) }),
    ];
    expect(plan(twins, [order({ emailKey: key, source: 'ORDER_EMAIL' })]).fills[0]).toMatchObject({ key: 'job:b', soldPrice: 12, priceSource: 'ORDER_EMAIL' });
  });

  it('a sale with no marketplace is filled only where this app listed it, or on a day that fits', () => {
    const blank = sale({ key: 'item:i1', channel: null, soldAt: null, soldAtBasis: null });
    expect(plan([item({ sales: [blank] })], [order()]).fills[0]).toMatchObject({ key: 'item:i1', channel: 'VINTED', soldPrice: 12 });
    expect(plan([item({ sales: [blank], listedOn: new Set() })], [order()])).toEqual({ fills: [], outcomes: ['unclear'] });
    expect(plan([item({ sales: [blank], listedOn: new Set() })], [order({ soldAt: day('2026-11-01') })]).outcomes).toEqual(['filled']);
    // An email stays the same when its order is cancelled later.
    expect(plan([item({ sales: [blank] })], [order({ soldAt: day('2026-11-01'), source: 'ORDER_EMAIL' })]).fills).toEqual([]);
  });

  it('several copies: same price fits any of them, different prices need days', () => {
    const three = (orders: SaleOrder[], sales: ItemSaleRow[]) => plan([item({ stockTotal: 3, stockSold: sales.length, sales })], orders);
    const a = sale({ key: 'job:a', soldAt: day('2026-11-01').toISOString() });
    const b = sale({ key: 'job:b', soldAt: day('2026-11-20').toISOString() });
    expect(three([order(), order({ orderId: 'conv-2' })], [a, b]).outcomes).toEqual(['filled', 'filled']);
    expect(three([order(), order({ orderId: 'conv-2', price: 15 })], [a, b])).toEqual({ fills: [], outcomes: ['unclear', 'unclear'] });
    const dated = three([order({ orderId: 'late', price: 15, soldAt: day('2026-11-19') }), order({ soldAt: day('2026-10-31') })], [b, a]);
    expect(dated.fills.map((f) => [f.key, f.soldPrice]).sort()).toEqual([['job:a', 12], ['job:b', 15]]);
    // One undated order for two open sales says nothing about which.
    expect(three([order()], [a, b]).fills).toEqual([]);
  });

  it('several copies with no record: each dated order becomes one sale, undated ones do not', () => {
    const four = item({ stockTotal: 5, stockSold: 4, sales: [sale({ key: 'item:i1', channel: null, soldAt: null, soldAtBasis: null, quantity: 4 })] });
    const orders = [order({ soldAt: day('2026-10-01') }), order({ orderId: 'conv-2', price: 15, soldAt: day('2026-10-09') })];
    expect(plan([four], orders).fills.map((f) => [f.key, f.quantity, f.soldPrice])).toEqual([[null, 1, 12], [null, 1, 15]]);
    expect(plan([four], orders.map((o) => ({ ...o, soldAt: null }))).fills).toEqual([]);
  });

  it('the same sale from the email and then the order page is one sale', () => {
    const two = item({ stockTotal: 2, stockSold: 2, sales: [sale({ key: 'job:a', soldPrice: 12, priceSource: 'ORDER_EMAIL' }), sale({ key: 'job:b' })] });
    expect(plan([two], [order()])).toEqual({ fills: [], outcomes: ['known'] });
    expect(plan([two], [order(), order({ orderId: 'conv-2', price: 14 })]).fills.map((f) => [f.key, f.soldPrice])).toEqual([['job:b', 14]]);
  });

  it('an order already on record, or sent twice, is not used again', () => {
    expect(plan([item()], [order()], ['VINTED:conv-1'])).toEqual({ fills: [], outcomes: ['known'] });
    expect(plan([item()], [order(), order()]).outcomes).toEqual(['filled', 'known']);
  });
});

describe('orders with a time, cancelled orders, bundles and chats', () => {
  const at = (t: string) => new Date(`2026-11-${t}:00.000Z`);
  const found = (key: string, t: string) => sale({ key, soldAt: at(t).toISOString() });
  const many = (sales: ItemSaleRow[], over: Partial<ImportItem> = {}) => item({ stockTotal: 9, stockSold: sales.length, sales, ...over });

  it('orders go to the sale recorded just after them, in any order of arrival', () => {
    const rows = [found('job:b', '03T10:04'), found('job:a', '02T08:01')];
    const orders = [order({ orderId: 'late', price: 9, soldAt: at('03T10:01') }), order({ orderId: 'early', price: 7, soldAt: at('02T07:58') })];
    expect(plan([many(rows)], orders).fills.map((f) => [f.key, f.soldPrice]).sort()).toEqual([['job:a', 7], ['job:b', 9]]);
    // A sale found before the order was made is another sale.
    expect(plan([many([found('job:a', '02T08:01')])], [order({ soldAt: at('02T09:30') })]).fills).toEqual([]);
    // Two prices, minutes apart, one sale: not guessed.
    expect(plan([many([found('job:a', '02T08:01')])], [order({ price: 7, soldAt: at('02T07:58') }), order({ orderId: 'x', price: 9, soldAt: at('02T07:50') })]).fills).toEqual([]);
  });

  it('a cancelled order marks its sale and gives it no price', () => {
    const rows = [found('job:a', '02T08:01'), found('job:b', '05T08:01')];
    const orders = [order({ orderId: 'gone', soldAt: at('02T07:58'), canceled: true }), order({ orderId: 'paid', soldAt: at('05T07:58') })];
    const { fills, outcomes } = plan([many(rows)], orders);
    expect(outcomes).toEqual(['canceled', 'filled']);
    expect(fills.find((f) => f.key === 'job:a')).toMatchObject({ canceledOn: at('02T07:58'), soldPrice: null, soldAt: null });
    expect(fills.find((f) => f.key === 'job:b')).toMatchObject({ soldPrice: 12 });
    // Nothing recorded here, or no day to tell which: nothing to do.
    expect(plan([item({ status: 'AVAILABLE', sales: [] })], [order({ soldAt: at('02T07:58'), canceled: true })])).toEqual({ fills: [], outcomes: ['known'] });
    expect(plan([many(rows)], [order({ canceled: true })]).fills).toEqual([]);
  });

  it('a title that changed since still names one item sold that day, a loose likeness does not', () => {
    const lamp = item({ title: 'Emeralite Bankers Lamp, Green Glass Shade, Brass Base 1916', sales: [found('job:a', '02T08:01')] });
    const old = order({ title: 'Emeralite Bankers Lamp Green Glass Shade 1916 Rare', soldAt: at('02T07:58') });
    expect(plan([lamp], [old]).fills.map((f) => f.itemId)).toEqual(['i1']);
    expect(plan([lamp], [{ ...old, title: 'Emeralite Bankers Lamp Green Glass Shade 1920 Rare' }]).outcomes).toEqual(['no_item']); // another number
    expect(plan([lamp], [{ ...old, soldAt: at('20T07:58') }]).outcomes).toEqual(['no_item']);
    expect(plan([lamp, { ...lamp, id: 'i2', title: `${lamp.title} Pair` }], [old]).outcomes).toEqual(['no_item']);
  });

  it('a bundle is one order per item, and its shares add up to what was paid', () => {
    const lines = [{ title: 'Vase A', price: 10 }, { title: 'Vase B', price: 5 }, { title: 'Vase C', price: 5 }];
    expect(splitBundle(order({ price: 20 }), lines).map((o) => [o.orderId, o.title, o.price, o.source])).toEqual([
      ['conv-1:1', 'Vase A', 10, 'ORDER_PAGE'], ['conv-1:2', 'Vase B', 5, 'ORDER_PAGE'], ['conv-1:3', 'Vase C', 5, 'ORDER_PAGE'],
    ]);
    const cut = splitBundle(order({ price: 16.99 }), lines);
    expect(cut.map((o) => o.source)).toEqual(['ORDER_SHARE', 'ORDER_SHARE', 'ORDER_SHARE']);
    expect(cut.reduce((c, o) => c + Math.round(o.price * 100), 0)).toBe(1699);
    expect(splitBundle(order({ price: 25 }), lines)).toEqual([]); // paid more than the items: something is missing
    expect(splitBundle(order({ price: 10 }), lines.slice(0, 1))).toEqual([]);
  });

  it('an eBay order reaches a sale marked by hand; a cancelled one says nothing', () => {
    const line = { lineItemId: '1', legacyItemId: '99', title: 'Brass Banker Lamp, Green Shade', quantity: 1, lineItemCost: { value: '40.0', currency: 'USD' } };
    const o = { orderId: '1-2', creationDate: '2026-11-04T10:00:00.000Z', orderPaymentStatus: 'PAID', lineItems: [line] } as any;
    const read = ebaySaleOrders([o]);
    expect(read).toEqual([expect.objectContaining({ channel: 'EBAY', orderId: '1-2:1', price: 40, saleKey: 'ebay:1-2:1', remoteListingId: '99' })]);
    const byHand = item({ sales: [sale({ key: 'item:i1', channel: null, soldAt: null, soldAtBasis: null })], listedOn: new Set() });
    expect(plan([byHand], read).fills[0]).toMatchObject({ key: 'item:i1', channel: 'EBAY', soldPrice: 40 });
    expect(ebaySaleOrders([{ ...o, cancelStatus: { cancelState: 'CANCELED' } }])).toEqual([]);
  });

  it('a Facebook chat completes the sale it fits and nothing else', () => {
    const chat = (over: Partial<ChatSale> = {}): ChatSale => ({ chatId: 'h123', title: 'Brass Banker Lamp, Green Shade', lastDay: day('2026-11-04'), price: 9, ...over });
    const row = (over: Partial<ItemSaleRow>) => item({ sales: [sale(over)] });
    const blank = { channel: null, soldAt: null, soldAtBasis: null } as const;
    expect(planChatSale([row(blank)], chat())).toMatchObject({ outcome: 'filled', soldAt: day('2026-11-04'), price: 9 });
    expect(planChatSale([row({ ...blank, soldAt: day('2026-11-20').toISOString(), soldAtBasis: 'BY' })], chat())).toMatchObject({ soldAt: day('2026-11-04') });
    expect(planChatSale([row({ channel: 'FACEBOOK', soldPrice: 8 })], chat())).toEqual({ outcome: 'known' });
    expect(planChatSale([row({ channel: 'EBAY' })], chat())).toEqual({ outcome: 'elsewhere' });
    expect(planChatSale([row({ channel: null })], chat({ lastDay: day('2026-12-20') }))).toEqual({ outcome: 'elsewhere' });
    expect(planChatSale([row(blank), item({ id: 'i2', sales: [sale(blank)] })], chat())).toEqual({ outcome: 'no_item' });
    expect(planChatSale([row({ key: 'purchase:p', channel: 'FINDASALE_POS', editable: false, soldAtBasis: 'ORDER' })], chat())).toMatchObject({ outcome: 'filled', soldAt: null, price: null });
    expect(planChatSale([row({ key: 'purchase:p', channel: 'FINDASALE_POS', editable: false, soldAt: day('2026-11-20').toISOString() })], chat())).toEqual({ outcome: 'elsewhere' });
  });
});

describe('sold emails read for their price', () => {
  const token = async () => 'org-1';
  const mail = (over: object) => ({
    links: [], recipientAddresses: ['sold-abc123def456@mail.finda.sale'], arcAuthenticationResults: [], ...over,
  }) as any;
  it('an email that is not from the marketplace says nothing', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const forged = mail({ from: 'no-reply@vinted.com', subject: 'You sold an item on Vinted', rawBody: 'bob has bought Lamp $5.00 We will transfer', authenticationResults: [] });
    expect(await readMailedSale('Vinted', forged, { key: 'k', sentAt: day('2026-11-01') }, token)).toBeNull();
    expect(await readMailedSale('Mercari', mail({ from: 'x@y.z', subject: "You've made a sale: Lamp" }), { key: 'k', sentAt: null }, token)).toBeNull();
  });
  it('an order email and its label email are one order, the dated one kept', () => {
    const s = (soldAt: Date | null) => ({ organizerId: 'o', order: order({ channel: 'FACEBOOK', orderId: '1017', soldAt }) });
    expect(oneMailPerOrder([s(null), s(day('2026-11-01'))])).toEqual([s(day('2026-11-01'))]);
  });
});

// ---------------------------------------------------------------------------------------------

const RUN = `soi-${Date.now()}`;
const [OWNER, OTHER] = [`${RUN}-owner`, `${RUN}-other`];
const ORG = `${OWNER}-org`;
let n = 0;

async function makeItem(over: Record<string, unknown> = {}) {
  const id = `${RUN}-item-${++n}`;
  const title = `Test Vase Number ${RUN} ${n}`;
  await prisma.item.create({ data: { id, title, price: 20, organizerId: ORG, embedding: [], status: 'SOLD', stockSold: 1, ...over } as any });
  return { id, title };
}
const listed = (itemId: string, platform: any) => prisma.marketplaceListingJob.create({ data: { itemId, action: 'POST', status: 'POSTED', platform } });
const soldRow = (itemId: string, platform: any) =>
  prisma.marketplaceListingJob.create({ data: { itemId, action: 'REMOVE', status: 'REMOVED', platform, lastErrorMessage: `sold_on_${String(platform).toLowerCase()}` } });
async function salesOf(id: string) {
  const it = await prisma.item.findUniqueOrThrow({ where: { id } });
  return (await loadItemSales([it])).get(id) ?? [];
}
async function call(fn: any, userId: string, body?: unknown) {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await fn({ user: { id: userId }, body } as any, res);
  return res;
}

describe('filling sales (database)', () => {
  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const id of [OWNER, OTHER]) {
      await prisma.user.create({ data: { id, email: `${id}@sold.test`, name: 'Sold Test', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
      await prisma.organizer.create({ data: { id: `${id}-org`, userId: id, businessName: 'Sold Test', address: '1 Main St' } });
    }
  });
  afterAll(async () => {
    await prisma.item.deleteMany({ where: { id: { startsWith: `${RUN}-` } } });
    await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { contains: RUN } } });
    await prisma.organizer.deleteMany({ where: { userId: { in: [OWNER, OTHER] } } });
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, OTHER] } } });
    await prisma.$disconnect();
  });

  it('the extension is told which page to read, and its rows complete the sale once', async () => {
    const { id, title } = await makeItem({ lastSoldVia: 'VINTED' });
    await listed(id, 'VINTED');
    await soldRow(id, 'VINTED');
    const wanted = (await call(getWantedSaleOrders, OWNER)).body.wanted;
    expect(wanted).toEqual([{ platform: 'VINTED', sales: 1, key: expect.any(String) }]);

    const body = { platform: 'VINTED', orders: [{ orderId: `${RUN}-c1`, title, price: 12.5 }] };
    expect((await call(reportSaleOrders, OTHER, body)).body.summary).toMatchObject({ filled: 0, no_item: 1 }); // someone else's shop
    expect((await call(reportSaleOrders, OWNER, body)).body.summary).toMatchObject({ filled: 1 });
    expect((await call(reportSaleOrders, OWNER, body)).body.summary).toMatchObject({ filled: 0, known: 1 });
    expect(await salesOf(id)).toEqual([expect.objectContaining({ channel: 'VINTED', soldPrice: 12.5, priceSource: 'ORDER_PAGE', soldAt: expect.any(String), soldAtBasis: 'DETECTED' })]);
    // The price is there. The page is read again once a day while the buyer can still send it back, and not after that.
    const [again] = (await call(getWantedSaleOrders, OWNER)).body.wanted;
    expect(again).toMatchObject({ platform: 'VINTED', sales: 1 });
    expect(await wantedSaleOrders(ORG)).toEqual([again]);
    expect((await wantedSaleOrders(ORG, new Date(Date.now() + 24 * 3600 * 1000)))[0].key).not.toBe(again.key);
    expect(await wantedSaleOrders(ORG, new Date(Date.now() + 60 * 24 * 3600 * 1000))).toEqual([]);
    expect(await prisma.item.findUniqueOrThrow({ where: { id } })).toMatchObject({ price: 20, status: 'SOLD', stockSold: 1 });
  });

  it('refuses rows it cannot trust', async () => {
    const ok = { orderId: 'abcd', title: 'Vase', price: 5 };
    for (const bad of [{ platform: 'EBAY', orders: [ok] }, { platform: 'VINTED', orders: [{ ...ok, price: -1 }] }, { platform: 'VINTED', orders: [{ ...ok, price: '5' }] },
      { platform: 'VINTED', orders: [{ ...ok, orderId: '../x' }] }, { platform: 'VINTED', orders: Array(301).fill(ok) }, {}]) {
      expect((await call(reportSaleOrders, OWNER, bad)).statusCode).toBe(400);
    }
  });

  it('what the organizer typed stays, and their own edit says so', async () => {
    const { id, title } = await makeItem({ lastSoldVia: 'MERCARI' });
    const it = await prisma.item.findUniqueOrThrow({ where: { id } });
    await editItemSale(it, `item:${id}`, { soldPrice: 30 });
    expect(await applySaleOrders(ORG, [{ channel: 'MERCARI', orderId: `${RUN}-m1`, title, price: 61.6, source: 'ORDER_PAGE' }])).toMatchObject({ filled: 0, other_price: 1 });
    expect(await salesOf(id)).toEqual([expect.objectContaining({ soldPrice: 30, priceSource: 'ORGANIZER' })]);
  });

  it('one copy of several marked sold together gets a line of its own, and the others stay', async () => {
    // Marked sold as a whole: the stock never counted the copies. And the usual case, where it did.
    for (const over of [{ stockTotal: 6, stockSold: 0 }, { stockTotal: 10, stockSold: 6 }]) {
      const { id } = await makeItem({ ...over, lastSoldVia: null });
      const it = await prisma.item.findUniqueOrThrow({ where: { id } });
      const lines = async () => (await salesOf(id)).map((r) => [r.quantity, r.channel, r.soldPrice]).sort((a, b) => Number(a[0]) - Number(b[0]));
      expect(await editItemSale(it, `item:${id}`, { copies: 7, soldPrice: 6 })).toMatchObject({ ok: false, status: 409 });
      expect(await editItemSale(it, `item:${id}`, { copies: 1, channel: 'FACEBOOK', soldPrice: 6, soldAt: day('2026-12-24') })).toMatchObject({ ok: true });
      expect(await lines()).toEqual([[1, 'FACEBOOK', 6], [5, null, null]]);
      const priced = (await salesOf(id)).find((r) => r.quantity === 1)!;
      expect(await editItemSale(it, priced.key, { soldPrice: 7 })).toMatchObject({ ok: true });
      expect(await editItemSale(it, `item:${id}`, { copies: 2, channel: 'IN_PERSON', soldPrice: 9 })).toMatchObject({ ok: true });
      expect(await lines()).toEqual([[1, 'FACEBOOK', 7], [2, 'IN_PERSON', 9], [3, null, null]]);
      const pair = (await salesOf(id)).find((r) => r.quantity === 2)!;
      expect(await editItemSale(it, pair.key, { copies: 1, soldPrice: 4 })).toMatchObject({ ok: false, status: 409 });
    }
  });

  it('an order for one of several copies marked sold together leaves the others on the list', async () => {
    const { id, title } = await makeItem({ stockTotal: 6, stockSold: 0, lastSoldVia: null });
    expect(await applySaleOrders(ORG, [{ channel: 'FACEBOOK', orderId: `${RUN}-six`, title, price: 6, source: 'ORDER_PAGE', soldAt: new Date() }])).toMatchObject({ filled: 1 });
    expect((await salesOf(id)).map((r) => [r.quantity, r.channel, r.soldPrice]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[1, 'FACEBOOK', 6], [5, null, null]]);
  });

  it('an undone sale does not take its old order back', async () => {
    const { id, title } = await makeItem({ lastSoldVia: 'POSHMARK' });
    const o: SaleOrder = { channel: 'POSHMARK', orderId: `${RUN}-p1`, title, price: 10, source: 'ORDER_PAGE', soldAt: new Date() };
    expect(await applySaleOrders(ORG, [o])).toMatchObject({ filled: 1 });
    await voidItemSales(id);
    expect(await applySaleOrders(ORG, [o])).toMatchObject({ filled: 0, known: 1 });
    expect((await salesOf(id))[0].soldPrice).toBeNull();
  });

  it('Discogs orders reach an older sale by its listing', async () => {
    const { id } = await makeItem({ lastSoldVia: 'DISCOGS', discogsListingId: `${RUN}-d` });
    await fillOlderApiSales(ORG, 'DISCOGS', [{ orderId: `${RUN}-1`, listingId: `${RUN}-d`, price: 8, soldAt: new Date().toISOString() }]);
    expect(await salesOf(id)).toEqual([expect.objectContaining({ channel: 'DISCOGS', soldPrice: 8, priceSource: 'ORDER_API', soldAtBasis: 'ORDER' })]);
  });

  it('eBay sales are looked up by their order; one with no price is not asked for again', async () => {
    const [a, b, c] = [await makeItem({ lastSoldVia: 'EBAY' }), await makeItem({ lastSoldVia: 'EBAY' }), await makeItem({ lastSoldVia: 'EBAY' })];
    const rows = [a, b, c].map((i, k) => ({ itemId: i.id, key: `ebay:${RUN}-${k}:1`, quantity: 1, orderId: `${RUN}-${k}`, lineId: '1', seenAt: day('2026-10-03') }));
    for (const r of rows) await prisma.ebaySoldEvent.create({ data: { itemId: r.itemId, ebayListingId: 'L', ebayOrderId: r.orderId, ebayLineItemId: '1' } });
    const read = jest.fn(async (orderId: string) => (orderId.endsWith('-0') ? { price: 18, soldAt: day('2026-10-02') } : orderId.endsWith('-1') ? null : undefined));
    const go = () => fillPricesByOrder({ channel: 'EBAY', organizerId: ORG, sales: rows, read, limit: 10 });
    expect(await go()).toEqual({ filled: 1, checked: 3 });
    expect(await go()).toEqual({ filled: 0, checked: 1 }); // only the one that could not be read
    expect(await salesOf(a.id)).toEqual([expect.objectContaining({ channel: 'EBAY', soldPrice: 18, priceSource: 'ORDER_API', soldAt: day('2026-10-02').toISOString() })]);
    expect((await salesOf(b.id))[0].soldPrice).toBeNull();
  });

  it('a new sale keeps its order, and a second record of the order is saved without it', async () => {
    const { id } = await makeItem({ stockTotal: 3, stockSold: 2 });
    const rec = { itemId: id, channel: 'VINTED' as const, soldAt: new Date(), soldAtBasis: 'ORDER' as const, soldPrice: 5, priceSource: 'ORDER_EMAIL' as const, source: 'MARKETPLACE' as const, orderKey: `VINTED:${RUN}-k` };
    await recordItemSale(rec);
    await recordItemSale(rec);
    expect((await prisma.itemSaleRecord.findMany({ where: { itemId: id } })).map((r) => r.orderKey).sort()).toEqual([`VINTED:${RUN}-k`, null].sort());
  });

  it('a cancelled order shows on its sale, also when it is cancelled after it was matched', async () => {
    const { id, title } = await makeItem({ lastSoldVia: 'VINTED' });
    await soldRow(id, 'VINTED');
    const soldOn = new Date(Date.now() - 60 * 1000).toISOString();
    const send = (over: object) => call(reportSaleOrders, OWNER, { platform: 'VINTED', orders: [{ orderId: `${RUN}-x`, title, price: 5.99, soldOn, ...over }] });
    expect((await send({})).body.summary).toMatchObject({ filled: 1 });
    expect((await salesOf(id))[0].canceled).toBeUndefined();
    await send({ canceled: true });
    expect((await salesOf(id))[0]).toMatchObject({ canceled: true, soldPrice: 5.99 });
    expect(await prisma.item.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'SOLD', stockSold: 1 }); // putting it back is the organizer's call
  });

  describe('a sale that did not happen', () => {
    const remove = async (userId: string, id: string, key: unknown) => {
      const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
      await deleteItemSale({ user: { id: userId, role: 'ORGANIZER', roles: ['ORGANIZER'] }, params: { id }, body: { key } } as any, res);
      return res;
    };
    const stock = async (id: string) => { const i = await prisma.item.findUniqueOrThrow({ where: { id } }); return [i.status, i.stockSold, i.lastSoldVia]; };

    it('one item goes back on sale, once, and its old order is not read as a new sale', async () => {
      const { id, title } = await makeItem({ lastSoldVia: 'VINTED' });
      await soldRow(id, 'VINTED');
      const soldOn = new Date(Date.now() - 60 * 1000).toISOString();
      const send = () => call(reportSaleOrders, OWNER, { platform: 'VINTED', orders: [{ orderId: `${RUN}-neon`, title, price: 27.99, soldOn, canceled: true }] });
      expect((await send()).body.summary).toMatchObject({ canceled: 1 });
      const [row] = await salesOf(id);
      expect(row).toMatchObject({ canceled: true, soldPrice: null });
      expect((await remove(OTHER, id, row.key)).statusCode).toBe(404); // someone else's item
      expect((await remove(OWNER, id, undefined)).statusCode).toBe(400);
      expect(await stock(id)).toEqual(['SOLD', 1, 'VINTED']);
      expect((await remove(OWNER, id, row.key)).body).toEqual({ ok: true, sales: [] });
      expect(await stock(id)).toEqual(['AVAILABLE', 0, null]);
      await new Promise((r) => setTimeout(r, 20));
      expect(syncItemStock).toHaveBeenCalledWith(id, expect.any(String));
      expect((await remove(OWNER, id, row.key)).statusCode).toBe(404);
      expect((await send()).body.summary).toMatchObject({ canceled: 0 });
      // Sold for real later: the old records do not speak for that sale.
      await prisma.item.update({ where: { id }, data: { status: 'SOLD', stockSold: 1 } });
      expect((await salesOf(id))[0]).toMatchObject({ channel: null, soldPrice: null });
    });

    it('one of several copies: only that sale goes, and only one copy comes back', async () => {
      const { id } = await makeItem({ stockTotal: 3, stockSold: 3 });
      const jobs = [await soldRow(id, 'VINTED'), await soldRow(id, 'VINTED')];
      await recordItemSale({ itemId: id, channel: 'EBAY', soldAt: new Date(), soldAtBasis: 'ORDER', soldPrice: 5, source: 'MARKETPLACE' });
      expect((await remove(OWNER, id, `job:${jobs[0].id}`)).body.sales).toHaveLength(2);
      expect(await stock(id)).toEqual(['AVAILABLE', 2, null]);
      const rec = (await salesOf(id)).find((r) => r.channel === 'EBAY')!;
      expect((await remove(OWNER, id, rec.key)).body.sales.map((r: ItemSaleRow) => r.key)).toEqual([`job:${jobs[1].id}`]);
      expect(await stock(id)).toEqual(['AVAILABLE', 1, null]);
    });

    it('a payment, several copies in one row, a kit and a card lot are refused', async () => {
      const paid = await makeItem({ lastSoldVia: 'POS' });
      await prisma.purchase.create({ data: { id: `${RUN}-paid`, itemId: paid.id, amount: 20, status: 'PAID', source: 'POS' } as any });
      expect((await remove(OWNER, paid.id, `purchase:${RUN}-paid`)).statusCode).toBe(409);
      await prisma.purchase.delete({ where: { id: `${RUN}-paid` } });
      const many = await makeItem({ stockTotal: 5, stockSold: 4 });
      expect((await remove(OWNER, many.id, `item:${many.id}`)).statusCode).toBe(409);
      const kit = await makeItem({ listingType: 'KIT' });
      expect((await remove(OWNER, kit.id, `item:${kit.id}`)).statusCode).toBe(409);
      for (const [i, n] of [[paid, 1], [many, 4], [kit, 1]] as const) expect((await stock(i.id))[1]).toBe(n);
    });
  });

  it('a bundle fills each item, and an order no title fits is asked for by its listing', async () => {
    const [a, b] = [await makeItem({ lastSoldVia: 'VINTED' }), await makeItem({ lastSoldVia: 'VINTED' })];
    for (const i of [a, b]) await soldRow(i.id, 'VINTED');
    const soldOn = new Date(Date.now() - 60 * 1000).toISOString();
    const res = await call(reportSaleOrders, OWNER, { platform: 'VINTED', orders: [
      { orderId: `${RUN}-b`, title: 'Bundle 2 items', price: 12, soldOn, items: [{ title: a.title, price: 10 }, { title: b.title, price: 5 }] },
      { orderId: `${RUN}-u`, title: 'Something that is not here', price: 3, soldOn },
    ] });
    expect(res.body).toMatchObject({ summary: { filled: 2, no_item: 1 }, lookUp: [`${RUN}-u`] });
    expect([(await salesOf(a.id))[0], (await salesOf(b.id))[0]].map((r) => [r.soldPrice, r.priceSource])).toEqual([[8, 'ORDER_SHARE'], [4, 'ORDER_SHARE']]);
  });

  it('a sold item with no date gets "on or before" once', async () => {
    const { id } = await makeItem();
    await noteLatestSoldDays(ORG);
    const [first] = await salesOf(id);
    expect(first).toMatchObject({ channel: null, soldAtBasis: 'BY', soldPrice: null });
    await prisma.item.update({ where: { id }, data: { description: 'changed later' } });
    expect(await noteLatestSoldDays(ORG)).toBe(0);
    expect((await salesOf(id))[0].soldAt).toBe(first.soldAt);
  });

  it('a Facebook chat fills a sale, and says where a register buyer came from', async () => {
    const [a, b, c] = [await makeItem(), await makeItem({ lastSoldVia: 'POS' }), await makeItem({ lastSoldVia: 'POS' })];
    for (const [k, i] of [b, c].entries()) {
      await prisma.purchase.create({ data: { id: `${RUN}-pay-${k}`, itemId: i.id, amount: 20, status: 'PAID', source: 'POS', clientTransactionId: `${RUN}-ticket` } as any });
    }
    const today = new Date().toISOString().slice(0, 10);
    const chats = [{ chatId: 'habc1234', title: a.title, lastDay: today, price: 9 }, { chatId: 'habc1235', title: b.title, lastDay: today }];
    expect((await call(reportChatSales, OTHER, { chats })).body.summary).toMatchObject({ filled: 0, no_item: 2 });
    expect((await call(reportChatSales, OWNER, { chats })).body.summary).toMatchObject({ filled: 2 });
    expect((await call(reportChatSales, OWNER, { chats })).body.summary).toMatchObject({ filled: 0, known: 2 });
    expect((await salesOf(a.id))[0]).toMatchObject({ channel: 'FACEBOOK', soldPrice: 9, priceSource: 'CHAT' });
    // One ticket, one buyer: the other item on it came from the same chat.
    for (const i of [b, c]) expect((await salesOf(i.id))[0]).toMatchObject({ channel: 'FACEBOOK', paidVia: 'FINDASALE_POS', soldPrice: 20, editable: false });
    for (const bad of [{}, { chats: [] }, { chats: [{ chatId: 'habc', title: 'x', lastDay: 'soon' }] }]) expect((await call(reportChatSales, OWNER, bad)).statusCode).toBe(400);
    await prisma.purchase.deleteMany({ where: { id: { startsWith: RUN } } });
  });

  it('the inventory page finds what sold, copies sold from an item with stock left included', async () => {
    const gone = await makeItem({ inInventory: false });
    const some = await makeItem({ status: 'AVAILABLE', stockTotal: 5, stockSold: 2, inInventory: false });
    const none = await makeItem({ status: 'AVAILABLE', stockSold: 0, inInventory: true });
    const ids = (await getInventoryItems(ORG, { status: 'SOLD' })).map((i) => i.id);
    expect([gone, some, none].map((i) => ids.includes(i.id))).toEqual([true, true, false]);
    expect((await getInventoryItems(`${OTHER}-org`, { status: 'SOLD' })).length).toBe(0);
    expect((await getInventoryItems(ORG)).map((i) => i.id)).toEqual([none.id]); // the inventory itself is as it was
  });

  it('asks only for the pages that could explain an open sale', async () => {
    const before = await wantedSaleOrders(ORG);
    const { id } = await makeItem();
    await listed(id, 'POSHMARK');
    const after = await wantedSaleOrders(ORG);
    const posh = (w: typeof before) => w.find((x) => x.platform === 'POSHMARK');
    expect(posh(after)!.sales).toBe((posh(before)?.sales ?? 0) + 1);
    expect(posh(after)!.key).not.toBe(posh(before)?.key);
  });

  describe('two shops report the same order id', () => {
    const OTHER_ORG = `${OTHER}-org`;
    const keyOf = async (itemId: string) => (await prisma.itemSaleRecord.findMany({ where: { itemId } })).map((r) => r.orderKey);
    const pair = async () => {
      const mine = await makeItem({ lastSoldVia: 'VINTED' });
      const theirs = await makeItem({ lastSoldVia: 'VINTED', organizerId: OTHER_ORG });
      for (const i of [mine, theirs]) { await listed(i.id, 'VINTED'); await soldRow(i.id, 'VINTED'); }
      return { mine, theirs };
    };
    const send = (userId: string, order: object) => call(reportSaleOrders, userId, { platform: 'VINTED', orders: [order] });
    // Later tests count what the other shop has.
    afterEach(() => prisma.item.deleteMany({ where: { organizerId: OTHER_ORG } }));

    it('each shop fills its own sale, and each is read only once', async () => {
      const { mine, theirs } = await pair();
      const orderId = `${RUN}-same`;
      expect((await send(OTHER, { orderId, title: theirs.title, price: 4 })).body.summary).toMatchObject({ filled: 1 });
      expect((await send(OWNER, { orderId, title: mine.title, price: 9 })).body.summary).toMatchObject({ filled: 1 });
      for (const [userId, i, price] of [[OTHER, theirs, 4], [OWNER, mine, 9]] as const) {
        expect((await send(userId, { orderId, title: i.title, price })).body.summary).toMatchObject({ filled: 0, known: 1 });
        expect((await salesOf(i.id)).map((r) => r.soldPrice)).toEqual([price]);
      }
      expect(await keyOf(theirs.id)).toEqual([`VINTED:${orderId}`]);
      expect(await keyOf(mine.id)).toEqual([`VINTED:${orderId}@shop:${ORG}`]);

      // A cancellation reaches the shop that reported it, under either form of the key.
      const soldOn = new Date(Date.now() - 60 * 1000).toISOString();
      await send(OWNER, { orderId, title: mine.title, price: 9, soldOn, canceled: true });
      expect((await salesOf(mine.id))[0]).toMatchObject({ canceled: true });
      expect((await salesOf(theirs.id))[0].canceled).toBeUndefined();
    });

    it('a sale saved as it happens keeps its order too', async () => {
      const { mine, theirs } = await pair();
      const orderKey = `VINTED:${RUN}-live`;
      for (const i of [theirs, mine, mine]) await recordItemSale({ itemId: i.id, channel: 'VINTED', soldAt: new Date(), soldAtBasis: 'ORDER', soldPrice: 5, source: 'MARKETPLACE', orderKey });
      expect(await keyOf(theirs.id)).toEqual([orderKey]);
      expect((await keyOf(mine.id)).sort()).toEqual([`${orderKey}@shop:${ORG}`, null].sort());
    });

    it('a cancelled order of one shop moves nothing in the other', async () => {
      const { theirs } = await pair();
      const at = new Date(Date.now() - 5 * 3600 * 1000 - 1234);
      const orderKey = `VINTED:${RUN}-moved`;
      const canceledAt = new Date();
      await prisma.itemSaleRecord.create({ data: { itemId: theirs.id, channel: 'VINTED', source: 'MARKETPLACE', orderKey, orderCanceledAt: canceledAt, soldAt: new Date(at.getTime() - 3 * 24 * 3600 * 1000), soldAtBasis: 'ORDER' } });
      await prisma.itemSaleRecord.create({ data: { itemId: theirs.id, channel: 'VINTED', source: 'MARKETPLACE', soldAt: at, soldAtBasis: 'ORDER', soldPrice: 5 } });
      const before = await prisma.itemSaleRecord.findMany({ where: { itemId: theirs.id }, orderBy: { soldAt: 'asc' } });
      const canceled = { ...order(), orderId: `${RUN}-moved`, price: 5, soldAt: at, canceled: true };
      await applySaleOrders(ORG, [canceled]);
      expect(await prisma.itemSaleRecord.findMany({ where: { itemId: theirs.id }, orderBy: { soldAt: 'asc' } })).toEqual(before);
      // In its own shop it still moves to the sale it belongs to.
      await applySaleOrders(OTHER_ORG, [canceled]);
      expect((await prisma.itemSaleRecord.findMany({ where: { itemId: theirs.id }, orderBy: { soldAt: 'asc' } })).map((r) => r.orderKey)).toEqual([null, orderKey]);
    });
  });
});
