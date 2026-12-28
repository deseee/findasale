/** Only capture placeholders nobody filled in are deleted; one failing delete does not stop the rest. */
const mockFindMany = jest.fn();
const mockDeleteMany = jest.fn();
const mockRecord = jest.fn();
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../../lib/prisma', () => ({
  prisma: { item: { findMany: (...a: any[]) => mockFindMany(...a), deleteMany: (...a: any[]) => mockDeleteMany(...a) } },
}));
jest.mock('../../services/itemDeletionService', () => ({
  prepareItemForDeletion: jest.fn(async (id: string) => ({ id })),
  recordItemDeletion: (...a: any[]) => mockRecord(...a),
}));

import { cleanupStaleDrafts } from '../cleanupStaleDrafts';

const draft = (id: string, over: any = {}) => ({ id, saleId: 's1', title: 'Untitled Item', organizerId: 'o1', ebayListingId: null, ebayOfferId: null, marketplaceJobs: [], ...over });

beforeEach(() => {
  jest.clearAllMocks();
  mockDeleteMany.mockResolvedValue({ count: 1 });
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

it('asks only for old, untouched placeholders', async () => {
  mockFindMany.mockResolvedValue([]);
  await cleanupStaleDrafts();
  const { where } = mockFindMany.mock.calls[0][0];
  expect(where).toMatchObject({
    draftStatus: 'DRAFT',
    title: { in: ['Untitled Item', 'Item'] },
    price: null,
    userEditedFields: { isEmpty: true },
    status: 'AVAILABLE',
    purchases: { none: {} },
  });
  expect(where.createdAt.lt).toBeInstanceOf(Date);
});

it('carries on after a delete that fails', async () => {
  mockFindMany.mockResolvedValue([draft('a'), draft('b'), draft('c', { ebayListingId: '1' })]);
  mockDeleteMany.mockRejectedValueOnce(new Error('in use'));
  await cleanupStaleDrafts();
  expect(mockDeleteMany.mock.calls.map((c: any[]) => c[0].where.id)).toEqual(['a', 'b']);
  expect(mockRecord).toHaveBeenCalledTimes(1);
});
