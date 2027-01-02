import { ExplorerRank, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { createNotification } from './notificationService';
import { publicMemberLabel } from '../utils/publicDisplayName';
import {
  HUNT_PASS_SELECT,
  PAID_PASS_STILL_RENEWS,
  goodStandingWhere,
  hasHuntPass,
  hasPaidHuntPass,
  hasRankHuntPass,
  huntPassFields,
  withHuntPassBonus,
  type HuntPassUser,
} from '../lib/huntPass';
import { RANK_ORDER, RANK_SELECT, RANK_THRESHOLDS, effectiveRank, higherRank, rankForXp, shownXp, xpTowardRank } from '../lib/explorerRank';
import { MIN_PURCHASE_CENTS, keptCents, refundedCents } from '../lib/purchaseValue';
import { CLAWBACK_TYPES } from './seasonStandingsService';
import { isUniqueViolation } from '../utils/uniqueViolation'; // 2026-11-05: PointsTransaction.idempotencyKey

/**
 * XP Service — Single source of truth for all Explorer's Guild XP logic
 * Manages XP awards, rank calculations, sinks, and leaderboards
 * Phase 2a: Core gamification engine
 */

// Rank thresholds and the one rank rule live in lib/explorerRank
export { RANK_THRESHOLDS, higherRank };

// Rank-Based Early Access (Option A): hours of early access per rank
export const RANK_EARLY_ACCESS_HOURS: Record<ExplorerRank, number> = {
  INITIATE: 0,
  SCOUT: 1,
  RANGER: 2,
  SAGE: 4,
  GRANDMASTER: 6,
};

// Seasonal reset floor — when resetting, users drop to this rank minimum
export const SEASONAL_RESET_FLOOR: Record<ExplorerRank, ExplorerRank> = {
  INITIATE: 'INITIATE',
  SCOUT: 'SCOUT',
  RANGER: 'SCOUT',
  SAGE: 'RANGER',
  GRANDMASTER: 'SAGE',
};

// XP awards for different event types
export const XP_AWARDS = {
  // Visits (per spec Decision 2, base 5 XP)
  VISIT: 5,
  COMEBACK_BONUS: 20, // One-time if returning after 2+ weeks away

  // Sale creation
  FIRST_SALE_CREATED: 25, // One-time XP bonus when organizer creates first sale

  // Purchases and engagement
  PURCHASE: 10, // Flat XP per completed purchase (D-XP-004 — not per dollar)
  PAYMENT_COMPLETED: 15, // Hold invoice paid by card (see MONTHLY_XP_CAPS.PAYMENT_COMPLETED)
  REVIEW: 5, // For leaving a product review (D-XP-004)
  SHARE: 5, // For social share to external platform — honor system (D-XP-018, was 10)
  HAUL_POST: 15, // For in-app haul post — post-purchase documentation (D-XP-016, was 25)
  APPRAISAL_SELECTED: 20, // Appraiser's valuation selected by seller — paid service contribution (D-XP-004)

  // Condition rating — organizer earns when a shopper rates one of their items
  CONDITION_RATING: 5, // Organizer credit per shopper condition submission

  // Treasure Hunt QR (Feature #85) — D-XP-015 rebalance
  TREASURE_HUNT_SCAN: 3, // Per clue scan — progress marker, not the payout (D-XP-015, was 12)
  TREASURE_HUNT_COMPLETION: 15, // All clues found bonus — the real reward (D-XP-015, was 30)

  // Photo Station Scan (Feature #39 extension) — PHOTO_STATION_SCAN: 5 XP per S500 game design decision
  PHOTO_STATION_SCAN: 5,

  // RSVPs and engagement
  RSVP: 2, // Feature #154: Shopper RSVPs to sale (10 a month earn XP, see MONTHLY_XP_CAPS.RSVP)

  // Streak and anniversary milestones (weekly cadence, not daily)
  STREAK_7DAY_BONUS: 100, // 7-day active week bonus (once/month)
  ANNIVERSARY_30DAY: 250, // 30-day active month anniversary (once/month)

  // Community contributions
  COMMUNITY_VALUATION: 5, // Price opinion on an item (down from 10, cap 20/month)

  // Collections and challenges
  COLLECTOR_PASSPORT_COMPLETE: 50, // One-time: passport complete (specialties + categories + keywords all non-empty)
  // Trail completion XP is tiered by stop count — see completionBonus() in lib/placesService.ts
  // 3 stops→40, 4→50, 5→60, 6→70, 7+→80 XP. Trailing constant removed to avoid confusion.
  // trailController uses 'TRAIL_COMPLETION' as transaction type

  // Auctions (wins only — D-XP-009: flat 20 XP, value multiplier eliminated)
  AUCTION_WIN: 20, // Flat XP per auction win — competitive transaction (D-XP-009, was 10+bonus)

  // Referrals — legacy flat award (deprecated, use tranche system)
  REFERRAL_SIGNUP: 20,
  REFERRAL_FIRST_PURCHASE: 500, // Deprecated: use referral tranche system instead (D-XP-004, was 30)

  // Referral XP Anti-Fraud System — 4-tranche escrow (Feature #XXX)
  REFERRAL_TRANCHE_A: 100,       // Tranche A: referred user logs in 3 distinct days
  REFERRAL_TRANCHE_B: 150,       // Tranche B: referred user visits 3 distinct sales
  REFERRAL_TRANCHE_C: 150,       // Tranche C: referred user completes first purchase
  REFERRAL_TRANCHE_D: 100,       // Tranche D: referred user completes trail/self-referral/2nd purchase

  // First-time buyer milestone
  FIRST_PURCHASE_EVER: 50,      // One-time: shopper's very first purchase on platform

  // Haul engagement
  HAUL_POST_LIKES: 5,           // When a haul post reaches 2 likes from other people (once per post, 4 posts a month)

  // Organizer XP — earned by organizer based on community activity
  SALE_PUBLISHED: 10,           // One-time: the organizer's first published sale
  ORG_SHOPPER_SIGNUP: 10,       // When a shopper's first purchase ever is at the organizer's sale
  ORG_HAUL_FROM_SALE: 3,        // When a shopper publishes a haul from organizer's sale
  ORG_FIVE_STAR_REVIEW: 10,     // When organizer receives a 5-star review
  ORG_TRAIL_COMPLETION: 15,     // When a shopper completes the organizer's trail

  // Referral — organizer side
  REFERRAL_ORG_FIRST_SALE: 50,  // Referrer earns when referred organizer posts first sale
  ORGANIZER_REFERRAL_PURCHASE: 500,  // Referrer organizer earns when referred organizer makes external purchase

  // Organizer Referral / Scouting (shopper side — new S627)
  SHOPPER_INTRODUCED_ORGANIZER_CLAIMED: 200,    // Organizer claims storefront via shopper intro
  ORGANIZER_REFERRAL_PRO_UPGRADE: 300,          // Referred organizer upgrades to PRO within 60 days
  ORGANIZER_REFERRAL_QUALITY_TIER: 100,         // One-time: organizer reaches 4.0+ rating
  ORGANIZER_DISCOVERY_MANUAL: 10,               // Shopper manually submits new organizer contact
  SCOUT_LEADERBOARD_SEASONAL_1ST: 250,          // Seasonal leaderboard end reward — 1st place
  SCOUT_LEADERBOARD_SEASONAL_2ND_5TH: 150,     // 2nd–5th place
  SCOUT_LEADERBOARD_SEASONAL_6TH_10TH: 50,     // 6th–10th place

  // Bounties
  BOUNTY_FULFILLMENT_SHOPPER: 25, // Shopper earns for fulfilling a bounty request

  // Feature #397: Crew Invasion — 75 XP per crew member when invasion triggers
  CREW_INVASION: 75,
};

// XP sink costs (per spec Decision 7 — gamedesign S417 full sink table)
export const XP_SINKS = {
  // Organizer sinks
  COUPON_GENERATE: 50,         // Organizer generates $1-off coupon for shoppers
  EARLY_ACCESS_BOOST: 200,     // Organizer presale visibility bump
  BOUNTY_VISIBILITY_BOOST: 50, // Organizer increases fulfillment odds (boostPricing.ts S541)
  LISTINGS_EXTENSION: 250,     // Organizer extends listing tier (avoids $2.99 upgrade)
  EVENT_SPONSORSHIP: 1000,     // Organizer gets exclusive bounties + high visibility (boostPricing.ts S541)

  // Shopper sinks
  COUPON_CLAIM_SHOPPER: 100,   // Shopper spends for $1 off any purchase (1 XP = $0.01, gamedesign S418)
  RARITY_BOOST: 50,            // Shopper gets +2% legendary odds for one sale (boostPricing.ts S541)
  HUNT_PASS_DISCOUNT: 100,     // Shopper gets $1 off Hunt Pass subscription (1 XP = $0.01, gamedesign S418)
  HAUL_VISIBILITY_BOOST: 80,   // Shopper bumps haul post to top of local feed for 2h (D-XP-013, was 10)
  SEASONAL_CHALLENGE_ACCESS: 250, // Shopper unlocks seasonal challenge tier (gamedesign S418)
  GUIDE_PUBLICATION: 100,      // Shopper publishes a collection guide (raised from 50)

  // Cosmetic sinks (permanent — Sage+ only) — D-XP-005 repricing
  CUSTOM_USERNAME_COLOR: 1000,  // Permanent color on username (D-XP-005: 1,000 XP)
  CUSTOM_FRAME_BADGE: 2500,     // Permanent profile frame badge (D-XP-005: 2,500 XP)

  // Phase 2c: New XP Sinks
  CUSTOM_MAP_PIN: 1000,         // Organizer customizes sale map icon with emoji (D-XP-012, was 75)
  PROFILE_SHOWCASE_SLOT_2: 250,  // Shopper unlocks 2nd profile showcase slot — Bronze (D-XP-005: 250 XP)
  PROFILE_SHOWCASE_SLOT_3: 350, // Shopper unlocks 3rd profile showcase slot — Silver (D-XP-005: 350 XP)
  PROFILE_SHOWCASE_SLOT_GOLD: 500, // Shopper unlocks 4th profile showcase slot — Gold (D-XP-005: 500 XP)
  TREASURE_TRAIL_SPONSOR: 150,  // Organizer pays to create a Treasure Trail

  // Phase 2a Social Retention: Explorer's Guild
  CREW_CREATION: 500,   // Shopper creates a named collector crew (S420)
};

// Monthly XP caps (per locked decisions)
export const MONTHLY_XP_CAPS = {
  // VISIT: see VISIT_XP_LIMITS below
  AUCTION: 100,
  HAUL_POST: 60,              // D-XP-008: max 4 haul posts earn XP per calendar month (4 × 15 XP = 60 XP max)
  ORG_HAUL_FROM_SALE: 100,    // Organizer earns max 100 XP/month from shoppers posting hauls (~33 hauls max)
  ORG_FIVE_STAR_REVIEW: 100,  // Organizer: 5-star reviews received
  ORG_TRAIL_COMPLETION: 100,  // Organizer: shoppers completing their trails (the shopper's own award is TRAIL_COMPLETION)
  REFERRAL_SIGNUP: 100,       // Referrer: friends signing up with their code
  BOUNTY_FULFILLMENT_SHOPPER: 100, // Shopper: their item requests being fulfilled
  RSVP: 20,                   // 10 RSVPs a calendar month earn XP (10 x 2 XP)
  CONDITION_RATING: 50,       // Organizer earns max 50 XP/month from condition submissions
  COMMUNITY_VALUATION: 100,   // Max 100 XP/month from price opinions (20 valuations × 5 XP)
  ORGANIZER_CLAIMED_MONTHLY: 1000,  // Max XP from organizer-claimed rewards per month (≈5 organizers) — S627

  // 2026-12-30 (game design): Grandmaster includes a free Hunt Pass, so nothing that costs no money may add up to it
  // quickly. Every number leaves room for a keen real shopper and stays a small part of the 12,000 XP.
  // 3 friends a month logging in on 3 days, or 2 looking round. What is over it waits for the next month and is not lost.
  // Friends who buy pay on top (REFERRAL_FIRST_PURCHASE, tranche C, and D by a second purchase have no cap).
  REFERRAL_ACTIVITY: 300,
  TREASURE_HUNT_SCAN: 300,          // 100 finds at 3 XP: 8 at each of 12 sales
  TREASURE_HUNT_COMPLETION: 200,    // 13 complete hunts, 8 with Hunt Pass
  TRAIL: 450,                       // Stops, stop photos and completion bonuses together: about 7 trails of 4 stops
  CREW_INVASION: 300,               // One invasion every weekend
  APPRAISAL_SELECTED: 200,          // 10 selected appraisals
  PAYMENT_COMPLETED: 300,           // 20 paid hold invoices, 13 with Hunt Pass
  BOUNTY_FULFILLMENT: 250,          // Organizer: 10 requested items sold
  REFERRAL_ORG_FIRST_SALE: 250,     // 5 referred organizers with a first sale
  ORGANIZER_REFERRAL_QUALITY_TIER: 300, // 3 introduced organizers reaching 4.0
};

// Limits on XP for turning up at, looking at or sharing a sale. salesPerDay counts turning up (check-ins, photo station
// scans) apart from looking and sharing (page views, shares); xpPerMonth is for all of them together.
// services/saleVisitXpService.ts applies both.
export const VISIT_XP_LIMITS = { salesPerDay: 2, xpPerMonth: 100 };

// Daily XP caps (exploit prevention)
export const DAILY_XP_CAPS = {
  // Back since 2026-12-30: D-XP-015 dropped it because a clue pays 3 XP, but item scans pay too, every day again
  TREASURE_HUNT_SCAN: 60,     // 20 finds at 3 XP, clues and item scans together
  APPRAISAL_SELECTED: 100,    // Max 100 XP/day from appraisal selections (5 selections × 20 XP) — P0 security fix
};

/**
 * The rank an XP total reaches. Not a member's rank on its own: a rank already held is kept, so never store or show this
 * without the stored rank (effectiveRank and higherRank in lib/explorerRank).
 */
export function getRankForXp(xp: number): ExplorerRank {
  return rankForXp(xp);
}

/**
 * Get minimum XP required for a rank
 */
export function getXpForRank(rank: ExplorerRank): number {
  return RANK_THRESHOLDS[rank];
}

/**
 * Get rank progression info: how much XP to next rank, percentage toward next rank.
 * Pass the member's stored rank as heldRank: progress runs from the rank they hold, never from a lower one.
 */
export function getRankProgress(currentXp: number, heldRank: ExplorerRank = 'INITIATE') {
  const currentRank = higherRank(heldRank, getRankForXp(currentXp));
  const nextRank = (
    Object.keys(RANK_THRESHOLDS) as ExplorerRank[]
  ).find((r) => RANK_THRESHOLDS[r] > RANK_THRESHOLDS[currentRank]);

  if (!nextRank) {
    // Already at GRANDMASTER
    return {
      currentRank,
      nextRank: null,
      currentXp,
      nextRankXp: null,
      progressPct: 100,
    };
  }

  const nextRankThreshold = RANK_THRESHOLDS[nextRank];
  const currentRankThreshold = RANK_THRESHOLDS[currentRank];
  const xpInCurrentRank = currentXp - currentRankThreshold;
  const xpNeededForNextRank = nextRankThreshold - currentRankThreshold;
  const progressPct = Math.max(0, Math.round(
    (xpInCurrentRank / xpNeededForNextRank) * 100
  ));

  return {
    currentRank,
    nextRank,
    currentXp,
    nextRankXp: nextRankThreshold,
    progressPct,
  };
}

/**
 * Check if user has reached daily XP cap for a given type
 * Returns remaining XP that can be awarded today (0 if cap reached)
 */
export async function checkDailyXpCap(
  userId: string,
  type: string,
  tx?: SpendXpTx
): Promise<number> {
  const cap = DAILY_XP_CAPS[type as keyof typeof DAILY_XP_CAPS];
  if (!cap) return Number.MAX_SAFE_INTEGER; // No cap for this type

  try {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
    const todayXp = await client.pointsTransaction.aggregate({
      where: {
        userId,
        type,
        points: { gt: 0 },
        createdAt: {
          gte: today,
        },
      },
      _sum: {
        points: true,
      },
    });

    const awarded = todayXp._sum.points || 0;
    const remaining = Math.max(0, cap - awarded);
    return remaining;
  } catch (error) {
    console.error('[xpService][SECURITY] Cap check failed — failing closed:', error);
    return 0; // Fail closed: return 0 on error to block awards
  }
}

/** The ledger type a monthly cap counts and pays, for the caps whose name is not the ledger type itself. */
const CAP_LEDGER_TYPES: Partial<Record<keyof typeof MONTHLY_XP_CAPS, string>> = {
  AUCTION: 'AUCTION_WIN',
  ORGANIZER_CLAIMED_MONTHLY: 'SHOPPER_INTRODUCED_ORGANIZER_CLAIMED',
};
const capLedgerType = (cap: string): string => CAP_LEDGER_TYPES[cap as keyof typeof MONTHLY_XP_CAPS] ?? cap;

/** The caps that count more than one ledger type. */
const SHARED_CAPS: Partial<Record<keyof typeof MONTHLY_XP_CAPS, Prisma.PointsTransactionWhereInput>> = {
  // A tranche that a purchase released carries that purchase, and does not count
  REFERRAL_ACTIVITY: { type: { in: ['REFERRAL_TRANCHE_A', 'REFERRAL_TRANCHE_B', 'REFERRAL_TRANCHE_D'] }, purchaseId: null },
  TRAIL: { type: { in: ['TRAIL_STOP_CHECKIN', 'TRAIL_COMPLETION'] } },
};

/**
 * Check if user has reached monthly XP cap for a given type
 * Returns remaining XP that can be awarded this month (0 if cap reached)
 * Monthly period is calendar month (1st to last day)
 */
export async function checkMonthlyXpCap(
  userId: string,
  type: string,
  tx?: SpendXpTx
): Promise<number> {
  const cap = MONTHLY_XP_CAPS[type as keyof typeof MONTHLY_XP_CAPS];
  if (!cap) return Number.MAX_SAFE_INTEGER; // No cap for this type

  try {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
    const monthXp = await client.pointsTransaction.aggregate({
      where: {
        userId,
        ...(SHARED_CAPS[type as keyof typeof MONTHLY_XP_CAPS] ?? { type: capLedgerType(type) }),
        points: { gt: 0 }, // what was earned: XP spent under the same name gives no room back
        createdAt: {
          gte: monthStart,
        },
      },
      _sum: {
        points: true,
      },
    });

    const awarded = monthXp._sum.points || 0;
    const remaining = Math.max(0, cap - awarded);
    return remaining;
  } catch (error) {
    console.error('[xpService][SECURITY] Cap check failed — failing closed:', error);
    return 0; // Fail closed: return 0 on error to block awards
  }
}

/** Work to run once withUserXpLock's transaction has committed, such as the rank-up notice. */
const afterCommit = new WeakMap<object, Array<() => Promise<unknown>>>();

/**
 * Runs fn in a transaction that holds this member's XP lock, so "check what they earned, then award" cannot be raced.
 * Do every read and write of fn through the tx it gets, helpers included: one query on the shared client while the lock is
 * held can wait for a connection that only the callers waiting for this lock could give back.
 * Throws when the lock or the work fails, and nothing is written; isBusyDatabaseError (lib/prismaErrors) says when it was
 * only a matter of waiting, and utils/busyAnswer.ts answers the client then.
 */
export async function withUserXpLock<T>(userId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const lockKey = `user-xp:${userId}`;
  const hooks: Array<() => Promise<unknown>> = [];
  const result = await prisma.$transaction(
    async (raw) => {
      const tx = raw as unknown as Prisma.TransactionClient;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      afterCommit.set(tx, hooks);
      return fn(tx);
    },
    { maxWait: 10000, timeout: 20000 }
  );
  for (const hook of hooks) {
    await hook().catch((err) => console.error(`[xpService] after-commit step failed for user ${userId}:`, err));
  }
  return result;
}

/** Why a capped award pays nothing right now, for the member to read. Null while a limit still leaves room. */
export async function xpLimitMessage(userId: string, type: 'TREASURE_HUNT_SCAN' | 'TREASURE_HUNT_COMPLETION', tx?: SpendXpTx): Promise<string | null> {
  const what = type === 'TREASURE_HUNT_SCAN' ? 'treasure hunt scans' : 'finishing treasure hunts';
  if ((await checkMonthlyXpCap(userId, type, tx)) <= 0) {
    return `You reached this month's limit of ${MONTHLY_XP_CAPS[type]} XP for ${what}. It starts fresh next month.`;
  }
  if ((await checkDailyXpCap(userId, type, tx)) <= 0) {
    return `You reached today's limit of ${DAILY_XP_CAPS.TREASURE_HUNT_SCAN} XP for ${what}. You can earn more tomorrow.`;
  }
  return null;
}

type CappedXpContext = NonNullable<Parameters<typeof awardXp>[3]>;
/** At most one award ever of this type for the sale, item or purchase in context. */
type OncePer = 'sale' | 'item' | 'purchase';

/**
 * awardCappedXp for a caller that already holds the member's lock (withUserXpLock): everything goes through its tx, and an
 * error is thrown. With preMultipliedHuntPassXp the caller applied its own multiplier; the result is clamped all the same.
 */
export async function awardCappedXpLocked(
  tx: Prisma.TransactionClient,
  userId: string,
  type: keyof typeof MONTHLY_XP_CAPS & string,
  baseXp: number,
  context?: CappedXpContext,
  once?: OncePer
): Promise<Awaited<ReturnType<typeof awardXp>>> {
  const ledgerType = capLedgerType(type);
  if (once) {
    const subject =
      once === 'sale' ? { saleId: context?.saleId ?? null }
      : once === 'item' ? { itemId: context?.itemId ?? null }
      : { purchaseId: context?.purchaseId ?? null };
    if (await tx.pointsTransaction.findFirst({ where: { userId, type: ledgerType, ...subject }, select: { id: true } })) return null;
  }
  const remaining = Math.min(await checkMonthlyXpCap(userId, type, tx), await checkDailyXpCap(userId, ledgerType, tx));
  if (remaining <= 0) return null;
  const user = context?.preMultipliedHuntPassXp ? null : await tx.user.findUnique({ where: { id: userId }, select: HUNT_PASS_SELECT });
  const xp = Math.min(withHuntPassBonus(user, baseXp), remaining);
  return awardXp(userId, ledgerType, xp, { ...context, preMultipliedHuntPassXp: true }, tx);
}

/**
 * Award XP whose type has a monthly cap in MONTHLY_XP_CAPS (and in DAILY_XP_CAPS, if it is there). The Hunt Pass multiplier
 * is applied first and the result clamped to what is left, so the caps hold for pass holders too. Null when nothing was
 * awarded. Never throws. It takes its own lock, so never call it inside withUserXpLock: awardCappedXpLocked is for that.
 */
export async function awardCappedXp(
  userId: string,
  type: keyof typeof MONTHLY_XP_CAPS & string,
  baseXp: number,
  context?: CappedXpContext,
  once?: OncePer
): Promise<Awaited<ReturnType<typeof awardXp>>> {
  try {
    return await withUserXpLock(userId, (tx) => awardCappedXpLocked(tx, userId, type, baseXp, context, once));
  } catch (error) {
    console.error(`[xpService] Capped ${type} award failed for user ${userId}:`, error);
    return null;
  }
}

/**
 * Award XP to a user for an event
 * Creates PointsTransaction record, updates guildXp and raises explorerRank when a new rank is reached (never lowers it)
 * Updates lastXpActivityAt and xpExpiresAt (D-XP-002)
 * Non-blocking: wraps in try/catch so failures don't break main flow
 * With tx, everything is written through that transaction and an error is thrown, so the caller's work rolls back with it.
 */
export async function awardXp(
  userId: string,
  type: string,
  amount: number,
  context?: {
    saleId?: string;
    itemId?: string;
    referralId?: string;
    couponId?: string;
    purchaseId?: string; // P0 Exploit Fix: link for chargeback claw-back
    description?: string;
    holdUntil?: Date; // P0 Exploit Fix: when this XP becomes spendable
    // Set true when the caller already applied the Hunt Pass multiplier itself
    // (cap-clamped awards, or a custom formula like Treasure Hunt scan). When
    // false/omitted, awardXp() applies the standard 1.5x Hunt Pass multiplier automatically.
    preMultipliedHuntPassXp?: boolean;
    // 2026-11-05 (schema review #9): PointsTransaction.idempotencyKey (unique). An award whose key already exists is
    // "already awarded": no second ledger row and no second guildXp increment; awardXp returns null.
    idempotencyKey?: string;
  },
  tx?: SpendXpTx
): Promise<{ newXp: number; newRank: ExplorerRank; xpAwarded: number; rankIncreased: boolean } | null> {
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  try {
    // Platform Safety #118: Device Fingerprinting — block XP awards to fraud suspects
    const user = await client.user.findUnique({ where: { id: userId } });
    if (user?.fraudSuspect) {
      console.log(`[FRAUD] Blocked XP award to fraudSuspect user ${userId}, type: ${type}, amount: ${amount}`);
      return null;
    }

    // Hunt Pass 1.5x XP multiplier — applied automatically unless the caller
    // already applied it (preMultipliedHuntPassXp: true), e.g. cap-clamped
    // awards or a custom formula like the Treasure Hunt scan helper.
    const finalAmount = context?.preMultipliedHuntPassXp ? amount : withHuntPassBonus(user, amount);

    // Add transaction record. It is written BEFORE the guildXp increment below, so a duplicate idempotency key stops the
    // award before any XP moves.
    try {
      await client.pointsTransaction.create({
        data: {
          userId,
          type,
          points: finalAmount,
          saleId: context?.saleId,
          itemId: context?.itemId,
          purchaseId: context?.purchaseId, // P0 Exploit Fix
          couponId: context?.couponId,
          description: context?.description,
          holdUntil: context?.holdUntil, // P0 Exploit Fix
          ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        },
      });
    } catch (ledgerErr) {
      if (context?.idempotencyKey && isUniqueViolation(ledgerErr, ['idempotencyKey'])) {
        console.log(`[xpService] ${type} already awarded for key ${context.idempotencyKey}; skipping duplicate award.`);
        return null;
      }
      throw ledgerErr;
    }

    // Calculate expiry window (365 days from now for D-XP-002)
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

    // Update User guildXp, lifetime XP earned, and expiry tracking (D-XP-002)
    const updatedUser = await client.user.update({
      where: { id: userId },
      data: {
        guildXp: {
          increment: finalAmount,
        },
        lifetimeXpEarned: {
          increment: finalAmount, // Track total XP ever earned
        },
        lastXpActivityAt: now, // Reset activity timer
        xpExpiresAt: expiresAt, // Recalculate expiry (365 days from now)
        xpExpiryWarned300: false, // Reset warning flags on new activity
        xpExpiryWarned350: false,
      },
    });

    // This may only ever RAISE the stored rank. XP already spent still counts toward it, and so does XP on hold: if its
    // purchase is refunded, the claw-back takes the rank back too (lowerRankAfterClawBack).
    const newRank = effectiveRank(updatedUser);
    const rankIncreased = await raiseStoredRank(userId, newRank, updatedUser, tx);

    return {
      newXp: shownXp(updatedUser.guildXp),
      newRank,
      xpAwarded: finalAmount,
      rankIncreased,
    };
  } catch (error) {
    console.error(`[xpService] Failed to award ${amount} XP to user ${userId}:`, error);
    if (tx) throw error;
    return null;
  }
}

/**
 * Rank-up notification text. Reaching Grandmaster includes the Hunt Pass at no cost. A shopper who is paying for it
 * is told their subscription still renews: nothing is canceled or changed for them automatically.
 */
function rankUpMessage(
  rank: ExplorerRank,
  user: HuntPassUser & {
    huntPassBillingProcessor?: string | null;
    huntPassCancelAtPeriodEnd?: boolean | null;
  }
): string {
  const base = `Congratulations! You've advanced to ${rank} rank. Keep hunting!`;
  if (rank !== 'GRANDMASTER' || !hasRankHuntPass({ ...user, explorerRank: rank })) return base;
  let message = `${base} Hunt Pass is now included with your rank at no cost, for as long as you hold the rank.`;
  if (hasPaidHuntPass(user) && user.huntPassBillingProcessor === 'square' && !user.huntPassCancelAtPeriodEnd) {
    const next = new Date(user.huntPassExpiry!).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    message += ` ${PAID_PASS_STILL_RENEWS} on ${next} until you cancel it on the Hunt Pass page.`;
  }
  return message;
}

const RATCHET_SELECT = {
  ...HUNT_PASS_SELECT,
  huntPassBillingProcessor: true,
  huntPassCancelAtPeriodEnd: true,
} as const;

interface RankNotice { type: 'RANK_UP' | 'RANK_CHANGED'; title: string; body: string; link: string }

/**
 * Tells the member about their rank. Inside withUserXpLock the notice waits for the commit; inside any other transaction it
 * is written with it, so a rollback takes it back too.
 */
async function sendRankNotice(userId: string, { type, title, body, link }: RankNotice, tx?: SpendXpTx): Promise<void> {
  const send = () => createNotification(userId, type, title, body, link, 'OPERATIONAL');
  const hooks = tx ? afterCommit.get(tx) : undefined;
  if (hooks) hooks.push(send);
  else if (tx) await (tx as Prisma.TransactionClient).notification.create({ data: { userId, type, title, body, link, channel: 'OPERATIONAL' } });
  else await send();
}

/**
 * The only writer that raises User.explorerRank as XP is earned or spent: to newRank, never lower. The conditional write
 * means only one caller performs the raise, so the notice goes out exactly once, and that XP taken back since `user` was
 * read raises nothing. spent is what this caller just took off the balance. An account flagged for fraud earns no XP
 * (awardXp) and gets no rank either. byLedger: the caller holds the member's lock and read newRank from the ledger. notice null raises without telling.
 */
async function raiseStoredRank(
  userId: string,
  newRank: ExplorerRank,
  user: Parameters<typeof rankUpMessage>[1],
  tx?: SpendXpTx,
  { spent = 0, byLedger = false, notice }: { spent?: number; byLedger?: boolean; notice?: RankNotice | null } = {}
): Promise<boolean> {
  if (user.fraudSuspect) return false;
  const stored = higherRank(user.explorerRank, null);
  if (higherRank(stored, newRank) === stored) return false;
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  const raised = await client.user.updateMany({
    where: {
      id: userId,
      explorerRank: { in: RANK_ORDER.slice(0, RANK_ORDER.indexOf(newRank)) },
      fraudSuspect: false,
      ...(byLedger ? {} : { OR: [{ guildXp: { gte: RANK_THRESHOLDS[newRank] - spent } }, { lifetimeXpEarned: { gte: RANK_THRESHOLDS[newRank] } }] }),
    },
    data: { explorerRank: newRank },
  });
  if (raised.count !== 1) return false;
  if (notice === null) return true;

  await sendRankNotice(userId, notice ?? {
    type: 'RANK_UP',
    title: `You've reached ${newRank}!`,
    body: rankUpMessage(newRank, user),
    link: newRank === 'GRANDMASTER' ? '/shopper/hunt-pass' : '/shopper/profile',
  }, tx);
  return true;
}

/**
 * Everything a member ever earned and kept, spent or not. lifetimeXpEarned starts in April 2026: for who was here before
 * that, only the ledger knows.
 */
async function earnedByLedger(tx: Prisma.TransactionClient, userId: string): Promise<number> {
  const ledger = await tx.pointsTransaction.aggregate({
    where: { userId, OR: [{ points: { gt: 0 }, type: { not: 'BOOST_REFUND' } }, { type: { in: CLAWBACK_TYPES } }] },
    _sum: { points: true },
  });
  return ledger._sum.points ?? 0;
}

/**
 * The only writer that lowers User.explorerRank, called under the member's XP lock once XP of a purchase was taken back. That
 * XP was never really earned, and neither was a rank that only that XP reached; it would make Grandmaster and its free Hunt
 * Pass a matter of buying, waiting and asking for the money back. Everything else keeps a rank:
 *  - spending and expiry, because spent XP still counts as earned;
 *  - a stored rank above what the XP explained before the claw-back (older members, ranks from before XP was kept).
 * A paid Hunt Pass is a matter of its own columns and is not touched; the one included with Grandmaster ends with the rank.
 * `user` is the member after the claw-back, xpBefore what counted toward their rank before it (xpTowardRank) and taken what
 * was taken back. Before and after are measured the same way, the ledger included, so a second refund lowers a rank that the
 * first one left standing.
 */
async function lowerRankAfterClawBack(
  tx: Prisma.TransactionClient,
  userId: string,
  user: HuntPassUser,
  xpBefore: number,
  taken: number,
  what: 'refunded' | 'charged back'
): Promise<void> {
  const stored = higherRank(user.explorerRank, null);
  const lowerThanStored = (xp: number) => RANK_ORDER.indexOf(rankForXp(xp)) < RANK_ORDER.indexOf(stored);
  if (!lowerThanStored(xpTowardRank(user))) return;
  const ledger = await earnedByLedger(tx, userId);
  const earned = Math.max(xpTowardRank(user), ledger);
  if (!lowerThanStored(earned) || lowerThanStored(Math.max(xpBefore, ledger + taken))) return;
  const rank = rankForXp(earned);
  await tx.user.update({ where: { id: userId }, data: { explorerRank: rank } });

  const passEnded = hasHuntPass(user) && !hasHuntPass({ ...user, explorerRank: rank });
  await sendRankNotice(userId, {
    type: 'RANK_CHANGED',
    title: `Your rank is now ${rank}`,
    body: `A purchase that earned you XP was ${what}, so its XP and the rank it brought went back.${passEnded ? ' The Hunt Pass that came with Grandmaster ended with it.' : ''}`,
    link: passEnded ? '/shopper/hunt-pass' : '/shopper/ranks',
  }, tx);
}

/**
 * P0 Exploit Fix: Get user's spendable XP (guildXp minus any XP on hold)
 * XP on hold: purchases (72-hour hold), Hunt Pass churn (30-day post-cancel hold)
 */
export async function getSpendableXp(userId: string, tx?: SpendXpTx): Promise<number> {
  // Optional tx, same as spendXp: read inside the caller's transaction (after it locked the member's row).
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  try {
    const user = await client.user.findUnique({
      where: { id: userId },
      select: { guildXp: true },
    });

    if (!user) return 0;

    // Find all XP transactions still on hold (holdUntil in the future)
    const onHold = await client.pointsTransaction.aggregate({
      where: {
        userId,
        holdUntil: {
          gt: new Date(), // Still on hold
        },
      },
      _sum: {
        points: true,
      },
    });

    const heldXp = onHold._sum.points || 0;
    const spendable = Math.max(0, user.guildXp - heldXp);

    return spendable;
  } catch (error) {
    console.error(`[xpService] Failed to get spendable XP for user ${userId}:`, error);
    return 0; // Fail safe: return 0 (user gets error)
  }
}

/**
 * Spend XP from a user's balance (for sinks)
 * Returns true if successful, false if insufficient spendable XP
 * P0 Exploit Fix: Checks holdUntil restrictions (72h for chargebacks, 30d for HP churn)
 */
// Prisma v5: prisma is $extends-wrapped, so the client `prisma.$transaction(cb)` hands to
// `cb` is the EXTENDED transaction flavor (Omit<typeof prisma, ITXClientDenyList>), which is
// NOT assignable to the plain `Prisma.TransactionClient`. Accept either so every call site
// (base prisma, a raw tx, or an extended interactive-transaction tx) type-checks. Same pattern
// as itemStockService.ts sellItemUnits (Prisma v5 pitfall, confirmed via CI).
type SpendXpTx =
  | Prisma.TransactionClient
  | Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

export async function spendXp(
  userId: string,
  amount: number,
  sinkType: string,
  context?: {
    saleId?: string;
    description?: string;
  },
  tx?: SpendXpTx
): Promise<boolean> {
  // Optional tx: pass an interactive-transaction client so a caller can fold the XP spend
  // into a larger atomic transaction (e.g. XP-spend + dependent-record-creation must both
  // succeed or both roll back — 2026-08-07 data-integrity audit finding, couponController.ts).
  // Defaults to the module-level prisma singleton, preserving every existing call site.
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  try {
    // Atomic check-and-decrement: WHERE clause prevents overdraft
    const result = await client.user.updateMany({
      where: {
        id: userId,
        guildXp: { gte: amount }, // Only succeeds if balance is sufficient
      },
      data: {
        guildXp: { decrement: amount },
      },
    });

    if (result.count === 0) {
      return false; // Insufficient balance (atomic check failed)
    }

    // Fetch the updated user for the rank check below
    const updatedUser = await client.user.findUnique({
      where: { id: userId },
      select: RATCHET_SELECT,
    });
    if (!updatedUser) return false;

    // Create negative transaction record
    await client.pointsTransaction.create({
      data: {
        userId,
        type: sinkType,
        points: -amount, // Negative = spend
        saleId: context?.saleId,
        description: context?.description,
      },
    });

    // Spending XP never demotes (gamedesign S417 decision #14). Same rule as awardXp:
    // a stored rank that lags the XP earned is raised to what it had reached before this spend.
    await raiseStoredRank(userId, effectiveRank({ ...updatedUser, guildXp: updatedUser.guildXp + amount }), updatedUser, tx, { spent: amount });

    return true;
  } catch (error) {
    console.error(`[xpService] Failed to spend ${amount} XP for user ${userId}:`, error);
    return false;
  }
}

/**
 * Give back XP that was spent, such as a refunded boost. Only the spendable balance comes back: spending never lowered
 * lifetimeXpEarned or the rank, so neither is touched, and the Hunt Pass multiplier never applies. Pass the caller's tx:
 * an error is thrown, so the caller's transaction rolls back.
 */
export async function refundSpentXp(
  userId: string,
  amount: number,
  type: string,
  description: string,
  tx?: SpendXpTx
): Promise<void> {
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  await client.user.update({ where: { id: userId }, data: { guildXp: { increment: amount } } });
  await client.pointsTransaction.create({ data: { userId, type, points: amount, description } });
}

/**
 * Get XP leaderboard — top users by guildXp
 */
export async function getLeaderboard(limit: number = 50) {
  try {
    const topUsers = await prisma.user.findMany({
      where: {
        guildXp: { gt: 0 },
        ...goodStandingWhere(), // as on every other board, so comparing two boards shows nobody's flag
      },
      select: {
        name: true,
        notificationPrefs: true, // read for the public-name choice only, never sent
        ...RANK_SELECT, // read for the rank, never sent
      },
      orderBy: {
        guildXp: 'desc',
      },
      take: limit,
    });

    const entries = topUsers.map((user, index) => ({
      rank: index + 1,
      userName: publicMemberLabel(user.name, user.notificationPrefs),
      guildXp: user.guildXp,
      explorerRank: effectiveRank(user),
    }));

    return {
      entries,
      lastUpdated: new Date().toISOString(),
    };
  } catch (error) {
    console.error('[xpService] Failed to fetch leaderboard:', error);
    return { entries: [], lastUpdated: new Date().toISOString() };
  }
}

/**
 * Season boundary hook (called by jobs/seasonalResetJob.ts on Jan 1 UTC).
 *
 * REDESIGNED 2026-09-29: this NO LONGER lowers anyone's rank and writes nothing. The old version
 * dropped stored explorerRank to SEASONAL_RESET_FLOOR without touching guildXp, but awardXp()
 * recomputed rank from guildXp on every award, so demoted members snapped back at their next XP
 * event and the seasonal board could not be trusted. Ranks are permanent milestones (gamedesign
 * S417 decision #14); the season is a separate score, XP earned since Jan 1 UTC, computed from the
 * PointsTransaction ledger by services/seasonStandingsService.ts, which starts at zero on its own.
 *
 * Kept as an exported function so the job and any manual caller keep working. SEASONAL_RESET_FLOOR
 * is retained (unused) for reference to the retired design.
 */
export async function applySeasonalReset() {
  const seasonStart = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
  console.log(
    `[xpService] Season boundary ${seasonStart.toISOString()}: ranks are permanent, no demotion applied. ` +
      `The seasonal board ranks XP earned since this date.`
  );
}

/**
 * D-XP-002: Check if user is exempt from XP expiry
 * Grandmaster+ (lifetime XP earned >= 5000) never expires
 */
export async function isXpExpiryExempt(userId: string): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { lifetimeXpEarned: true },
    });

    if (!user) return false;
    return user.lifetimeXpEarned >= 5000; // Grandmaster+ exemption
  } catch (error) {
    console.error(`[xpService] Failed to check XP expiry exemption for user ${userId}:`, error);
    return false;
  }
}

