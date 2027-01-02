/**
 * Grandmaster rank includes the Hunt Pass at no cost. Entitlement is derived at read time (lib/huntPass):
 * paid-or-trial OR explorerRank GRANDMASTER. Rank never writes huntPass* columns and never changes a charge.
 * Renewal charging for a Grandmaster who still pays is covered in jobs/__tests__/squareBillingChargeJob.huntPass.test.ts.
 * Prisma, Square, notifications and itemController's other imports are mocked: no DB, network or charge is possible.
 */
const mockPrisma: any = {
  user: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  pointsTransaction: { create: jest.fn(), aggregate: jest.fn() },
  item: { findMany: jest.fn(), count: jest.fn() },
  notification: { create: jest.fn() },
  userStreak: { findMany: jest.fn() },
  organizerBillingCharge: { findMany: jest.fn() },
};
const mockNotify = jest.fn();
const mockCard = jest.fn();
const mockCharge = jest.fn();
const mockIssueCoupon = jest.fn();

jest.mock('../index', () => ({ prisma: mockPrisma }));
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../services/notificationService', () => ({ createNotification: (...a: any[]) => mockNotify(...a) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue({}) }));
jest.mock('../middleware/auth', () => ({ authenticate: (_q: any, _s: any, n: any) => n() }));
jest.mock('../middleware/rateLimiter', () => ({ paymentLimiter: (_q: any, _s: any, n: any) => n() }));
jest.mock('../services/streakService', () => ({ recordVisit: jest.fn(), getStreak: jest.fn().mockResolvedValue({ currentStreak: 0 }) }));
jest.mock('../services/squareBillingService', () => ({
  HUNT_PASS_PRICE_CENTS: 499,
  BILLING_INTERVAL_DAYS: 30,
  createPlatformBillingCard: (...a: any[]) => mockCard(...a),
  chargeStoredCard: (...a: any[]) => mockCharge(...a),
  unconfirmedBillingMessage: (s: string) => s,
}));
jest.mock('../services/xpCouponService', () => ({
  issueShopperXpCoupon: (...a: any[]) => mockIssueCoupon(...a),
  issueOrganizerXpCoupon: jest.fn(),
  XpCouponError: class extends Error {},
  ORGANIZER_COUPON_MONTHLY_LIMIT: 5,
}));
jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('../services/cloudAIService', () => ({ analyzeItemImage: jest.fn(), isCloudAIAvailable: () => false }));
jest.mock('../lib/aiTagsQuotaTracker', () => ({ checkAiTagQuota: jest.fn(), incrementAiTagCount: jest.fn() }));
jest.mock('../services/ebayRateEstimateService', () => ({ classifyPackageSurchargeTrigger: () => 'SAFE' }));
jest.mock('../utils/ebayShippingClassifier', () => ({ classifyEbayShipping: () => null }));
jest.mock('../services/achievementService', () => ({ checkAndAward: () => Promise.resolve() }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: () => Promise.resolve() }));
jest.mock('../services/priceDropService', () => ({ notifyPriceDropAlerts: jest.fn() }));
jest.mock('../services/itemSaleGuard', () => ({ commitItemSale: jest.fn(), ItemAlreadyCommittedError: class extends Error {} }));
jest.mock('../lib/tierEnforcement', () => ({ checkItemOverPhotoLimit: jest.fn() }));
jest.mock('../services/descriptionMerger', () => ({ composeDescription: jest.fn(), stripShippingPhrases: (t: string) => t }));
jest.mock('../services/webhookService', () => ({ fireWebhooks: jest.fn() }));
jest.mock('../services/marketplace/autoFanoutDispatcher', () => ({ dispatchApiTierAutoFanout: jest.fn() }));
jest.mock('../jobs/fetchEbayComps', () => ({ enqueueFetchEbayComps: jest.fn() }));
jest.mock('../services/marketplace/marketplacePosterService', () => ({ enqueueMarketplacePostJob: jest.fn() }));
jest.mock('../controllers/uploadController', () => ({ resetRapidDraftDebounce: jest.fn(), rapidfireAIDebounce: new Map(), heldAnalysisItems: new Set() }));
jest.mock('../controllers/ebayController', () => ({ refreshEbayAccessToken: jest.fn(), endEbayListingIfExists: jest.fn(), fetchEbayPriceComps: jest.fn() }));
jest.mock('../services/checkoutGuard', () => ({ CheckoutGuardError: class extends Error {}, assertCheckoutAllowed: jest.fn() }));
jest.mock('qrcode', () => ({ toBuffer: jest.fn() }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn() }));
jest.mock('../services/facebookNudgeService', () => ({ notifyFacebookExportedItemSold: jest.fn() }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn() }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn() }));
[
  'csv-parse', '../utils/markdownSticker', 'cloudinary', 'form-data', '../lib/socket', '../services/liveFeedService',
  '../helpers/itemQueries', '../utils/listingHealthScore', '../utils/getClientIp', '../services/auctionService',
  '../lib/placesService', '../utils/highValueFlagging', '../services/saleAlertEmailService', '../services/ebayPublishService',
  '../services/marketplace/etsyConnector', '../services/nativeShippingSuggestionService', '../services/shippingLabelService',
  '../services/itemChannelStatusService', '../utils/actingOrganizer', '../services/itemCsvImport',
  '../services/itemDeletionService', '../services/ebaySaleReopenService',
].forEach((p) => jest.mock(p, () => ({})));

