/**
 * An item or sale made without photoUrls holds NULL in the database, not an empty list (utils/photoList.ts). Prisma reads
 * both back as [], so only a real Postgres shows the difference: a filter like NOT { has: url } or { isEmpty: true }
 * passes NULL over. These run against the test Postgres. Only the paid and outside services are stubbed.
 */
jest.mock('../index', () => ({ __esModule: true, prisma: jest.requireActual('../lib/prisma').prisma }));
jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn(async () => ({ data: Buffer.from('photo'), headers: {} })), post: jest.fn(async () => { throw new Error('offline'); }) } }));
jest.mock('../services/cloudAIService', () => ({
  isCloudAIAvailable: () => false,
  analyzeItemImage: jest.fn(),
  analyzeItemImages: jest.fn(),
  // The first two photos are one item, the third is on its own.
  clusterPhotos: jest.fn(async () => ({ clusters: [{ photoIndices: [0, 1], detectedType: 'Lamp', confidence: 0.9 }], ungrouped: [2] })),
}));
jest.mock('../services/consignorInviteService', () => ({
  __esModule: true,
  ...jest.requireActual('../services/consignorInviteService'),
  sendWelcomeInviteNonBlocking: jest.fn(async () => ({ sent: false })),
}));

import { prisma } from '../lib/prisma';
import { addItemPhoto } from '../controllers/itemController';
import { rapidfireAIDebounce } from '../controllers/uploadController';
import { batchAnalyzeImages } from '../controllers/batchAnalyzeController';
import { createConsignor } from '../controllers/consignorController';
import { createSale } from '../controllers/saleController';
import { getBatchOfUnenrichedSales } from '../controllers/internalSaleDetailEnrichmentController';
import { getCommandCenterSummary } from '../services/commandCenterService';
import { computeReputationScore } from '../services/reputationService';
import { runEnrichmentBatch } from '../services/scraper/saleDetailEnrichment';
import { listSitemapSales } from '../utils/thinSale';

const RUN = `pln-${Date.now()}`;
const USER = `${RUN}-user`;
const ORG = `${RUN}-org`;
const SALE = `${RUN}-sale`;
const cloud = process.env.CLOUDINARY_CLOUD_NAME || 'demo';
const photo = (name: string) => `https://res.cloudinary.com/${cloud}/image/upload/v1/findasale/${RUN}-${name}.jpg`;

async function call(handler: (req: any, res: any) => unknown, req: Record<string, unknown>, locals = {}) {
  const res: any = {
    statusCode: 200,
    locals,
    setHeader: () => undefined,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
  };
  const user = { id: USER, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizer: { id: ORG } };
  await handler({ params: {}, query: {}, body: {}, headers: {}, user, ...req }, res);
  return res;
}
const item = (id: string, over: Record<string, unknown> = {}) =>
  prisma.item.create({ data: { id: `${RUN}-${id}`, title: 'Lamp', saleId: SALE, organizerId: ORG, embedding: [], draftStatus: 'PUBLISHED', ...over } as any });
const sale = (id: string, over: Record<string, unknown> = {}) =>
  prisma.sale.create({
    data: { id: `${RUN}-${id}`, title: 'A sale', startDate: new Date(), endDate: new Date(Date.now() + 86400000), address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', organizerId: ORG, status: 'PUBLISHED', ...over } as any,
  });
const stored = async (table: 'Item' | 'Sale', id: string) =>
  (await prisma.$queryRawUnsafe<{ photoUrls: string[] | null }[]>(`SELECT "photoUrls" FROM "${table}" WHERE "id" = $1`, id))[0].photoUrls;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  await prisma.user.create({ data: { id: USER, email: `${USER}@photos.test`, name: 'Photos', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'], emailVerified: true } as any });
  await prisma.organizer.create({ data: { id: ORG, userId: USER, businessName: 'Photos', address: '1 Main St', subscriptionTier: 'TEAMS' } });
  await prisma.organizerWorkspace.create({ data: { ownerId: ORG, name: 'Photos', slug: RUN } as any });
  await sale('sale');
});
afterAll(async () => {
  rapidfireAIDebounce.forEach((t) => clearTimeout(t));
  await prisma.item.deleteMany({ where: { organizerId: ORG } });
  await prisma.sale.deleteMany({ where: { organizerId: ORG } });
  await prisma.consignor.deleteMany({ where: { workspace: { ownerId: ORG } } });
  await prisma.organizerWorkspace.deleteMany({ where: { ownerId: ORG } });
  await prisma.organizer.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: USER } });
  await prisma.$disconnect();
});

it.each([
  ['NULL', undefined],
  ['empty', []],
])('addItemPhoto on an item whose list is %s stores the photo, once', async (name, photoUrls) => {
  const { id } = await item(`add-${name}`, photoUrls ? { photoUrls } : {});
  expect(await stored('Item', id)).toEqual(photoUrls ?? null);
  const add = (url: string) => call(addItemPhoto, { params: { id }, body: { url } });

  const both = await Promise.all([add(photo('a')), add(photo('a'))]);
  both.forEach((r) => expect([r.statusCode, r.body]).toEqual([200, { photoUrls: [photo('a')] }]));
  expect((await add(photo('b'))).body).toEqual({ photoUrls: [photo('a'), photo('b')] });
  expect(await stored('Item', id)).toEqual([photo('a'), photo('b')]);
});

