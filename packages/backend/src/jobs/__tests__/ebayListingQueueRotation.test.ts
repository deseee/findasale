/** Rotation counts and picks live listings only: a withdrawn item waiting in the queue keeps its offer. */
const mockCount = jest.fn();
const mockFindMany = jest.fn();
const mockUpdate = jest.fn();
let run: () => Promise<void> = async () => undefined;
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: (_e: string, fn: any) => { run = fn; } } }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../../lib/prisma', () => ({
  prisma: {
    organizer: { findMany: async () => [{ id: 'org1', ebayStoreUrl: null, ebayQueueRotation: true }] },
    item: { count: (...a: any[]) => mockCount(...a), findMany: (...a: any[]) => mockFindMany(...a), update: (...a: any[]) => mockUpdate(...a), findUnique: async () => null },
  },
}));
jest.mock('../../controllers/ebayController', () => ({ refreshEbayAccessToken: async () => 'tok' }));
jest.mock('../../services/platformStatsService', () => ({ invalidatePlatformStatsCache: jest.fn() }));
jest.mock('../../lib/ebayListingFeeCheck', () => ({ checkEbayListingFee: async () => ({ status: 'free' }) }));
jest.mock('../../lib/ebayInsertionsQuotaTracker', () => ({ recordFreeEbayInsertion: jest.fn() }));
jest.mock('../../services/ebayPublishService', () => ({ isItemStillForSale: jest.fn(), withdrawEbayOffer: jest.fn() }));

import { startEbayListingQueueCron } from '../ebayListingQueueCron';

it('ignores offers without a live listing', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const savedFetch = global.fetch;
  global.fetch = jest.fn(async () => ({ ok: true, status: 204 })) as any;
  const live = { ebayOfferId: { not: null }, ebayListingId: { not: null } };
  mockCount.mockImplementation(async ({ where }: any) => (where.ebayQueuedAt ? 1 : 250));
  mockFindMany.mockImplementation(async ({ where }: any) => (where.ebayQueuedAt ? [{ id: 'waiting', ebayOfferId: 'o1' }] : [{ id: 'live', ebayOfferId: 'o2' }]));
  try {
    startEbayListingQueueCron();
    await run();
  } finally {
    global.fetch = savedFetch;
  }
  expect(mockCount.mock.calls[0][0].where).toMatchObject(live);
  expect(mockFindMany.mock.calls.find(([q]: any[]) => !q.where.ebayQueuedAt)![0].where).toMatchObject(live);
  expect(mockUpdate.mock.calls[0][0].where).toEqual({ id: 'live' });
});
