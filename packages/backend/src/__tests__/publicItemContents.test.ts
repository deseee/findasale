/**
 * Lot piece count and kit contents on GET /items/:id (services/publicItemContents.ts): response shape, component
 * visibility and early access, and the Item.quantity photo-count guard.
 */

const mockPrisma: any = {
  item: { findUnique: jest.fn(), updateMany: jest.fn() },
  itemKitComponent: { findMany: jest.fn() },
  organizer: { findUnique: jest.fn(), findFirst: jest.fn() },
  workspaceMember: { findFirst: jest.fn() },
};
const mockFetchComps = jest.fn();
const mockAssertCheckout = jest.fn();

jest.mock('../index', () => ({ prisma: mockPrisma }));
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn().mockRejectedValue(new Error('no embedding service in tests')) },
}));
jest.mock('../services/cloudAIService', () => ({ analyzeItemImage: jest.fn(), isCloudAIAvailable: () => false }));
jest.mock('../lib/aiTagsQuotaTracker', () => ({ checkAiTagQuota: jest.fn(), incrementAiTagCount: jest.fn() }));
jest.mock('../services/ebayRateEstimateService', () => ({ classifyPackageSurchargeTrigger: () => 'SAFE' }));
jest.mock('../utils/ebayShippingClassifier', () => ({ classifyEbayShipping: () => null }));
jest.mock('../services/achievementService', () => ({ checkAndAward: () => Promise.resolve() }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: () => Promise.resolve() }));
jest.mock('../services/priceDropService', () => ({ notifyPriceDropAlerts: jest.fn() }));
jest.mock('../services/itemSaleGuard', () => {
  class ItemAlreadyCommittedError extends Error {}
  return { commitItemSale: jest.fn(), ItemAlreadyCommittedError };
});
jest.mock('../lib/tierEnforcement', () => ({ checkItemOverPhotoLimit: jest.fn() }));
jest.mock('../services/xpService', () => ({
  getSpendableXp: jest.fn(), spendXp: jest.fn(), awardXp: jest.fn(), applyHuntPassMultiplier: jest.fn(),
  checkMonthlyXpCap: jest.fn(), XP_AWARDS: {},
}));
jest.mock('../services/descriptionMerger', () => ({ composeDescription: jest.fn(), stripShippingPhrases: (t: string) => t }));
jest.mock('../services/webhookService', () => ({ fireWebhooks: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/marketplace/autoFanoutDispatcher', () => ({ dispatchApiTierAutoFanout: jest.fn() }));
jest.mock('../jobs/fetchEbayComps', () => ({ enqueueFetchEbayComps: jest.fn() }));
jest.mock('../services/marketplace/marketplacePosterService', () => ({ enqueueMarketplacePostJob: jest.fn() }));
jest.mock('../controllers/uploadController', () => ({
  resetRapidDraftDebounce: jest.fn(), rapidfireAIDebounce: new Map(), heldAnalysisItems: new Set(),
}));
jest.mock('../controllers/ebayController', () => ({
  refreshEbayAccessToken: jest.fn(async () => 'tok_test'),
  endEbayListingIfExists: jest.fn(),
  fetchEbayPriceComps: (...a: unknown[]) => mockFetchComps(...a),
}));
// The wash-trade guard runs after the visibility gate: here it always stops the request with a 403, so a 403
// means "the visibility gate let the bid through" and no bid logic runs.
jest.mock('../services/checkoutGuard', () => {
  class CheckoutGuardError extends Error {}
  return { CheckoutGuardError, assertCheckoutAllowed: (...a: unknown[]) => mockAssertCheckout(CheckoutGuardError, ...a) };
});
jest.mock('qrcode', () => ({ toBuffer: jest.fn(async () => Buffer.from('png')) }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn() }));
jest.mock('../services/facebookNudgeService', () => ({ notifyFacebookExportedItemSold: jest.fn() }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn() }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn() }));
[
  'csv-parse', '../middleware/auth', '../utils/markdownSticker', 'cloudinary',
  'form-data', '../lib/socket', '../services/liveFeedService',
  '../helpers/itemQueries', '../utils/listingHealthScore',
  '../utils/getClientIp', '../services/notificationService', '../services/auctionService', '../lib/placesService',
  '../utils/highValueFlagging', '../utils/rankUtils',
  '../services/saleAlertEmailService', '../services/ebayPublishService',
  '../services/marketplace/etsyConnector', '../services/nativeShippingSuggestionService',
  '../services/shippingLabelService', '../services/itemChannelStatusService', '../utils/actingOrganizer',
  '../services/itemCsvImport', '../services/itemDeletionService', '../services/ebaySaleReopenService',
].forEach((p) => jest.mock(p, () => ({})));

