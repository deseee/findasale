/**
 * The farmer: accounts with nothing better to do all month than collect XP. Grandmaster (12,000 XP) includes a free Hunt
 * Pass, so none of this may come near it. The real services and controllers run on helpers/memoryPrisma for 30 days; only
 * the location guard is told that every place is right, as it is for someone who fakes their position.
 */
import { memoryPrisma, type Row } from './helpers/memoryPrisma';

const mockMemory = memoryPrisma({
  unique: {
    pointsTransaction: [['idempotencyKey']],
    referralTranche: [['referrerId', 'referredUserId']],
    crewInvasionCode: [['saleId', 'crewId']],
    treasureHuntQRScan: [['userId', 'clueId']],
  },
  relations: {
    referralTranche: { referrer: (row) => find('user', row.referrerId), referredUser: (row) => withPurchases(row.referredUserId) },
    referralReward: { referredUser: (row) => withPurchases(row.referredUserId) },
    organizerReferral: { referrer: (row) => find('user', row.referrerId), referee: (row) => withPurchases(row.refereeId) },
    item: { sale: (row) => find('sale', row.saleId) },
    sale: { organizer: (row) => find('organizer', row.organizerId) },
    treasureTrail: { organizer: (row) => find('organizer', row.organizerId) },
    treasureHuntQRScan: { clue: (row) => find('treasureHuntQRClue', row.clueId) },
  },
  defaults: {
    referralTranche: () => ({
      loginsOnDistinctDays: 0, distinctSalesVisited: [], ownReferralSucceeded: false, trailCompletedAt: null, secondPurchaseId: null,
      trancheAReleasedAt: null, trancheBReleasedAt: null, trancheCReleasedAt: null, trancheDReleasedAt: null,
    }),
    trailCheckIn: () => ({ checkedInAt: new Date() }),
  },
});
const find = (name: string, id: string): Row | null => mockMemory.table(name).find((row) => row.id === id) ?? null;
const withPurchases = (id: string): Row | null => {
  const member = find('user', id);
  return member && { ...member, purchases: mockMemory.table('purchase').filter((row) => row.userId === id) };
};

jest.mock('../lib/prisma', () => ({ prisma: mockMemory.db }));
jest.mock('../index', () => ({ prisma: mockMemory.db }));
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: () => undefined }) }) }));
jest.mock('../lib/notificationService', () => ({ createNotification: async () => undefined }));
const mockTold: Row[] = [];
jest.mock('../services/notificationService', () => ({
  createNotification: async (userId: string, type: string, title: string, body: string) => { mockTold.push({ userId, type, title, body }); },
}));
jest.mock('../services/achievementService', () => ({ checkAndAward: async () => undefined }));
jest.mock('../services/qrScanGuardService', () => ({
  checkQrScan: async () => ({ ok: true }),
  qrScanRejectionBody: () => ({}),
  qrScanConfig: () => ({ minSpeedCheckDistanceM: 1e12, maxSpeedMps: 1e12 }),
}));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: () => undefined } }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_opts: unknown, fn: unknown) => fn }));
// What a purchase does besides XP
jest.mock('../services/loyaltyService', () => ({ awardStamp: async () => undefined, awardReferralStampForReferee: async () => undefined }));
jest.mock('../services/badgeService', () => ({ checkAndAwardOgBuyer: async () => null }));
jest.mock('../services/affiliateService', () => ({ fireReferralCreditCheck: () => undefined }));
// itemController is big; what a scan does not use stays empty
[
  'csv-parse', '../middleware/auth', '../utils/markdownSticker', '../utils/cloudinaryWatermark', 'cloudinary',
  '../services/ebayRateEstimateService', 'form-data', '../services/webhookService', '../services/cloudAIService',
  '../services/marketplace/autoFanoutDispatcher', '../services/priceDropService', '../services/liveFeedService',
  '../helpers/itemQueries', '../services/publicItemIndexService', '../utils/listingHealthScore',
  '../services/commandCenterService', '../utils/ebayShippingClassifier', '../lib/tierEnforcement',
  '../utils/getClientIp', '../services/auctionService',
  '../controllers/uploadController', '../utils/highValueFlagging', '../utils/rankUtils',
  '../jobs/fetchEbayComps', '../services/marketplace/marketplacePosterService', '../controllers/ebayController',
  '../services/descriptionMerger', '../services/facebookNudgeService',
  '../services/saleAlertEmailService', '../services/ebayPublishService', '../services/checkoutGuard',
  '../services/itemSaleGuard', '../services/shopifyService', '../services/marketplace/discogsListingConnector',
  '../services/marketplace/reverbConnector', '../services/marketplace/etsyConnector', '../services/nativeShippingSuggestionService',
  '../services/shippingLabelService', '../services/itemChannelStatusService', '../utils/actingOrganizer',
  '../services/itemCsvImport', '../services/itemDeletionService', '../services/ebaySaleReopenService',
].forEach((name) => jest.mock(name, () => ({})));

