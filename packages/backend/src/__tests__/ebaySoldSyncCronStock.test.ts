/**
 * 2026-10-13 (single inventory number): the READER side of the eBay sold sync (jobs/ebaySoldSyncCron.syncSoldItemsForOrganizer).
 * The platform's own number (stockTotal - stockSold) decides what is multi-quantity and what is sold out;
 * Item.ebayQuantityAvailable is only a mirror of the last quantity confirmed on eBay. In-memory database, eBay's order list faked.
 */
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: jest.fn((_opts: any, fn: any) => fn) }));
jest.mock('../lib/prisma', () => ({ prisma: require('./__fixtures__/ebayCronFakes').prisma }));
jest.mock('../controllers/ebayController', () => ({
  refreshEbayAccessToken: jest.fn(async () => 'token'),
  endEbayListingIfExists: jest.fn(async () => true),
}));
jest.mock('../services/facebookNudgeService', () => ({ notifyFacebookExportedItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../services/ebaySaleReopenService', () => ({ reopenEbayCancelledSale: jest.fn(async () => ({ reopened: false, code: 'X' })) }));
jest.mock('../services/ebayLiveListingsService', () => ({
  fetchLiveEbayListings: jest.fn(async () => []),
  itemIdFromFasSku: (sku: string | null | undefined) => (sku?.startsWith('FAS-') ? sku.substring(4).split(/\s+/)[0] || null : null),
}));
jest.mock('../services/undoneOrders', () => ({ settleUndoneOrders: jest.fn(async () => ({ putBack: [], waiting: [] })) }));
jest.mock('../services/bulkLot/bulkLotEbayWiring', () => ({ reconcileBulkLotEbayInBackgroundIfEnabled: jest.fn() }));

import { createNotification } from '../lib/notificationService';
import { endEbayListingIfExists } from '../controllers/ebayController';
import { settleUndoneOrders } from '../services/undoneOrders';
import { syncSoldItemsForOrganizer } from '../jobs/ebaySoldSyncCron';
import { prisma as fakePrisma, store, FakeLot } from './__fixtures__/ebayCronFakes';

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => jest.restoreAllMocks());

function unit(over: Partial<FakeLot> = {}): FakeLot {
  return {
    id: 'u1',
    title: 'Brass lamp',
    saleId: 'sale1',
    status: 'AVAILABLE',
    stockTotal: 4,
    stockSold: 0,
    ebayListingId: 'L1',
    ebayOfferId: 'O1',
    ebayQuantityAvailable: 4,
    ebayQuantitySold: 0,
    bundleSize: null,
    ...over,
  };
}

function orderFor(sku: string, quantity: number, orderId = 'ORD-1') {
  return { orderId, orderPaymentStatus: 'PAID', lineItems: [{ sku, lineItemId: 'LI-1', quantity, title: 'x', legacyItemId: 'L1' }] };
}

function setOrders(orders: any[]) {
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ orders }) }));
}

beforeEach(() => {
  store.reset();
  jest.clearAllMocks();
  delete process.env.CARD_BULK_LOTS_ENABLED;
  delete process.env.CARD_BULK_EBAY_ENABLED;
});