import { hasHuntPass, hasPaidHuntPass, hasRankHuntPass, huntPassSource, huntPassHolderWhere, huntPassFields } from '../lib/huntPass';
import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';
import { matchesWhere } from './helpers/prismaWhereMatcher';
import { awardXp, spendXp, applyHuntPassMultiplier, getUserXpProfile } from '../services/xpService';

const streaks = require('../routes/streaks').default;
const { activateHuntPassTrial } = require('../controllers/userController');
const { generateShopperCoupon } = require('../controllers/couponController');
const { getRareFindsItems } = require('../controllers/itemController');
const { getCollectorLeague } = require('../controllers/loyaltyController');

const DAY = 86400000;
const soon = () => new Date(Date.now() + 10 * DAY);
const past = () => new Date(Date.now() - DAY);
const GM = { id: 'u1', explorerRank: 'GRANDMASTER', huntPassActive: false, huntPassExpiry: null, guildXp: 100 };

const route = (path: string) => (streaks as any).stack.find((l: any) => l.route?.path === path).route.stack.slice(-1)[0].handle;
const makeRes = () => {
  const res: any = { code: 200, status(c: number) { this.code = c; return this; }, json(b: any) { this.body = b; return this; } };
  return res;
};
const call = async (handler: any, user: any = { id: 'u1' }, body: any = {}) => {
  const res = makeRes();
  await handler({ user, body, query: {} }, res);
  return res;
};
const noWrites = () => {
  expect(mockCard).not.toHaveBeenCalled();
  expect(mockCharge).not.toHaveBeenCalled();
  expect(mockPrisma.user.update).not.toHaveBeenCalled();
  expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.JWT_SECRET = 'test-secret';
  mockPrisma.user.findUnique.mockReset().mockResolvedValue({ ...GM });
  mockPrisma.user.update.mockResolvedValue({ ...GM });
  mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.pointsTransaction.create.mockResolvedValue({});
  mockPrisma.pointsTransaction.aggregate.mockResolvedValue({ _sum: { points: 0 } });
  mockPrisma.item.findMany.mockResolvedValue([]);
  mockPrisma.item.count.mockResolvedValue(0);
  mockPrisma.userStreak.findMany.mockResolvedValue([]);
  mockPrisma.organizerBillingCharge.findMany.mockResolvedValue([]);
});

describe('entitlement helpers', () => {
  it.each([
    ['nobody', null, false, false, null],
    ['free shopper', { explorerRank: 'SAGE', huntPassActive: false }, false, false, null],
    ['paid', { explorerRank: 'SCOUT', huntPassActive: true, huntPassExpiry: soon() }, true, false, 'paid'],
    ['paid as ISO string', { huntPassActive: true, huntPassExpiry: soon().toISOString() }, true, false, 'paid'],
    ['expired', { huntPassActive: true, huntPassExpiry: past() }, false, false, null],
    ['active with no expiry', { huntPassActive: true, huntPassExpiry: null }, false, false, null],
    ['flag off', { huntPassActive: false, huntPassExpiry: soon() }, false, false, null],
    ['grandmaster, no flags', { explorerRank: 'GRANDMASTER' }, false, true, 'rank'],
    ['grandmaster who pays', { explorerRank: 'GRANDMASTER', huntPassActive: true, huntPassExpiry: soon() }, true, true, 'rank'],
  ])('%s', (_n, user: any, paid, rank, source) => {
    expect(hasPaidHuntPass(user)).toBe(paid);
    expect(hasRankHuntPass(user)).toBe(rank);
    expect(hasHuntPass(user)).toBe(paid || rank);
    expect(huntPassSource(user)).toBe(source);
    expect(huntPassFields(user)).toEqual({ hasHuntPass: paid || rank, huntPassSource: source });
  });

  it('the holder where-fragment matches unexpired paid passes or Grandmasters in good standing', () => {
    const now = new Date();
    expect(huntPassHolderWhere(now)).toEqual({
      OR: [
        { huntPassActive: true, huntPassExpiry: { gt: now } },
        {
          OR: [{ explorerRank: 'GRANDMASTER' }, { guildXp: { gte: 12000 } }, { lifetimeXpEarned: { gte: 12000 } }],
          fraudSuspect: false,
          suspendedAt: null,
          deletedAt: null,
        },
      ],
    });
  });
});