/**
 * Get user's XP profile for dashboard display
 * Returns: { guildXp, spendableXp, explorerRank, huntPassActive, huntPassExpiry, rankProgress }
 * guildXp is the balance; rankProgress.currentXp is the XP earned toward the next rank (spent XP included).
 * Holds, early access and the other perks read the stored rank, so a stored rank that lags is raised here first. No
 * notification: opening a page is not reaching a rank.
 */
export async function getUserXpProfile(userId: string) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        ...HUNT_PASS_SELECT,
      },
    });

    if (!user) return null;

    const rank = effectiveRank(user);
    await raiseStoredRank(userId, rank, user, undefined, { notice: null });
    const nextRank = RANK_ORDER[RANK_ORDER.indexOf(rank) + 1] ?? null;
    const spendable = await getSpendableXp(userId);

    return {
      guildXp: shownXp(user.guildXp),
      spendableXp: spendable,
      explorerRank: rank,
      huntPassActive: user.huntPassActive,
      huntPassExpiry: user.huntPassExpiry,
      ...huntPassFields(user),
      rankProgress: {
        currentXp: xpTowardRank(user),
        nextRankXp: nextRank ? RANK_THRESHOLDS[nextRank] : null,
        nextRank,
      },
    };
  } catch (error) {
    console.error('[xpService] Failed to fetch user XP profile:', error);
    return null;
  }
}

