/**
 * GET /api/collector-passport/users/:userId is public: it shows a member's rank, and their XP balance to nobody but the
 * member. The match list on their own passport holds only items that are for sale. Prisma is a jest stand-in.
 */
const mockPrisma: any = {
  collectorPassport: { findUnique: jest.fn() },
  item: { findMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../utils/webpush', () => ({ sendPushNotification: jest.fn() }));
jest.mock('../lib/subscriberEmailService', () => ({ subscriberEmailService: { emails: { send: jest.fn() } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn() } }));
jest.mock('../middleware/auth', () => ({}));

import { getPublicPassportEndpoint } from '../controllers/collectorPassportController';
import { getMatchingItems } from '../services/collectorPassportService';

const profileFor = async (viewer?: { id: string }, isPublic = true) => {
  mockPrisma.collectorPassport.findUnique.mockResolvedValue({
    id: 'p1', bio: null, specialties: [], categories: [], totalFinds: 2, isPublic, createdAt: new Date('2026-01-01'),
    user: { id: 'm1', name: 'Ann', explorerRank: 'INITIATE', guildXp: 2300 },
  });
  const res: any = { statusCode: 200 };
  res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
  res.json = jest.fn((body: unknown) => { res.body = body; return res; });
  await getPublicPassportEndpoint({ params: { userId: 'm1' }, user: viewer } as any, res);
  return res;
};

it('shows the rank to everyone and the XP balance to the member only', async () => {
  for (const viewer of [undefined, { id: 'someone' }]) {
    const { body } = await profileFor(viewer);
    expect(body.user).toEqual({ id: 'm1', name: 'Ann', explorerRank: 'RANGER' });
    expect(JSON.stringify(body)).not.toContain('2300');
  }
  expect((await profileFor({ id: 'm1' })).body.user).toEqual({ id: 'm1', name: 'Ann', explorerRank: 'RANGER', guildXp: 2300 });
});

it('a private profile stays a 404', async () => {
  expect((await profileFor(undefined, false)).statusCode).toBe(404);
});

it('matches never hold an item kept in the inventory, a deleted one or one of a deleted sale', async () => {
  mockPrisma.collectorPassport.findUnique.mockResolvedValue({ id: 'p1', specialties: [], categories: [], keywords: ['lamp'] });
  mockPrisma.item.findMany.mockResolvedValue([]);
  await getMatchingItems('p1');
  expect(mockPrisma.item.findMany.mock.calls[0][0].where).toMatchObject({ inInventory: false, deletedAt: null, sale: { status: 'PUBLISHED', deletedAt: null } });
});