describe('held items', () => {
  const legendary = { rarity: 'LEGENDARY', createdAt: new Date(), legendaryVisibleAt: soon() };
  const rare = { rarity: 'RARE', createdAt: new Date() };

  it('a Grandmaster with no pass flags sees held Legendary and Rare items', () => {
    expect(isItemEmbargoedForViewer(legendary, GM)).toBe(false);
    expect(isItemEmbargoedForViewer(rare, GM)).toBe(false);
  });

  it('a Sage with no pass still waits', () => {
    expect(isItemEmbargoedForViewer(legendary, { ...GM, explorerRank: 'SAGE' })).toBe(true);
    expect(isItemEmbargoedForViewer(rare, { ...GM, explorerRank: 'SAGE' })).toBe(true);
  });
});

describe('XP', () => {
  const ledgerPoints = () => mockPrisma.pointsTransaction.create.mock.calls[0][0].data.points;

  it('applies 1.5x exactly once for a Grandmaster, also when they pay', async () => {
    await awardXp('u1', 'VISIT', 10);
    expect(ledgerPoints()).toBe(15);

    jest.clearAllMocks();
    mockPrisma.user.findUnique.mockResolvedValue({ ...GM, huntPassActive: true, huntPassExpiry: soon() });
    const multiplied = await applyHuntPassMultiplier('u1', 10);
    expect(multiplied).toBe(15);
    await awardXp('u1', 'RSVP', multiplied, { preMultipliedHuntPassXp: true });
    expect(ledgerPoints()).toBe(15);
  });

  it('spending below a threshold never lowers the rank', async () => {
    const res = await awardXp('u1', 'VISIT', 5); // balance 100 is SCOUT territory or lower
    expect(res).toMatchObject({ newRank: 'GRANDMASTER', rankIncreased: false });
    expect(mockPrisma.user.update.mock.calls.every((c: any[]) => c[0].data.explorerRank === undefined)).toBe(true);
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();

    const profile: any = await getUserXpProfile('u1');
    expect(profile).toMatchObject({ explorerRank: 'GRANDMASTER', hasHuntPass: true, huntPassActive: false, huntPassSource: 'rank' });
    expect(profile.rankProgress).toMatchObject({ nextRank: null, nextRankXp: null });
  });

  const reachGrandmaster = (extra: any = {}) => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...GM, explorerRank: 'SAGE', guildXp: 11990, ...extra });
    mockPrisma.user.update.mockResolvedValue({ ...GM, explorerRank: 'SAGE', guildXp: 12005, ...extra });
  };

  it('raises the rank with a conditional write and notifies once', async () => {
    reachGrandmaster();
    mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await awardXp('u1', 'VISIT', 15);
    await awardXp('u1', 'VISIT', 15); // a concurrent award that read the old rank
    expect(mockPrisma.user.updateMany.mock.calls[0][0]).toEqual({
      // The XP is looked at again in the write: a refund may have taken it back since this award read it
      where: {
        id: 'u1', explorerRank: { in: ['INITIATE', 'SCOUT', 'RANGER', 'SAGE'] }, fraudSuspect: false,
        OR: [{ guildXp: { gte: 12000 } }, { lifetimeXpEarned: { gte: 12000 } }],
      },
      data: { explorerRank: 'GRANDMASTER' },
    });
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify.mock.calls[0][3]).toMatch(/Hunt Pass is now included/);
    expect(mockNotify.mock.calls[0][3]).not.toMatch(/renews/);
  });

  it('tells a paying subscriber that the subscription still renews until canceled', async () => {
    reachGrandmaster({ huntPassActive: true, huntPassExpiry: soon(), huntPassBillingProcessor: 'square', huntPassCancelAtPeriodEnd: false });
    await awardXp('u1', 'VISIT', 15);
    expect(mockNotify.mock.calls[0][3]).toMatch(/still renews at \$4\.99 on .* until you cancel/);
    // nothing about the subscription is changed
    const writes = [...mockPrisma.user.update.mock.calls, ...mockPrisma.user.updateMany.mock.calls].map((c: any[]) => JSON.stringify(c[0].data));
    expect(writes.join()).not.toMatch(/huntPass/);
  });
});

