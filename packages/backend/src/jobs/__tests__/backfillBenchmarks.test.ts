/** A weekly run adds a price range once, and a reviewed auto entry is reused. */
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
const mockItems = jest.fn();
const mockEntry = jest.fn();
const mockEntryCreate = jest.fn();
const mockBenchCreate = jest.fn();
jest.mock('../../lib/prisma', () => ({
  prisma: {
    item: { findMany: (...a: any[]) => mockItems(...a) },
    encyclopediaEntry: { findFirst: (...a: any[]) => mockEntry(...a), create: (...a: any[]) => mockEntryCreate(...a) },
    priceBenchmark: { create: (...a: any[]) => mockBenchCreate(...a) },
  },
}));

import { runBackfillBenchmarks } from '../backfillBenchmarks';

const item = { id: 'i1', category: 'Home Decor', condition: 'USED', aiSuggestedPrice: 200, sale: { zip: '49001' }, purchases: [] };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockItems.mockResolvedValue([item]);
});

it('does not add the same range again', async () => {
  mockEntry.mockResolvedValue({ id: 'e1', benchmarks: [{ condition: 'USED', priceRangeLow: 14000, priceRangeHigh: 26000 }] });
  const r = await runBackfillBenchmarks();
  expect(mockBenchCreate).not.toHaveBeenCalled();
  expect(r.totalSkipped).toBe(1);
  expect(mockEntry.mock.calls[0][0].where.OR).toContainEqual({ slug: 'home-decor-auto' });
});

it('adds a range that is clearly different', async () => {
  mockEntry.mockResolvedValue({ id: 'e1', benchmarks: [{ condition: 'USED', priceRangeLow: 7000, priceRangeHigh: 13000 }] });
  await runBackfillBenchmarks();
  expect(mockBenchCreate).toHaveBeenCalledTimes(1);
});
