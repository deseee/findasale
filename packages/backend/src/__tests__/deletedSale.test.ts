/**
 * A deleted sale (Sale.deletedAt) is gone for its owner too: nothing saves it, copies it, publishes it or puts items in it.
 * Through the real handlers and the test Postgres. Saving and copying one answered 200, and items went into it unseen.
 */
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));
jest.mock('../services/revalidationService', () => ({
  ...jest.requireActual('../services/revalidationService'),
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  triggerSaleTakedownRevalidation: jest.fn(async () => undefined),
}));

import os from 'os';
import { prisma } from '../lib/prisma';
import {
  cancelSale, checkInToSale, cloneSale, deleteSale, generateQRCode, getMarkdownConfig, getSale, getSalePublishReadinessHandler, recordVisit, redateSale,
  updateMarkdownConfig, updateSale, updateSaleStatus,
} from '../controllers/saleController';
import { bulkImportCSV, createItem, importItemsFromCSV, publishItem, publishItemForUser } from '../controllers/itemController';
import { organizerAiGate } from '../middleware/aiUploadGate';
import { uploadRapidfire } from '../controllers/uploadController';
import { batchAnalyzeImages } from '../controllers/batchAnalyzeController';
import { batchSync } from '../controllers/syncController';
import { createConsignor } from '../controllers/consignorController';
import { createBulkLotHandlers } from '../controllers/bulkLotController';
import { createCardIntakeHandlers } from '../controllers/cardIntakeController';
import { pullItemFromInventory } from '../controllers/itemInventoryController';
import { itemKitHandlers } from '../controllers/itemKitController';

const RUN = `dsa${Date.now()}`;
const ORG = `${RUN}-o`;
const SALE = `${RUN}-sale`;
const user = { id: `${RUN}-u`, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizer: { id: ORG, subscriptionTier: 'TEAMS' }, organizerProfile: { id: ORG, subscriptionTier: 'TEAMS' } };
const admin = { id: `${RUN}-a`, role: 'ADMIN', roles: ['USER', 'ADMIN'], emailVerified: true };
let rack: string;

async function call(handler: any, over: any = {}) {
  const res: any = { statusCode: 200, headersSent: false, locals: over.locals ?? {}, on: () => res, set: () => res, setHeader: () => res };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  res.send = (b: any) => { res.body = b; return res; };
  await handler({ params: { id: SALE, saleId: SALE }, headers: {}, query: {}, body: {}, user, get: () => undefined, ...over }, res, () => undefined);
  return res;
}
const csv = { buffer: Buffer.from('title,price\nLamp,5\n'), originalname: 'items.csv' };
const DATES = { startDate: '2099-03-01T14:00:00Z', endDate: '2099-03-02T20:00:00Z' };
const itemsInSale = () => prisma.item.count({ where: { saleId: SALE } });

