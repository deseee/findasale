/**
 * Adding an item to the inventory and pulling one into a sale.
 *
 * WHAT THIS PROVES
 *   - only an AVAILABLE, undeleted item with no active hold and no open invoice moves; the write itself repeats the check
 *   - a price override is a finite number from 0 to the maximum, checked before anything is read
 *   - an item returned from an ended sale after its hold was released is for sale again, so it can be pulled later
 *   - the organizer sees a fixed message, never the text of an unexpected error
 */
export {};

let items: any[] = [];
let openInvoices = 0;
let purchases = 0;
/** Runs between the read and the conditional write. */
let beforeWrite: () => void = () => undefined;

const mockMatches = (row: any, where: any): boolean =>
  Object.entries(where).every(([k, want]: [string, any]) => {
    if (k === 'OR') return want.some((w: any) => mockMatches(row, w));
    if (k === 'reservation') return want === null ? !row.reservation : !!row.reservation && !want.status.notIn.includes(row.reservation.status);
    return (row[k] ?? null) === (want ?? null);
  });
const mockPrisma: any = {
  item: {
    findUnique: jest.fn(async ({ where }: any) => { const r = items.find((i) => i.id === where.id); return r ? { ...r } : null; }),
    findMany: jest.fn(async () => items.map((i) => ({ ...i }))),
    update: jest.fn(async ({ where, data }: any) => Object.assign(items.find((i) => i.id === where.id), data)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      beforeWrite();
      const hit = items.filter((i) => mockMatches(i, where));
      hit.forEach((i) => Object.assign(i, data));
      return { count: hit.length };
    }),
  },
  sale: { findUnique: jest.fn(async ({ where }: any) => (where.id === 'foreign' ? { organizerId: 'org-x', status: 'ENDED' } : { organizerId: 'org-1', status: 'ENDED' })) },
  holdInvoice: { count: jest.fn(async () => openInvoices) },
  purchase: { count: jest.fn(async () => purchases) },
  itemReservation: {
    findUnique: jest.fn(async ({ where }: any) => items.find((i) => i.id === where.itemId)?.reservation ?? null),
    update: jest.fn(async ({ where, data }: any) => Object.assign(items.map((i) => i.reservation).find((r) => r?.id === where.id), data)),
  },
  itemWaitlist: { deleteMany: jest.fn() },
  itemPriceHistory: { create: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));

import { addItemToInventory, pullItemFromInventory } from '../controllers/itemInventoryController';
import { MAX_PULL_PRICE, returnItemsToInventory } from '../services/itemInventoryService';

async function run(handler: any, params: any, body: any) {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ user: { id: 'u-1', organizerProfile: { id: 'org-1' } }, params, body }, res);
  return res;
}
const add = () => run(addItemToInventory, {}, { itemId: 'i1' });
const pull = (priceOverride?: unknown, saleId = 'sale-2') => run(pullItemFromInventory, { itemId: 'i1' }, { saleId, priceOverride });
const item = (over: any = {}) => ({ id: 'i1', organizerId: 'org-1', saleId: 'sale-1', price: 12, status: 'AVAILABLE', deletedAt: null, inInventory: false, reservation: null, ...over });
const stocked = (over: any = {}) => item({ inInventory: true, saleId: null, ...over });

beforeEach(() => {
  jest.clearAllMocks();
  openInvoices = 0;
  purchases = 0;
  beforeWrite = () => undefined;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('what may move', () => {
  it('an available item is added, and pulled at its own price or the override', async () => {
    items = [item()];
    expect(await add()).toMatchObject({ statusCode: 200, body: { item: { id: 'i1', inInventory: true } } });
    items = [stocked()];
    expect(await pull()).toMatchObject({ statusCode: 200, body: { item: { saleId: 'sale-2', inInventory: false, price: 12 } } });
    items = [stocked({ reservation: { id: 'r1', status: 'EXPIRED' } })];
    expect((await pull(0)).body.item.price).toBe(0);
  });

  it.each([
    ['sold', { status: 'SOLD' }],
    ['on an invoice', { status: 'INVOICE_ISSUED' }],
    ['deleted', { deletedAt: new Date() }],
    ['on hold', { reservation: { id: 'r1', status: 'CONFIRMED' } }],
  ])('an item that is %s is refused with 409 and stays where it is', async (_name, over) => {
    items = [item(over)];
    expect((await add()).statusCode).toBe(409);
    expect(items[0].inInventory).toBe(false);
    items = [stocked(over)];
    expect((await pull()).statusCode).toBe(409);
    expect(items[0]).toMatchObject({ inInventory: true, saleId: null, ...over });
    expect(mockPrisma.itemPriceHistory.create).not.toHaveBeenCalled();
  });

  it('an item on an open invoice is refused', async () => {
    openInvoices = 1;
    items = [stocked()];
    expect((await pull()).statusCode).toBe(409);
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });

  it('a sale that lands between the read and the write wins', async () => {
    items = [stocked()];
    beforeWrite = () => { items[0].status = 'SOLD'; };
    expect((await pull()).statusCode).toBe(409);
    expect(items[0]).toMatchObject({ status: 'SOLD', saleId: null });
  });

  it("another organizer's item or sale answers like a missing one", async () => {
    items = [stocked({ organizerId: 'org-x' })];
    expect((await add()).statusCode).toBe(404);
    expect((await pull()).statusCode).toBe(404);
    items = [stocked()];
    expect((await pull(undefined, 'foreign')).statusCode).toBe(404);
  });
});

it('a price override must be a finite number from 0 to the maximum', async () => {
  for (const bad of [-1, MAX_PULL_PRICE + 1, Infinity, NaN, '5', {}, true]) {
    items = [stocked()];
    expect((await pull(bad)).statusCode).toBe(400);
  }
  expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  expect((await pull(MAX_PULL_PRICE)).body.item.price).toBe(MAX_PULL_PRICE);
});

it('an unexpected error answers 500 with a fixed message', async () => {
  mockPrisma.item.findUnique.mockRejectedValueOnce(new Error('secret table detail'));
  const added = await add();
  mockPrisma.item.findUnique.mockRejectedValueOnce(new Error('secret table detail'));
  const pulled = await pull();
  for (const r of [added, pulled]) {
    expect(r.statusCode).toBe(500);
    expect(r.body.message).not.toContain('secret');
  }
});

describe('returning items from an ended sale', () => {
  it('an item whose hold was released, or whose auction ended with no purchase, can be pulled again', async () => {
    for (const over of [{ status: 'RESERVED', reservation: { id: 'r1', status: 'CONFIRMED', userId: 'u-2' } }, { status: 'AUCTION_ENDED' }]) {
      items = [item(over)];
      expect((await returnItemsToInventory('sale-1', [], 'org-1')).returned).toBe(1);
      expect(items[0]).toMatchObject({ status: 'AVAILABLE', inInventory: true, saleId: null });
      expect((await pull()).statusCode).toBe(200);
    }
  });

  it('an auction item that was bought keeps its status', async () => {
    purchases = 1;
    items = [item({ status: 'AUCTION_ENDED' })];
    await returnItemsToInventory('sale-1', [], 'org-1');
    expect(items[0].status).toBe('AUCTION_ENDED');
  });
});