/**
 * Hunt Pass XP Multiplier Helper
 * Applies 1.5x multiplier if user has active Hunt Pass
 * Used by item purchase XP awards and other Hunt Pass benefits
 */
export async function applyHuntPassMultiplier(userId: string, baseXp: number): Promise<number> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: HUNT_PASS_SELECT,
    });

    // Paid, trial or included with Grandmaster
    return withHuntPassBonus(user, baseXp);
  } catch (error) {
    console.error(`[xpService] Failed to apply Hunt Pass multiplier for user ${userId}:`, error);
    return baseXp;
  }
}

/**
 * Rank-Based XP Multiplier for Treasure Hunt Scans
 * Ranger+ get bonus multipliers on TREASURE_HUNT_SCAN awards
 * INITIATE/SCOUT: 1x (12 XP), RANGER: 1.5x (18 XP), SAGE: 1.75x (21 XP), GRANDMASTER: 2x (24 XP)
 */
export function getRankXpMultiplier(rank: ExplorerRank): number {
  switch (rank) {
    case 'GRANDMASTER':
      return 2.0;
    case 'SAGE':
      return 1.75;
    case 'RANGER':
      return 1.5;
    case 'SCOUT':
    case 'INITIATE':
    default:
      return 1.0;
  }
}

/**
 * Treasure Hunt clue scan XP — combines rank multiplier with Hunt Pass +10% bonus.
 * Fetches Hunt Pass status fresh from the DB (does not trust a passed-in cached value).
 * Callers must pass { preMultipliedHuntPassXp: true } to awardXp() when using this value,
 * since the Hunt Pass adjustment is already applied here.
 * Inside withUserXpLock pass its tx: a second connection asked for while the lock is held waits for the callers that wait
 * for that very lock.
 */
