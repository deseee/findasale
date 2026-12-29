import { ExplorerRank, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { createNotification } from './notificationService';
import { publicMemberLabel } from '../utils/publicDisplayName';
import { hasHuntPass, hasPaidHuntPass, huntPassFields } from '../lib/huntPass';
import { isUniqueViolation } from '../utils/uniqueViolation'; // 2026-11-05: PointsTransaction.idempotencyKey

/**
 * XP Service — Single source of truth for all Explorer's Guild XP logic
 * Manages XP awards, rank calculations, sinks, and leaderboards
 * Phase 2a: Core gamification engine
 */

// Rank XP thresholds — cumulative XP required to reach each rank
export const RANK_THRESHOLDS: Record<ExplorerRank, number> = {
  INITIATE: 0,
  SCOUT: 500,
  RANGER: 2000,
  SAGE: 5000,
  GRANDMASTER: 12000,
};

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
  RSVP: 2, // Feature #154: Shopper RSVPs to sale (capped 10/month)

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
  HAUL_POST_LIKES: 5,           // When shopper's haul post hits 10+ likes (once per post)

  // Organizer XP — earned by organizer based on community activity
  SALE_PUBLISHED: 10,           // Each time organizer publishes a sale
  ORG_SHOPPER_SIGNUP: 10,       // When a new shopper signs up to organizer's sale
  ORG_HAUL_FROM_SALE: 3,        // When a shopper publishes a haul from organizer's sale
  ORG_FIVE_STAR_REVIEW: 10,     // When organizer receives a 5-star review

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
  RSVP: 10,                   // Max 10 XP from RSVPs per calendar month
  CONDITION_RATING: 50,       // Organizer earns max 50 XP/month from condition submissions
  COMMUNITY_VALUATION: 100,   // Max 100 XP/month from price opinions (20 valuations × 5 XP)
  ORGANIZER_CLAIMED_MONTHLY: 1000,  // Max XP from organizer-claimed rewards per month (≈5 organizers) — S627
};

// Visit XP limits: at most this many sales earn it per UTC day, and at most this much XP from visits per calendar month.
// The same numbers POST /api/sales/:id/visit applies; both routes write VISIT rows, so they share the limits.
export const VISIT_XP_LIMITS = { salesPerDay: 2, xpPerMonth: 100 };

// Daily XP caps (exploit prevention)
export const DAILY_XP_CAPS = {
  // TREASURE_HUNT_SCAN cap removed — D-XP-015: at 3 XP/scan not farmable; unique-clue gate is sufficient
  // TREASURE_HUNT_COMPLETION cap removed — D-XP-015: at 15 XP/hunt not farmable
  APPRAISAL_SELECTED: 100,    // Max 100 XP/day from appraisal selections (5 selections × 20 XP) — P0 security fix
};

/**
 * Calculate which rank a user should hold based on cumulative XP
 */
export function getRankForXp(xp: number): ExplorerRank {
  if (xp >= RANK_THRESHOLDS.GRANDMASTER) return 'GRANDMASTER';
  if (xp >= RANK_THRESHOLDS.SAGE) return 'SAGE';
  if (xp >= RANK_THRESHOLDS.RANGER) return 'RANGER';
  if (xp >= RANK_THRESHOLDS.SCOUT) return 'SCOUT';
  return 'INITIATE';
}

const RANK_ORDER: ExplorerRank[] = ['INITIATE', 'SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'];

/** The higher of two ranks; a missing rank counts as INITIATE. */
export function higherRank(a: ExplorerRank | null | undefined, b: ExplorerRank): ExplorerRank {
  return a && RANK_ORDER.indexOf(a) > RANK_ORDER.indexOf(b) ? a : b;
}

/**
 * Get minimum XP required for a rank
 */
export function getXpForRank(rank: ExplorerRank): number {
  return RANK_THRESHOLDS[rank];
}

/**
 * Get rank progression info: how much XP to next rank, percentage toward next rank
 */