const bulkLots = createBulkLotHandlers({ db: prisma, env: { CARD_BULK_LOTS_ENABLED: 'true' } } as any);
const intake = createCardIntakeHandlers({ db: prisma, env: {}, tmpDir: os.tmpdir() } as any);
/** The card import runs the check of the sale first, and that leaves what it found for the step after it. */
const importCards = (step: 'preview' | 'confirm') => async (req: any, res: any) => {
  let next = false;
  await intake.authorizeSale(req, res, () => { next = true; });
  if (next) await intake[step]({ ...req, file: { path: `${os.tmpdir()}/${RUN}-none.csv`, originalname: 'cards.csv' } } as any, res);
};

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  await prisma.user.create({ data: { id: user.id, email: `${user.id}@deleted.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true } as any });
  await prisma.organizer.create({ data: { id: ORG, userId: user.id, businessName: RUN, address: '', subscriptionTier: 'TEAMS' } as any });
  await prisma.organizerWorkspace.create({ data: { id: `${RUN}-w`, ownerId: ORG, name: RUN, slug: `${RUN}-w` } as any });
  await prisma.sale.create({
    data: {
      id: SALE, title: 'Yard sale', organizerId: ORG, status: 'DRAFT', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079',
      startDate: new Date('2099-01-01'), endDate: new Date('2099-01-02'), photoUrls: [],
    } as any,
  });
  rack = (await prisma.item.create({ data: { title: 'Rack', price: 5, organizerId: ORG, inInventory: true, stockTotal: 5, embedding: [], photoUrls: [] } as any })).id;
  expect((await call(deleteSale)).statusCode).toBe(200);
});
afterAll(async () => {
  await prisma.item.deleteMany({ where: { organizerId: ORG } });
  await prisma.sale.deleteMany({ where: { organizerId: ORG } });
  await prisma.consignor.deleteMany({ where: { workspaceId: `${RUN}-w` } });
  await prisma.organizerWorkspace.deleteMany({ where: { id: `${RUN}-w` } });
  await prisma.organizer.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: user.id } });
  await prisma.$disconnect();
});

describe('a deleted sale', () => {
  it.each([
    ['opening', getSale, {}],
    ['saving', updateSale, { title: 'Back again' }],
    ['copying', cloneSale, {}],
    ['publishing', updateSaleStatus, { status: 'PUBLISHED', allowEmpty: true }],
    ['ending', updateSaleStatus, { status: 'ENDED' }],
    ['new dates', redateSale, DATES],
    ['the check before publishing', getSalePublishReadinessHandler, {}],
    ['deleting it once more', deleteSale, {}],
    ['cancelling', cancelSale, {}],
    ['its QR code', generateQRCode, {}],
    ['its markdown settings', getMarkdownConfig, {}],
    ['new markdown settings', updateMarkdownConfig, { markdownEnabled: true, markdownFloor: 5 }],
  ])('answers 404 to %s, for the organizer and an admin', async (_what, handler, body) => {
    for (const who of [user, admin]) expect((await call(handler, { body, user: who })).statusCode).toBe(404);
    expect(await prisma.sale.findMany({ where: { organizerId: ORG }, select: { id: true, title: true, status: true } })).toEqual([{ id: SALE, title: 'Yard sale', status: 'DRAFT' }]);
  });

  it.each([
    ['a new item', createItem, { body: { saleId: SALE, title: 'Lamp', price: '5' } }],
    ['a CSV', importItemsFromCSV, { file: csv }],
    ['a CSV, confirmed', bulkImportCSV, { file: csv, query: { confirm: 'true' } }],
    ['a photo of the camera', uploadRapidfire, { body: { saleId: SALE }, file: { buffer: Buffer.from('x') } }],
    ['a batch of photos', batchAnalyzeImages, { body: { saleId: SALE, imageUrls: ['https://res.cloudinary.com/x/a.jpg'] }, locals: { aiGate: { organizerId: ORG, tier: 'TEAMS', saleId: SALE, reserved: 1, settle: jest.fn() } } }],
    ['a consignor with a first item', createConsignor, { body: { name: 'Ann', commissionRate: 40, permissionToEmail: true, item: { saleId: SALE, title: 'Lamp' } } }],
    ['a bulk lot', bulkLots.createInSale, { body: { title: 'Bulk', totalCards: 1000, pricePerThousand: 10 } }],
    ['a card list, looked at', importCards('preview'), {}],
    ['a card list', importCards('confirm'), {}],
    ['an inventory item', (req: any, res: any) => pullItemFromInventory({ ...req, params: { itemId: rack } }, res), { body: { saleId: SALE } }],
    ['a kit', itemKitHandlers.create, { body: () => ({ saleId: SALE, title: 'Kit', price: 9, components: [{ itemId: rack, quantity: 2 }] }) }],
  ])('takes %s no more', async (_what, handler: any, over: any) => {
    const res = await call(handler, { ...over, body: typeof over.body === 'function' ? over.body() : over.body ?? {} });
    expect([res.statusCode, await itemsInSale()]).toEqual([404, 0]);
    expect(await prisma.consignor.count({ where: { workspaceId: `${RUN}-w` } })).toBe(0);
  });

  it('takes no item made offline, and the phone stops sending it', async () => {
    const operation = { type: 'CREATE_ITEM', localId: 'l1', saleId: SALE, timestamp: new Date().toISOString(), payload: { title: 'Lamp', price: 5 } };
    const { body } = await call(batchSync, { body: { operations: [operation] } });
    expect(body).toMatchObject({ synced: [], failed: [{ localId: 'l1', retryable: false }] });
    expect(await itemsInSale()).toBe(0);
  });

  it('gives no XP for a visit or a check-in, and keeps no place in its line', async () => {
    await prisma.sale.update({ where: { id: SALE }, data: { status: 'PUBLISHED', startDate: new Date(Date.now() - 3_600_000), endDate: new Date(Date.now() + 3_600_000) } });
    try {
      for (const handler of [recordVisit, checkInToSale]) expect((await call(handler)).statusCode).toBe(404);
    } finally {
      await prisma.sale.update({ where: { id: SALE }, data: { status: 'DRAFT' } });
    }
    expect(await prisma.pointsTransaction.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.lineEntry.count({ where: { saleId: SALE } })).toBe(0);
  });

  it('spends no Smart tags on its photos', async () => {
    const spent = async () => (await prisma.organizer.findUniqueOrThrow({ where: { id: ORG } })).aiTagsUsedThisMonth;
    const before = await spent();
    const next = jest.fn();
    for (const options of [{}, { requireSaleId: true }]) {
      const res: any = { locals: {}, once: () => undefined, json: () => res, status: (c: number) => { res.statusCode = c; return res; } };
      await organizerAiGate(options)({ user, body: { saleId: SALE }, query: {} } as any, res, next);
      expect([res.statusCode, res.locals.aiGate]).toEqual([404, undefined]);
    }
    expect(next).not.toHaveBeenCalled();
    expect(await spent()).toBe(before);
  });

  it('publishes none of the items in it, alone or in bulk, but still the ones in the inventory', async () => {
    const make = (over: object) => prisma.item.create({ data: { title: 'Lamp', price: 5, saleId: SALE, organizerId: ORG, draftStatus: 'PENDING_REVIEW', embedding: [], photoUrls: [], ...over } as any });
    const [gone, kept] = [await make({}), await make({ inInventory: true })];
    try {
      expect((await call(publishItem, { params: { itemId: gone.id } })).statusCode).toBe(404);
      expect(await publishItemForUser({ id: user.id }, gone.id, {}, { dryRun: true })).toMatchObject({ ok: false, status: 404 });
      expect((await prisma.item.findUniqueOrThrow({ where: { id: gone.id } })).draftStatus).toBe('PENDING_REVIEW');
      expect(await publishItemForUser({ id: user.id }, kept.id, {}, { dryRun: true })).toMatchObject({ ok: true });
    } finally {
      await prisma.item.deleteMany({ where: { id: { in: [gone.id, kept.id] } } });
    }
  });
});