export async function computeTreasureHuntScanXp(userId: string, rank: ExplorerRank, tx?: SpendXpTx): Promise<number> {
  const baseXp = XP_AWARDS.TREASURE_HUNT_SCAN;
  let multiplied = Math.round(baseXp * getRankXpMultiplier(rank));
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;

  try {
    const user = await client.user.findUnique({
      where: { id: userId },
      select: HUNT_PASS_SELECT,
    });

    multiplied = Math.round(baseXp * getRankXpMultiplier(higherRank(rank, effectiveRank(user))));
    if (hasHuntPass(user)) {
      multiplied = Math.round(multiplied * 1.1);
    }
  } catch (error) {
    if (tx) throw error; // a failed statement ends the caller's transaction, so there is nothing to carry on with
    console.error(`[xpService] Failed to check Hunt Pass status for Treasure Hunt scan XP, user ${userId}:`, error);
  }

  return multiplied;
}

/**
 * Check and award streak milestone bonuses
 * Gamedesign S417 decision #10: daily streak milestones (5/10/20 days) removed.
 * Replaced by weekly cadence: 7-day active week bonus (STREAK_7DAY_BONUS = 100 XP, once/month)
 * and 30-day anniversary (ANNIVERSARY_30DAY = 250 XP, once/month).
 * This function now awards STREAK_7DAY_BONUS when user hits 7 active days in a calendar month.
 * ANNIVERSARY_30DAY is wired separately in jobs/anniversaryXpJob.ts (daily cron,
 * checks User.createdAt tenure against 30-day multiples) — no longer deferred.
 *
 * DORMANT as of 2026-08-08 (roadmap #281 fix, gamedesign decision + correction in
 * claude_docs/feature-notes/gamedesign-decisions-2026-08-08.md -- READ THE CORRECTION, not
 * just the first entry): the real target for this bonus is a genuine 7-CONSECUTIVE-DAY visit
 * streak (daily granularity, breaks on a missed day), capped to award once per month -- NOT
 * "7 non-consecutive active days somewhere in a calendar month" (an earlier, wrong read of
 * this function's own `activeMonthDays` parameter name, corrected same-day after checking the
 * actual user-facing copy at pages/shopper/guild-primer.tsx:403, "7-day streak bonus...
 * Active week completion"). Its only caller (streakService.ts's recordVisit) was passing an
 * unrelated consecutive-WEEKEND-visit counter (weekly granularity, a different feature) --
 * wrong either way, so that call was removed. Nothing calls this function right now. Stays
 * dormant/uncallable until a real daily-granularity consecutive-streak tracker is built (a
 * schema addition -- no such field exists on User or elsewhere today -- flagged to
 * findasale-architect) and wired in as the caller. Rename `activeMonthDays` to something like
 * `consecutiveDayStreak` when that lands, so the parameter name stops being misleading.
 */
