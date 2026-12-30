/**
 * Marking an item sold by hand (2026-12-28), against the test Postgres: the item editor's save, the off-platform mark and
 * their undo all keep the sale's marketplace, date and price in step. Marketplace calls are stubbed.
 */
const mockAsyncModule = () => {
  const target: any = { __esModule: true };
  return new Proxy(target, {
    get: (obj, prop) => {
      if (typeof prop === 'symbol') return undefined;
      if (!(prop in obj)) obj[prop] = jest.fn(async () => undefined);
      return obj[prop];
    },
  });
};
jest.mock('../index', () => ({ __esModule: true, prisma: jest.requireActual('../lib/prisma').prisma }));
jest.mock('../controllers/ebayController', () => mockAsyncModule());
jest.mock('../services/shopifyService', () => mockAsyncModule());
jest.mock('../services/marketplace/discogsListingConnector', () => mockAsyncModule());
jest.mock('../services/marketplace/reverbConnector', () => mockAsyncModule());
jest.mock('../services/facebookNudgeService', () => mockAsyncModule());
jest.mock('../services/saleAlertEmailService', () => mockAsyncModule());
jest.mock('../services/inventoryStockSync', () => mockAsyncModule());

import { prisma } from '../lib/prisma';
import { getDraftItemsBySaleId, markItemSoldOffPlatform, undoItemSoldOffPlatform, updateItem } from '../controllers/itemController';
import { loadItemSales } from '../services/itemSaleRecords';

const RUN = `sbh-${Date.now()}`;
const USER = `${RUN}-user`;
const ORG = `${RUN}-org`;
const SALE = `${RUN}-sale`;
let n = 0;

async function makeItem(over: Record<string, unknown> = {}): Promise<string> {
  const id = `${RUN}-item-${++n}`;
  await prisma.item.create({ data: { id, title: `Oak chair ${n}`, price: 25, saleId: SALE, organizerId: ORG, embedding: [], draftStatus: 'PUBLISHED', ...over } as any });
  return id;
}

async function call(handler: (req: any, res: any) => unknown, req: Record<string, unknown>) {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await handler({ params: {}, query: {}, body: {}, user: { id: USER, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizer: { id: ORG } }, ...req }, res);
  return res;
}

async function salesOf(id: string) {
  const item = await prisma.item.findUniqueOrThrow({ where: { id } });
  return (await loadItemSales([item])).get(id) ?? [];
}

beforeAll(async () => {
  for (const m of ['log', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  await prisma.user.create({
    data: {
      id: USER, email: `${USER}@sold.test`, name: 'By Hand', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'], emailVerified: true,
      roleSubscriptions: { create: { role: 'ORGANIZER', consentRecord: { create: { role: 'ORGANIZER', offPlatformSalesConsentedAt: new Date() } } } },
    } as any,
  });
  await prisma.organizer.create({ data: { id: ORG, userId: USER, businessName: 'By Hand', address: '1 Main St', offPlatformSalesEnabled: true } });
  await prisma.sale.create({
    data: { id: SALE, title: 'By hand', startDate: new Date(), endDate: new Date(), address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', organizerId: ORG, status: 'PUBLISHED' },
  });
});
afterAll(async () => {
  await prisma.item.deleteMany({ where: { saleId: SALE } });
  await prisma.sale.deleteMany({ where: { id: SALE } });
  await prisma.organizer.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: USER } });
  await prisma.$disconnect();
});

it('the item editor: the marketplace picked while marking it sold, then back on sale', async () => {
  const id = await makeItem();
  const res = await call(updateItem, { params: { id }, body: { status: 'SOLD', soldChannel: 'CRAIGSLIST' } });
  expect(res.statusCode).toBe(200);
  expect(await salesOf(id)).toEqual([expect.objectContaining({ channel: 'CRAIGSLIST', soldAtBasis: 'MARKED', soldPrice: null, quantity: 1, editable: true })]);
  await call(updateItem, { params: { id }, body: { status: 'AVAILABLE' } });
  expect(await salesOf(id)).toEqual([]);
  // Sold again with nothing picked: the earlier choice does not come back.
  await call(updateItem, { params: { id }, body: { status: 'SOLD' } });
  expect((await salesOf(id))[0]).toMatchObject({ channel: null, soldAtBasis: 'MARKED' });
});

it('several copies marked sold together, then one put back', async () => {
  const id = await makeItem({ stockTotal: 3 });
  await call(updateItem, { params: { id }, body: { status: 'SOLD', soldChannel: 'IN_PERSON' } });
  expect((await salesOf(id)).map((s) => [s.channel, s.quantity])).toEqual([['IN_PERSON', 3]]);
  await call(updateItem, { params: { id }, body: { status: 'AVAILABLE' } });
  expect((await salesOf(id)).map((s) => [s.channel, s.quantity])).toEqual([['IN_PERSON', 2]]);
});

it('an unknown marketplace is refused before anything changes', async () => {
  const id = await makeItem();
  expect((await call(updateItem, { params: { id }, body: { status: 'SOLD', soldChannel: 'FINDASALE' } })).statusCode).toBe(400);
  expect((await call(markItemSoldOffPlatform, { params: { id }, body: { soldChannel: { a: 1 } } })).statusCode).toBe(400);
  expect((await prisma.item.findUniqueOrThrow({ where: { id } })).status).toBe('AVAILABLE');
});

it('an off-platform sale: one row with the amount received, gone after the undo', async () => {
  const id = await makeItem();
  expect((await call(markItemSoldOffPlatform, { params: { id }, body: { reportedAmount: 18, soldChannel: 'FACEBOOK' } })).statusCode).toBe(200);
  expect(await salesOf(id)).toEqual([expect.objectContaining({ channel: 'FACEBOOK', soldPrice: 18, soldAtBasis: 'MARKED' })]);
  // The organizer is told in the app too: the email has a daily limit.
  let told: Array<{ body: string }> = [];
  for (let i = 0; i < 40 && !told.length; i++) {
    told = await prisma.notification.findMany({ where: { userId: USER, type: 'item_sold', link: `/items/${id}` }, select: { body: true } });
    if (!told.length) await new Promise((r) => setTimeout(r, 25));
  }
  expect(told).toEqual([{ body: expect.stringContaining('was marked sold for $18.00') }]);
  expect((await call(undoItemSoldOffPlatform, { params: { id } })).statusCode).toBe(200);
  expect(await salesOf(id)).toEqual([]);
  await call(markItemSoldOffPlatform, { params: { id }, body: {} });
  expect((await salesOf(id))[0]).toMatchObject({ channel: 'OFF_PLATFORM', soldPrice: null });
});

it('the Add Items list carries the sales, and nothing for an item that has not sold', async () => {
  const soldId = await makeItem();
  const openId = await makeItem();
  await call(updateItem, { params: { id: soldId }, body: { status: 'SOLD', soldChannel: 'EBAY' } });
  const { body } = await call(getDraftItemsBySaleId, { query: { saleId: SALE } });
  const row = (id: string) => body.find((i: any) => i.id === id);
  expect(row(soldId).soldInfo).toMatchObject({ totalSales: 1, sales: [{ channel: 'EBAY' }] });
  expect(row(openId).soldInfo).toBeNull();
});
