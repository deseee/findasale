/** Item create and update: reverse auction amounts are whole cents, start only when sent whole, and stop with the listing type. Mocked Prisma, as in itemControllerMarkdownState.test.ts. */

const mockPrisma: any = {
  item: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  itemPriceHistory: { create: jest.fn(async () => ({})) },
  priceOverrideLog: { create: jest.fn(async () => ({})) },
  itemCard: { findUnique: jest.fn() },
  sale: { findUnique: jest.fn() },
  organizer: { findUnique: jest.fn() },
  photo: { createMany: jest.fn(async () => ({})) },
  // 2026-10-23: verify-to-publish lookup (lib/publishGate.ts userCanPublish); not reset between tests.
  user: { findUnique: jest.fn(async () => ({ emailVerified: true, role: 'ORGANIZER', roles: ['ORGANIZER'] })) },
};

jest.mock('../index', () => ({ prisma: mockPrisma }));
// itemController now imports utils/itemOwner, which imports lib/prisma; point it at the same stand-in so no real client is built.
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn().mockRejectedValue(new Error('no embedding service in tests')) },
}));
jest.mock('../services/cloudAIService', () => ({ analyzeItemImage: jest.fn(), isCloudAIAvailable: () => true }));
jest.mock('../lib/aiTagsQuotaTracker', () => ({
  checkAiTagQuota: jest.fn().mockResolvedValue({ exceeded: false, used: 0, limit: 100, remaining: 100 }),
  incrementAiTagCount: jest.fn(),
}));
// Modules whose functions the card paths actually call.
jest.mock('../services/ebayRateEstimateService', () => ({ classifyPackageSurchargeTrigger: () => 'SAFE' }));
jest.mock('../utils/ebayShippingClassifier', () => ({ classifyEbayShipping: () => null }));
jest.mock('../services/achievementService', () => ({ checkAndAward: () => Promise.resolve() }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: () => Promise.resolve() }));
jest.mock('../services/priceDropService', () => ({ notifyPriceDropAlerts: () => Promise.resolve() }));
jest.mock('../services/itemSaleGuard', () => ({ ItemAlreadyCommittedError: class ItemAlreadyCommittedError extends Error {}, commitItemSale: jest.fn() }));
[
  'csv-parse', '../middleware/auth', '../utils/markdownSticker', '../utils/cloudinaryWatermark', 'cloudinary',
  'form-data', '../lib/socket', '../services/webhookService',
  '../services/marketplace/autoFanoutDispatcher', '../services/liveFeedService',
  '../helpers/itemQueries', '../services/publicItemIndexService', '../utils/listingHealthScore',
  '../lib/tierEnforcement',
  '../utils/getClientIp', '../services/notificationService', '../services/auctionService', '../lib/placesService',
  '../controllers/uploadController', '../utils/highValueFlagging', '../services/xpService', '../utils/rankUtils',
  '../jobs/fetchEbayComps', '../services/marketplace/marketplacePosterService', '../controllers/ebayController',
  '../services/descriptionMerger', '../services/facebookNudgeService',
  '../services/saleAlertEmailService', '../services/ebayPublishService', '../services/checkoutGuard',
  '../services/shopifyService', '../services/marketplace/discogsListingConnector',
  '../services/marketplace/reverbConnector', '../services/marketplace/etsyConnector', '../services/nativeShippingSuggestionService',
  '../services/shippingLabelService', '../services/itemChannelStatusService', '../utils/actingOrganizer',
  '../services/itemCsvImport', '../services/itemDeletionService', '../services/ebaySaleReopenService',
].forEach((p) => jest.mock(p, () => ({})));

// Required AFTER the mocks above (imports are hoisted, so a plain import would load the real modules first).
const { createItem, updateItem } = require('../controllers/itemController');

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
};
const user = { id: 'u1', roles: ['ORGANIZER'], emailVerified: true, organizer: { id: 'org1' } };
const stored = (over: Record<string, unknown> = {}): any => ({
  id: 'i1', saleId: 's1', organizerId: 'org1', title: 'Lamp', description: '', price: 50, originalPrice: 50, status: 'AVAILABLE', isActive: true,
  draftStatus: 'PUBLISHED', listingType: 'REVERSE_AUCTION', rarity: 'COMMON', stockSold: 0, userEditedFields: [], packageWeightOz: null, shippingPrice: null,
  ebayOfferId: null, ebayListingId: null, ebayEpid: null, upc: null, reverseAuction: false, reverseDailyDrop: 5, reverseFloorPrice: 20, reverseStartDate: null,
  sale: { status: 'PUBLISHED', organizerId: 'org1', zip: '49000', organizer: { id: 'org1', userId: 'u1', subscriptionTier: 'PRO', lat: null, lng: null } },
  ...over,
});

