import { prisma } from '../lib/prisma';
import { goodStandingWhere, HUNT_PASS_SELECT, withHuntPassBonus } from '../lib/huntPass';
import { awardXp, checkMonthlyXpCap, withUserXpLock, XP_AWARDS } from './xpService';
import { provenPurchases } from './referralPurchaseProof';
import type { Prisma, ReferralTranche } from '@prisma/client';

/**
 * Referral XP Anti-Fraud System — 4-Tranche Escrow with Reputation Scoring
 * Feature: Progressive payouts as referred user proves legitimacy
 *
 * Tranche A (100 XP): Referred user logs in on 3 distinct calendar days (UTC)
 * Tranche B (150 XP): Referred user visits 3 distinct sales, visits that earned them XP
 * Tranche C (150 XP): Referred user completes first purchase (PAID status)
 * Tranche D (100 XP): Referred user completes ANY ONE of:
 *   (a) completes a Treasure Trail, OR
 *   (b) successfully refers someone themselves (their referred user purchases), OR
 *   (c) makes a second purchase
 *
 * What no purchase of the referred user proves (A, B, D by (a) or (b)) shares one monthly cap,
 * MONTHLY_XP_CAPS.REFERRAL_ACTIVITY. It delays XP, it never takes any away: see releaseTrancheXp.
 *
 * Reputation Score: Silently multiplies all tranche XP (0.1–1.0 range)
 * Computed daily at 2am UTC from rolling 90-day referral history
 */
const LOGIN_DAYS = 3;
const SALES_VISITED = 3;

/** Ledger type of the zero-point row that marks a day a referred user logged in. */
export const LOGIN_DAY = 'REFERRED_LOGIN_DAY';

/**
 * Counts today (UTC) once for this referral and returns how many days there are. The day is a ledger row with a unique
 * key, written in one transaction with the count, so any number of logins on one day, at once too, count once.
 */
async function countLoginDay(trancheId: string, userId: string): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.pointsTransaction.createMany({
      data: [{ userId, type: LOGIN_DAY, points: 0, description: `Logged in on ${today}`, idempotencyKey: `${LOGIN_DAY}:${trancheId}:${today}` }],
      skipDuplicates: true,
    });
    const where = { id: trancheId };
    const row = count > 0
      ? await tx.referralTranche.update({ where, data: { loginsOnDistinctDays: { increment: 1 }, lastActivityAt: new Date() } })
      : await tx.referralTranche.findUnique({ where });
    return row?.loginsOnDistinctDays ?? 0;
  });
}

/**
 * The different sales this user really visited: those whose page view, check-in or photo station scan earned them XP. That
 * takes a live sale they don't run, on at most 2 sales a day (services/saleVisitXpService.ts), so three requests in a row
 * prove nothing.
 */
async function provenSaleVisits(userId: string): Promise<string[]> {
  const rows = await prisma.pointsTransaction.findMany({
    where: { userId, type: { in: ['VISIT', 'SALE_CHECKIN', 'PHOTO_STATION_SCAN'] }, points: { gt: 0 }, saleId: { not: null } },
    select: { saleId: true },
    distinct: ['saleId'],
    orderBy: { createdAt: 'asc' },
    take: SALES_VISITED,
  });
  return rows.flatMap((row) => (row.saleId ? [row.saleId] : []));
}