it('batch analyze puts the photos on the items it makes', async () => {
  const gate = { organizerId: ORG, tier: 'TEAMS', saleId: SALE, reserved: 3, settle: jest.fn(async () => undefined) };
  const urls = ['c', 'd', 'e'].map(photo);
  const res = await call(batchAnalyzeImages, { body: { imageUrls: urls, saleId: SALE } }, { aiGate: gate });
  expect(res.body.clusters).toHaveLength(2);
  const lists = await Promise.all(res.body.clusters.map((c: { itemId: string }) => stored('Item', c.itemId)));
  expect(lists).toEqual([urls.slice(0, 2), urls.slice(2)]);
});

it('what a consignor brings in and a new sale start with an empty list', async () => {
  const made = await call(createConsignor, {
    body: { name: 'Pat', commissionRate: 40, permissionToEmail: true, item: { saleId: SALE, title: `${RUN} clock`, price: 5 } },
  });
  expect([made.statusCode, made.body?.error]).toEqual([201, undefined]);
  const clock = await prisma.item.findFirstOrThrow({ where: { title: `${RUN} clock` } });
  expect(await stored('Item', clock.id)).toEqual([]);

  const now = Date.now();
  const created = await call(createSale, {
    body: { title: `${RUN} new`, saleType: 'YARD', startDate: new Date(now).toISOString(), endDate: new Date(now + 86400000).toISOString(), address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079' },
  });
  expect([created.statusCode, created.body?.errors]).toEqual([201, undefined]);
  expect(await stored('Sale', created.body.id)).toEqual([]);
});

it('"no photos" finds rows with NULL as well as with an empty list', async () => {
  await sale('few');
  await item('few-null', { saleId: `${RUN}-few` });
  await item('few-empty', { saleId: `${RUN}-few`, photoUrls: [] });
  await item('few-one', { saleId: `${RUN}-few`, photoUrls: [photo('f')] });
  const summary: any = await getCommandCenterSummary(ORG, { status: 'all' } as any);
  expect(summary.sales.find((s: any) => s.id === `${RUN}-few`).pendingActions.itemsNeedingPhotos).toBe(2);

  await sale('thin-null', { description: 'Short' });
  await sale('thin-empty', { description: 'Short', photoUrls: [] });
  await sale('thin-one', { description: 'Short', photoUrls: [photo('g')] });
  const listed = (await listSitemapSales(5000)).map((s) => s.id).filter((id) => id.includes(`${RUN}-thin`));
  expect(listed).toEqual([`${RUN}-thin-one`]);

  const key = process.env.INTERNAL_SCRAPER_KEY;
  process.env.INTERNAL_SCRAPER_KEY = 'k';
  await prisma.organizer.update({ where: { id: ORG }, data: { isClaimed: false } });
  const scraped = { description: 'Complete', sourceName: 'EstateSalesNet' };
  for (const [id, photoUrls] of [['esn-null', undefined], ['esn-empty', []], ['esn-one', [photo('h')]]] as const)
    await sale(id, { ...scraped, sourceUrl: `https://example.test/${RUN}/${id}`, ...(photoUrls ? { photoUrls } : {}) });
  const batch = await call(getBatchOfUnenrichedSales, { headers: { 'x-scraper-key': 'k' }, query: { limit: '200' } });
  if (key === undefined) delete process.env.INTERNAL_SCRAPER_KEY;
  else process.env.INTERNAL_SCRAPER_KEY = key;
  expect(batch.body.sales.map((s: any) => s.id).filter((id: string) => id.startsWith(RUN)).sort()).toEqual([`${RUN}-esn-empty`, `${RUN}-esn-null`]);

  // The batch itself would fetch pages, so only its choice of sales is run here.
  const find = jest.spyOn(prisma.sale, 'findMany').mockResolvedValueOnce([]);
  await runEnrichmentBatch();
  const where = find.mock.calls[0][0]!.where!;
  find.mockRestore();
  const chosen = await prisma.sale.findMany({ where: { AND: [where, { id: { startsWith: RUN } }, { description: 'Complete' }] }, select: { id: true } });
  expect(chosen.map((s) => s.id).sort()).toEqual([`${RUN}-esn-empty`, `${RUN}-esn-null`]);
});

it('the photo part of an organizer\'s score counts the items with a photo', async () => {
  await sale('ended', { status: 'ENDED' });
  const of = (id: string, over = {}) => item(id, { saleId: `${RUN}-ended`, ...over });
  await of('scored-null');
  for (const n of [1, 2, 3]) await of(`scored-${n}`, { photoUrls: [photo(`s${n}`)] });
  expect((await computeReputationScore(ORG)).breakdown.photoQuality).toBe(4); // 3 of 4
});