const { getItemById, getItemForEdit, confirmLotCount } = require('../controllers/itemController');
const { lotPieceCountOf, lotCountNeedsConfirm, LOT_LABEL_SINCE } = require('../services/publicItemContents');

const HOUR = 3600000;
const BEFORE_LABEL = new Date(LOT_LABEL_SINCE.getTime() - HOUR);
const AFTER_LABEL = new Date(LOT_LABEL_SINCE.getTime() + HOUR);

const OWNER = { id: 'owner_user', role: 'ORGANIZER', roles: ['ORGANIZER'] };
const STAFF = { id: 'staff_user', role: 'USER', roles: ['USER'] };
const SHOPPER = { id: 'shopper_user', role: 'USER', roles: ['USER'] };

function item(over: Record<string, any> = {}): any {
  return {
    id: 'k1', saleId: 's1', organizerId: 'org_owner', title: 'Coin starter kit', listingType: 'KIT', quantity: 1,
    isActive: true, status: 'AVAILABLE', draftStatus: 'PUBLISHED', createdAt: new Date(Date.now() - 48 * HOUR),
    rarity: 'COMMON', earlyAccessUntil: null, isLegendary: false, legendaryVisibleAt: null, photoUrls: [],
    reservation: null, checkoutAttempts: [],
    sale: {
      id: 's1', status: 'PUBLISHED', deletedAt: null, organizerId: 'org_owner', address: '123 Maple St',
      startDate: new Date('2020-06-01T00:00:00Z'),
      organizer: { userId: 'owner_user', timezone: 'America/Detroit', businessName: 'Shop' },
    },
    ...over,
  };
}

function part(title: string, quantity: number, over: Record<string, any> = {}): any {
  return {
    quantity,
    componentItem: {
      title, deletedAt: null, isActive: true, status: 'AVAILABLE', draftStatus: 'PUBLISHED', listingType: 'FIXED',
      createdAt: new Date(Date.now() - 48 * HOUR), rarity: 'COMMON', earlyAccessUntil: null, isLegendary: false,
      legendaryVisibleAt: null, sale: null, ...over,
    },
  };
}

async function get(user?: any) {
  const res: any = {
    statusCode: 200, body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(body: any) { this.body = body; return this; },
  };
  await getItemById({ params: { id: 'k1' }, user } as any, res);
  return res;
}

const HIDDEN = [
  part('Draft coin', 1, { draftStatus: 'DRAFT' }),
  part('Unpublished loose item', 1, { draftStatus: null }),
  part('Hidden coin', 1, { isActive: false }),
  part('Deleted coin', 1, { deletedAt: new Date() }),
  part('Early access coin', 2, { earlyAccessUntil: new Date(Date.now() + 24 * HOUR) }),
  part('Unpublished sale coin', 1, { sale: { status: 'DRAFT', deletedAt: null } }),
];

beforeEach(() => {
  for (const model of Object.values(mockPrisma) as any[]) for (const fn of Object.values(model) as any[]) (fn as jest.Mock).mockReset();
  mockPrisma.organizer.findUnique.mockResolvedValue(null);
  mockPrisma.workspaceMember.findFirst.mockResolvedValue(null);
});

