/**
 * Every path that publishes an existing eBay offer re-reads the item first: a sold item is never listed, a listing that
 * went up while the item was selling is taken down again, and an item in Queue Mode is only published by the queue.
 */
const jobs: Record<string, () => Promise<void>> = {};
const mockPrisma: any = {
  item: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), count: jest.fn() },
  organizer: { findMany: jest.fn() },
};
const mockFee = jest.fn();
const mockSync = jest.fn();

jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn((_expr: string, fn: any) => { jobs[fn.jobName] = fn; }) } }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (o: any, fn: any) => Object.assign(() => fn(), { jobName: o.jobName }) }));
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../controllers/ebayController', () => ({ refreshEbayAccessToken: jest.fn(async () => 'tok') }));
jest.mock('../services/ebayHttp', () => ({
  ebayProxyUrl: (p: string) => decodeURIComponent(p),
  ebayProxyHeaders: () => ({}),
  ebayUserHeaders: () => ({}),
  getEbayAccessToken: async () => 'app',
  refreshEbayAccessToken: async () => 'tok',
}));
jest.mock('../services/platformStatsService', () => ({ invalidatePlatformStatsCache: jest.fn() }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: (...a: unknown[]) => mockSync(...a) }));
jest.mock('../lib/ebayListingFeeCheck', () => ({ checkEbayListingFee: (...a: unknown[]) => mockFee(...a) }));
jest.mock('../lib/ebayInsertionsQuotaTracker', () => ({ recordFreeEbayInsertion: jest.fn(async () => undefined) }));
jest.mock('../lib/ebayRateLimiter', () => ({ isEbayRateLimited: () => false, trackEbayCall: jest.fn() }));

import { ebayPublishWithSelfHeal } from '../services/ebayPublishService';
import { startEbayListingQueueCron } from '../jobs/ebayListingQueueCron';
import { startEbayStuckOfferRetryCron } from '../jobs/ebayStuckOfferRetryCron';

const calls: string[] = [];
let answer: (path: string) => { ok: boolean; status?: number; json?: any };

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  startEbayListingQueueCron();
  startEbayStuckOfferRetryCron();
});
afterAll(() => jest.restoreAllMocks());

beforeEach(() => {
  Object.values(mockPrisma).forEach((m: any) => Object.values(m).forEach((fn: any) => fn.mockReset()));
  mockPrisma.item.update.mockResolvedValue({});
  mockPrisma.item.count.mockResolvedValue(0);
  mockFee.mockReset().mockResolvedValue({ status: 'free' });
  mockSync.mockReset().mockResolvedValue({ outcomes: [] });
  calls.length = 0;
  answer = (path) => ({ ok: true, json: path.endsWith('/publish') ? { listingId: 'L1' } : {} });
  (global as any).fetch = jest.fn(async (raw: string) => {
    const url = decodeURIComponent(raw);
    calls.push(url);
    const r = answer(url);
    return { ok: r.ok, status: r.status ?? 200, json: async () => r.json ?? {}, text: async () => '' };
  });
});

const row = (status: string) => ({ status, deletedAt: null });
const publish = () => ebayPublishWithSelfHeal({ item: { id: 'i1', title: 'Lamp', ebayOfferId: 'O1' }, accessToken: 'tok' });

describe('ebayPublishWithSelfHeal', () => {
  it('publishes an item that is for sale, on hold or invoiced', async () => {
    for (const status of ['AVAILABLE', 'RESERVED', 'INVOICE_ISSUED']) {
      mockPrisma.item.findUnique.mockResolvedValue(row(status));
      expect(await publish()).toMatchObject({ published: true, listingId: 'L1' });
    }
  });

  it('makes no eBay call for an item that has sold or was deleted', async () => {
    for (const gone of [row('SOLD'), row('DONATED'), { status: 'AVAILABLE', deletedAt: new Date() }, null]) {
      mockPrisma.item.findUnique.mockResolvedValue(gone);
      expect((await publish()).published).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it('takes the listing down again when the item sold while it was being published', async () => {
    mockPrisma.item.findUnique.mockResolvedValueOnce(row('AVAILABLE')).mockResolvedValue(row('SOLD'));
    expect(await publish()).toMatchObject({ published: false, listingId: null });
    expect(calls.map((c) => c.split('/').pop())).toEqual(['publish', 'withdraw']);
  });

  it('keeps the listing id when eBay refuses to take it down', async () => {
    mockPrisma.item.findUnique.mockResolvedValueOnce(row('AVAILABLE')).mockResolvedValue(row('SOLD'));
    answer = (path) => (path.endsWith('/withdraw') ? { ok: false, status: 500 } : { ok: true, json: { listingId: 'L1' } });
    expect(await publish()).toMatchObject({ published: true, listingId: 'L1' });
  });

  it('a failed re-read does not block a publish', async () => {
    mockPrisma.item.findUnique.mockRejectedValue(new Error('db'));
    expect((await publish()).published).toBe(true);
  });

  it('reads the listing id from the offer when the publish answer has none', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(row('AVAILABLE'));
    answer = (path) => ({ ok: true, json: path.endsWith('/publish') ? {} : { listing: { listingId: 'L5' } } });
    expect(await publish()).toMatchObject({ published: true, listingId: 'L5' });
  });
});

describe('ebayStuckOfferRetryCron', () => {
  it('leaves items that wait in Queue Mode to the queue', async () => {
    mockPrisma.item.findMany.mockResolvedValue([]);
    await jobs.ebayStuckOfferRetryCron();
    expect(mockPrisma.item.findMany.mock.calls[0][0].where).toMatchObject({ ebayQueuedAt: null, ebayListingId: null });
  });
});

describe('ebayListingQueueCron', () => {
  const queued = (over: Record<string, unknown> = {}) => ({
    id: 'q1', status: 'AVAILABLE', draftStatus: 'PUBLISHED', ebayQueuedAt: new Date(), deletedAt: null,
    ebayOfferId: 'O1', ebayListingId: null, ebayListedAt: null, ebayShippingOverride: 'LOCAL_PICKUP_ONLY', ...over,
  });
  const run = async (item: any) => {
    mockPrisma.organizer.findMany.mockResolvedValue([{ id: 'org1', ebayStoreUrl: null, ebayQueueRotation: false }]);
    mockPrisma.item.findMany.mockResolvedValue([{ id: 'q1' }]);
    mockPrisma.item.findUnique.mockResolvedValue(item);
    await jobs.ebayListingQueueCron();
  };

  it('publishes a waiting item, then checks its quantity', async () => {
    await run(queued());
    expect(mockPrisma.item.update.mock.calls[0][0].data.ebayListingId).toBe('L1');
    expect(mockSync).toHaveBeenCalledWith('q1', 'ebay queue published');
  });

  it('skips one that sold, was unpublished or left the queue after the run started', async () => {
    for (const over of [{ status: 'SOLD' }, { draftStatus: 'DRAFT' }, { ebayQueuedAt: null }]) await run(queued(over));
    expect(calls).toEqual([]);
    expect(mockFee).not.toHaveBeenCalled();
  });
});
