/** Reverse auctions take off one daily drop per day, never raise a price, and leave a changed or sold item alone. */
const mockJobs: Array<() => Promise<void>> = [];
jest.mock('node-cron', () => {
  const schedule = (_expr: string, fn: () => Promise<void>) => { mockJobs.push(fn); return {}; };
  return { __esModule: true, default: { schedule }, schedule };
});
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
const mockItemFindMany = jest.fn();
const mockUpdateMany = jest.fn();
const mockHistoryFindFirst = jest.fn();
const mockRecord = jest.fn();
const mockHoldDrafts = jest.fn();
const mockItemUpdate = jest.fn();
const mockPropagate = jest.fn();
jest.mock('../../lib/prisma', () => ({
  prisma: {
    item: {
      findMany: (...a: any[]) => mockItemFindMany(...a),
      updateMany: (...a: any[]) => mockHoldDrafts(...a),
      update: (...a: any[]) => mockItemUpdate(...a),
    },
    itemPriceHistory: { findFirst: (...a: any[]) => mockHistoryFindFirst(...a) },
    // The price write and its history row run in one transaction.
    $transaction: (fn: any) => fn({
      item: { updateMany: (...a: any[]) => mockUpdateMany(...a) },
      itemPriceHistory: { create: (...a: any[]) => mockRecord(...a) },
    }),
  },
}));
jest.mock('../../services/markdownPricePropagationService', () => ({
  propagateMarkdownPriceToMarketplaces: (...a: any[]) => mockPropagate(...a),
  classifyPropagationFailure: () => 'retryable',
  resolveSyncStateAfterFailure: () => 'FAILED_RETRYABLE',
  formatPropagationFailureReason: (r: string) => r,
}));

import '../reverseAuctionJob';

const DAY = 24 * 60 * 60 * 1000;
const item = (over: any = {}) => ({
  id: 'i1', title: 'Lamp', price: 100, reverseAuction: true, reverseDailyDrop: 500, reverseFloorPrice: 2000,
  reverseStartDate: new Date(Date.now() - 3 * DAY - 60000), organizerId: 'o1', ebayOfferId: null, ebayListingId: null, discogsListingId: null, reverbListingId: null, sale: { organizerId: 'o1', status: 'PUBLISHED' }, ...over,
});
const run = () => mockJobs[0]();

