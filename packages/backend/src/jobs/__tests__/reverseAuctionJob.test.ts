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
jest.mock('../../lib/prisma', () => ({
  prisma: {
    item: { findMany: (...a: any[]) => mockItemFindMany(...a), updateMany: (...a: any[]) => mockUpdateMany(...a) },
    itemPriceHistory: { findFirst: (...a: any[]) => mockHistoryFindFirst(...a) },
  },
}));
jest.mock('../../utils/itemPriceHistory', () => ({ recordItemPriceHistory: (...a: any[]) => mockRecord(...a) }));

import '../reverseAuctionJob';

const DAY = 24 * 60 * 60 * 1000;
const item = (over: any = {}) => ({
  id: 'i1', title: 'Lamp', price: 100, reverseAuction: true, reverseDailyDrop: 500, reverseFloorPrice: 2000,
  reverseStartDate: new Date(Date.now() - 3 * DAY - 60000), favorites: [], ...over,
});
const run = () => mockJobs[0]();

beforeEach(() => {
  jest.clearAllMocks();
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockHistoryFindFirst.mockResolvedValue(null);
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

describe('reverseAuctionJob', () => {
  it('takes every elapsed day off on the first run', async () => {
    mockItemFindMany.mockResolvedValue([item()]);
    await run();
    expect(mockUpdateMany.mock.calls[0][0]).toEqual({ where: { id: 'i1', status: 'AVAILABLE', price: 100 }, data: { price: 85 } });
  });

  it('takes only the days since the last recorded drop off afterwards', async () => {
    mockItemFindMany.mockResolvedValue([item({ price: 90 })]);
    mockHistoryFindFirst.mockResolvedValue({ note: 'Reverse auction daily drop (day 2)' });
    await run();
    expect(mockUpdateMany.mock.calls[0][0].data.price).toBe(85);
    expect(mockRecord.mock.calls[0][1].note).toBe('Reverse auction daily drop (day 3)');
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

  it('one failing item does not stop the next, and a lost race records nothing', async () => {
    mockItemFindMany.mockResolvedValue([item(), item({ id: 'i2' })]);
    mockUpdateMany.mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce({ count: 0 });
    await run();
    expect(mockUpdateMany).toHaveBeenCalledTimes(2);
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