describe('kit contents on GET /items/:id', () => {
  it('returns only titles and counts, in recipe order', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(item());
    mockPrisma.itemKitComponent.findMany.mockResolvedValue([part('Penny tube', 2), part('Nickel tube', 1, { status: 'SOLD' })]);
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.body.kitContents).toEqual({
      lines: [{ title: 'Penny tube', quantity: 2 }, { title: 'Nickel tube', quantity: 1 }],
      otherPieceCount: 0,
      totalPieces: 3,
    });
    expect(res.body.lotPieceCount).toBeNull();
    const select = mockPrisma.itemKitComponent.findMany.mock.calls[0][0].select;
    for (const secret of ['id', 'price', 'costBasis', 'sku', 'description', 'componentItemId']) {
      expect(select.componentItem.select[secret]).toBeUndefined();
    }
  });

  it('counts but does not name components the public may not see', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(item());
    mockPrisma.itemKitComponent.findMany.mockResolvedValue([part('Penny tube', 2), ...HIDDEN]);
    for (const viewer of [undefined, SHOPPER]) {
      const res = await get(viewer);
      expect(res.body.kitContents).toEqual({ lines: [{ title: 'Penny tube', quantity: 2 }], otherPieceCount: 7, totalPieces: 9 });
      expect(JSON.stringify(res.body)).not.toMatch(/coin"|loose item/);
    }
  });

  it('names everything for the owner and for their staff', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(item());
    mockPrisma.itemKitComponent.findMany.mockResolvedValue(HIDDEN);
    expect((await get(OWNER)).body.kitContents.lines).toHaveLength(HIDDEN.length);
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: 'm1' });
    const staff = await get(STAFF);
    expect(staff.body.kitContents.lines).toHaveLength(HIDDEN.length);
    expect(staff.body.kitContents.otherPieceCount).toBe(0);
  });

  it('is absent for an empty kit, and a hidden kit stays a 404 without loading contents', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(item());
    mockPrisma.itemKitComponent.findMany.mockResolvedValue([]);
    expect((await get()).body.kitContents).toBeNull();
    mockPrisma.itemKitComponent.findMany.mockClear();
    mockPrisma.item.findUnique.mockResolvedValue(item({ draftStatus: 'DRAFT' }));
    expect((await get()).statusCode).toBe(404);
    expect(mockPrisma.itemKitComponent.findMany).not.toHaveBeenCalled();
  });
});

describe('lot piece count', () => {
  it('is returned for a lot, without the internal fields used to decide it', async () => {
    mockPrisma.item.findUnique
      .mockResolvedValueOnce(item({ listingType: 'FIXED', quantity: 8 }))
      .mockResolvedValueOnce({ createdAt: AFTER_LABEL, isSet: false, userEditedFields: [], bulkLot: null });
    const res = await get();
    expect(res.body.lotPieceCount).toBe(8);
    expect(res.body.kitContents).toBeNull();
    expect(res.body.userEditedFields).toBeUndefined();
    expect(res.body.isSet).toBeUndefined();
  });

  it('a single piece costs no extra query', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(item({ listingType: 'FIXED' }));
    expect((await get()).body.lotPieceCount).toBeNull();
    expect(mockPrisma.item.findUnique).toHaveBeenCalledTimes(1);
  });

  it('ignores photo counts, bulk lots, kits and stock', () => {
    const fresh = { createdAt: AFTER_LABEL, userEditedFields: [] as string[] };
    expect(lotPieceCountOf({ ...fresh, quantity: 3 })).toBe(3);
    expect(lotPieceCountOf({ ...fresh, quantity: 3, isSet: true })).toBeNull();
    expect(lotPieceCountOf({ ...fresh, quantity: 3, isSet: true, userEditedFields: ['quantity'] })).toBe(3);
    expect(lotPieceCountOf({ ...fresh, quantity: 500, bulkLot: { id: 'b' } })).toBeNull();
    expect(lotPieceCountOf({ ...fresh, quantity: 4, listingType: 'KIT' })).toBeNull();
    expect(lotPieceCountOf({ ...fresh, quantity: 1, stockTotal: 40 } as any)).toBeNull();
    expect(lotPieceCountOf({ ...fresh, quantity: null })).toBeNull();
  });

  it('a row older than the label needs the organizer before it is claimed', () => {
    const old = { quantity: 40, createdAt: BEFORE_LABEL, userEditedFields: ['title'] };
    expect(lotPieceCountOf(old)).toBeNull();
    expect(lotCountNeedsConfirm(old)).toBe(true);
    expect(lotPieceCountOf({ ...old, userEditedFields: ['quantity'] })).toBe(40);
    expect(lotCountNeedsConfirm({ ...old, userEditedFields: ['quantity'] })).toBe(false);
    expect(lotPieceCountOf({ quantity: 40 })).toBeNull();
    expect(lotCountNeedsConfirm({ quantity: 1, createdAt: BEFORE_LABEL })).toBe(false);
    expect(lotCountNeedsConfirm({ quantity: 40, createdAt: BEFORE_LABEL, listingType: 'KIT' })).toBe(false);
  });
});

