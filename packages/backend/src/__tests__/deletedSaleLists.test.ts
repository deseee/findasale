/**
 * A deleted sale keeps its status PUBLISHED: only Sale.deletedAt says that it is gone. So every list, mail, count and job that
 * looks for published sales has to ask for both. Two sales that are the same but for that, through the real code and the test
 * Postgres: what finds the first one must not find the second.
 */
const mockPrisma = () => jest.requireActual('../lib/prisma');
jest.mock('../index', () => ({ prisma: mockPrisma().prisma }));
const mockMail = jest.fn(async (_mail: any) => ({ sent: true }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: mockMail } } }));
jest.mock('../lib/subscriberEmailService', () => ({ subscriberEmailService: { emails: { send: mockMail } } }));
const mockPush = jest.fn(async (..._args: any[]) => undefined);
jest.mock('../utils/webpush', () => ({ sendPushNotification: mockPush }));
const mockNotify = jest.fn(async (..._args: any[]) => undefined);
jest.mock('../lib/notificationService', () => ({ createNotification: mockNotify }));
const mockJobs: (() => Promise<void>)[] = [];
jest.mock('node-cron', () => {
  const cron = { schedule: (_when: string, job: any) => { mockJobs.push(job); } };
  return { __esModule: true, default: cron, ...cron };
});
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_options: unknown, job: any) => job }));
/** Letters only, so it can be part of the name of a city too. */
const mockWord = `zq${Date.now().toString(36).replace(/\d/g, (digit) => 'ghijklmnop'[Number(digit)])}`;
jest.mock('../services/cloudAIService', () => ({ getVisionLabels: jest.fn(async () => ({ detectedText: [], objectLabels: [mockWord] })) }));
jest.mock('../lib/aiCostTracker', () => ({ isAICostCeilingExceeded: jest.fn(async () => false) }));
jest.mock('../lib/visitorAiBudget', () => ({ takeVisitorAiCall: jest.fn(async () => true), recordVisitorVisionCall: jest.fn() }));
jest.mock('../services/unmetDemandService', () => ({ captureUnmetDemand: jest.fn(async () => undefined) }));
const mockGeocode = jest.fn(async (..._args: any[]) => ({ result: null, status: 'not_found' }));
jest.mock('../services/geocodingService', () => ({ ...jest.requireActual('../services/geocodingService'), geocodeCityStateWithStatus: mockGeocode }));

import { prisma } from '../lib/prisma';
import { redis } from '../lib/redis';
import { getDrilldown } from '../controllers/adminController';
import { createBulkLotHandlers } from '../controllers/bulkLotController';
import { getPipelineHealth } from '../controllers/pipelineHealthController';
import { getPosContext, shareCart } from '../controllers/posController';
import { createPaymentRequest, manualCardPayment } from '../controllers/posPaymentController';
import { getPriceHistory } from '../controllers/priceHistoryController';
import { checkinAtSale, placeHold } from '../controllers/reservationController';
import { updateSale } from '../controllers/saleController';
import { checkNewMatches } from '../controllers/savedSearchController';
import { runCityCoordinateBackfill } from '../jobs/cityCoordinateBackfillJob';
import { sendWeeklyCuratorDigest } from '../jobs/curatorEmailJob';
import { scheduleMarkdownCron } from '../jobs/markdownCron';
import { recalculateOrganizerTiers } from '../jobs/reputationJob';
import { processSaleEndingSoonNotifications } from '../jobs/saleEndingSoonJob';
import salesRouter from '../routes/sales';
import searchRouter from '../routes/search';
import { getMatchingItems } from '../services/collectorPassportService';
import { getCommandCenterSummary } from '../services/commandCenterService';
import { getItemCategories, searchItemIds, searchItems } from '../services/itemSearchService';
import { getOrganizerWeeklyStats, sendOrganizerWeeklyDigest } from '../services/organizerAnalyticsService';
import { assertSaleCanAcceptPayment } from '../services/paymentEligibilityService';
import { notifyNearbyFavorites } from '../services/rippleService';
import { assertSaleCanAcceptSquarePayment } from '../services/squarePaymentEligibilityService';
import { getHuntItemStatus } from '../services/treasureHuntService';
import { curateAssetsForVideo } from '../services/video/assetCuration';

