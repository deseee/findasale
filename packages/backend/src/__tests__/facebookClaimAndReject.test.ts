const mockPrisma: any = {
  user: { findUnique: jest.fn().mockResolvedValue({ emailVerified: true, role: 'ORGANIZER', roles: ['ORGANIZER'] }) },
  organizer: { findUnique: jest.fn() },
  item: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  itemKitComponent: { findMany: jest.fn() },
  marketplaceListingJob: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  pendingListingRemoval: { findMany: jest.fn() },
  organizerFacebookPacing: { findUnique: jest.fn() },
  facebookActionLog: { findFirst: jest.fn(), count: jest.fn(), create: jest.fn() },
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

const mockRedis = { store: new Map<string, any>(), async incrBy(k: string, by: number) { const v = (this.store.get(k) || 0) + by; this.store.set(k, v); return v; }, async setex(k: string, _ttl: number, v: string) { this.store.set(k, v); }, async get(k: string) { return this.store.get(k) ?? null; } };
jest.mock('../lib/redis', () => ({ redis: mockRedis }));

import { claimFacebookPublish, markFacebookListingRejected, markItemSoldOnFacebook } from '../controllers/extensionController';
import { commitFacebookNativeSale } from '../services/facebookNativeSaleService';

const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const req = (body: any = {}, user: any = { id: 'u1' }) => ({ user, params: { id: 'i1' }, body }) as any;
const owned = { id: 'i1', sale: { organizerId: 'o1', organizer: { id: 'o1', userId: 'u1' } } };

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.store.clear();
  mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'o1', userId: 'u1' });
  mockPrisma.item.findUnique.mockResolvedValue(owned);
  mockPrisma.item.findFirst.mockResolvedValue(owned);
  mockPrisma.organizerFacebookPacing.findUnique.mockResolvedValue(null);
  mockPrisma.facebookActionLog.findFirst.mockResolvedValue(null);
  mockPrisma.facebookActionLog.count.mockResolvedValue(0);
});

describe('publish claim', () => {
  const claim = async (browserId: string) => { const r = res(); await claimFacebookPublish(req({ browserId }), r); return r.json.mock.calls[0][0]; };
  it('lets the first browser publish, again on retry, and refuses a second browser', async () => {
    expect(await claim('a')).toEqual({ claimed: true });
    expect(await claim('b')).toEqual({ claimed: false });
    expect(await claim('a')).toEqual({ claimed: true });
  });
  it("refuses once today's new listings are used up", async () => {
    mockPrisma.facebookActionLog.count.mockResolvedValue(160);
    expect(await claim('a')).toEqual({ claimed: false, reason: 'daily_cap' });
    expect(mockPrisma.facebookActionLog.create).not.toHaveBeenCalled();
    expect(mockRedis.store.size).toBe(0);
  });
  it('needs a signed-in user and a browser id', async () => {
    const anon = res(); await claimFacebookPublish(req({ browserId: 'a' }, null), anon);
    expect(anon.status).toHaveBeenCalledWith(401);
    const blank = res(); await claimFacebookPublish(req({}), blank);
    expect(blank.status).toHaveBeenCalledWith(400);
  });
  it("refuses another organizer's item", async () => {
    mockPrisma.item.findUnique.mockResolvedValue(null);
    mockPrisma.item.findFirst.mockResolvedValue(null);
    const r = res(); await claimFacebookPublish(req({ browserId: 'a' }), r);
    expect(r.status).toHaveBeenCalledWith(404);
    expect(mockRedis.store.size).toBe(0);
  });
});

describe('rejection report', () => {
  it('records a live listing as removed by Facebook', async () => {
    mockPrisma.marketplaceListingJob.findFirst.mockResolvedValue({ action: 'POST', status: 'POSTED' });
    await markFacebookListingRejected(req(), res());
    expect(mockPrisma.marketplaceListingJob.create).toHaveBeenCalledWith({ data: { itemId: 'i1', action: 'REMOVE', status: 'REMOVED', platform: 'FACEBOOK', lastErrorMessage: 'rejected_by_facebook' } });
  });
  it('records a rejection seen before anything was recorded as listed', async () => {
    mockPrisma.marketplaceListingJob.findFirst.mockResolvedValue(null);
    await markFacebookListingRejected(req(), res());
    expect(mockPrisma.marketplaceListingJob.create).toHaveBeenCalled();
  });
  it.each([{ action: 'REMOVE', status: 'REMOVED' }])('writes nothing for an item already held as removed (%o)', async (latest) => {
    mockPrisma.marketplaceListingJob.findFirst.mockResolvedValue(latest);
    await markFacebookListingRejected(req(), res());
    expect(mockPrisma.marketplaceListingJob.create).not.toHaveBeenCalled();
  });
  it("refuses another organizer's item", async () => {
    mockPrisma.item.findUnique.mockResolvedValue(null);
    mockPrisma.item.findFirst.mockResolvedValue(null);
    const r = res(); await markFacebookListingRejected(req(), r);
    expect(r.status).toHaveBeenCalledWith(404);
    expect(mockPrisma.marketplaceListingJob.create).not.toHaveBeenCalled();
  });
});

describe('sold on Facebook report', () => {
  const at = (d: string) => new Date(d);
  const live = { action: 'POST', status: 'POSTED', createdAt: at('2026-12-27T16:00:00Z'), lastErrorMessage: null };
  const report = async (rows: any[]) => {
    mockPrisma.marketplaceListingJob.findFirst.mockResolvedValue(rows[0] ?? null);
    mockPrisma.marketplaceListingJob.findMany.mockResolvedValue(rows);
    (commitFacebookNativeSale as jest.Mock).mockResolvedValue({ ok: true, alreadyCommitted: false, partial: true, remainingStock: 1 });
    const r = res(); await markItemSoldOnFacebook(req({}), r); return r.json.mock.calls[0][0];
  };
  it('takes nothing for the old sold card of a relisted item', async () => {
    const sale = { action: 'REMOVE', status: 'REMOVED', createdAt: at('2026-12-26T15:49:57Z'), lastErrorMessage: 'sold_on_facebook' };
    expect(await report([live, sale])).toEqual({ ok: true, ignored: 'maybe_older_listing' });
    expect(commitFacebookNativeSale).not.toHaveBeenCalled();
  });
  it('still records a first sale', async () => {
    expect(await report([live])).toEqual({ ok: true, partial: true, remainingStock: 1 });
    expect(commitFacebookNativeSale).toHaveBeenCalledTimes(1);
  });
});