export function getRankProgress(currentXp: number) {
  const currentRank = getRankForXp(currentXp);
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
  const progressPct = Math.round(
    (xpInCurrentRank / xpNeededForNextRank) * 100
  );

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
  type: string
): Promise<number> {
  const cap = DAILY_XP_CAPS[type as keyof typeof DAILY_XP_CAPS];
  if (!cap) return Number.MAX_SAFE_INTEGER; // No cap for this type

  try {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const todayXp = await prisma.pointsTransaction.aggregate({
      where: {
        userId,
        type,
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

/**
 * Check if user has reached monthly XP cap for a given type
 * Returns remaining XP that can be awarded this month (0 if cap reached)
 * Monthly period is calendar month (1st to last day)
 */
export async function checkMonthlyXpCap(
  userId: string,
  type: string
): Promise<number> {
  const cap = MONTHLY_XP_CAPS[type as keyof typeof MONTHLY_XP_CAPS];
  if (!cap) return Number.MAX_SAFE_INTEGER; // No cap for this type

  try {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    monthStart.setUTCHours(0, 0, 0, 0);

    const monthXp = await prisma.pointsTransaction.aggregate({
      where: {
        userId,
        type,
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

/**
 * Award XP to a user for an event
 * Creates PointsTransaction record and updates guildXp + explorerRank
 * Updates lastXpActivityAt and xpExpiresAt (D-XP-002)
 * Non-blocking: wraps in try/catch so failures don't break main flow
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
  }
): Promise<{ newXp: number; newRank: ExplorerRank; xpAwarded: number; rankIncreased: boolean } | null> {
  try {
    // Platform Safety #118: Device Fingerprinting — block XP awards to fraud suspects
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user?.fraudSuspect) {
      console.log(`[FRAUD] Blocked XP award to fraudSuspect user ${userId}, type: ${type}, amount: ${amount}`);
      return null;
    }

    // Hunt Pass 1.5x XP multiplier — applied automatically unless the caller
    // already applied it (preMultipliedHuntPassXp: true), e.g. cap-clamped
    // awards or a custom formula like the Treasure Hunt scan helper.
    let finalAmount = amount;
    if (!context?.preMultipliedHuntPassXp && hasHuntPass(user)) {
      finalAmount = Math.round(amount * 1.5);
    }

    // Add transaction record. It is written BEFORE the guildXp increment below, so a duplicate idempotency key stops the
    // award before any XP moves.
    try {
      await prisma.pointsTransaction.create({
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
    const updatedUser = await prisma.user.update({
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

    // Ranks are permanent milestones: guildXp is a spendable balance, so it may only ever RAISE the stored rank.
    // The conditional updateMany makes the raise atomic, so two concurrent awards notify once.
    const balanceRank = getRankForXp(updatedUser.guildXp);
    const storedRank: ExplorerRank = updatedUser.explorerRank ?? 'INITIATE';
    const newRank = higherRank(storedRank, balanceRank);
    let rankIncreased = false;

    if (newRank !== storedRank) {
      const raised = await prisma.user.updateMany({
        where: { id: userId, explorerRank: { in: RANK_ORDER.slice(0, RANK_ORDER.indexOf(newRank)) } },
        data: { explorerRank: newRank },
      });
      rankIncreased = raised.count === 1;
    }

    if (rankIncreased) {
      // Send rank-up notification
      await createNotification(
        userId,
        'RANK_UP',
        `You've reached ${newRank}!`,
        rankUpMessage(newRank, updatedUser),
        newRank === 'GRANDMASTER' ? `/shopper/hunt-pass` : `/shopper/profile`, // deep link
        'OPERATIONAL'
      );
    }

    return {
      newXp: updatedUser.guildXp,
      newRank,
      xpAwarded: finalAmount,
      rankIncreased,
    };
  } catch (error) {
    console.error(`[xpService] Failed to award ${amount} XP to user ${userId}:`, error);
    return null;
  }
}

/**
 * Rank-up notification text. Reaching Grandmaster includes the Hunt Pass at no cost. A shopper who is paying for it
 * is told their subscription still renews: nothing is canceled or changed for them automatically.
 */
function rankUpMessage(
  rank: ExplorerRank,
  user: {
    huntPassActive?: boolean | null;
    huntPassExpiry?: Date | null;
    huntPassBillingProcessor?: string | null;
    huntPassCancelAtPeriodEnd?: boolean | null;
  }
): string {
  const base = `Congratulations! You've advanced to ${rank} rank. Keep hunting!`;
  if (rank !== 'GRANDMASTER') return base;
  let message = `${base} Hunt Pass is now included with your rank at no cost, and it does not expire.`;
  if (hasPaidHuntPass(user) && user.huntPassBillingProcessor === 'square' && !user.huntPassCancelAtPeriodEnd) {
    const next = user.huntPassExpiry!.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    message += ` Your paid Hunt Pass subscription still renews at $4.99 on ${next} until you cancel it on the Hunt Pass page.`;
  }
  return message;
}

const RATCHET_SELECT = {
  guildXp: true,
  lifetimeXpEarned: true,
  explorerRank: true,
  huntPassActive: true,
  huntPassExpiry: true,
  huntPassBillingProcessor: true,
  huntPassCancelAtPeriodEnd: true,
} as const;

/**
 * Raise a stored rank from lifetime XP (spend and claw-back paths). The conditional write means only one caller
 * performs the raise, so reaching Grandmaster this way sends the included-pass notice exactly once. Inside a
 * caller's transaction the notice is written with that transaction, so a rollback takes it back too.
 */
async function raiseRankFromLifetime(
  userId: string,
  newRank: ExplorerRank,
  user: Parameters<typeof rankUpMessage>[1],
  tx?: SpendXpTx
): Promise<void> {
  const client: Prisma.TransactionClient = (tx ?? prisma) as Prisma.TransactionClient;
  const raised = await client.user.updateMany({
    where: { id: userId, explorerRank: { in: RANK_ORDER.slice(0, RANK_ORDER.indexOf(newRank)) } },
    data: { explorerRank: newRank },
  });
  if (raised.count !== 1 || newRank !== 'GRANDMASTER') return;
  const title = `You've reached ${newRank}!`;
  const body = rankUpMessage(newRank, user);
  if (tx) {
    await client.notification.create({
      data: { userId, type: 'RANK_UP', title, body, link: '/shopper/hunt-pass', channel: 'OPERATIONAL' },
    });
  } else {
    await createNotification(userId, 'RANK_UP', title, body, '/shopper/hunt-pass', 'OPERATIONAL');
  }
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

    // Fetch updated user for rank recalculation — use lifetimeXpEarned (permanent milestone)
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

    // Recalculate rank — ranks are permanent milestones, spending XP never demotes.
    // (gamedesign S417 decision #14)
    // Use lifetimeXpEarned for the threshold check, but also apply a ratchet against
    // the current stored rank. This guards against users whose lifetimeXpEarned was
    // not backfilled (e.g. XP seeded directly into guildXp before the field existed).
    const lifetimeRank = getRankForXp(updatedUser.lifetimeXpEarned);
    const lifetimeRankIdx = RANK_ORDER.indexOf(lifetimeRank);
    const currentRankIdx = RANK_ORDER.indexOf(updatedUser.explorerRank);
    // Never decrease rank below what the user currently holds
    const newRank = lifetimeRankIdx >= currentRankIdx ? lifetimeRank : updatedUser.explorerRank;
    if (newRank !== updatedUser.explorerRank) {
      await raiseRankFromLifetime(userId, newRank, updatedUser, tx);
    }

    return true;
  } catch (error) {
    console.error(`[xpService] Failed to spend ${amount} XP for user ${userId}:`, error);
    return false;
  }
}

/**
 * Get XP leaderboard — top users by guildXp
 */
export async function getLeaderboard(limit: number = 50) {
  try {
    const topUsers = await prisma.user.findMany({
      where: {
        guildXp: { gt: 0 },
      },
      select: {
        name: true,
        notificationPrefs: true, // read for the public-name choice only, never sent
        guildXp: true,
        explorerRank: true,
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
      explorerRank: user.explorerRank,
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
 * recomputes rank from guildXp on every award, so demoted members snapped back at their next XP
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
 */
export async function getUserXpProfile(userId: string) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        guildXp: true,
        explorerRank: true,
        huntPassActive: true,
        huntPassExpiry: true,
      },
    });

    if (!user) return null;

    const progress = getRankProgress(user.guildXp);
    const spendable = await getSpendableXp(userId);

    // The higher of the stored rank and the rank the balance reaches: spending XP never lowers a rank, and a
    // stored value that lags the balance (direct DB seeding) still reads correctly.
    const rank = higherRank(user.explorerRank, progress.currentRank);
    const nextRank = RANK_ORDER[RANK_ORDER.indexOf(rank) + 1] ?? null;

    return {
      guildXp: user.guildXp,
      spendableXp: spendable,
      explorerRank: rank,
      huntPassActive: user.huntPassActive,
      huntPassExpiry: user.huntPassExpiry,
      ...huntPassFields({ ...user, explorerRank: rank }),
      rankProgress: {
        currentXp: progress.currentXp,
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
      select: {
        huntPassActive: true,
        huntPassExpiry: true,
        explorerRank: true,
      },
    });

    if (!user) return baseXp;

    // Paid, trial or included with Grandmaster
    if (hasHuntPass(user)) {
      return Math.round(baseXp * 1.5);
    }

    return baseXp;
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
 */
export async function computeTreasureHuntScanXp(userId: string, rank: ExplorerRank): Promise<number> {
  const baseXp = XP_AWARDS.TREASURE_HUNT_SCAN;
  const rankMult = getRankXpMultiplier(rank);
  let multiplied = Math.round(baseXp * rankMult);

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { huntPassActive: true, huntPassExpiry: true, explorerRank: true },
    });

    if (hasHuntPass(user)) {
      multiplied = Math.round(multiplied * 1.1);
    }
  } catch (error) {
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
 * P0 Exploit Fix: Claw back XP earned from a disputed purchase
 * Called when charge.dispute.created webhook fires
 * Removes all XP awarded for the purchase within a 72-hour window
 */
export async function clawBackChargebackXp(
  purchaseId: string,
  userId: string
): Promise<number> {
  try {
    // Find all XP transactions linked to this purchase
    const xpTransactions = await prisma.pointsTransaction.findMany({
      where: {
        purchaseId,
        userId,
      },
    });

    if (xpTransactions.length === 0) {
      console.log(`[xpService] No XP to claw back for purchase ${purchaseId}`);
      return 0;
    }

    // Calculate total XP to claw back
    const totalXpToRemove = xpTransactions.reduce((sum, tx) => sum + tx.points, 0);

    // Remove XP from user's guildXp
    await prisma.user.update({
      where: { id: userId },
      data: {
        guildXp: {
          decrement: totalXpToRemove,
        },
      },
    });

    // Create a reverse transaction to record the claw-back in audit log
    await prisma.pointsTransaction.create({
      data: {
        userId,
        type: 'CHARGEBACK_XP_CLAWBACK', // Audit record for reverse
        points: -totalXpToRemove,
        purchaseId,
        description: `Chargeback dispute: XP reversed from purchase ${purchaseId}`,
      },
    });

    // Re-fetch with lifetimeXpEarned for rank calculation — ranks are permanent milestones,
    // chargeback clawback removes spendable XP but does not demote rank.
    const updatedUser = await prisma.user.findUnique({
      where: { id: userId },
      select: RATCHET_SELECT,
    });
    if (updatedUser) {
      const lifetimeRank = getRankForXp(updatedUser.lifetimeXpEarned);
      const lifetimeRankIdx = RANK_ORDER.indexOf(lifetimeRank);
      const currentRankIdx = RANK_ORDER.indexOf(updatedUser.explorerRank);
      const newRank = lifetimeRankIdx >= currentRankIdx ? lifetimeRank : updatedUser.explorerRank;
      if (newRank !== updatedUser.explorerRank) {
        await raiseRankFromLifetime(userId, newRank, updatedUser);
      }
    }

    console.log(
      `[xpService] Clawed back ${totalXpToRemove} XP from user ${userId} for purchase ${purchaseId}`
    );
    return totalXpToRemove;
  } catch (error) {
    console.error(
      `[xpService] Failed to claw back XP for purchase ${purchaseId}:`,
      error
    );
    return 0;
  }
}

/**
 * Reverse a chargeback XP claw-back after the dispute is WON (2026-09-30). Adds back exactly what
 * clawBackChargebackXp removed for this purchase (the sum of its CHARGEBACK_XP_CLAWBACK ledger rows, minus anything
 * already restored), writes a CHARGEBACK_XP_RESTORE ledger row tagged with the dispute id, and never touches
 * lifetimeXpEarned or rank (the claw-back did not either). Idempotent: a second call finds nothing left to restore.
 * The caller (squareRefundService) also guards it with a run-once dispute step key. Throws on database errors so the
 * webhook retries; returns the XP restored.
 */
export async function restoreChargebackXp(
  purchaseId: string,
  userId: string,
  disputeId: string
): Promise<number> {
  const rows = await prisma.pointsTransaction.findMany({
    where: { purchaseId, userId, type: { in: ['CHARGEBACK_XP_CLAWBACK', 'CHARGEBACK_XP_RESTORE'] } },
    select: { type: true, points: true },
  });
  const clawed = rows.filter((r) => r.type === 'CHARGEBACK_XP_CLAWBACK').reduce((sum, r) => sum + Math.abs(r.points), 0);
  const restoredAlready = rows.filter((r) => r.type === 'CHARGEBACK_XP_RESTORE').reduce((sum, r) => sum + r.points, 0);
  const toRestore = clawed - restoredAlready;
  if (toRestore <= 0) return 0;

  await prisma.user.update({ where: { id: userId }, data: { guildXp: { increment: toRestore } } });
  await prisma.pointsTransaction.create({
    data: {
      userId,
      type: 'CHARGEBACK_XP_RESTORE',
      points: toRestore,
      purchaseId,
      description: `Chargeback dispute ${disputeId} won: XP restored for purchase ${purchaseId}`,
    },
  });
  console.log(`[xpService] Restored ${toRestore} XP to user ${userId} for purchase ${purchaseId} (dispute ${disputeId} won)`);
  return toRestore;
}