describe('GRACE_LOCKED item on GET /items/:id', () => {
  const locked = () => item({ listingType: 'FIXED', status: 'GRACE_LOCKED' });

  it('is a 404 for the public', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(locked());
    expect((await get()).statusCode).toBe(404);
    expect((await get(SHOPPER)).statusCode).toBe(404);
  });

  it('is still visible to the owner, their staff and an admin', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(locked());
    expect((await get(OWNER)).statusCode).toBe(200);
    expect((await get({ id: 'admin', role: 'ADMIN', roles: ['ADMIN'] })).statusCode).toBe(200);
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: 'm1' });
    expect((await get(STAFF)).statusCode).toBe(200);
  });
});

describe('organizer confirms the lot number', () => {
  const row = (over: Record<string, any> = {}) => item({
    listingType: 'FIXED', quantity: 40, createdAt: BEFORE_LABEL, userEditedFields: ['title'], isSet: false, bulkLot: null,
    sale: { id: 's1', status: 'PUBLISHED', deletedAt: null, organizerId: 'org_owner', startDate: new Date('2020-06-01T00:00:00Z'),
      organizer: { id: 'org_owner', userId: 'owner_user', timezone: 'America/Detroit' } },
    ...over,
  });
  const call = async (handler: any, user: any, body?: any) => {
    const res: any = {
      statusCode: 200, body: undefined,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { this.body = payload; return this; },
    };
    await handler({ params: { id: 'k1' }, user, body } as any, res);
    return res;
  };

  it('the edit read says a confirmation is needed, without returning the fields used to decide', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row());
    const res = await call(getItemForEdit, OWNER);
    expect(res.body.lotCountNeedsConfirm).toBe(true);
    for (const k of ['userEditedFields', 'isSet', 'bulkLot']) expect(res.body[k]).toBeUndefined();
  });

  it('appends quantity without rewriting the other field locks', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row());
    mockPrisma.item.updateMany.mockResolvedValue({ count: 1 });
    const res = await call(confirmLotCount, OWNER, { quantity: 40 });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.item.updateMany).toHaveBeenCalledWith({
      where: { id: 'k1', quantity: 40 },
      data: { userEditedFields: { push: 'quantity' } },
    });
  });

  it('is a 409 when the number changes between the read and the write', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row());
    mockPrisma.item.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(confirmLotCount, OWNER, { quantity: 40 })).statusCode).toBe(409);
  });

  it('writes nothing when already confirmed', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row({ userEditedFields: ['quantity'] }));
    expect((await call(confirmLotCount, OWNER, { quantity: 40 })).statusCode).toBe(200);
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a stale or meaningless number', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row());
    expect((await call(confirmLotCount, OWNER, { quantity: 39 })).statusCode).toBe(409);
    for (const body of [undefined, {}, { quantity: '40' }, { quantity: 1 }]) {
      expect((await call(confirmLotCount, OWNER, body)).statusCode).toBe(400);
    }
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });

  it('refuses anonymous viewers, shoppers and another organizer', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row());
    expect((await call(confirmLotCount, undefined, { quantity: 40 })).statusCode).toBe(403);
    expect((await call(confirmLotCount, SHOPPER, { quantity: 40 })).statusCode).toBe(403);
    const other = { id: 'other', role: 'ORGANIZER', roles: ['ORGANIZER'] };
    expect((await call(confirmLotCount, other, { quantity: 40 })).statusCode).toBe(404);
    expect(mockPrisma.item.updateMany).not.toHaveBeenCalled();
  });
});