describe('ebaySoldSyncCron reads the platform number', () => {
  it('the candidate filter asks for stockTotal > 1, never for the eBay mirror', async () => {
    store.items = [unit()];
    setOrders([]);
    await syncSoldItemsForOrganizer('org1');
    const where = JSON.stringify(store.lastItemFindMany?.where);
    expect(where).toContain('"stockTotal":{"gt":1}');
    expect(where).not.toContain('ebayQuantityAvailable');
  });

  it('a SOLD multi-unit item is still a candidate; a SOLD single-unit item whose mirror says 5 is not', async () => {
    store.items = [
      unit({ id: 'multi', status: 'SOLD', stockTotal: 3, stockSold: 1, ebayQuantityAvailable: null }),
      unit({ id: 'single', status: 'SOLD', stockTotal: 1, stockSold: 1, ebayQuantityAvailable: 5 }),
    ];
    setOrders([]);
    await syncSoldItemsForOrganizer('org1');
    // run the fake's own filter through the real query: only the multi-unit row comes back
    const rows = await (require('./__fixtures__/ebayCronFakes').prisma.item.findMany as any)(store.lastItemFindMany);
    expect(rows.map((r: any) => r.id)).toEqual(['multi']);
  });

  it('after a partial sale the mirror equals the units left and nothing is pushed back to eBay', async () => {
    store.items = [unit({ stockTotal: 4, stockSold: 0, ebayQuantityAvailable: 4 })];
    setOrders([orderFor('FAS-u1', 1)]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('u1')).toMatchObject({ stockSold: 1, ebayQuantitySold: 1, ebayQuantityAvailable: 3, status: 'AVAILABLE' });
    expect(endEbayListingIfExists).not.toHaveBeenCalled();
  });

  it('saves what the order says: price after discounts, order date, units, and never twice under one line', async () => {
    const create = jest.fn(async () => ({}));
    fakePrisma.itemSaleRecord = { create };
    try {
      store.items = [unit({ stockTotal: 4, stockSold: 0 })];
      const order: any = orderFor('FAS-u1', 2);
      order.creationDate = '2026-11-02T18:30:00.000Z';
      order.lineItems[0].lineItemCost = { value: '40.00', currency: 'USD' };
      order.lineItems[0].discountedLineItemCost = { value: '36.00', currency: 'USD' };
      order.lineItems[0].total = { value: '49.10', currency: 'USD' };
      setOrders([order]);
      await syncSoldItemsForOrganizer('org1');
      await syncSoldItemsForOrganizer('org1');
      expect(create.mock.calls).toEqual([[{
        data: {
          itemId: 'u1', channel: 'EBAY', soldAt: new Date('2026-11-02T18:30:00.000Z'), soldAtBasis: 'ORDER', soldPrice: 36, quantity: 2,
          source: 'MARKETPLACE', externalKey: 'ebay:ORD-1:LI-1', priceSource: 'ORDER_API', orderKey: null,
        },
      }]]);
    } finally {
      delete fakePrisma.itemSaleRecord;
    }
  });

  it('an order that is canceled or refunded later is settled as that, a kept one is left alone', async () => {
    store.items = [unit({ stockTotal: 9, stockSold: 0 })];
    const orders = ['ORD-1', 'ORD-2', 'ORD-3'].map((id) => orderFor('FAS-u1', 1, id));
    setOrders(orders);
    await syncSoldItemsForOrganizer('org1');
    expect(settleUndoneOrders).not.toHaveBeenCalled();
    setOrders([{ ...orders[0], cancelStatus: { cancelState: 'CANCELED' } }, { ...orders[1], orderPaymentStatus: 'FULLY_REFUNDED' }, orders[2]]);
    await syncSoldItemsForOrganizer('org1');
    const [org, undone] = (settleUndoneOrders as jest.Mock).mock.calls[0];
    expect(org).toBe('org1');
    expect(undone.map((u: any) => [u.saleKey, u.state])).toEqual([['ebay:ORD-1:LI-1', 'CANCELED'], ['ebay:ORD-2:LI-1', 'RETURNED']]);
  });

  it('the "X of Y" copy counts sold on eBay plus what is left', async () => {
    store.items = [unit({ stockTotal: 4, stockSold: 0 })];
    setOrders([orderFor('FAS-u1', 1)]);
    await syncSoldItemsForOrganizer('org1');
    const body = (createNotification as jest.Mock).mock.calls[0][0].body as string;
    expect(body).toContain('sold a unit on eBay (1 of 4)');
    expect(body).not.toMatch(/[–—]/);
  });

  it('selling the last unit sells the item out, ends the listing and leaves the mirror at 0', async () => {
    store.items = [unit({ stockTotal: 2, stockSold: 1, ebayQuantityAvailable: 1 })];
    setOrders([orderFor('FAS-u1', 1)]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('u1')).toMatchObject({ stockSold: 2, status: 'SOLD', ebayQuantityAvailable: 0 });
    expect(endEbayListingIfExists).toHaveBeenCalledWith('u1');
  });

  it('a stock pool desync (eBay sold more than the platform holds) still decides sold out from a fresh read of the platform number', async () => {
    // stockSold already equals stockTotal, so the guarded decrement refuses: the fallback must read stock fresh, not the stale mirror (5).
    store.items = [unit({ stockTotal: 2, stockSold: 2, ebayQuantityAvailable: 5 })];
    setOrders([orderFor('FAS-u1', 1)]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('u1')).toMatchObject({ status: 'SOLD', ebayQuantityAvailable: 0 });
    expect(endEbayListingIfExists).toHaveBeenCalledWith('u1');
  });

  it('a desync with units still in the platform pool does not sell the item out', async () => {
    // order of 3 against 2 left: refused by the guard, but the platform still shows units, so the item stays AVAILABLE.
    store.items = [unit({ stockTotal: 5, stockSold: 3, ebayQuantityAvailable: 1 })];
    setOrders([orderFor('FAS-u1', 3)]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('u1').status).toBe('AVAILABLE');
    expect(store.item('u1').ebayQuantityAvailable).toBe(2);
    expect(endEbayListingIfExists).not.toHaveBeenCalled();
  });
});