export async function checkStreakMilestones(
  userId: string,
  activeMonthDays: number
): Promise<void> {
  // Award the 7-day streak bonus once per calendar month
  if (activeMonthDays === 7) {
    try {
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

      const existingBonus = await prisma.pointsTransaction.findFirst({
        where: {
          userId,
          type: 'STREAK_7DAY_BONUS',
          createdAt: { gte: monthStart },
        },
      });

      if (!existingBonus) {
        await awardXp(userId, 'STREAK_7DAY_BONUS', XP_AWARDS.STREAK_7DAY_BONUS, {
          description: '7-day active week bonus',
        });
      }
    } catch (error) {
      console.error(`[xpService] Failed to award 7-day streak bonus for user ${userId}:`, error);
    }
  }
}

/**
 * Check if user has already earned trail completion bonus
 * Returns true if XP has already been awarded for this trail
 */
export async function hasEarnedTrailBonus(userId: string, trailId: string): Promise<boolean> {
  try {
    const existing = await prisma.pointsTransaction.findFirst({
      where: {
        userId,
        type: 'TRAIL_COMPLETION', // Match the actual type used by trailController
        description: { contains: trailId },
      },
    });
    return !!existing;
  } catch (error) {
    console.error('[xpService] Failed to check trail bonus:', error);
    return false;
  }
}