describe('spending XP while the stored rank lags the balance', () => {
  // 12,500 XP before each spend of 10, stored rank still Sage
  const sage = { ...GM, explorerRank: 'SAGE', guildXp: 12490 };
  beforeEach(() => mockPrisma.user.findUnique.mockResolvedValue({ ...sage }));

  it('raises the rank and sends the included-pass notice once', async () => {
    // balance take, rank raise; then a second spend that read the old rank
    mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await spendXp('u1', 10, 'TEST')).toBe(true);
    expect(await spendXp('u1', 10, 'TEST')).toBe(true);
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify.mock.calls[0][3]).toMatch(/Hunt Pass is now included/);
  });

  it('XP spent earlier still counts: the same rule for spending, earning and the pass itself', async () => {
    const spentMost = { ...sage, guildXp: 500, lifetimeXpEarned: 12500 };
    expect(hasRankHuntPass(spentMost)).toBe(true);
    mockPrisma.user.findUnique.mockResolvedValue(spentMost);
    mockPrisma.user.update.mockResolvedValue(spentMost);
    expect(await spendXp('u1', 10, 'TEST')).toBe(true);
    expect(await awardXp('u1', 'VISIT', 5)).toMatchObject({ newRank: 'GRANDMASTER', rankIncreased: true });
    const raises = mockPrisma.user.updateMany.mock.calls.filter((c: any[]) => c[0].data.explorerRank);
    expect(raises.map((c: any[]) => c[0].data.explorerRank)).toEqual(['GRANDMASTER', 'GRANDMASTER']);
    expect(mockNotify.mock.calls[0][3]).toMatch(/Hunt Pass is now included/);
  });

  it('an account flagged for fraud is not raised, told or given the pass', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...sage, fraudSuspect: true });
    expect(await spendXp('u1', 10, 'TEST')).toBe(true);
    expect(await getUserXpProfile('u1')).toMatchObject({ explorerRank: 'SAGE', hasHuntPass: false });
    expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(1); // the spend itself
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('opening the XP profile stores the rank it shows and says nothing', async () => {
    expect(await getUserXpProfile('u1')).toMatchObject({ explorerRank: 'GRANDMASTER', hasHuntPass: true });
    expect(mockPrisma.user.updateMany.mock.calls.map((c: any[]) => c[0].data)).toEqual([{ explorerRank: 'GRANDMASTER' }]);
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('writes the notice through the caller transaction, so a rollback takes it back', async () => {
    const tx: any = {
      user: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ ...sage }) },
      pointsTransaction: { create: jest.fn() },
      notification: { create: jest.fn() },
    };
    expect(await spendXp('u1', 10, 'TEST', undefined, tx)).toBe(true);
    expect(tx.notification.create).toHaveBeenCalledTimes(1);
    expect(mockNotify).not.toHaveBeenCalled();
  });
});