// After the mocks above: imports would be hoisted past the loop
const xp = require('../services/xpService') as typeof import('../services/xpService');
const { hasHuntPass } = require('../lib/huntPass') as typeof import('../lib/huntPass');
const { referralTrancheService: tranches } = require('../services/referralTrancheService') as typeof import('../services/referralTrancheService');
const { awardSaleVisitXp } = require('../services/saleVisitXpService') as typeof import('../services/saleVisitXpService');
const { calculateConsensus } = require('../services/appraisalService') as typeof import('../services/appraisalService');
const { checkCrewInvasion } = require('../services/crewInvasionService') as typeof import('../services/crewInvasionService');
const { payReferralPurchaseReward } = require('../services/referralRewardService') as typeof import('../services/referralRewardService');
const { awardSquarePurchaseEngagement } = require('../services/squarePurchaseEngagementService') as typeof import('../services/squarePurchaseEngagementService');
const { processDeferredReferralRewards } = require('../jobs/referralRewardAgeGateJob') as typeof import('../jobs/referralRewardAgeGateJob');
const { recordQrScan } = require('../controllers/itemController');
const { markClueFound } = require('../controllers/treasureHuntQRController');
const { checkInAtStop } = require('../controllers/trailController');

jest.setTimeout(60000);

const { table } = mockMemory;
const { MONTHLY_XP_CAPS, RANK_THRESHOLDS } = xp;
const DAYS = 30;
const PASS = { huntPassActive: true, huntPassExpiry: new Date('2027-06-01T00:00:00Z') };
const FARMER = 'farmer';

const addUser = (id: string, over: Row = {}) =>
  table('user').push({
    id, explorerRank: 'INITIATE', guildXp: 0, lifetimeXpEarned: 0, huntPassActive: false, huntPassExpiry: null,
    fraudSuspect: false, suspendedAt: null, deletedAt: null, createdAt: new Date('2026-01-01T00:00:00Z'), ...over,
  });
const user = (id = FARMER) => find('user', id)!;
/** What ranks are read from (lib/explorerRank). */
const towardRank = (id = FARMER) => Math.max(user(id).guildXp, user(id).lifetimeXpEarned);
const earned = (type: string | string[], id = FARMER) =>
  table('pointsTransaction').filter((p) => p.userId === id && p.points > 0 && [type].flat().includes(p.type)).reduce((sum, p) => sum + p.points, 0);

async function everyDay(work: (day: number) => Promise<void>) {
  for (let day = 1; day <= DAYS; day++) {
    jest.setSystemTime(new Date(Date.UTC(2026, 10, day, 12)));
    await work(day);
  }
}
async function call(handler: any, req: Row): Promise<Row> {
  let body: Row = {};
  const res: Row = { status: () => res, json: (b: Row) => { body = b; return res; } };
  await handler({ user: { id: FARMER, explorerRank: user().explorerRank }, params: {}, query: {}, body: {}, ip: '1.1.1.1', ...req }, res);
  return body;
}
const addSale = (id: string) => {
  const sale = { id, organizerId: 'org', status: 'PUBLISHED', deletedAt: null, lat: 42, lng: -85, startDate: new Date(), endDate: new Date(), crewInvasionEnabled: true };
  table('sale').push(sale);
  return sale;
};
const visit = (userId: string, sale: Row, type: 'VISIT' | 'SALE_CHECKIN' = 'VISIT') =>
  awardSaleVisitXp({ userId, sale: { id: sale.id, organizerId: 'org' }, type, baseXp: 5, description: 'x', once: 'day' } as any);