const RUN = `dsl${Date.now()}`;
const id = (name: string) => `${RUN}-${name}`;
const [LIVE, GONE, ORG] = ['live', 'gone', 'org'].map(id);
const [LIVE_CITY, GONE_CITY] = [`Live${mockWord}`, `Gone${mockWord}`];
const [LIVE_KIND, GONE_KIND] = [`Kind ${mockWord}`, `Other ${mockWord}`];
const LIVE_ITEM = id('live-item');
const GONE_ITEM = id('gone-item');
const HOUR = 3_600_000;
const fromNow = (hours: number) => new Date(Date.now() + hours * HOUR);
const profile = { id: ORG, businessName: RUN, subscriptionTier: 'TEAMS', timezone: 'America/Detroit' };
const organizer: any = { id: id('organizer'), role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'], emailVerified: true, organizer: profile, organizerProfile: profile };
const shopper: any = { id: id('shopper'), role: 'USER', roles: ['USER'], emailVerified: true };

/** Nothing is sent, but an address on a test domain is skipped before that. */
const mail = (user: any) => `${user.id}@deletedsalelists.org`;

/** The status and the answer of a handler. */
async function call(handler: any, over: any = {}) {
  const res: any = { statusCode: 200, headersSent: false, set: () => res, setHeader: () => res };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = JSON.parse(JSON.stringify(body)); return res; };
  await handler({ params: {}, headers: {}, query: {}, body: {}, get: () => undefined, header: () => undefined, ...over }, res, () => undefined);
  return { status: res.statusCode as number, body: res.body };
}
const route = (router: any, method: string, path: string) => router.stack.find((layer: any) => layer.route?.path === path && layer.route.methods[method]).route.stack.pop();
const handlers = new Map<string, any>();
const get = (router: any, path: string, over: any = {}, method = 'get') => {
  if (!handlers.has(path)) handlers.set(path, route(router, method, path).handle);
  return call(handlers.get(path), over);
};
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).filter((one) => one.startsWith(RUN)).sort();
const setBoth = (data: any) => prisma.sale.updateMany({ where: { id: { in: [LIVE, GONE] } }, data });