/**
 * P0 Exploit Fix: Mark XP earned during HP subscription for settlement hold on cancellation
 * Called when user cancels Hunt Pass subscription
 * XP earned while HP was active will be held for 30 days after cancellation
 * to prevent HP churn exploit (buy HP, farm XP at 1.5x, cancel, redeem)
 */
export async function markHuntPassCancellation(userId: string): Promise<void> {
  try {
    // Record the cancellation timestamp on the user
    await prisma.user.update({
      where: { id: userId },
      data: {
        huntPassCancelledAt: new Date(),
      },
    });

    console.log(`[xpService] Hunt Pass cancellation recorded for user ${userId}`);
  } catch (error) {
    console.error(
      `[xpService] Failed to record Hunt Pass cancellation for user ${userId}:`,
      error
    );
  }
}

/**
 * P0 Exploit Fix: Check if XP from HP-earned window is still on hold post-cancellation
 * Called before allowing XP redemption
 * If user cancelled HP within last 30 days, hold any XP earned during their HP subscription
 */
export async function applyHuntPassChurnHold(
  userId: string,
  xpAmount: number
): Promise<Date | null> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        huntPassCancelledAt: true,
        huntPassActive: true,
        huntPassExpiry: true,
      },
    });

    if (!user || !user.huntPassCancelledAt) {
      return null; // No hold needed
    }

    // Check if cancellation was within last 30 days
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    if (user.huntPassCancelledAt < thirtyDaysAgo) {
      return null; // Cancellation was >30 days ago, hold expired
    }

    // Apply 30-day hold from cancellation date
    const holdUntil = new Date(user.huntPassCancelledAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    return holdUntil;
  } catch (error) {
    console.error(
      `[xpService] Failed to check Hunt Pass churn hold for user ${userId}:`,
      error
    );
    // Fail closed: apply a 30-day hold from now so user cannot spend until DB recovers
    return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  }
}