export const referralTrancheService = {
  /**
   * Create a ReferralTranche record when referral code is used at signup
   */
  async createTrancheRecord(
    referrerId: string,
    referredUserId: string
  ): Promise<ReferralTranche> {
    // Use upsert for idempotency — safe to call multiple times (e.g., retry on transaction failure)
    return prisma.referralTranche.upsert({
      where: {
        referrerId_referredUserId: { referrerId, referredUserId },
      },
      create: {
        referrerId,
        referredUserId,
        lastActivityAt: new Date(),
      },
      update: {}, // No-op if already exists
    });
  },

  /**
   * Record a login for the referred user. Tranche A (100 XP) is released on the third different day (UTC).
   */
  async recordLogin(referredUserId: string): Promise<void> {
    try {
      const tranches = await prisma.referralTranche.findMany({ where: { referredUserId, trancheAReleasedAt: null } });
      for (const tranche of tranches) {
        const days = tranche.loginsOnDistinctDays >= LOGIN_DAYS ? tranche.loginsOnDistinctDays : await countLoginDay(tranche.id, referredUserId);
        if (days >= LOGIN_DAYS) await this.releaseTrancheXp(tranche.referrerId, referredUserId, 'A', XP_AWARDS.REFERRAL_TRANCHE_A);
      }
    } catch (err) {
      console.error(`[referralTrancheService] recordLogin failed for user ${referredUserId}:`, err);
      // Never fail the underlying login
    }
  },

  /**
   * Call after a sale visit of the referred user. Tranche B (150 XP) is released once visits at 3 different sales have
   * earned them XP (provenSaleVisits).
   */
  async recordSaleVisit(referredUserId: string): Promise<void> {
    try {
      const tranches = await prisma.referralTranche.findMany({ where: { referredUserId, trancheBReleasedAt: null } });
      if (tranches.length === 0) return;
      const saleIds = await provenSaleVisits(referredUserId);
      for (const tranche of tranches) {
        if (saleIds.some((id) => !tranche.distinctSalesVisited.includes(id)) || saleIds.length !== tranche.distinctSalesVisited.length) {
          await prisma.referralTranche.update({
            where: { id: tranche.id },
            data: { distinctSalesVisited: { set: saleIds }, lastActivityAt: new Date() },
          });
        }
        if (saleIds.length >= SALES_VISITED) {
          await this.releaseTrancheXp(tranche.referrerId, referredUserId, 'B', XP_AWARDS.REFERRAL_TRANCHE_B);
        }
      }
    } catch (err) {
      console.error(`[referralTrancheService] recordSaleVisit failed for user ${referredUserId}:`, err);
      // Never fail the underlying sale visit
    }
  },

  /**
   * Record a paid purchase of the referred user, the first one or a later one. The caller has checked that it is a real
   * card payment (services/squarePurchaseEngagementService.ts). Tranche C (150 XP) is released by the first payment and
   * tranche D (100 XP) by the second. Payments at a sale the referrer runs release neither.
   */
  async recordPurchase(referredUserId: string, purchaseId: string): Promise<void> {
    try {
      const tranches = await prisma.referralTranche.findMany({
        where: { referredUserId, OR: [{ trancheCReleasedAt: null }, { trancheDReleasedAt: null }] },
      });
      for (const tranche of tranches) {
        const payments = await provenPurchases(referredUserId, tranche.referrerId);
        if (!payments.some((payment) => payment.purchaseIds.includes(purchaseId))) continue;
        if (!tranche.trancheCReleasedAt) {
          await this.releaseTrancheXp(tranche.referrerId, referredUserId, 'C', XP_AWARDS.REFERRAL_TRANCHE_C, purchaseId);
        }
        if (payments.length >= 2 && !tranche.trancheDReleasedAt) {
          await prisma.referralTranche.update({ where: { id: tranche.id }, data: { secondPurchaseId: purchaseId } });
          await this.releaseTrancheXp(tranche.referrerId, referredUserId, 'D', XP_AWARDS.REFERRAL_TRANCHE_D, purchaseId);
        }
      }
    } catch (err) {
      console.error(`[referralTrancheService] recordPurchase failed for user ${referredUserId}:`, err);
      // Never fail the underlying purchase
    }
  },

  /**
   * Record treasure trail completion for the referred user
   * Release Tranche D (100 XP) via trail path if not already released
   */
  async recordTrailCompletion(referredUserId: string): Promise<void> {
    await this.releaseTrancheD(referredUserId, { trailCompletedAt: new Date() });
  },

  /**
   * Record that this user's own referral succeeded: someone THEY referred made a purchase.
   * Release Tranche D (100 XP) to whoever referred them, if not already released
   */
  async recordOwnReferralSuccess(referredUserId: string): Promise<void> {
    await this.releaseTrancheD(referredUserId, { ownReferralSucceeded: true });
  },

  /** Internal: tranche D by something other than a purchase. The mark stays when the XP has to wait. */
  async releaseTrancheD(referredUserId: string, mark: { trailCompletedAt: Date } | { ownReferralSucceeded: true }): Promise<void> {
    try {
      const tranches = await prisma.referralTranche.findMany({ where: { referredUserId, trancheDReleasedAt: null } });
      for (const tranche of tranches) {
        await prisma.referralTranche.update({ where: { id: tranche.id }, data: mark });
        await this.releaseTrancheXp(tranche.referrerId, referredUserId, 'D', XP_AWARDS.REFERRAL_TRANCHE_D);
      }
    } catch (err) {
      console.error(`[referralTrancheService] tranche D failed for user ${referredUserId}:`, err);
      // Never fail what the user was doing
    }
  },

  /**
   * Internal: pays a tranche and marks it released, in one transaction that holds the referrer's XP lock, so two callers
   * at the same moment pay it once and a failure leaves both undone. True when it is released by this call.
   * Without a purchase it counts toward MONTHLY_XP_CAPS.REFERRAL_ACTIVITY, and a tranche that no longer fits stays open:
   * the referred user's next activity or releaseWaitingTranches pays it in a later month, in full.
   */
  async releaseTrancheXp(
    referrerId: string,
    referredUserId: string,
    tranche: 'A' | 'B' | 'C' | 'D',
    xpAmount: number,
    purchaseId?: string
  ): Promise<boolean> {
    try {
      const releasedAt = `tranche${tranche}ReleasedAt` as const;
      const type = `REFERRAL_TRANCHE_${tranche}`;
      const description = `referral_tranche_${tranche}_${referrerId}_${referredUserId}`;
      const multiplier = await this.getReputationMultiplier(referrerId);

      return await withUserXpLock(referrerId, async (tx) => {
        const pair = { referrerId_referredUserId: { referrerId, referredUserId } };
        const record = await tx.referralTranche.findUnique({ where: pair });
        if (!record || record[releasedAt]) return false;

        // Paid before the payment and the mark were one step, and the mark was lost
        const paid = await tx.pointsTransaction.findFirst({ where: { userId: referrerId, type, description }, select: { id: true } });
        if (!paid) {
          const referrer = await tx.user.findUnique({ where: { id: referrerId }, select: HUNT_PASS_SELECT });
          const xp = withHuntPassBonus(referrer, Math.floor(xpAmount * multiplier));
          if (!purchaseId && (await checkMonthlyXpCap(referrerId, 'REFERRAL_ACTIVITY', tx)) < xp) return false;
          const award = await awardXp(referrerId, type, xp, { description, purchaseId, preMultipliedHuntPassXp: true }, tx);
          if (!award) return false; // an account flagged for fraud earns nothing, and keeps the tranche for when it is cleared
        }
        const data: Prisma.ReferralTrancheUpdateInput = { lastActivityAt: new Date() };
        data[releasedAt] = new Date();
        await tx.referralTranche.update({ where: pair, data });
        return true;
      });
    } catch (err) {
      console.error(`[referralTrancheService] releaseTrancheXp failed for ${referrerId} -> ${referredUserId} tranche ${tranche}:`, err);
      return false; // Never fail — this is non-critical
    }
  },

  /** Pays the tranches that are earned but did not fit in an earlier month, oldest first. Called daily. */
  async releaseWaitingTranches(): Promise<number> {
    let released = 0;
    try {
      const waiting = await prisma.referralTranche.findMany({
        where: {
          referrer: goodStandingWhere(),
          OR: [
            { trancheAReleasedAt: null, loginsOnDistinctDays: { gte: LOGIN_DAYS } },
            { trancheBReleasedAt: null, distinctSalesVisited: { isEmpty: false } },
            { trancheDReleasedAt: null, OR: [{ trailCompletedAt: { not: null } }, { ownReferralSucceeded: true }] },
          ],
        },
        orderBy: { createdAt: 'asc' },
      });
      for (const t of waiting) {
        const { referrerId, referredUserId } = t;
        if (!t.trancheAReleasedAt && t.loginsOnDistinctDays >= LOGIN_DAYS) {
          if (await this.releaseTrancheXp(referrerId, referredUserId, 'A', XP_AWARDS.REFERRAL_TRANCHE_A)) released++;
        }
        if (!t.trancheBReleasedAt && t.distinctSalesVisited.length >= SALES_VISITED && (await provenSaleVisits(referredUserId)).length >= SALES_VISITED) {
          if (await this.releaseTrancheXp(referrerId, referredUserId, 'B', XP_AWARDS.REFERRAL_TRANCHE_B)) released++;
        }
        if (!t.trancheDReleasedAt && (t.trailCompletedAt || t.ownReferralSucceeded)) {
          if (await this.releaseTrancheXp(referrerId, referredUserId, 'D', XP_AWARDS.REFERRAL_TRANCHE_D)) released++;
        }
      }
    } catch (err) {
      console.error('[referralTrancheService] releaseWaitingTranches failed:', err);
    }
    return released;
  },

  /**
   * Get reputation multiplier for a referrer
   * Returns 0.1–1.0 range based on their successful referral history
   * Returns 1.0 if referrer has < 3 referrals in 90-day window (insufficient data)
   * Multiplier floor: 0.1 (never zero)
   */
  async getReputationMultiplier(referrerId: string): Promise<number> {
    try {
      const score = await prisma.referrerReputationScore.findUnique({
        where: { referrerId },
      });

      if (!score || score.totalReferrals < 3) {
        // Insufficient referral history, use full credit
        return 1.0;
      }

      // Return score (already clamped 0.0–1.0), with floor of 0.1
      return Math.max(score.score, 0.1);
    } catch (err) {
      console.error(
        `[referralTrancheService] getReputationMultiplier failed for ${referrerId}:`,
        err
      );
      // On error, default to full credit
      return 1.0;
    }
  },

  /**
   * Recompute all reputation scores from rolling 90-day referral history
   * Called daily at 2am UTC via background job
   * Score = fully-earned referral pairs / total referral pairs in 90-day window
   */
  async recomputeAllScores(): Promise<void> {
    try {
      // Get all referrers with tranches in last 90 days
      const ninetyDaysAgo = new Date(
        Date.now() - 90 * 24 * 60 * 60 * 1000
      );

      const activeReferrers = await prisma.referralTranche.findMany({
        where: {
          createdAt: {
            gte: ninetyDaysAgo,
          },
        },
        distinct: ['referrerId'],
        select: { referrerId: true },
      });

      for (const { referrerId } of activeReferrers) {
        // Get all tranches for this referrer in 90-day window
        const tranches = await prisma.referralTranche.findMany({
          where: {
            referrerId,
            createdAt: {
              gte: ninetyDaysAgo,
            },
          },
        });

        const totalCount = tranches.length;
        const fullyEarnedCount = tranches.filter(
          (t) => t.trancheDReleasedAt !== null
        ).length;

        const score =
          totalCount > 0 ? fullyEarnedCount / totalCount : 1.0;

        // Upsert reputation score
        await prisma.referrerReputationScore.upsert({
          where: { referrerId },
          create: {
            referrerId,
            totalReferrals: totalCount,
            fullyEarnedCount,
            score,
            lastUpdatedAt: new Date(),
          },
          update: {
            totalReferrals: totalCount,
            fullyEarnedCount,
            score,
            lastUpdatedAt: new Date(),
          },
        });
      }

      console.log(
        `[referralTrancheService] Reputation scores recomputed for ${activeReferrers.length} referrers`
      );
    } catch (err) {
      console.error(
        '[referralTrancheService] recomputeAllScores failed:',
        err
      );
    }
  },
};