/** Each way to earn, driven as hard as one can on one day. `day` starts at 1. */
const FARMS: Record<string, { day: (day: number) => Promise<void>; type: string | string[]; limit: number }> = {
  'friends who are all the same person': {
    type: ['REFERRAL_TRANCHE_A', 'REFERRAL_TRANCHE_B', 'REFERRAL_TRANCHE_C', 'REFERRAL_TRANCHE_D', 'REFERRAL_FIRST_PURCHASE'],
    limit: MONTHLY_XP_CAPS.REFERRAL_ACTIVITY,
    day: async (day) => {
      const friends = Array.from({ length: 15 }, (_, i) => `friend_${i}`);
      for (const friend of friends) {
        if (day === 1) {
          addUser(friend);
          await tranches.createTrancheRecord(FARMER, friend);
          table('referralReward').push({ id: `reward_${friend}`, referrerId: FARMER, referredUserId: friend, fraudReviewStatus: 'CLEAR', createdAt: new Date(), awardedAt: new Date(), redeemedAt: null });
        }
        for (let i = 0; i < 3; i++) await tranches.recordLogin(friend);
        for (let i = 0; i < 3; i++) {
          await visit(friend, { id: `seen_${day}_${i}` });
          await tranches.recordSaleVisit(friend);
        }
        if (day === 2) await tranches.recordTrailCompletion(friend);
        if (day === 3) await tranches.recordOwnReferralSuccess(friend);
        if (day === 4) await payReferralPurchaseReward(`reward_${friend}`); // POST /api/referrals/claim, without a purchase
      }
      await tranches.releaseWaitingTranches();
    },
  },
  'scanning every item and clue in town': {
    type: 'TREASURE_HUNT_SCAN',
    limit: MONTHLY_XP_CAPS.TREASURE_HUNT_SCAN,
    day: async (day) => {
      const sale = addSale(`scan_${day}`);
      for (let i = 0; i < 40; i++) {
        table('item').push({ id: `item_${day}_${i}`, saleId: sale.id });
        await call(recordQrScan, { params: { itemId: `item_${day}_${i}` }, query: { latitude: '42', longitude: '-85' } });
      }
      const today = table('pointsTransaction').filter((p) => p.type === 'TREASURE_HUNT_SCAN' && p.createdAt.getTime() === Date.now());
      expect(today.reduce((sum, p) => sum + p.points, 0)).toBeLessThanOrEqual(xp.DAILY_XP_CAPS.TREASURE_HUNT_SCAN);
    },
  },
  'finishing hunts of one clue, three a day': {
    type: 'TREASURE_HUNT_COMPLETION',
    limit: MONTHLY_XP_CAPS.TREASURE_HUNT_COMPLETION,
    day: async (day) => {
      for (let i = 0; i < 3; i++) {
        const sale = addSale(`hunt_${day}_${i}`);
        table('treasureHuntQRClue').push({ id: `clue_${sale.id}`, saleId: sale.id });
        await call(markClueFound, { params: { saleId: sale.id, clueId: `clue_${sale.id}` }, body: { latitude: 42, longitude: -85 } });
      }
    },
  },
  'walking four trails a day': {
    type: ['TRAIL_STOP_CHECKIN', 'TRAIL_COMPLETION'],
    limit: MONTHLY_XP_CAPS.TRAIL,
    day: async (day) => {
      for (let t = 0; t < 4; t++) {
        const trailId = `trail_${day}_${t}`;
        table('treasureTrail').push({ id: trailId, organizerId: 'org', userId: null, minStopsRequired: 3, isActive: true, isPublic: true, completionCount: 0 });
        for (let s = 0; s < 3; s++) {
          table('trailStop').push({ id: `${trailId}_${s}`, trailId, latitude: 42, longitude: -85, baseXp: 500 });
          await call(checkInAtStop, { params: { trailId, stopId: `${trailId}_${s}` }, body: { latitude: 42, longitude: -85 } });
        }
      }
    },
  },
  'a crew that holds four items every day': {
    type: 'CREW_INVASION',
    limit: MONTHLY_XP_CAPS.CREW_INVASION,
    day: async (day) => {
      const crew = [FARMER, 'pal_1', 'pal_2', 'pal_3'];
      if (day === 1) {
        for (const userId of crew) {
          if (userId !== FARMER) addUser(userId);
          table('crewMember').push({ crewId: 'crew', userId });
          table('saleCheckin').push({ userId, saleId: 'long_ago' });
        }
      }
      const sale = addSale(`crew_${day}`);
      for (const userId of crew) {
        table('item').push({ id: `held_${day}_${userId}`, saleId: sale.id });
        table('itemReservation').push({
          userId, itemId: `held_${day}_${userId}`, item: { saleId: sale.id }, status: 'PENDING', fraudScore: 0, expiresAt: new Date(Date.now() + 3600e3),
        });
      }
      await checkCrewInvasion(sale.id, FARMER);
    },
  },
  'six people valuing each other\'s lamps': {
    type: 'APPRAISAL_SELECTED',
    limit: MONTHLY_XP_CAPS.APPRAISAL_SELECTED,
    day: async (day) => {
      const ring = [FARMER, 'ring_1', 'ring_2', 'ring_3', 'ring_4', 'ring_5'];
      if (day === 1) ring.slice(1).forEach((id) => addUser(id));
      for (const asker of ring) {
        const requestId = `ask_${day}_${asker}`;
        table('appraisalRequest').push({ id: requestId, submittedByUserId: asker, itemTitle: 'Lamp' });
        for (const responderId of ring) table('appraisalResponse').push({ requestId, responderId, estimatedLow: 100, estimatedHigh: 200 });
        await xp.spendXp(asker, 50, 'APPRAISAL_REQUEST');
        await calculateConsensus(requestId);
      }
    },
  },
  'looking at sales all day': {
    type: ['VISIT', 'SALE_CHECKIN'],
    limit: xp.VISIT_XP_LIMITS.xpPerMonth,
    day: async (day) => {
      for (let i = 0; i < 6; i++) {
        await visit(FARMER, { id: `look_${day}_${i}` });
        await visit(FARMER, { id: `look_${day}_${i}` }, 'SALE_CHECKIN');
      }
    },
  },
};
// Every other cap: the award at the end of the path, as often as it can be asked for (the paths have tests of their own).
const COVERED = ['REFERRAL_ACTIVITY', 'TREASURE_HUNT_SCAN', 'TREASURE_HUNT_COMPLETION', 'TRAIL', 'CREW_INVASION', 'APPRAISAL_SELECTED', 'HAUL_POST'];
for (const cap of Object.keys(MONTHLY_XP_CAPS).filter((name) => !COVERED.includes(name)) as Array<keyof typeof MONTHLY_XP_CAPS>) {
  FARMS[`${cap}, ten times a day`] = {
    type: cap === 'AUCTION' ? 'AUCTION_WIN' : cap === 'ORGANIZER_CLAIMED_MONTHLY' ? 'SHOPPER_INTRODUCED_ORGANIZER_CLAIMED' : cap,
    limit: MONTHLY_XP_CAPS[cap],
    day: async () => { for (let i = 0; i < 10; i++) await xp.awardCappedXp(FARMER, cap, 20); },
  };
}