describe('ebaySoldSyncCron: one order line, one item', () => {
  const single = (over: Partial<FakeLot>) => unit({ stockTotal: 1, stockSold: 0, ebayQuantityAvailable: 1, ...over });
  const line = (over: Record<string, unknown> = {}) => ({ sku: '', lineItemId: 'LI-1', quantity: 1, title: 'Brass lamp', legacyItemId: 'L1', ...over });
  const paid = (orderId: string, lineItems: any[], over: Record<string, unknown> = {}) => ({ orderId, orderPaymentStatus: 'PAID', lineItems, ...over });

  it('a second item with the same title is not sold for an order that belongs to the first', async () => {
    store.items = [
      single({ id: 'sold', status: 'SOLD', stockSold: 1, ebayListingId: 'L1' }),
      single({ id: 'twin', ebayListingId: null, ebayOfferId: null }),
      single({ id: 'other', title: 'Oak chair', ebayListingId: 'L9' }),
    ];
    setOrders([
      paid('ORD-1', [line({ sku: 'FAS-sold' })]), // named by SKU
      paid('ORD-2', [line()]), // named by listing id
      paid('ORD-3', [line({ title: 'Oak chair', legacyItemId: 'L9' })]),
    ]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('twin')).toMatchObject({ status: 'AVAILABLE', stockSold: 0, ebayListingId: null });
    expect(store.item('other').status).toBe('SOLD'); // the lines after it are still handled
  });

  it('an item listed directly on eBay is still matched by title, and linked', async () => {
    store.items = [single({ id: 'direct', ebayListingId: null, ebayOfferId: null })];
    setOrders([paid('ORD-1', [line({ legacyItemId: 'L77' })])]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('direct')).toMatchObject({ status: 'SOLD', ebayListingId: 'L77' });
  });

  it('a failure while taking the unit leaves no ledger row, so the next run records the sale', async () => {
    store.items = [single({ id: 'a' }), single({ id: 'b', ebayListingId: 'L2' })];
    setOrders([paid('ORD-1', [line({ sku: 'FAS-a' })]), paid('ORD-2', [line({ sku: 'FAS-b', legacyItemId: 'L2' })])]);
    store.beforeStockUpdate = (id) => {
      if (id === 'a') throw new Error('connection lost');
    };
    await expect(syncSoldItemsForOrganizer('org1')).rejects.toThrow('connection lost'); // the run is reported as incomplete
    expect(store.ledger.map((r) => r.itemId)).toEqual(['b']);
    expect(store.item('b').status).toBe('SOLD');
    expect(store.item('a')).toMatchObject({ status: 'AVAILABLE', ebayQuantitySold: 0 });

    store.beforeStockUpdate = null;
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('a').status).toBe('SOLD');
    expect(store.ledger).toHaveLength(2);
  });

  it('an item on hold here still sells when eBay sells it', async () => {
    store.items = [single({ id: 'held', status: 'RESERVED' })];
    setOrders([paid('ORD-1', [line({ sku: 'FAS-held' })])]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('held').status).toBe('SOLD');
  });

  it('orders from before a listing was imported do not take from the imported quantity', async () => {
    store.items = [unit({ id: 'imp', stockTotal: 2, createdAt: new Date('2026-12-10T12:00:00Z') })];
    setOrders([
      paid('ORD-old', [line()], { creationDate: '2026-12-01T12:00:00.000Z' }),
      paid('ORD-new', [line({ lineItemId: 'LI-2' })], { creationDate: '2026-12-11T12:00:00.000Z' }),
    ]);
    await syncSoldItemsForOrganizer('org1');
    expect(store.item('imp')).toMatchObject({ stockSold: 1, status: 'AVAILABLE' });
    expect(store.ledger.map((r) => r.ebayOrderId)).toEqual(['ORD-new']);
  });

  it('reads every page of orders', async () => {
    store.items = [single({ id: 'late' })];
    const urls: string[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      const path = decodeURIComponent(url);
      urls.push(path);
      const orders = path.includes('offset=200') ? [paid('ORD-201', [line({ sku: 'FAS-late' })])] : [paid('ORD-1', [line({ title: 'x', legacyItemId: 'none' })])];
      return { ok: true, status: 200, json: async () => ({ orders, total: 201 }) };
    });
    await syncSoldItemsForOrganizer('org1');
    expect(urls).toHaveLength(2);
    expect(store.item('late').status).toBe('SOLD');
  });
});
