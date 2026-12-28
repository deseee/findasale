/**
 * Marketplace orders that were cancelled or sent back (2026-12-28), on real rows in the test Postgres. The cases are the ones a
 * real shop had: fourteen undone Vinted orders, four of them returned, and a bundle counted twice.
 */
jest.mock('../controllers/ebayController', () => ({ endEbayListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/etsyConnector', () => ({ withdrawEtsyListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplaceStockSyncService', () => ({ syncMarketplaceStock: jest.fn(async () => undefined) }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: jest.fn(async () => undefined) }));

import { prisma } from '../lib/prisma';
import { deleteItemSale, keepItemSaleOff } from '../controllers/itemSaleController';
import { getUnmatchedSales, removeUnmatchedSale, reportSaleOrders } from '../controllers/saleOrdersController';
import { syncItemStock } from '../services/inventoryStockSync';
import { recordItemSale, saleOrderKey, soldInfoByItemId } from '../services/itemSaleRecords';
import { isReportOfCancelledReopenedSale } from '../services/saleReopenGuard';
import { applySaleOrders } from '../services/saleOrderImport';
import { settleUndoneOrders } from '../services/undoneOrders';
import { noteUnmatchedSoldEmail } from '../services/unmatchedSales';
import { ebayOrderEndedAt } from '../services/ebayOrderState';
import { undoneDiscogsState } from '../jobs/discogsSoldSyncCron';

const RUN = `undone-${Date.now()}`;
const [OWNER, OTHER] = [`${RUN}-owner`, `${RUN}-other`];
const [ORG, OTHER_ORG] = [`${OWNER}-org`, `${OTHER}-org`];
const HOUR = 3600 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
let n = 0;

async function makeItem(over: Record<string, unknown> = {}) {
  const id = `${RUN}-item-${++n}`;
  const title = `Undone Vase Number ${RUN} ${n}`;
  await prisma.item.create({ data: { id, title, price: 20, organizerId: ORG, embedding: [], status: 'SOLD', stockSold: 1, ...over } as any });
  return { id, title };
}
const soldOrder = (itemId: string, order: string, over: Record<string, unknown> = {}) =>
  recordItemSale({ itemId, channel: 'VINTED', soldAt: ago(5 * HOUR), soldAtBasis: 'ORDER', soldPrice: 5, source: 'MARKETPLACE', orderKey: saleOrderKey('VINTED', `${RUN}-${order}`), ...over } as any);
const undone = (order: string, state: 'CANCELED' | 'RETURNED' | null, note?: string) => settleUndoneOrders(ORG, [{ orderKey: saleOrderKey('VINTED', `${RUN}-${order}`), state, at: ago(HOUR), note }]);
const stock = async (id: string) => { const i = await prisma.item.findUniqueOrThrow({ where: { id } }); return [i.status, i.stockSold]; };
const info = async (id: string) => (await soldInfoByItemId([await prisma.item.findUniqueOrThrow({ where: { id } })]))[id];
const notices = (title: string) => prisma.notification.findMany({ where: { userId: OWNER, body: { contains: title } }, orderBy: { createdAt: 'asc' } });
async function call(fn: any, userId: string, req: Record<string, unknown> = {}) {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await fn({ user: { id: userId, role: 'ORGANIZER', roles: ['ORGANIZER'] }, params: {}, ...req } as any, res);
  return res;
}
const page = (orders: unknown[]) => call(reportSaleOrders, OWNER, { body: { platform: 'VINTED', orders } });

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const id of [OWNER, OTHER]) {
    await prisma.user.create({ data: { id, email: `${id}@undone.test`, name: 'Undone Test', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
    await prisma.organizer.create({ data: { id: `${id}-org`, userId: id, businessName: 'Undone Test', address: '1 Main St' } });
  }
});
afterAll(async () => {
  await prisma.notification.deleteMany({ where: { userId: { in: [OWNER, OTHER] } } });
  await prisma.item.deleteMany({ where: { id: { startsWith: `${RUN}-` } } });
  await prisma.organizer.deleteMany({ where: { userId: { in: [OWNER, OTHER] } } });
  await prisma.user.deleteMany({ where: { id: { in: [OWNER, OTHER] } } });
  await prisma.$disconnect();
});

describe('an order cancelled before it was shipped', () => {
  it('puts a single item back on sale by itself, once, and says so', async () => {
    const { id, title } = await makeItem({ lastSoldVia: 'VINTED' });
    await prisma.marketplaceListingJob.create({ data: { itemId: id, action: 'POST', status: 'POSTED', platform: 'VINTED', remoteListingId: '777' } });
    await soldOrder(id, 'single');
    expect(await undone('single', 'CANCELED')).toEqual({ putBack: [id], waiting: [] });
    expect(await stock(id)).toEqual(['AVAILABLE', 0]);
    expect(await info(id)).toEqual({ sales: [], totalSales: 0, putBack: [expect.objectContaining({ channel: 'VINTED', state: 'CANCELED', putBackAt: expect.any(String) })] });
    await new Promise((r) => setTimeout(r, 20));
    expect(syncItemStock).toHaveBeenCalledWith(id, expect.any(String));
    // Vinted goes on showing the old listing as sold. That must not sell the item again.
    expect(await isReportOfCancelledReopenedSale(id, 'VINTED', '777')).toBe(true);
    expect(await undone('single', 'CANCELED')).toEqual({ putBack: [], waiting: [] });
    expect((await notices(title)).map((x) => x.title)).toEqual(['Vinted order canceled, back on sale']);
  });

  it('gives back one copy of several, and leaves the other sales alone', async () => {
    const { id } = await makeItem({ status: 'AVAILABLE', stockTotal: 50, stockSold: 3 });
    for (const o of ['m1', 'm2', 'm3']) await soldOrder(id, o);
    await undone('m2', 'CANCELED');
    expect(await stock(id)).toEqual(['AVAILABLE', 2]);
    expect((await info(id)).sales).toHaveLength(2);
  });

  it('never gives a copy back twice: the seller already did, or it has sold again', async () => {
    const many = await makeItem({ status: 'AVAILABLE', stockTotal: 10, stockSold: 1 }); // two sales on record, one already given back by hand
    await soldOrder(many.id, 'h1');
    await soldOrder(many.id, 'h2');
    expect(await undone('h1', 'CANCELED')).toEqual({ putBack: [many.id], waiting: [] });
    expect(await stock(many.id)).toEqual(['AVAILABLE', 1]);
    expect((await info(many.id)).sales).toHaveLength(1);

    const again = await makeItem({ lastSoldVia: 'EBAY' });
    await soldOrder(again.id, 'old');
    expect(await undone('old', 'CANCELED')).toEqual({ putBack: [], waiting: [again.id] });
    expect(await stock(again.id)).toEqual(['SOLD', 1]);
  });

  it('closes the record of an item that is for sale again already, without a message', async () => {
    const { id, title } = await makeItem({ status: 'AVAILABLE', stockSold: 0 });
    await soldOrder(id, 'relisted-by-hand');
    expect(await undone('relisted-by-hand', 'CANCELED')).toEqual({ putBack: [], waiting: [] });
    expect(await stock(id)).toEqual(['AVAILABLE', 0]);
    expect(await prisma.itemSaleRecord.count({ where: { itemId: id, voidedAt: null } })).toBe(0);
    expect(await notices(title)).toEqual([]);
  });

  it('another shop cannot undo it', async () => {
    const { id } = await makeItem({ lastSoldVia: 'VINTED' });
    await soldOrder(id, 'mine');
    expect(await settleUndoneOrders(OTHER_ORG, [{ orderKey: saleOrderKey('VINTED', `${RUN}-mine`), state: 'CANCELED', at: new Date() }])).toEqual({ putBack: [], waiting: [] });
    expect(await stock(id)).toEqual(['SOLD', 1]);
  });

  it('a sale only the eBay ledger knows gets its own record', async () => {
    const { id } = await makeItem({ status: 'AVAILABLE', stockTotal: 4, stockSold: 1, ebayQuantitySold: 1 });
    await prisma.ebaySoldEvent.create({ data: { itemId: id, ebayListingId: 'l1', ebayOrderId: `${RUN}-e`, ebayLineItemId: 'x', quantitySold: 1 } });
    const order = { saleKey: `ebay:${RUN}-e:x`, state: 'CANCELED' as const, at: new Date(), sale: { itemId: id, channel: 'EBAY' as const, soldAt: ago(HOUR), quantity: 1 } };
    expect((await settleUndoneOrders(ORG, [order])).putBack).toEqual([id]);
    expect((await settleUndoneOrders(ORG, [order])).putBack).toEqual([]);
    expect(await prisma.item.findUniqueOrThrow({ where: { id } })).toMatchObject({ stockSold: 0, ebayQuantitySold: 0 });
  });
});

describe('an order refunded after it was shipped', () => {
  it('waits for the seller, with what the buyer wrote, and goes back on their word', async () => {
    const { id, title } = await makeItem({ lastSoldVia: 'VINTED' });
    await soldOrder(id, 'broken');
    expect(await undone('broken', 'RETURNED', 'Arrived broken')).toEqual({ putBack: [], waiting: [id] });
    await undone('broken', 'RETURNED', 'Arrived broken');
    expect(await stock(id)).toEqual(['SOLD', 1]);
    const [row] = (await info(id)).sales;
    expect(row).toMatchObject({ canceled: true, undone: { state: 'RETURNED', note: 'Arrived broken', notForSale: false } });
    expect((await notices(title)).map((x) => x.title)).toEqual(['Vinted order refunded']);
    expect((await call(deleteItemSale, OWNER, { params: { id }, body: { key: row.key } })).body).toEqual({ ok: true, sales: [] });
    expect(await stock(id)).toEqual(['AVAILABLE', 0]);
    expect((await info(id)).putBack).toEqual([expect.objectContaining({ state: 'RETURNED' })]);
  });

  it('stays out of stock when it is not fit to sell, and a later report does not change that', async () => {
    const { id } = await makeItem({ status: 'AVAILABLE', stockTotal: 5, stockSold: 1 });
    await soldOrder(id, 'cracked');
    await undone('cracked', 'RETURNED', 'The tube is cracked');
    const { key } = (await info(id)).sales[0];
    expect((await call(keepItemSaleOff, OTHER, { params: { id }, body: { key } })).statusCode).toBe(404);
    expect((await call(keepItemSaleOff, OWNER, { params: { id }, body: { key } })).body.sales[0].undone.notForSale).toBe(true);
    expect(await undone('cracked', 'CANCELED')).toEqual({ putBack: [], waiting: [] });
    expect(await stock(id)).toEqual(['AVAILABLE', 1]);
    const plain = await makeItem({ lastSoldVia: 'VINTED' });
    await soldOrder(plain.id, 'plain');
    expect((await call(keepItemSaleOff, OWNER, { params: { id: plain.id }, body: { key: (await info(plain.id)).sales[0].key } })).statusCode).toBe(404); // a real sale
  });

  it('nobody says whether it was shipped: the seller is asked', async () => {
    const { id } = await makeItem({ lastSoldVia: 'VINTED' });
    await soldOrder(id, 'unsaid');
    expect(await undone('unsaid', null)).toEqual({ putBack: [], waiting: [id] });
    expect(await undone('unsaid', 'CANCELED')).toEqual({ putBack: [id], waiting: [] }); // a better reader says so later
  });
});

describe('what the order page says', () => {
  const at = ago(2 * HOUR).toISOString();
  it('settles each order its own way, bundles item by item', async () => {
    const [a, b, c, d] = [await makeItem({ lastSoldVia: 'VINTED' }), await makeItem({ lastSoldVia: 'VINTED' }), await makeItem({ lastSoldVia: 'VINTED' }), await makeItem({ lastSoldVia: 'VINTED' })];
    for (const i of [a, b, c, d]) await prisma.marketplaceListingJob.create({ data: { itemId: i.id, action: 'REMOVE', status: 'REMOVED', platform: 'VINTED', lastErrorMessage: 'sold_on_vinted' } });
    const res = await page([
      { orderId: `${RUN}-p1`, title: 'Bundle 2 items', price: 3, soldOn: at, canceled: true, undone: { state: 'CANCELED', on: at }, items: [{ title: a.title, price: 2 }, { title: b.title, price: 1 }] },
      { orderId: `${RUN}-p2`, title: c.title, price: 28, soldOn: at, canceled: true, undone: { state: 'RETURNED', on: at, note: 'Shattered' } },
      { orderId: `${RUN}-p3`, title: d.title, price: 9, soldOn: at },
    ]);
    expect(res.body).toMatchObject({ summary: { canceled: 3, filled: 1 }, putBack: 2 });
    expect(await Promise.all([a, b, c, d].map((i) => stock(i.id)))).toEqual([['AVAILABLE', 0], ['AVAILABLE', 0], ['SOLD', 1], ['SOLD', 1]]);
    expect((await info(c.id)).sales[0].undone).toMatchObject({ state: 'RETURNED', note: 'Shattered', at });
    expect((await page([{ orderId: `${RUN}-p2`, title: c.title, price: 28, soldOn: at, canceled: true }])).body).toMatchObject({ summary: { known: 1 }, putBack: 0 });
    expect((await info(c.id)).sales[0].undone).toMatchObject({ state: 'RETURNED', note: 'Shattered' }); // an older extension says less
  });

  it('an undone order takes the sale the email priced, never one that another order made', async () => {
    const { id, title } = await makeItem({ status: 'AVAILABLE', stockTotal: 9, stockSold: 2 });
    await soldOrder(id, 'kept', { soldPrice: 1.25, soldAt: ago(2 * HOUR) });
    await recordItemSale({ itemId: id, channel: 'VINTED', soldAt: ago(2 * HOUR - 60000), soldAtBasis: 'ORDER', soldPrice: 1.25, source: 'MARKETPLACE', priceSource: 'ORDER_EMAIL' });
    const order = (id_: string) => ({ orderId: `${RUN}-${id_}`, title, price: 1.25, soldOn: at, canceled: true, undone: { state: 'CANCELED', on: at } });
    expect((await page([order('q1')])).body.putBack).toBe(1);
    expect((await page([order('q2')])).body.putBack).toBe(0); // the only sale left is the kept order's
    expect(await stock(id)).toEqual(['AVAILABLE', 1]);
  });

  it('a canceled order that sits on the wrong sale moves to its own, and the other is a sale again', async () => {
    const { id, title } = await makeItem({ status: 'AVAILABLE', stockTotal: 9, stockSold: 2 });
    await recordItemSale({ itemId: id, channel: 'VINTED', soldAt: ago(50 * HOUR), soldAtBasis: 'DETECTED', source: 'MARKETPLACE', orderKey: saleOrderKey('VINTED', `${RUN}-w1`) } as any);
    await prisma.itemSaleRecord.updateMany({ where: { itemId: id }, data: { orderCanceledAt: ago(HOUR) } });
    await recordItemSale({ itemId: id, channel: 'VINTED', soldAt: new Date(at), soldAtBasis: 'ORDER', soldPrice: 1.25, source: 'MARKETPLACE', priceSource: 'ORDER_EMAIL', orderKey: saleOrderKey('VINTED', `mail:${RUN}-w1`) } as any);
    expect((await page([{ orderId: `${RUN}-w1`, title, price: 1.25, soldOn: at, canceled: true, undone: { state: 'CANCELED', on: at } }])).body.putBack).toBe(1);
    const { sales } = await info(id);
    expect(sales).toEqual([expect.objectContaining({ soldPrice: null, soldAtBasis: 'DETECTED' })]);
    expect(sales[0].canceled).toBeFalsy();
    expect(await stock(id)).toEqual(['AVAILABLE', 1]);
  });

  it('an older email priced the sale without naming its order: the canceled order takes the nearest one, and the email makes no other', async () => {
    const { id, title } = await makeItem({ status: 'AVAILABLE', stockTotal: 9, stockSold: 3, createdAt: ago(99 * HOUR) });
    const mail = (n_: number, h: number) => ({ channel: 'VINTED' as const, title, price: 1, source: 'ORDER_EMAIL' as const, orderId: `mail:${RUN}-e${n_}`, emailKey: `${RUN}-e${n_}`, soldAt: ago(h * HOUR) });
    for (const h of [30, 20]) await recordItemSale({ itemId: id, channel: 'VINTED', soldAt: ago(h * HOUR), soldAtBasis: 'ORDER', soldPrice: 1, source: 'MARKETPLACE', priceSource: 'ORDER_EMAIL', orderKey: saleOrderKey('VINTED', mail(h, h).orderId) } as any);
    await recordItemSale({ itemId: id, channel: 'VINTED', soldAt: ago(10 * HOUR), soldAtBasis: 'DETECTED', source: 'MARKETPLACE' } as any);
    const res = await page([{ orderId: `${RUN}-x30`, title, price: 1, soldOn: ago(30 * HOUR).toISOString(), canceled: true, undone: { state: 'RETURNED', on: at, note: 'Cracked' } }]);
    expect(res.body).toMatchObject({ summary: { canceled: 1 }, putBack: 0 });
    const row = (await info(id)).sales.find((r) => r.canceled)!;
    expect([Math.round((Date.now() - new Date(row.soldAt!).getTime()) / HOUR), row.soldPrice, row.undone?.note]).toEqual([30, 1, 'Cracked']);
    expect(await applySaleOrders(ORG, [mail(30, 30), mail(20, 20)])).toMatchObject({ known: 2, filled: 0 });
    expect((await info(id)).sales.filter((r) => r.soldPrice === null)).toHaveLength(1);
  });

  it('Vinted emails that name the order by its old number: the right copy goes back, and one taken off by hand is not given back twice', async () => {
    const { id, title } = await makeItem({ status: 'AVAILABLE', stockTotal: 9, stockSold: 3, createdAt: ago(99 * HOUR) });
    const email = (h: number, price: number, number: string) =>
      recordItemSale({ itemId: id, channel: 'VINTED', soldAt: ago(h * HOUR), soldAtBasis: 'ORDER', soldPrice: price, source: 'MARKETPLACE', priceSource: 'ORDER_EMAIL', orderKey: saleOrderKey('VINTED', number) } as any);
    const num = String(Date.now());
    for (const [h, price, n_] of [[40, 1, `${num}1`], [35, 1, `${num}2`], [30, 1.25, `${num}3`], [26, 1.25, `${num}4`]] as const) await email(h, price, n_);
    // The seller took the last one off by hand; three sales are left.
    await prisma.itemSaleRecord.updateMany({ where: { itemId: id, orderKey: saleOrderKey('VINTED', `${num}4`) }, data: { voidedAt: new Date() } });
    const canceled = (h: number, price: number) => ({ orderId: `${RUN}-uuid-${h}`, title, price, soldOn: ago(h * HOUR).toISOString(), canceled: true, undone: { state: 'CANCELED', on: at } });
    for (const putBack of [1, 0]) {
      expect((await page([canceled(40, 1), canceled(26, 1.25)])).body).toMatchObject({ putBack });
      expect(await stock(id)).toEqual(['AVAILABLE', 2]);
      expect((await info(id)).sales.map((r) => r.soldPrice).sort()).toEqual([1, 1.25]);
    }
  });

  it('keeps a sale no item fits until the seller has seen it, the email and the order as one', async () => {
    const mail = { channel: 'Vinted', emailKey: `${RUN}-mail`, title: 'Coin Tubes for a buyer', sentAt: ago(HOUR) };
    await noteUnmatchedSoldEmail(ORG, mail);
    await noteUnmatchedSoldEmail(ORG, mail);
    const order = { orderId: `${RUN}-tubes`, title: 'Coin Tubes for a buyer', price: 2.5, soldOn: at };
    const here = await makeItem({ status: 'AVAILABLE', stockSold: 0 });
    await page([order, { orderId: `${RUN}-here`, title: here.title, price: 5, soldOn: at }, { ...order, orderId: `${RUN}-long-ago`, soldOn: '2026-01-05' }, { ...order, orderId: `${RUN}-off`, canceled: true }]);
    await page([order]);
    const { sales } = (await call(getUnmatchedSales, OWNER)).body;
    expect(sales).toEqual([{ id: expect.any(String), channel: 'VINTED', title: 'Coin Tubes for a buyer', price: 2.5, soldAt: at }]);
    expect((await call(removeUnmatchedSale, OTHER, { params: { id: sales[0].id } })).statusCode).toBe(404);
    expect((await call(removeUnmatchedSale, OWNER, { params: { id: sales[0].id } })).body).toEqual({ ok: true });
    await page([order]);
    expect((await call(getUnmatchedSales, OWNER)).body.sales).toEqual([]);
  });
});

it('reads how an order ended', () => {
  expect(['Cancelled (Per Buyer\'s Request)', 'Cancelled (Non-Paying Buyer)', 'Cancelled (Item Unavailable)', 'Refund Sent', 'Shipped', 'Merged'].map(undoneDiscogsState)).toEqual(['CANCELED', 'CANCELED', null, 'RETURNED', undefined, undefined]);
  expect(ebayOrderEndedAt({ orderId: '1' })).toBeNull();
  expect(ebayOrderEndedAt({ orderId: '1', cancelStatus: { cancelRequests: [{ cancelCompletedDate: '2026-12-25T19:20:00.000Z' }] } })).toEqual(new Date('2026-12-25T19:20:00.000Z'));
});