let quiet: jest.SpyInstance[];
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
  jest.setSystemTime(new Date('2026-11-01T12:00:00Z'));
  mockMemory.reset();
  mockTold.length = 0;
  addUser(FARMER, PASS);
  addUser('organizer');
  table('organizer').push({ id: 'org', userId: 'organizer', timezone: null });
  table('badge').push({ id: 'scout', name: 'Item Scout' });
  quiet = [jest.spyOn(console, 'error').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
});
afterEach(() => {
  expect(quiet[0].mock.calls).toEqual([]); // a path that broke would earn nothing too
  jest.useRealTimers();
  quiet.forEach((spy) => spy.mockRestore());
});

describe('a month of nothing but farming', () => {
  it.each(Object.keys(FARMS))('%s reaches its limit and stops there', async (name) => {
    const { day, type, limit } = FARMS[name];
    await everyDay(day);
    const total = earned(type);
    expect(total).toBeLessThanOrEqual(limit);
    expect(total).toBeGreaterThan(limit * 0.6); // the path really paid, up to its limit
    expect(limit).toBeLessThanOrEqual(1000);
  });

  it('all of it together stays far below Grandmaster', async () => {
    await everyDay(async (day) => { for (const farm of Object.values(FARMS)) await farm.day(day); });
    expect(towardRank()).toBeLessThan(RANK_THRESHOLDS.GRANDMASTER / 2);
    expect(user().explorerRank).not.toBe('GRANDMASTER');
  });

  it('the next month starts fresh, for those who hunt for real', async () => {
    const { day } = FARMS['scanning every item and clue in town'];
    await everyDay(day);
    jest.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    await day(31);
    expect(earned('TREASURE_HUNT_SCAN')).toBe(MONTHLY_XP_CAPS.TREASURE_HUNT_SCAN + xp.DAILY_XP_CAPS.TREASURE_HUNT_SCAN);
  });
});