/**
 * What a claw-back took off lifetimeXpEarned, or a restore put back, is noted on its ledger row. It can be less than the
 * points of the row: lifetimeXpEarned stops at 0, and older claw-backs never say so because they didn't touch it.
 */
const lifetimeNote = (amount: number) => `(lifetime XP: ${amount})`;
const lifetimeMoved = (row: { description?: string | null }): number =>
  Number(row.description?.match(/\(lifetime (?:XP: |[+-])(\d+)\)/)?.[1] ?? 0);

/**
 * P0 Exploit Fix: Claw back XP earned from a disputed purchase
 * Called when charge.dispute.created webhook fires
 * Takes the purchase's XP out of the balance and out of lifetimeXpEarned (never below 0), the total ranks are read from.
 * A rank that only this XP reached goes too (lowerRankAfterClawBack), and comes back when the dispute is won.
 */
export async function clawBackChargebackXp(
  purchaseId: string,
  userId: string
): Promise<number> {
  return takeBackPurchaseXp(purchaseId, userId, 'CHARGEBACK_XP_CLAWBACK', 'Chargeback dispute').catch((error) => {
    console.error(`[xpService] Failed to claw back XP for purchase ${purchaseId}:`, error);
    return 0;
  });
}

/** Ledger type of the XP taken back because the whole payment was refunded. Nothing ever restores it. */
export const REFUND_XP_CLAWBACK = 'REFUND_XP_CLAWBACK';
/** Ledger type of the share of the purchase XP taken back because part of the payment was refunded. */
export const PARTIAL_REFUND_XP_CLAWBACK = 'PARTIAL_REFUND_XP_CLAWBACK';

/** Everyone who earned XP from a purchase: the shopper, and also whoever referred them or sold to them. */
export async function xpEarnersOfPurchase(purchaseId: string): Promise<string[]> {
  const rows = await prisma.pointsTransaction.findMany({
    where: { purchaseId, points: { gt: 0 } },
    select: { userId: true },
    distinct: ['userId'],
  });
  return rows.map((row) => row.userId);
}

/**
 * This member's awards that match `where`, oldest first: the ones that stand, and the ones a full refund took back
 * (REFUND_XP_CLAWBACK on the same purchase). For a reward that is paid once: one that was taken back can be earned again.
 */
export async function awardsAfterRefunds(
  userId: string,
  where: Prisma.PointsTransactionWhereInput,
  tx?: SpendXpTx
): Promise<{ standing: Array<{ purchaseId: string | null }>; takenBack: Array<{ purchaseId: string | null }> }> {
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  const awards = await client.pointsTransaction.findMany({
    where: { ...where, userId, points: { gt: 0 } },
    select: { purchaseId: true },
    orderBy: { createdAt: 'asc' },
  });
  const purchaseIds = awards.flatMap((award) => (award.purchaseId ? [award.purchaseId] : []));
  const refunds = purchaseIds.length === 0 ? [] : await client.pointsTransaction.findMany({
    where: { userId, type: REFUND_XP_CLAWBACK, purchaseId: { in: purchaseIds } },
    select: { purchaseId: true },
  });
  const refunded = new Set(refunds.map((row) => row.purchaseId));
  const isTakenBack = (award: { purchaseId: string | null }) => award.purchaseId !== null && refunded.has(award.purchaseId);
  return { standing: awards.filter((award) => !isTakenBack(award)), takenBack: awards.filter(isTakenBack) };
}

/**
 * Takes back what a refunded payment earned. XP belongs to the payment, not to one row of its cart:
 *  - refunded in full, or less than $1 of it left: everything, from everyone who earned it, and what a referrer earned by it
 *    can be earned again by another purchase;
 *  - refunded in part: the same share of the buyer's PURCHASE_COMPLETED XP. The rewards for a real purchase stay, since one
 *    was made.
 * A payment in a dispute has its own claw-back. A rank that only this XP reached goes back with it (lowerRankAfterClawBack).
 * Call it after the refund is recorded. Never throws.
 */
