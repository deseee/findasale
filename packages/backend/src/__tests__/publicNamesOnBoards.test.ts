/**
 * Public boards and feeds: a member is "Jane D." only after opting in, everyone else gets the neutral label, and no
 * answer carries a real account id. The signed-in viewer's own row is marked by the server instead.
 */
const JANE = { id: 'user-jane', name: 'Jane Doe', notificationPrefs: { showNameInGoingList: true } };
const SAM = { id: 'user-sam', name: 'Sam Smith', notificationPrefs: null };
const mockPrisma: any = {
  user: { findMany: jest.fn(), findUnique: jest.fn() },
  userStreak: { findFirst: jest.fn() },
  shopperOrganizerIntroduction: { groupBy: jest.fn(), count: jest.fn() },
  challengeProgress: { groupBy: jest.fn() },
  appraisalRequest: { findMany: jest.fn(), count: jest.fn() },
  buyingPool: { findMany: jest.fn() },
  uGCPhoto: { findMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../index', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/crewService', () => ({ handOffCrewsBeforeUserDeletion: jest.fn() }));
jest.mock('../utils/posAuth', () => ({ resolveOrganizerOrTeamMember: jest.fn() }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn() } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn() } }));

import { getLeaderboard as getUsersLeaderboard, getPublicShopperProfile } from '../controllers/userController';
import { getScoutLeaderboard, getShopperLeaderboard } from '../controllers/leaderboardController';
import { getPoolsForItem } from '../controllers/buyingPoolController';
import { listHaulPosts, getSaleHaulPosts } from '../controllers/haulPostController';
import { getApprovedPhotosForSale } from '../controllers/ugcPhotoController';
import { getLeaderboard as getXpLeaderboard } from '../services/xpService';
import { CHALLENGE_CONFIG, getLeaderboard as getChallengeLeaderboard } from '../services/challengeService';
import { getOpenRequests, getRequestsBySubmitter } from '../services/appraisalService';

const answer = async (handler: (req: any, res: any) => unknown, req: Record<string, unknown> = {}) => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  await handler({ params: {}, query: {}, headers: {}, ...req }, res);
  return res.json.mock.calls[0][0];
};
const expectNoPersonalData = (body: unknown) => {
  const text = JSON.stringify(body);
  for (const secret of ['user-jane', 'user-sam', 'Doe', 'Smith', 'notificationPrefs']) expect(text).not.toContain(secret);
};

beforeEach(() => jest.clearAllMocks());

it('GET /users/leaderboard', async () => {
  mockPrisma.user.findMany.mockResolvedValue([JANE, SAM].map(({ id: _id, ...u }) => ({ ...u, streakPoints: 3, userBadges: [] })));
  const body = await answer(getUsersLeaderboard);
  expect(body.map((u: any) => u.name)).toEqual(['Jane D.', 'Explorer']);
  expect(mockPrisma.user.findMany.mock.calls[0][0].select).not.toHaveProperty('id');
  expectNoPersonalData(body);
});

it('GET /users/:id/public', async () => {
  mockPrisma.userStreak.findFirst.mockResolvedValue(null);
  const profile = { createdAt: new Date(), purchasesVisible: false, userBadges: [], _count: { purchases: 0, favorites: 0, wishlists: 0, reviews: 0 } };
  mockPrisma.user.findUnique.mockResolvedValue({ ...JANE, ...profile });
  expect((await answer(getPublicShopperProfile, { params: { id: JANE.id } })).name).toBe('Jane D.');
  mockPrisma.user.findUnique.mockResolvedValue({ ...SAM, ...profile });
  const body = await answer(getPublicShopperProfile, { params: { id: SAM.id } });
  expect(body.name).toBe('FindA.Sale shopper');
  expect(body).not.toHaveProperty('notificationPrefs');
});

it('GET /leaderboard/shoppers', async () => {
  mockPrisma.user.findMany.mockResolvedValue([JANE, SAM].map((u) => ({ ...u, guildXp: 10, explorerRank: 'SCOUT', huntPassActive: false, userBadges: [] })));
  const body = await answer(getShopperLeaderboard);
  expect(body.map((u: any) => u.name)).toEqual(['Jane D.', 'Shopper']);
  expectNoPersonalData(body);
});

describe('GET /leaderboard/scouts', () => {
  beforeEach(() => {
    mockPrisma.shopperOrganizerIntroduction.groupBy.mockResolvedValue([
      { shopperId: JANE.id, _count: { organizerId: 3 } },
      { shopperId: SAM.id, _count: { organizerId: 2 } },
    ]);
    mockPrisma.shopperOrganizerIntroduction.count.mockResolvedValue(2);
    mockPrisma.user.findMany.mockResolvedValue([JANE, SAM]);
  });

  it('labels members and marks nobody for a signed-out visitor', async () => {
    const body = await answer(getScoutLeaderboard, { headers: { authorization: 'Bearer not.verified.here' } });
    expect(body.entries.map((e: any) => e.displayName)).toEqual(['Jane D.', 'Scout']);
    expect(body.entries.some((e: any) => e.isCurrentUser)).toBe(false);
    expectNoPersonalData(body);
  });

  it('marks the signed-in viewer own row', async () => {
    const body = await answer(getScoutLeaderboard, { user: { id: SAM.id } });
    expect(body.entries.map((e: any) => e.isCurrentUser)).toEqual([false, true]);
    expectNoPersonalData(body);
  });
});