let spies: any[] = [];
beforeEach(() => {
  for (const m of [mockPrisma.item.findUnique, mockPrisma.item.create, mockPrisma.item.update, mockPrisma.sale.findUnique, mockPrisma.organizer.findUnique]) m.mockReset();
  mockPrisma.sale.findUnique.mockResolvedValue({ id: 's1', organizerId: 'org1', organizer: { userId: 'u1' } });
  mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'org1', subscriptionTier: 'PRO' });
  mockPrisma.item.create.mockResolvedValue({ id: 'new1', title: 'Lamp' });
  mockPrisma.item.update.mockImplementation(async ({ data }: any) => ({ ...stored(), ...data }));
  spies = (['error', 'warn', 'log'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

const create = async (body: Record<string, unknown>) => {
  const res = makeRes();
  await createItem({ user, body: { saleId: 's1', title: 'Lamp', price: '50', ...body }, files: undefined }, res);
  return { res, data: mockPrisma.item.create.mock.calls[0]?.[0]?.data };
};
const save = async (item: any, body: Record<string, unknown>) => {
  mockPrisma.item.findUnique.mockResolvedValue(item);
  const res = makeRes();
  await updateItem({ user, params: { id: 'i1' }, body }, res);
  return { res, data: mockPrisma.item.update.mock.calls[0]?.[0]?.data };
};

describe('reverse auctions on the item endpoints', () => {
  it('a new reverse auction is stored in cents, flagged and started', async () => {
    const { res, data } = await create({ listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000 });
    expect(res.statusCode).toBe(201);
    expect(data).toMatchObject({ listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000, reverseStartDate: expect.any(Date) });
  });

  it('dollar amounts without the flag are refused and nothing is written', async () => {
    const { res } = await create({ listingType: 'REVERSE_AUCTION', reverseDailyDrop: '1.50', reverseFloorPrice: '20' });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('REVERSE_AUCTION_NOT_STARTED');
    expect(mockPrisma.item.create).not.toHaveBeenCalled();
  });

  it('a fixed-price item keeps an empty reverse auction', async () => {
    const { data } = await create({ listingType: 'FIXED', reverseDailyDrop: '', reverseFloorPrice: '' });
    expect(data).toMatchObject({ listingType: 'FIXED', reverseAuction: false, reverseDailyDrop: null, reverseFloorPrice: null, reverseStartDate: null });
  });

  it('an unrelated save never starts an item whose daily drop was never started', async () => {
    const { res, data } = await save(stored(), { title: 'Brass lamp', listingType: 'REVERSE_AUCTION', price: '50' });
    expect(res.statusCode).toBe(200);
    for (const k of ['reverseAuction', 'reverseStartDate', 'reverseDailyDrop', 'reverseFloorPrice']) expect(data).not.toHaveProperty(k);
  });

  it('entering both amounts starts it; a lowest price at the price is refused before anything is written', async () => {
    const { data } = await save(stored(), { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 500, reverseFloorPrice: 2000 });
    expect(data).toMatchObject({ reverseAuction: true, reverseDailyDrop: 500, reverseFloorPrice: 2000, reverseStartDate: expect.any(Date) });
    mockPrisma.item.update.mockClear();
    const { res } = await save(stored(), { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 500, reverseFloorPrice: 5000 });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.item.update).not.toHaveBeenCalled();
  });

  it('changing it to fixed price stops the daily drop', async () => {
    const { data } = await save(stored({ reverseAuction: true, reverseStartDate: new Date() }), { listingType: 'FIXED' });
    expect(data).toMatchObject({ listingType: 'FIXED', reverseAuction: false });
  });
});

describe('the eBay catalog number follows the product details', () => {
  it('a corrected product number drops it, an unchanged save keeps it', async () => {
    const item = stored({ listingType: 'FIXED', ebayEpid: '111', upc: '036000291452' });
    expect((await save(item, { upc: '4006381333931' })).data.ebayEpid).toBeNull();
    mockPrisma.item.update.mockClear();
    expect((await save(item, { upc: '036000291452', title: 'Lamp 2' })).data).not.toHaveProperty('ebayEpid');
  });
});