describe('moving XP round in circles', () => {
  beforeEach(async () => {
    await xp.awardXp(FARMER, 'SEED', 1000, { preMultipliedHuntPassXp: true });
  });

  it('spending and getting it back adds nothing', async () => {
    for (let i = 0; i < 200; i++) {
      expect(await xp.spendXp(FARMER, 200, 'EARLY_ACCESS_BOOST')).toBe(true);
      await xp.refundSpentXp(FARMER, 200, 'BOOST_REFUND', 'canceled');
    }
    expect([user().guildXp, user().lifetimeXpEarned, towardRank()]).toEqual([1000, 1000, 1000]);
  });

  const addPurchase = (id: string, status = 'PAID') =>
    table('purchase').push({ id, userId: FARMER, status, squarePaymentId: `sq_${id}`, stripePaymentIntentId: null });

  it('buying and refunding adds nothing', async () => {
    for (let i = 0; i < 50; i++) {
      const id = `p${i}`;
      addPurchase(id);
      await xp.awardXp(FARMER, 'PURCHASE_COMPLETED', 15, { purchaseId: id, preMultipliedHuntPassXp: true });
      await xp.takeBackRefundedPurchaseXp(id); // too early: it is still paid
      expect(user().guildXp).toBe(1015);
      find('purchase', id)!.status = 'REFUNDED';
      await xp.takeBackRefundedPurchaseXp(id);
      await xp.takeBackRefundedPurchaseXp(id);
    }
    expect([user().guildXp, user().lifetimeXpEarned]).toEqual([1000, 1000]);
  });

  it('a partial refund takes back its share of the purchase XP, added up over several, and the rest when nothing is left', async () => {
    table('purchase').push({ id: 'p', userId: FARMER, status: 'PAID', amount: 100, refundedAmount: null, squarePaymentId: 'sq_p', stripePaymentIntentId: null });
    await xp.awardXp(FARMER, 'PURCHASE_COMPLETED', 15, { purchaseId: 'p', preMultipliedHuntPassXp: true });
    await xp.awardXp(FARMER, 'FIRST_PURCHASE_EVER', 50, { purchaseId: 'p', preMultipliedHuntPassXp: true });
    const refundTo = async (refundedAmount: number, status = 'PAID') => {
      Object.assign(find('purchase', 'p')!, { refundedAmount, status });
      for (let i = 0; i < 2; i++) await xp.takeBackRefundedPurchaseXp('p');
      return [user().guildXp, user().lifetimeXpEarned].map((total) => total - 1000);
    };
    expect(await refundTo(20)).toEqual([62, 62]); // 3 of 15
    expect(await refundTo(80)).toEqual([53, 53]); // 12 of 15, and it was a first purchase all the same
    expect(await refundTo(99.5)).toEqual([0, 0]); // less than $1 left is no purchase
    expect(await refundTo(100, 'REFUNDED')).toEqual([0, 0]);
  });

  it('XP that was spent before the refund leaves a debt: the ledger keeps it, nobody is shown or can spend less than 0', async () => {
    addPurchase('p');
    await xp.awardXp(FARMER, 'PURCHASE_COMPLETED', 15, { purchaseId: 'p', preMultipliedHuntPassXp: true });
    expect(await xp.spendXp(FARMER, 1010, 'EARLY_ACCESS_BOOST')).toBe(true);
    find('purchase', 'p')!.status = 'REFUNDED';
    await xp.takeBackRefundedPurchaseXp('p');
    expect(user().guildXp).toBe(-10);
    expect(await xp.getUserXpProfile(FARMER)).toMatchObject({ guildXp: 0, spendableXp: 0 });
    expect(await xp.spendXp(FARMER, 1, 'EARLY_ACCESS_BOOST')).toBe(false);
    expect(await xp.awardXp(FARMER, 'VISIT', 4, { preMultipliedHuntPassXp: true })).toMatchObject({ newXp: 0 });
    expect(await xp.awardXp(FARMER, 'VISIT', 10, { preMultipliedHuntPassXp: true })).toMatchObject({ newXp: 4 });
  });

  it('a dispute that is won gives back what it took, once, however often it is told', async () => {
    addPurchase('p');
    await xp.awardXp(FARMER, 'PURCHASE_COMPLETED', 15, { purchaseId: 'p', preMultipliedHuntPassXp: true });
    for (let i = 0; i < 20; i++) {
      await xp.clawBackChargebackXp('p', FARMER);
      await xp.clawBackChargebackXp('p', FARMER);
      await xp.restoreChargebackXp('p', FARMER, `d${i}`);
      await xp.restoreChargebackXp('p', FARMER, `d${i}`);
    }
    expect([user().guildXp, user().lifetimeXpEarned]).toEqual([1015, 1015]);
  });

  it('a ring that spends its XP on asking each other gains the monthly limit and no more', async () => {
    await everyDay(FARMS["six people valuing each other's lamps"].day);
    expect(towardRank()).toBe(1000 + MONTHLY_XP_CAPS.APPRAISAL_SELECTED);
    expect(towardRank('ring_1')).toBeLessThanOrEqual(MONTHLY_XP_CAPS.APPRAISAL_SELECTED);
  });
});