describe('a Grandmaster is never sold a Hunt Pass', () => {
  it('subscribe: 409 before any card save, charge or write', async () => {
    const res = await call(route('/subscribe-huntpass'), { id: 'u1' }, { sourceId: 's' });
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('HUNT_PASS_INCLUDED');
    noWrites();
  });

  it('subscribe: a rank-up between the read and the claim is refused too', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ explorerRank: 'SAGE' }).mockResolvedValueOnce({ explorerRank: 'GRANDMASTER' });
    mockPrisma.user.updateMany.mockResolvedValue({ count: 0 });
    const res = await call(route('/subscribe-huntpass'), { id: 'u1' }, { sourceId: 's' });
    expect(res.code).toBe(409);
    expect(mockPrisma.user.updateMany.mock.calls[0][0].where.NOT).toMatchObject({
      OR: [{ explorerRank: 'GRANDMASTER' }, { guildXp: { gte: 12000 } }, { lifetimeXpEarned: { gte: 12000 } }],
    });
    expect(mockCard).not.toHaveBeenCalled();
    expect(mockCharge).not.toHaveBeenCalled();
  });

  it('resume: 409 and nothing written', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...GM, huntPassActive: true, huntPassExpiry: soon(), huntPassCancelAtPeriodEnd: true, huntPassBillingProcessor: 'square' });
    const res = await call(route('/resume-huntpass'));
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('HUNT_PASS_INCLUDED');
    noWrites();
  });

  it('trial: 409 and nothing written', async () => {
    const res = await call(activateHuntPassTrial);
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('HUNT_PASS_INCLUDED');
    noWrites();
  });

  it('cancel still works for a paying Grandmaster and does not say the perks will end', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...GM, huntPassActive: true, huntPassExpiry: soon(), huntPassCancelAtPeriodEnd: false, huntPassBillingProcessor: 'square' });
    const res = await call(route('/cancel-huntpass'));
    expect(res.body.cancelAtPeriodEnd).toBe(true);
    expect(res.body.message).toMatch(/keep every Hunt Pass perk at no cost/);
    expect(mockPrisma.user.updateMany.mock.calls[0][0].data).toEqual({ huntPassCancelAtPeriodEnd: true });
  });
});

describe('perks for a Grandmaster with no pass flags', () => {
  it('coupons use the Hunt Pass monthly limit', async () => {
    mockIssueCoupon.mockResolvedValue({ coupon: { code: 'X', discountValue: 1, minPurchaseAmount: 10, expiresAt: soon() }, generatedThisMonth: 1 });
    await call(generateShopperCoupon, { id: 'u1' }, { tier: 'DOLLAR_OFF_TEN' });
    expect(mockIssueCoupon.mock.calls[0][1].huntPassStatus).toBe('active');
  });

  it('rare finds opens', async () => {
    const res = await call(getRareFindsItems, { ...GM });
    expect(res.code).toBe(200);
    expect(mockPrisma.item.findMany).toHaveBeenCalled();
    expect((await call(getRareFindsItems, { ...GM, explorerRank: 'SAGE' })).code).toBe(403);
  });

  it('rare finds lists an item its organizer made Legendary, as Legendary, and follows the rarity buttons', async () => {
    const rows = [
      { id: 'rare', rarity: 'RARE', isLegendary: false },
      { id: 'marked', rarity: 'UNCOMMON', isLegendary: true },
      { id: 'plain', rarity: 'UNCOMMON', isLegendary: false },
    ];
    const find = async (rarity?: string) => {
      const wheres: any[] = [];
      mockPrisma.item.findMany.mockImplementation(async ({ where }: any) => { wheres.push(where); return rows.filter((r) => matchesWhere(r, { AND: where.AND })); });
      mockPrisma.item.count.mockImplementation(async ({ where }: any) => { wheres.push(where); return rows.filter((r) => matchesWhere(r, { AND: where.AND })).length; });
      const res = makeRes();
      await getRareFindsItems({ user: { ...GM }, body: {}, query: rarity ? { rarity } : {} }, res);
      expect(wheres[0]).toEqual(wheres[1]); // the pages follow the total
      return res.body;
    };
    const both = await find();
    expect(both.data).toEqual([{ id: 'rare', rarity: 'RARE' }, { id: 'marked', rarity: 'LEGENDARY' }]);
    expect(both.total).toBe(2);
    expect((await find('LEGENDARY')).data.map((r: any) => r.id)).toEqual(['marked']);
    expect((await find('RARE')).data.map((r: any) => r.id)).toEqual(['rare']);
  });

  it('the collector league includes them', async () => {
    mockPrisma.user.findMany.mockResolvedValue([{ ...GM, name: 'Gina Grand', notificationPrefs: {} }]);
    const res = await call(getCollectorLeague);
    expect(mockPrisma.user.findMany.mock.calls[0][0].where.OR[1].OR).toContainEqual({ explorerRank: 'GRANDMASTER' });
    expect(res.body[0]).toMatchObject({ hasHuntPass: true, huntPassActive: false });
  });

  it('payloads carry hasHuntPass while huntPassActive stays false', async () => {
    const res = await call(route('/profile') ?? (() => undefined));
    expect(res.body).toMatchObject({ hasHuntPass: true, huntPassSource: 'rank', huntPassActive: false });
  });
});