it('XP leaderboard', async () => {
  mockPrisma.user.findMany.mockResolvedValue([JANE, SAM].map(({ id: _id, ...u }) => ({ ...u, guildXp: 10, explorerRank: 'SCOUT' })));
  const body = await getXpLeaderboard(10);
  expect(body.entries.map((e) => e.userName)).toEqual(['Jane D.', 'Explorer']);
  expectNoPersonalData(body);
});

it('challenge leaderboard', async () => {
  mockPrisma.challengeProgress.groupBy.mockResolvedValue([JANE, SAM].map((u) => ({ userId: u.id, _count: { id: 2 } })));
  mockPrisma.user.findMany.mockResolvedValue([JANE, SAM]);
  const body = await getChallengeLeaderboard(CHALLENGE_CONFIG[0].id);
  expect(body.map((e) => e.name)).toEqual(['Jane D.', 'Explorer']);
  expect(new Set(body.map((e) => e.userId)).size).toBe(2);
  expectNoPersonalData(body);
});

it('open appraisal requests', async () => {
  mockPrisma.appraisalRequest.findMany.mockResolvedValue([JANE, SAM].map((u) => ({
    id: 'r-' + u.name[0], submittedByUserId: u.id, submittedBy: u, photos: [{ cloudinaryUrl: 'https://x/a.jpg' }], communityResponses: [{ id: 'a' }, { id: 'b' }],
  })));
  mockPrisma.appraisalRequest.count.mockResolvedValue(2);
  const { requests, total } = await getOpenRequests();
  expect(total).toBe(2);
  expect(requests.map((r) => r.submittedBy)).toEqual([{ name: 'Jane D.' }, { name: 'Someone' }]);
  expect(requests[0]).toMatchObject({ responseCount: 2, photoUrls: ['https://x/a.jpg'] }); // what the pages read
  expectNoPersonalData(requests);
});

it('my own appraisal requests say how many estimates there are, and the agreed range', async () => {
  const row = { id: 'r1', photos: [], communityResponses: [{ id: 'a' }], consensus: null };
  const agreed = { ...row, id: 'r2', consensus: { finalLow: 1000, finalHigh: 2500, confidenceScore: 40 } };
  mockPrisma.appraisalRequest.findMany.mockResolvedValue([row, agreed]);
  mockPrisma.appraisalRequest.count.mockResolvedValue(2);
  const { requests } = await getRequestsBySubmitter(JANE.id);
  expect(requests[0]).toMatchObject({ responseCount: 1, consensus: null });
  expect(requests[1].consensus).toEqual({ finalLow: 1000, finalHigh: 2500, estimatedLow: 1000, estimatedHigh: 2500, confidenceScore: 40 });
});

it('buying pools: totals, and whether the viewer is in the pool', async () => {
  mockPrisma.buyingPool.findMany.mockResolvedValue([
    { id: 'pool1', targetAmount: 100, creatorId: JANE.id, creator: JANE, participants: [{ userId: JANE.id, pledgeAmount: 20 }, { userId: SAM.id, pledgeAmount: 30 }] },
  ]);
  const signedOut = await answer(getPoolsForItem, { params: { itemId: 'i1' } });
  expect(signedOut.pools[0]).toMatchObject({
    creator: { name: 'Jane D.' }, totalPledged: 50, percentageToTarget: 50, participantCount: 2, viewerHasJoined: false, viewerIsCreator: false,
  });
  expect(signedOut.pools[0]).not.toHaveProperty('participants');
  expectNoPersonalData(signedOut);
  const sam = await answer(getPoolsForItem, { params: { itemId: 'i1' }, user: { id: SAM.id } });
  expect(sam.pools[0]).toMatchObject({ viewerHasJoined: true, viewerIsCreator: false });
});

it.each([
  ['haul feed', listHaulPosts],
  ['haul posts of a sale', getSaleHaulPosts],
  ['shopper photos of a sale', getApprovedPhotosForSale],
])('%s', async (_name, handler) => {
  mockPrisma.uGCPhoto.findMany.mockResolvedValue([JANE, SAM].map((u, i) => ({
    id: i, photoUrl: 'https://img.example.com/a.jpg', userId: u.id, reviewedBy: SAM.id, scoutReveals: [SAM.id], user: u,
  })));
  const body = await answer(handler, { params: { saleId: 's1' }, user: { id: SAM.id } });
  expect(body.map((p: any) => p.user)).toEqual([{ name: 'Jane D.' }, { name: 'Explorer' }]);
  expect(body.map((p: any) => p.isMine)).toEqual([false, true]);
  expectNoPersonalData(body);
});