describe('card payments that are refunded afterwards', () => {
  const FRIENDS = Array.from({ length: 40 }, (_, i) => `friend_${i}`);
  const pay = async (userId: string, id: string) => {
    table('purchase').push({
      id, userId, amount: 100, refundedAmount: null, status: 'PAID', source: 'ONLINE', isTestTransaction: false, saleId: null, sale: { organizerId: 'org' },
      squarePaymentId: `sq_${id}`, stripePaymentIntentId: null, createdAt: new Date(),
    });
    await awardSquarePurchaseEngagement(id);
  };
  const dailyJobs = async () => {
    await tranches.recomputeAllScores();
    await tranches.releaseWaitingTranches();
    await processDeferredReferralRewards();
  };
  const refund = async (row: Row, all: boolean) => {
    Object.assign(row, all ? { status: 'REFUNDED', refundedAmount: 100 } : { refundedAmount: 99.01 }); // the second stays PAID
    await xp.takeBackRefundedPurchaseXp(row.id);
  };
  beforeEach(async () => {
    for (const friend of FRIENDS) {
      addUser(friend);
      await tranches.createTrancheRecord(FARMER, friend);
      table('referral').push({ referrerId: FARMER, referredUserId: friend });
      table('referralReward').push({ id: `reward_${friend}`, referrerId: FARMER, referredUserId: friend, fraudReviewStatus: 'CLEAR', createdAt: new Date(), awardedAt: new Date(), redeemedAt: null });
      table('organizerReferral').push({ id: `org_${friend}`, referrerId: FARMER, refereeId: friend, status: 'PENDING' });
    }
  });

  it('many at once reach no rank at their peak and leave none, whether refunded whole or all but 99 cents', async () => {
    // Paid on the spot this was 40 friends x 1,875 XP on day one
    await Promise.all(FRIENDS.flatMap((friend) => [1, 2, 3].map((i) => pay(friend, `${friend}_${i}`))));
    for (let i = 0; i < 20; i++) await pay(FARMER, `own_${i}`);
    let peak = 0;
    await everyDay(async (day) => {
      await dailyJobs();
      if (day === 14) for (const [i, row] of [...table('purchase')].entries()) await refund(row, i % 2 === 0);
      peak = Math.max(peak, towardRank());
    });
    expect(peak).toBeLessThan(RANK_THRESHOLDS.RANGER);
    expect(earned(['REFERRAL_TRANCHE_C', 'REFERRAL_TRANCHE_D', 'REFERRAL_FIRST_PURCHASE', 'ORGANIZER_REFERRAL_PURCHASE'])).toBeLessThanOrEqual(MONTHLY_XP_CAPS.REFERRAL_ACTIVITY);
    expect(user().explorerRank).not.toBe('GRANDMASTER');
    expect(user().guildXp).toBeLessThanOrEqual(MONTHLY_XP_CAPS.REFERRAL_ACTIVITY);
  });

  describe('the farmer who waits the 14 days out and refunds then', () => {
    const everythingPaid = async () => {
      for (const friend of FRIENDS) for (const i of [1, 2, 3]) await pay(friend, `${friend}_${i}`);
      jest.setSystemTime(new Date('2026-11-16T12:00:00Z'));
      await dailyJobs();
      expect(towardRank()).toBeGreaterThan(RANK_THRESHOLDS.GRANDMASTER * 3);
      expect(user().explorerRank).toBe('GRANDMASTER');
      expect(hasHuntPass(user())).toBe(true);
    };
    const refundEverything = async () => { for (const row of [...table('purchase')]) await refund(row, true); };
    const lowered = () => mockTold.filter((notice) => notice.userId === FARMER && notice.type === 'RANK_CHANGED');

    it('is Grandmaster while the purchases stand, and loses the rank and its free Hunt Pass with the XP', async () => {
      Object.assign(user(), { huntPassActive: false, huntPassExpiry: null });
      await everythingPaid();
      await refundEverything();
      expect(towardRank()).toBeLessThan(RANK_THRESHOLDS.SCOUT);
      expect(user().explorerRank).toBe('INITIATE');
      expect(hasHuntPass(user())).toBe(false);
      expect(await xp.getUserXpProfile(FARMER)).toMatchObject({ explorerRank: 'INITIATE', hasHuntPass: false });
      await dailyJobs();
      expect(user().explorerRank).toBe('INITIATE');
      // Told once for each rank, and once that the pass ended
      expect(lowered().map((notice) => notice.title)).toEqual(['SAGE', 'RANGER', 'SCOUT', 'INITIATE'].map((rank) => `Your rank is now ${rank}`));
      expect(lowered()[0].body).toBe('A purchase that earned you XP was refunded, so its XP and the rank it brought went back. The Hunt Pass that came with Grandmaster ended with it.');
      expect(lowered()[1].body).toBe('A purchase that earned you XP was refunded, so its XP and the rank it brought went back.');
    });

    it('gains nothing by spending the XP first', async () => {
      Object.assign(user(), { huntPassActive: false, huntPassExpiry: null });
      await everythingPaid();
      for (let i = 0; i < 100; i++) await xp.spendXp(FARMER, 300, 'EARLY_ACCESS_BOOST');
      expect(user().explorerRank).toBe('GRANDMASTER');
      await refundEverything();
      expect(user().explorerRank).toBe('INITIATE');
      expect(hasHuntPass(user())).toBe(false);
    });

    it('ends the same with XP from before the lifetime total was kept: what was really earned is what stays', async () => {
      Object.assign(user(), { huntPassActive: false, huntPassExpiry: null });
      table('pointsTransaction').push({ userId: FARMER, type: 'VISIT', points: 700, createdAt: new Date('2026-03-01') }, { userId: FARMER, type: 'RARITY_BOOST', points: -700, createdAt: new Date('2026-03-02') });
      await everythingPaid();
      await refundEverything();
      expect(user().explorerRank).toBe('SCOUT'); // the 700
      expect(hasHuntPass(user())).toBe(false);
    });

    it('a Hunt Pass that was bought is not touched', async () => {
      await everythingPaid();
      await refundEverything();
      expect(user()).toMatchObject({ explorerRank: 'INITIATE', ...PASS });
      expect(hasHuntPass(user())).toBe(true);
      expect(lowered()[0].body).not.toMatch(/Hunt Pass/);
    });
  });

  it('an auction win counts from the day it was paid, not from the day the auction closed', async () => {
    await pay('friend_0', 'win');
    Object.assign(find('purchase', 'win')!, { squareOrderId: 'order', updatedAt: new Date('2026-11-20T12:00:00Z'), digitalReceipt: { createdAt: new Date('2026-11-10T12:00:00Z') } });
    const paid = () => earned(['REFERRAL_TRANCHE_C', 'REFERRAL_FIRST_PURCHASE', 'ORGANIZER_REFERRAL_PURCHASE']);
    jest.setSystemTime(new Date('2026-11-23T12:00:00Z')); // 22 days after the close, 13 after the payment
    await dailyJobs();
    expect(paid()).toBe(0);
    jest.setSystemTime(new Date('2026-11-24T12:00:00Z'));
    await dailyJobs();
    expect(paid()).toBeGreaterThan(0);
  });

  it('purchases that stand pay the referrer everything, once', async () => {
    await pay('friend_0', 'real_1');
    await pay('friend_0', 'real_2');
    await everyDay(dailyJobs);
    const at = (points: number) => Math.round(points * 1.5); // the farmer holds a Hunt Pass
    expect(earned(['REFERRAL_TRANCHE_C', 'REFERRAL_TRANCHE_D', 'REFERRAL_FIRST_PURCHASE', 'ORGANIZER_REFERRAL_PURCHASE'])).toBe(at(150) + at(100) + at(500) + at(500));
  });
});