beforeAll(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const user of [organizer, shopper]) {
    await prisma.user.create({ data: { id: user.id, email: mail(user), name: 'Ann Lee', password: 'x', role: user.role, roles: user.roles, emailVerified: true } as any });
  }
  await prisma.organizer.create({ data: { ...profile, userId: organizer.id, address: '', isClaimed: true, isUnmanagedListing: false, squareOnboarded: true, squareMerchantId: id('merchant'), squareLocationId: 'L1' } as any });
  for (const [sale, item, city, category] of [[LIVE, LIVE_ITEM, LIVE_CITY, LIVE_KIND], [GONE, GONE_ITEM, GONE_CITY, GONE_KIND]]) {
    await prisma.sale.create({
      data: {
        id: sale, title: `Sale ${sale}`, organizerId: ORG, status: 'PUBLISHED', saleType: 'YARD', address: '1 Main St', city, state: 'MI', zip: '49079',
        lat: 42.2, lng: -85.9, startDate: fromNow(1), endDate: fromNow(24), photoUrls: [], markdownEnabled: true, deletedAt: sale === GONE ? new Date() : null,
      } as any,
    });
    await prisma.item.create({
      data: { id: item, title: `Lamp ${mockWord}`, price: 40, category, condition: 'USED', saleId: sale, organizerId: ORG, status: 'AVAILABLE', draftStatus: 'PUBLISHED', isActive: true, embedding: [], photoUrls: ['https://res.cloudinary.com/x/a.jpg'] } as any,
    });
  }
});
beforeEach(() => { jest.clearAllMocks(); });
afterAll(async () => {
  await prisma.itemPriceHistory.deleteMany({ where: { itemId: { startsWith: RUN } } });
  for (const table of ['purchase', 'pOSSession', 'saleSubscriber', 'favorite'] as const) await (prisma[table] as any).deleteMany({ where: { saleId: { startsWith: RUN } } });
  await prisma.item.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.sale.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.follow.deleteMany({ where: { organizerId: ORG } });
  await prisma.organizer.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe('search', () => {
  it('finds no item of a deleted sale, by words, by kind and by photo', async () => {
    const words = await get(searchRouter, '/', { query: { q: mockWord } });
    expect([ids(words.body.items), ids(words.body.sales)]).toEqual([[LIVE_ITEM], [LIVE]]);
    expect(ids((await get(searchRouter, '/', { query: { q: mockWord, type: 'items', saleStatus: 'upcoming', sortBy: 'ending_soon' } })).body.items)).toEqual([LIVE_ITEM]);
    expect((await get(searchRouter, '/categories/:category', { params: { category: LIVE_KIND } })).body.pagination.total).toBe(1);
    expect((await get(searchRouter, '/categories/:category', { params: { category: GONE_KIND } })).body).toMatchObject({ items: [], pagination: { total: 0 } });
    const lucky = async (category: string) => ids((await get(searchRouter, '/random', { query: { category } })).body.items);
    expect([await lucky(LIVE_KIND), await lucky(GONE_KIND)]).toEqual([[LIVE_ITEM], []]);
    expect(ids((await get(searchRouter, '/visual', { file: { buffer: Buffer.from('x') }, user: shopper }, 'post')).body.results)).toEqual([LIVE_ITEM]);
  });

  it('nor does the item search, its counts and its filters', async () => {
    const found = await searchItems({ q: mockWord });
    expect([ids(found.data), found.total]).toEqual([[LIVE_ITEM], 1]);
    for (const [saleId, total] of [[LIVE, 1], [GONE, 0]] as const) expect(await searchItems({ saleId })).toMatchObject({ total, data: { length: total } });
    expect(await searchItemIds({ q: mockWord }, { items: true, sales: true })).toEqual({ ids: [LIVE_ITEM], total: 1, saleIds: [LIVE] });
    const kinds = (await searchItems({})).facets.categories.map((c) => c.name);
    expect([kinds.includes(LIVE_KIND), kinds.includes(GONE_KIND)]).toEqual([true, false]);
    expect(await getItemCategories()).toMatchObject({ [LIVE_KIND]: 1 });
    expect(await getItemCategories()).not.toHaveProperty([GONE_KIND]);
  });

  it('nor does its slower way without the word index', async () => {
    const real = prisma.$queryRawUnsafe.bind(prisma);
    const raw = jest.spyOn(prisma, '$queryRawUnsafe').mockImplementation(((sql: string, ...values: any[]) =>
      (sql.includes('searchVector') ? Promise.reject(new Error('no index')) : real(sql, ...values))) as any);
    try {
      expect(await searchItemIds({ q: mockWord }, { items: true, sales: true })).toEqual({ ids: [LIVE_ITEM], total: 1, saleIds: [LIVE] });
      const sql = raw.mock.calls.map(([text]) => text as string);
      expect(sql.every((text) => text.includes('s."deletedAt" IS NULL'))).toBe(true);
    } finally {
      raw.mockRestore();
    }
  });

  it('a saved search announces nothing from a deleted sale, and the collector finds no match in one', async () => {
    await prisma.savedSearch.create({ data: { userId: shopper.id, name: 'Lamps', filters: { q: mockWord }, notifyOnNew: true, createdAt: fromNow(-48) } as any });
    const { body } = await call(checkNewMatches, { user: shopper });
    expect(body.matches.map((m: any) => [m.count, ids(m.items)])).toEqual([[1, [LIVE_ITEM]]]);
    const passport = await prisma.collectorPassport.create({ data: { userId: shopper.id, keywords: [mockWord] } });
    expect(ids(await getMatchingItems(passport.id))).toEqual([LIVE_ITEM]);
  });
});

describe('mail and messages', () => {
  const mails = () => mockMail.mock.calls.map(([mail]) => `${mail.subject} ${mail.html}`).join('\n');

  it('the weekly mail to followers leaves a deleted sale out', async () => {
    await prisma.follow.create({ data: { userId: shopper.id, organizerId: ORG, notifyEmail: true } });
    await sendWeeklyCuratorDigest();
    expect(mails()).toContain(`Sale ${LIVE}`);
    expect(mails()).not.toContain(`Sale ${GONE}`);
    mockMail.mockClear();
    await prisma.sale.update({ where: { id: LIVE }, data: { status: 'DRAFT' } }); // only the deleted one is left
    await sendWeeklyCuratorDigest();
    await prisma.sale.update({ where: { id: LIVE }, data: { status: 'PUBLISHED' } });
    expect(mails()).not.toContain(RUN);
  });

  it('"ends tomorrow" goes out for a live sale only, to shoppers and to the organizer', async () => {
    const before = process.env.OUTREACH_ENABLED;
    process.env.OUTREACH_ENABLED = 'true';
    try {
      for (const saleId of [LIVE, GONE]) await prisma.saleSubscriber.create({ data: { saleId, userId: shopper.id, email: mail(shopper) } });
      await processSaleEndingSoonNotifications();
    } finally {
      if (before === undefined) delete process.env.OUTREACH_ENABLED;
      else process.env.OUTREACH_ENABLED = before;
    }
    expect(mails()).toContain(`Sale ${LIVE}`);
    expect(mails()).not.toContain(`Sale ${GONE}`);
    const bodies = JSON.stringify(mockNotify.mock.calls);
    expect(bodies).toContain(LIVE);
    expect(bodies).not.toContain(GONE);
    expect((await prisma.sale.findUnique({ where: { id: GONE } }))!.endingSoonNotified).toBe(false);
  });

  it('a new sale nearby is not told to those who only had their eye on a deleted one', async () => {
    await prisma.pushSubscription.create({ data: { userId: shopper.id, endpoint: id('push'), p256dh: 'x', auth: 'x' } });
    const favorite = await prisma.favorite.create({ data: { userId: shopper.id, saleId: GONE } });
    await notifyNearbyFavorites(LIVE, {} as any);
    expect(mockPush).not.toHaveBeenCalled();
    await prisma.favorite.update({ where: { id: favorite.id }, data: { saleId: LIVE } });
    await notifyNearbyFavorites(LIVE, {} as any);
    expect(mockPush).toHaveBeenCalledTimes(1);
  });
});

describe('what an organizer sees', () => {
  it('the register offers no deleted sale, and takes no cart for one', async () => {
    const { body } = await call(getPosContext, { user: organizer });
    expect(ids(body.sales)).toEqual([LIVE]);
    const share = (saleId: string) => call(shareCart, { user: shopper, body: { saleId, cartItems: [{ id: 'x', title: 'Lamp', price: 5 }] } });
    expect([(await share(LIVE)).status, (await share(GONE)).status]).toEqual([200, 404]);
  });

  it('the overview of all sales has no deleted one, whichever sales it shows', async () => {
    for (const [status, dates] of [['upcoming', [1, 24]], ['active', [-1, 24]], ['recent', [-48, -1]], ['all', [1, 24]]] as const) {
      await setBoth({ startDate: fromNow(dates[0]), endDate: fromNow(dates[1]) });
      const { sales } = await getCommandCenterSummary(ORG, { status } as any);
      expect([status, ids(sales)]).toEqual([status, [LIVE]]);
    }
  });

  it('the weekly numbers list live sales, and still count what was paid at a deleted one', async () => {
    await prisma.purchase.create({ data: { userId: shopper.id, saleId: GONE, amount: 12, status: 'PAID' } });
    await prisma.item.create({ data: { id: id('sold'), title: 'Chair', price: 12, saleId: GONE, organizerId: ORG, status: 'SOLD', embedding: [], photoUrls: [] } as any });
    const stats = await getOrganizerWeeklyStats(ORG);
    expect(ids(stats.activeSales)).toEqual([LIVE]);
    expect([stats.totalItemsSold, stats.totalRevenue]).toEqual([1, 1200]);
  });

  it('the weekly mail with those numbers is not for somebody with nothing but a deleted sale', async () => {
    const before = process.env.ORGANIZER_DIGEST_ENABLED;
    process.env.ORGANIZER_DIGEST_ENABLED = 'true';
    const many = jest.spyOn(prisma.organizer, 'findMany');
    const recipients = async () => {
      many.mockClear();
      await sendOrganizerWeeklyDigest();
      return ids((await many.mock.results[0].value) as { id: string }[]);
    };
    try {
      expect(await recipients()).toEqual([ORG]);
      await prisma.sale.update({ where: { id: LIVE }, data: { status: 'DRAFT' } });
      expect(await recipients()).toEqual([]);
    } finally {
      many.mockRestore();
      await prisma.sale.update({ where: { id: LIVE }, data: { status: 'PUBLISHED' } });
      if (before === undefined) delete process.env.ORGANIZER_DIGEST_ENABLED;
      else process.env.ORGANIZER_DIGEST_ENABLED = before;
    }
  });
});

describe('lists and counts', () => {
  it('the recent sales of an organizer, the cities with sales, and the cities to look up', async () => {
    await setBoth({ startDate: fromNow(1), endDate: fromNow(24) });
    expect(ids((await get(salesRouter, '/organizer/:organizerId/recurring', { params: { organizerId: ORG } })).body.sales)).toEqual([LIVE]);
    await redis.del('cities:all');
    const cities = (await get(salesRouter, '/cities')).body.cities.map((c: any) => c.city);
    expect([cities.includes(LIVE_CITY), cities.includes(GONE_CITY)]).toEqual([true, false]);
    await redis.del('cities:all');
    await runCityCoordinateBackfill(100_000);
    const looked = JSON.stringify(mockGeocode.mock.calls).toLowerCase();
    expect([looked.includes(LIVE_CITY.toLowerCase()), looked.includes(GONE_CITY.toLowerCase())]).toEqual([true, false]);
  });

  it('the admin counts of published sales and of sales without a position', async () => {
    const published = async () => (await call(getDrilldown, { params: { metric: 'sales' }, user: { id: 'a', role: 'ADMIN' } })).body.published;
    const waiting = async () => (await call(getPipelineHealth)).body.geocoding.ungeocoded_backlog;
    await setBoth({ lat: null, lng: null });
    const before = [await published(), await waiting()];
    await prisma.sale.update({ where: { id: GONE }, data: { deletedAt: null } });
    const undeleted = [await published(), await waiting()];
    await prisma.sale.update({ where: { id: GONE }, data: { deletedAt: new Date() } });
    await setBoth({ lat: 42.2, lng: -85.9 });
    expect(undeleted).toEqual(before.map((n) => n + 1));
  });

  it('a deleted storefront gives no reputation', async () => {
    const extra = Array.from({ length: 5 }, (_, i) => id(`shop${i}`));
    await prisma.sale.createMany({ data: extra.map((sale) => ({ id: sale, title: sale, organizerId: ORG, status: 'PUBLISHED', saleType: 'RETAIL', isOngoing: true, address: '', city: LIVE_CITY, state: 'MI', zip: '', startDate: fromNow(-1), endDate: fromNow(24), photoUrls: [], deletedAt: new Date() })) as any });
    await prisma.review.create({ data: { userId: shopper.id, saleId: LIVE, rating: 5 } as any });
    const tier = async () => { await recalculateOrganizerTiers(); return (await prisma.organizer.findUnique({ where: { id: ORG } }))!.reputationTier; };
    const deleted = await tier();
    await prisma.sale.updateMany({ where: { id: { in: extra } }, data: { deletedAt: null } });
    const running = await tier();
    await prisma.review.deleteMany({ where: { saleId: LIVE } });
    await prisma.sale.deleteMany({ where: { id: { in: extra } } });
    expect([deleted, running]).toEqual(['NEW', 'TRUSTED']);
  });

  it('prices in a deleted sale are not marked down', async () => {
    await setBoth({ startDate: fromNow(-30) });
    scheduleMarkdownCron();
    await mockJobs[mockJobs.length - 1]();
    await setBoth({ startDate: fromNow(1) });
    const prices = await prisma.item.findMany({ where: { id: { in: [LIVE_ITEM, GONE_ITEM] } }, select: { id: true, price: true }, orderBy: { id: 'desc' } });
    expect(prices.map((item) => [item.id, Number(item.price) < 40])).toEqual([[LIVE_ITEM, true], [GONE_ITEM, false]]);
  });
});

describe('one sale, looked up', () => {
  const both = async (ask: (saleId: string, itemId: string) => Promise<unknown>) => [await ask(LIVE, LIVE_ITEM), await ask(GONE, GONE_ITEM)];

  it('takes no hold and no check-in once it is deleted, and shows nobody its prices', async () => {
    const hold = await call(placeHold, { user: shopper, body: { itemId: GONE_ITEM } });
    expect([hold.status, hold.body.message]).toEqual([403, 'This sale is not currently available for holds.']);
    expect((await call(checkinAtSale, { user: shopper, body: { saleId: GONE, latitude: 42.2, longitude: -85.9 } })).status).toBe(404);
    expect(await both(async (_sale, itemId) => (await call(getPriceHistory, { params: { id: itemId } })).status)).toEqual([200, 404]);
  });

  it('lists no bulk lots of a deleted sale', async () => {
    const lots = createBulkLotHandlers({ db: prisma, env: { CARD_BULK_LOTS_ENABLED: 'true' }, publicFilter: {} } as any);
    expect(await both(async (saleId) => (await call(lots.publicSaleLots, { params: { saleId } })).status)).toEqual([200, 404]);
  });

  it('takes no payment at the register or online', async () => {
    const payment = (handler: any, body: any) => (saleId: string, itemId: string) =>
      call(handler, { user: organizer, body: { saleId, itemIds: [itemId], items: [{ itemId, amount: 40 }], ...body } });
    expect(await payment(manualCardPayment, { sourceId: 'x' })(GONE, GONE_ITEM)).toMatchObject({ status: 404, body: { message: 'Sale not found' } });
    expect((await payment(createPaymentRequest, { shopperUserId: shopper.id, totalAmountCents: 4000 })(GONE, GONE_ITEM)).status).toBe(404);
    const sale = { id: GONE, status: 'PUBLISHED', paymentsHeldAt: null };
    for (const deletedAt of [null, new Date()]) {
      const square = await assertSaleCanAcceptSquarePayment({ prisma, sale: { ...sale, deletedAt }, organizerSquareMerchantId: 'm', organizerSquareOnboarded: true });
      const other = await assertSaleCanAcceptPayment({ prisma, sale: { ...sale, deletedAt }, organizerStripeConnectId: 'acct_1', organizerStripeOnboarded: true } as any);
      expect([square.blocked, other.blocked]).toEqual([!!deletedAt, !!deletedAt]);
    }
  });

  it("is no find in the daily hunt and no topic for a video", async () => {
    const day = new Date();
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const hunt = await prisma.treasureHunt.findUnique({ where: { date } });
    await prisma.treasureHunt.upsert({ where: { date }, update: { keywords: [mockWord] }, create: { date, clue: 'x', category: 'x', keywords: [mockWord] } });
    const found = await both(async (_sale, itemId) => (await getHuntItemStatus(itemId, shopper.id)).state);
    if (hunt) await prisma.treasureHunt.update({ where: { date }, data: { keywords: hunt.keywords } });
    else await prisma.treasureHunt.delete({ where: { date } });
    expect(found).toEqual(['ELIGIBLE', 'UNAVAILABLE']);
    await expect(curateAssetsForVideo({ saleId: LIVE })).resolves.toBeTruthy();
    await expect(curateAssetsForVideo({ saleId: GONE })).rejects.toThrow('not found');
  });
});

describe('PUT /sales/:id with onlyIfDraft, as create-sale saves its draft', () => {
  const save = (body: any) => call(updateSale, { user: organizer, params: { id: LIVE }, body });
  const title = async () => (await prisma.sale.findUnique({ where: { id: LIVE } }))!.title;

  it('never changes a sale that is live', async () => {
    expect(await save({ title: 'Another sale', onlyIfDraft: true })).toMatchObject({ status: 409, body: { code: 'SALE_NOT_DRAFT' } });
    expect(await title()).toBe(`Sale ${LIVE}`);
    await setBoth({ status: 'DRAFT' });
    expect((await save({ title: 'Still a draft', onlyIfDraft: true })).status).toBe(200);
    await setBoth({ status: 'PUBLISHED' });
    expect((await save({ title: 'On its edit page' })).status).toBe(200);
    expect(await title()).toBe('On its edit page');
  });
});