beforeEach(() => {
  jest.clearAllMocks();
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockHistoryFindFirst.mockResolvedValue(null);
  mockHoldDrafts.mockResolvedValue({ count: 0 });
  mockRecord.mockResolvedValue({});
  mockPropagate.mockResolvedValue([]);
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

describe('reverseAuctionJob', () => {
  it('takes every elapsed day off on the first run', async () => {
    mockItemFindMany.mockResolvedValue([item()]);
    await run();
    expect(mockUpdateMany.mock.calls[0][0]).toEqual({ where: { id: 'i1', status: 'AVAILABLE', reverseAuction: true, price: 100 }, data: { price: 85, priceUpdatedAt: expect.any(Date) } });
  });

  it('takes only the days since the last recorded drop off afterwards', async () => {
    mockItemFindMany.mockResolvedValue([item({ price: 90 })]);
    mockHistoryFindFirst.mockResolvedValue({ note: 'Reverse auction daily drop (day 2)' });
    await run();
    expect(mockUpdateMany.mock.calls[0][0].data.price).toBe(85);
    expect(mockRecord.mock.calls[0][0].data.note).toBe('Reverse auction daily drop (day 3)');
  });

  it('does nothing when that day was already taken off', async () => {
    mockItemFindMany.mockResolvedValue([item({ price: 85 })]);
    mockHistoryFindFirst.mockResolvedValue({ note: 'Reverse auction daily drop (day 3)' });
    await run();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('stops at the floor and never raises a lower price to it', async () => {
    mockItemFindMany.mockResolvedValue([item({ price: 21 }), item({ id: 'i2', price: 15 })]);
    await run();
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany.mock.calls[0][0].data.price).toBe(20);
  });

  it('no days pile up at the lowest price: the count starts again there, and only there', async () => {
    mockItemFindMany.mockResolvedValue([item({ price: 20 }), item({ id: 'i2' })]);
    await run();
    // The first call moves drafts along.
    expect(mockHoldDrafts.mock.calls.slice(1).map((c) => c[0])).toEqual([
      { where: { id: 'i1', status: 'AVAILABLE', reverseAuction: true, price: 20 }, data: { reverseStartDate: expect.any(Date) } },
    ]);
    // Raised since: one drop on the next day, not all the days spent at the lowest price.
    mockUpdateMany.mockClear();
    mockItemFindMany.mockResolvedValue([item({ reverseStartDate: new Date(Date.now() - DAY - 60000) })]);
    await run();
    expect(mockUpdateMany.mock.calls[0][0].data.price).toBe(95);
  });

  it('one failing item does not stop the next, and a lost race records nothing', async () => {
    mockItemFindMany.mockResolvedValue([item(), item({ id: 'i2' })]);
    mockUpdateMany.mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce({ count: 0 });
    await run();
    expect(mockUpdateMany).toHaveBeenCalledTimes(2);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('only reads live items whose reverse auction flag is on', async () => {
    mockItemFindMany.mockResolvedValue([]);
    await run();
    expect(mockItemFindMany.mock.calls[0][0].where).toEqual({
      reverseAuction: true, status: 'AVAILABLE', deletedAt: null, draftStatus: 'PUBLISHED', reverseStartDate: { lte: expect.any(Date) },
    });
  });

  it('moves the start date of a draft along and leaves an item in a draft sale at full price', async () => {
    mockItemFindMany.mockResolvedValue([item({ sale: { organizerId: 'o1', status: 'DRAFT' } })]);
    await run();
    expect(mockHoldDrafts.mock.calls[0][0]).toEqual({
      where: {
        reverseAuction: true, status: 'AVAILABLE', reverseStartDate: { lte: expect.any(Date) },
        OR: [{ draftStatus: { not: 'PUBLISHED' } }, { sale: { status: 'DRAFT' } }],
      },
      data: { reverseStartDate: expect.any(Date) },
    });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('sends the new price to the marketplaces and records what eBay answered', async () => {
    mockItemFindMany.mockResolvedValue([item({ ebayOfferId: 'of1' }), item({ id: 'i2', ebayListingId: 'l2' })]);
    mockPropagate
      .mockResolvedValueOnce([{ platform: 'EBAY', ok: true }])
      .mockResolvedValueOnce([{ platform: 'EBAY', ok: false, reason: 'rate-limited' }]);
    await run();
    expect(mockUpdateMany.mock.calls[0][0].data).toMatchObject({ price: 85, ebaySyncState: 'PENDING', ebaySyncAttempts: 0 });
    expect(mockPropagate.mock.calls[0][0]).toMatchObject({ id: 'i1', organizerId: 'o1', price: 85, ebayOfferId: 'of1' });
    expect(mockItemUpdate.mock.calls[0][0].data).toMatchObject({ ebaySyncState: 'SYNCED', ebayLivePrice: 85 });
    expect(mockItemUpdate.mock.calls[1][0].data).toMatchObject({ ebaySyncState: 'FAILED_RETRYABLE', ebaySyncFailureReason: 'rate-limited' });
  });

  it('sends nothing when the price was not written, and a marketplace error does not stop the next item', async () => {
    mockItemFindMany.mockResolvedValue([item(), item({ id: 'i2' }), item({ id: 'i3' })]);
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockPropagate.mockRejectedValueOnce(new Error('down'));
    await run();
    expect(mockPropagate.mock.calls.map((c) => c[0].id)).toEqual(['i2', 'i3']);
  });
});