describe('a rank, when the XP of a purchase goes back', () => {
  const bought = async (id: string, points: number, status = 'PAID') => {
    table('purchase').push({ id, userId: FARMER, status, amount: 20, refundedAmount: null, squarePaymentId: `sq_${id}`, stripePaymentIntentId: null });
    await xp.awardXp(FARMER, 'PURCHASE_COMPLETED', points, { purchaseId: id, preMultipliedHuntPassXp: true });
  };
  const refunded = async (id: string) => {
    find('purchase', id)!.status = 'REFUNDED';
    await xp.takeBackRefundedPurchaseXp(id);
  };

  it('someone who earned it and spent it all keeps it, whatever they return', async () => {
    await xp.awardXp(FARMER, 'SEED', 5000, { preMultipliedHuntPassXp: true });
    await bought('p', 15);
    expect(await xp.spendXp(FARMER, 5015, 'EARLY_ACCESS_BOOST')).toBe(true);
    await refunded('p');
    expect(user()).toMatchObject({ guildXp: -15, lifetimeXpEarned: 5000, explorerRank: 'SAGE' });
    expect(mockTold.filter((notice) => notice.type === 'RANK_CHANGED')).toEqual([]);
  });

  it('only the rank that this XP reached goes, and only once', async () => {
    await xp.awardXp(FARMER, 'SEED', 1995, { preMultipliedHuntPassXp: true });
    await bought('p', 15);
    expect(user().explorerRank).toBe('RANGER');
    await refunded('p');
    await refunded('p');
    expect(user().explorerRank).toBe('SCOUT');
    expect(mockTold.filter((notice) => notice.type === 'RANK_CHANGED')).toHaveLength(1);
    expect(await xp.awardXp(FARMER, 'VISIT', 5, { preMultipliedHuntPassXp: true })).toMatchObject({ newRank: 'RANGER', rankIncreased: true }); // earned for real now
  });

  it('a stored rank above anything the XP explained stays, as older members have', async () => {
    Object.assign(user(), { explorerRank: 'GRANDMASTER', guildXp: 490, lifetimeXpEarned: 490 });
    await bought('p', 15); // over the Scout line and back
    await refunded('p');
    expect(user()).toMatchObject({ explorerRank: 'GRANDMASTER', lifetimeXpEarned: 490 });
  });

  it('XP earned and spent before the lifetime total was kept still counts: the ledger knows it', async () => {
    table('pointsTransaction').push(
      { userId: FARMER, type: 'VISIT', points: 700, createdAt: new Date('2026-03-01') },
      { userId: FARMER, type: 'RARITY_BOOST', points: -500, createdAt: new Date('2026-03-02') },
      { userId: FARMER, type: 'BOOST_REFUND', points: 50, createdAt: new Date('2026-03-03') },
    );
    Object.assign(user(), { explorerRank: 'SCOUT', guildXp: 495, lifetimeXpEarned: 245 });
    await bought('p', 15);
    await refunded('p');
    expect(user()).toMatchObject({ guildXp: 495, explorerRank: 'SCOUT' });
  });

  it('a dispute takes it, winning the dispute brings it back, and the member hears both', async () => {
    Object.assign(user(), { huntPassActive: false, huntPassExpiry: null });
    await xp.awardXp(FARMER, 'SEED', 11990, { preMultipliedHuntPassXp: true });
    await bought('p', 15);
    expect(hasHuntPass(user())).toBe(true);
    await xp.clawBackChargebackXp('p', FARMER);
    expect([user().explorerRank, hasHuntPass(user())]).toEqual(['SAGE', false]);
    await xp.restoreChargebackXp('p', FARMER, 'd');
    expect([user().explorerRank, hasHuntPass(user())]).toEqual(['GRANDMASTER', true]);
    expect(mockTold.filter((notice) => notice.type === 'RANK_CHANGED').map((notice) => notice.body)).toEqual([
      'A purchase that earned you XP was charged back, so its XP and the rank it brought went back. The Hunt Pass that came with Grandmaster ended with it.',
      'The dispute about a purchase that earned you XP is settled, so its XP and your rank are back.',
    ]);
  });

  it('a won dispute brings back the rank of a member whose XP only the ledger knows in full, also after they spent some', async () => {
    table('pointsTransaction').push({ userId: FARMER, type: 'VISIT', points: 11990, createdAt: new Date('2026-03-01') });
    Object.assign(user(), { explorerRank: 'SAGE', guildXp: 11990, lifetimeXpEarned: 0 });
    await bought('p', 15);
    expect(user().explorerRank).toBe('GRANDMASTER');
    await xp.clawBackChargebackXp('p', FARMER);
    expect(user().explorerRank).toBe('SAGE');
    expect(await xp.spendXp(FARMER, 300, 'EARLY_ACCESS_BOOST')).toBe(true);
    await xp.restoreChargebackXp('p', FARMER, 'd');
    expect(user().explorerRank).toBe('GRANDMASTER');
  });

  it('winning one dispute brings back no rank that other refunds took', async () => {
    await xp.awardXp(FARMER, 'SEED', 1000, { preMultipliedHuntPassXp: true });
    for (const id of ['p1', 'p2']) await bought(id, 5600);
    expect(user().explorerRank).toBe('GRANDMASTER');
    await xp.clawBackChargebackXp('p1', FARMER);
    await refunded('p2');
    expect(user().explorerRank).toBe('SCOUT');
    await xp.restoreChargebackXp('p1', FARMER, 'd');
    expect(user()).toMatchObject({ explorerRank: 'SAGE', guildXp: 6600 });
  });
});
