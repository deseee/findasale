const mockPrisma: any = {
  user: { findUnique: jest.fn().mockResolvedValue({ emailVerified: true, role: 'ORGANIZER', roles: ['ORGANIZER'] }) },
  organizer: { findUnique: jest.fn() },
  item: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  itemKitComponent: { findMany: jest.fn() },
  marketplaceListingJob: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  pendingListingRemoval: { findMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../utils/cloudinaryWatermark', () => ({
  getWatermarkedUrlWithQR: (u: string) => u,
  ensureQrCodeAsset: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/watermarkPolicy', () => ({ canRemoveWatermark: () => true }));
jest.mock('../controllers/ebayController', () => ({
  applyNeverShippableOverride: jest.fn().mockResolvedValue(null),
  computeEffectivePackageWeight: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/facebookNativeSaleService', () => ({ commitFacebookNativeSale: jest.fn() }));
jest.mock('../services/vintedSoldDetectionService', () => ({
  processVintedSoldReport: jest.fn(),
  sanitizeVintedSoldEntries: jest.fn(),
  VINTED_SOLD_MAX_ENTRIES: 100,
  normalizeListingTitle: (t: string) => String(t || '').toLowerCase().trim(),
}));
jest.mock('../services/vintedBundleOrderService', () => ({ reportVintedBundleOrder: jest.fn() }));
jest.mock('../services/messageAutosendService', () => ({ decideMessageAutosend: jest.fn() }));
jest.mock('../services/ebayRateEstimateService', () => ({
  ...jest.requireActual('../services/ebayRateEstimateService'),
  computeCheapestForOrigin: jest.fn(),
}));
jest.mock('../services/poshmarkCategoryResolver', () => ({ resolvePoshmarkCategory: jest.fn() }));
jest.mock('../services/mercariCategoryResolver', () => ({ resolveMercariCategory: jest.fn() }));
jest.mock('../services/grailedCategoryResolver', () => ({ resolveGrailedCategory: jest.fn() }));
jest.mock('../services/craigslistCategoryResolver', () => ({ resolveCraigslistCategory: jest.fn() }));

import { getPendingUpdates, markItemListed } from '../controllers/extensionController';

const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const req = (body: any = {}) => ({ user: { id: 'u1' }, params: { id: 'i1' }, body }) as any;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'o1', userId: 'u1', pausedMarketplaces: [], facebookAutoListEnabled: false });
  mockPrisma.item.findFirst.mockResolvedValue({ id: 'i1' });
  mockPrisma.item.findUnique.mockResolvedValue({ id: 'i1', title: 'Lamp', price: 20, sale: { organizerId: 'o1', organizer: { userId: 'u1' } } });
  mockPrisma.itemKitComponent.findMany.mockResolvedValue([]);
  mockPrisma.marketplaceListingJob.findMany.mockResolvedValue([]);
  mockPrisma.pendingListingRemoval.findMany.mockResolvedValue([]);
});

const posted = (renewDueAt: Date) => ({ id: 'j1', action: 'POST', status: 'POSTED', remoteListingId: '123456789012', renewDueAt });

describe('renewal report', () => {
  it('moves the renewal date forward for a due listing', async () => {
    mockPrisma.marketplaceListingJob.findFirst.mockResolvedValue(posted(new Date(Date.now() - DAY)));
    await markItemListed(req({ platform: 'FACEBOOK' }), res());
    const call = mockPrisma.marketplaceListingJob.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'j1' });
    expect(call.data.renewDueAt.getTime()).toBeGreaterThan(Date.now());
    expect(mockPrisma.marketplaceListingJob.create).not.toHaveBeenCalled();
  });
  it('leaves a listing that is not due alone', async () => {
    mockPrisma.marketplaceListingJob.findFirst.mockResolvedValue(posted(new Date(Date.now() + 5 * DAY)));
    await markItemListed(req({ platform: 'FACEBOOK' }), res());
    expect(mockPrisma.marketplaceListingJob.updateMany).not.toHaveBeenCalled();
  });
});

describe('price drift with no recorded price', () => {
  const run = async (marketplaceListedPrice: number | null) => {
    mockPrisma.item.findMany.mockResolvedValue([{ id: 'i1', title: 'Lamp', price: 20, marketplaceListedPrice, stockTotal: null, stockSold: 0 }]);
    mockPrisma.marketplaceListingJob.findMany.mockResolvedValue([
      { itemId: 'i1', action: 'POST', status: 'POSTED', platform: 'FACEBOOK', remoteListingId: '123456789012', syncedQuantity: null, createdAt: new Date(), lastErrorMessage: null },
    ]);
    const r = res();
    await getPendingUpdates(req(), r);
    return r.json.mock.calls[0][0].items;
  };
  it('queues no edit and records the current price', async () => {
    expect(await run(null)).toEqual([]);
    expect(mockPrisma.item.updateMany).toHaveBeenCalledWith({ where: { id: 'i1', marketplaceListedPrice: null }, data: { marketplaceListedPrice: 20 } });
  });
  it('still queues a real price change', async () => {
    expect(await run(25)).toHaveLength(1);
  });
});
