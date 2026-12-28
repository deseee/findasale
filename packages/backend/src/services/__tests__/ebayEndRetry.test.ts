/** Second tries at ending the eBay listing of an item that sold here. */
let items: Record<string, any> = {};
const mockNotify = jest.fn();
const mockFindMany = jest.fn();
let mockLimited = false;
jest.mock('../../lib/notificationService', () => ({ createNotification: (...a: any[]) => mockNotify(...a) }));
jest.mock('../../lib/ebayRateLimiter', () => ({ isEbayRateLimited: () => mockLimited }));
jest.mock('../../lib/prisma', () => ({
  prisma: {
    item: {
      findUnique: async ({ where }: any) => (items[where.id] ? { ...items[where.id] } : null),
      findMany: (...a: any[]) => mockFindMany(...a),
      updateMany: async ({ where, data }: any) => {
        const it = items[where.id];
        const reason = it.ebaySyncFailureReason;
        if (typeof where.ebaySyncFailureReason === 'string' && reason !== where.ebaySyncFailureReason) return { count: 0 };
        if (where.OR && reason === where.OR[1].ebaySyncFailureReason.not) return { count: 0 };
        Object.assign(it, data);
        return { count: 1 };
      },
    },
    organizer: { findUnique: async () => ({ userId: 'u1' }) },
  },
}));

import { noteFailedListingEnd, retryFailedListingEnds } from '../ebayEndRetry';

const sold = (over: any = {}) => ({ title: 'Lamp', saleId: 's1', status: 'SOLD', stockTotal: null, stockSold: 0, ebayListingId: '110', ebaySyncFailureReason: null, ebaySyncAttempts: 3, ...over });

beforeEach(() => {
  jest.clearAllMocks();
  mockLimited = false;
  items = { i1: sold() };
  mockFindMany.mockImplementation(async () => Object.keys(items).map((id) => ({ id })));
  mockNotify.mockResolvedValue(undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

it('tries again, tells the seller once, and stops once eBay ends the listing', async () => {
  await noteFailedListingEnd('i1');
  expect(items.i1.ebaySyncAttempts).toBe(0);
  const end = jest.fn(async (id: string) => { await noteFailedListingEnd(id); return false as boolean | null; });
  await retryFailedListingEnds('org1', end);
  await retryFailedListingEnds('org1', end);
  expect(items.i1.ebaySyncAttempts).toBe(2); // the same refusal noted again keeps the count
  expect(mockNotify).toHaveBeenCalledTimes(1);
  expect(mockNotify.mock.calls[0][0].userId).toBe('u1');

  end.mockResolvedValueOnce(true);
  expect((await retryFailedListingEnds('org1', end)).ended).toEqual(['i1']);
  expect(items.i1).toMatchObject({ ebaySyncFailureReason: null, ebaySyncAttempts: 0 });
});

it('asks only for this seller\'s sold items, a few at a time, without bulk lots', async () => {
  await retryFailedListingEnds('org1', jest.fn());
  const q = mockFindMany.mock.calls[0][0];
  expect(q.where).toMatchObject({ status: 'SOLD', bulkLot: { is: null }, OR: [{ sale: { organizerId: 'org1' } }, { organizerId: 'org1', saleId: null }] });
  expect(q.where.ebaySyncAttempts.lt).toBeLessThanOrEqual(12);
  expect(q.take).toBeLessThanOrEqual(10);
});

it('leaves alone an item back on sale, relisted, or with units left, and waits while eBay is over its limit', async () => {
  const end = jest.fn(async () => true as boolean | null);
  await noteFailedListingEnd('i1');
  for (const change of [{ status: 'AVAILABLE' }, { ebayListingId: '220' }, { stockTotal: 3, stockSold: 1 }]) {
    const before = { ...items.i1 };
    Object.assign(items.i1, change);
    await retryFailedListingEnds('org1', end);
    items.i1 = before;
  }
  mockLimited = true;
  await retryFailedListingEnds('org1', end);
  expect(end).not.toHaveBeenCalled();
});