export async function takeBackRefundedPurchaseXp(purchaseId: string): Promise<void> {
  try {
    const purchase = await prisma.purchase.findUnique({
      where: { id: purchaseId },
      select: { userId: true, squarePaymentId: true, stripePaymentIntentId: true },
    });
    if (!purchase) return;
    const payment = purchase.squarePaymentId
      ? { squarePaymentId: purchase.squarePaymentId }
      : purchase.stripePaymentIntentId
        ? { stripePaymentIntentId: purchase.stripePaymentIntentId }
        : { id: purchaseId };
    const rows = await prisma.purchase.findMany({ where: payment, select: { id: true, status: true, amount: true, refundedAmount: true } });
    if (rows.some((row) => row.status === 'DISPUTED')) return;
    const refunded = rows.reduce((sum, row) => sum + refundedCents(row), 0);
    if (refunded <= 0 && !rows.some((row) => row.status === 'REFUNDED')) return;

    const kept = rows.filter((row) => ['PAID', 'REFUNDING'].includes(row.status)).reduce((sum, row) => sum + keptCents(row), 0);
    const buyerId = purchase.userId;
    if (kept >= MIN_PURCHASE_CENTS) {
      if (!buyerId) return;
      for (const { id } of rows) await takeBackPurchaseXp(id, buyerId, PARTIAL_REFUND_XP_CLAWBACK, 'Partial refund', { share: refunded / (refunded + kept) });
      return;
    }
    for (const { id } of rows) {
      for (const userId of await xpEarnersOfPurchase(id)) {
        await takeBackPurchaseXp(id, userId, REFUND_XP_CLAWBACK, 'Refund', { buyerId });
      }
    }
    // It is no second purchase any more either (services/referralTrancheService.ts recordPurchase)
    if (buyerId) {
      await prisma.referralTranche.updateMany({
        where: { referredUserId: buyerId, secondPurchaseId: { in: rows.map((row) => row.id) } },
        data: { secondPurchaseId: null },
      });
    }
  } catch (error) {
    console.error(`[xpService] Failed to take back the XP of refunded purchase ${purchaseId}:`, error);
  }
}

/** A referrer whose reward for this buyer's purchase was taken back can earn it again: the daily jobs look for these marks. */
async function reopenReferralRewards(tx: Prisma.TransactionClient, referrerId: string, buyerId: string, taken: Set<string>): Promise<void> {
  const where = { referrerId, referredUserId: buyerId };
  if (taken.has('REFERRAL_TRANCHE_C')) await tx.referralTranche.updateMany({ where, data: { trancheCReleasedAt: null } });
  if (taken.has('REFERRAL_TRANCHE_D')) await tx.referralTranche.updateMany({ where, data: { trancheDReleasedAt: null } });
  if (taken.has('REFERRAL_FIRST_PURCHASE')) await tx.referralReward.updateMany({ where, data: { redeemedAt: null } });
  if (taken.has('ORGANIZER_REFERRAL_PURCHASE')) {
    await tx.organizerReferral.updateMany({ where: { referrerId, refereeId: buyerId }, data: { status: 'PENDING' } });
  }
}

/**
 * Takes out what is still out there of the XP this member earned from this purchase, and notes it in the ledger. With share,
 * only that share of its PURCHASE_COMPLETED XP, less what earlier partial refunds took.
 */
async function takeBackPurchaseXp(
  purchaseId: string,
  userId: string,
  type: string,
  why: string,
  { share, buyerId }: { share?: number; buyerId?: string | null } = {}
): Promise<number> {
  const removed = await withUserXpLock(userId, async (tx) => {
    // Every XP row of this purchase, earlier claw-backs and restores included, so the sum is what is still out there.
    const rows = await tx.pointsTransaction.findMany({ where: { purchaseId, userId }, select: { type: true, points: true } });
    const sumOf = (picked: typeof rows) => picked.reduce((sum, row) => sum + row.points, 0);
    let total = sumOf(rows);
    if (share !== undefined) {
      const due = Math.round(sumOf(rows.filter((row) => row.type === 'PURCHASE_COMPLETED')) * share);
      total = Math.min(total, due + sumOf(rows.filter((row) => row.type === PARTIAL_REFUND_XP_CLAWBACK)));
    }
    if (total <= 0) return 0;

    // The first update locks the row, so the totals it gives back hold until the last one.
    const user = await tx.user.update({
      where: { id: userId },
      data: { guildXp: { decrement: total } },
      select: HUNT_PASS_SELECT,
    });
    const lifetime = Math.min(total, Math.max(0, user.lifetimeXpEarned));
    if (lifetime > 0) {
      await tx.user.update({ where: { id: userId }, data: { lifetimeXpEarned: { decrement: lifetime } } });
    }
    await tx.pointsTransaction.create({
      data: {
        userId,
        type, // Audit record for reverse
        points: -total,
        purchaseId,
        description: `${why}: XP reversed from purchase ${purchaseId} ${lifetimeNote(lifetime)}`,
      },
    });
    await lowerRankAfterClawBack(
      tx,
      userId,
      { ...user, lifetimeXpEarned: user.lifetimeXpEarned - lifetime },
      xpTowardRank({ ...user, guildXp: user.guildXp + total }),
      total,
      type === 'CHARGEBACK_XP_CLAWBACK' ? 'charged back' : 'refunded'
    );
    if (buyerId) await reopenReferralRewards(tx, userId, buyerId, new Set(rows.filter((row) => row.points > 0).map((row) => row.type)));
    return total;
  });

  console.log(
    removed > 0
      ? `[xpService] Took back ${removed} XP from user ${userId} for purchase ${purchaseId} (${type})`
      : `[xpService] No XP to take back for purchase ${purchaseId}`
  );
  return removed;
}

/**
 * Reverse a chargeback XP claw-back after the dispute is WON (2026-09-30). Adds back exactly what
 * clawBackChargebackXp removed for this purchase (its CHARGEBACK_XP_CLAWBACK ledger rows, minus anything already
 * restored), from the balance and, where the claw-back row says so, from lifetimeXpEarned. Writes a
 * CHARGEBACK_XP_RESTORE ledger row tagged with the dispute id, and a rank that went with the XP comes back with it.
 * Idempotent: a second call finds nothing left to restore. The caller (squareRefundService) also guards it with a run-once dispute step
 * key. Throws on database errors so the webhook retries; returns the XP restored.
 */
export async function restoreChargebackXp(
  purchaseId: string,
  userId: string,
  disputeId: string
): Promise<number> {
  const restored = await withUserXpLock(userId, async (tx) => {
    const rows = await tx.pointsTransaction.findMany({
      where: { purchaseId, userId, type: { in: ['CHARGEBACK_XP_CLAWBACK', 'CHARGEBACK_XP_RESTORE'] } },
      select: { type: true, points: true, description: true },
    });
    // Claw-backs add, restores take off.
    const left = (amount: (row: (typeof rows)[number]) => number) =>
      rows.reduce((sum, row) => sum + (row.type === 'CHARGEBACK_XP_CLAWBACK' ? amount(row) : -amount(row)), 0);
    const toRestore = left((row) => Math.abs(row.points));
    if (toRestore <= 0) return 0;
    const lifetime = Math.max(0, left(lifetimeMoved));

    const user = await tx.user.update({
      where: { id: userId },
      data: {
        guildXp: { increment: toRestore },
        ...(lifetime > 0 ? { lifetimeXpEarned: { increment: lifetime } } : {}),
      },
      select: RATCHET_SELECT,
    });
    await tx.pointsTransaction.create({
      data: {
        userId,
        type: 'CHARGEBACK_XP_RESTORE',
        points: toRestore,
        purchaseId,
        description: `Chargeback dispute ${disputeId} won: XP restored for purchase ${purchaseId} ${lifetimeNote(lifetime)}`,
      },
    });
    // By the ledger too, as lowerRankAfterClawBack went by it
    const rank = higherRank(effectiveRank(user), rankForXp(await earnedByLedger(tx, userId)));
    await raiseStoredRank(userId, rank, user, tx, {
      byLedger: true,
      notice: {
        type: 'RANK_CHANGED',
        title: `Your rank is ${rank} again`,
        body: 'The dispute about a purchase that earned you XP is settled, so its XP and your rank are back.',
        link: '/shopper/ranks',
      },
    });
    return toRestore;
  });
  if (restored > 0) {
    console.log(`[xpService] Restored ${restored} XP to user ${userId} for purchase ${purchaseId} (dispute ${disputeId} won)`);
  }
  return restored;
}
