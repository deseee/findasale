/**
 * XP for turning up at, looking at or sharing a sale. Every source shares ONE budget (VISIT_XP_LIMITS): at most 2 sales
 * a UTC day earn it, and at most 100 XP a calendar month, whether it came from a page view, a check-in, a photo station
 * scan, a photo share or a click on a share link.
 *  - A member's budget is read and spent under withUserXpLock, so requests at the same moment cannot overspend it.
 *  - The Hunt Pass 1.5x and any crew bonus are applied first, then clamped to what is left of the month.
 *  - A sale the member runs themself (its organizer account or that organizer's workspace team) never earns it.
 *  - Anything that goes wrong awards nothing.
 */
import { prisma } from '../lib/prisma';
import { HUNT_PASS_SELECT, withHuntPassBonus } from '../lib/huntPass';
import { runsOrganizerSales } from '../utils/saleStaffAccess';
import { awardXp, VISIT_XP_LIMITS, withUserXpLock } from './xpService';

export const SALE_VISIT_XP_TYPES = ['VISIT', 'SALE_CHECKIN', 'PHOTO_STATION_SCAN', 'SHARE'] as const;
export type SaleVisitXpType = (typeof SALE_VISIT_XP_TYPES)[number];

export type NoSaleVisitXpReason = 'OWN_SALE' | 'DAILY_LIMIT' | 'MONTHLY_LIMIT' | 'ALREADY_EARNED' | 'UNAVAILABLE';

/** Why no XP was added, shown to shoppers as is. */
export function noSaleVisitXpMessage(reason: NoSaleVisitXpReason): string {
  switch (reason) {
    case 'OWN_SALE':
      return 'You run this sale, so it does not earn you XP.';
    case 'DAILY_LIMIT':
      return `You already earned XP at ${VISIT_XP_LIMITS.salesPerDay} sales today, which is the daily limit. You can earn more tomorrow.`;
    case 'MONTHLY_LIMIT':
      return `You reached this month's limit of ${VISIT_XP_LIMITS.xpPerMonth} XP for visiting and sharing sales. It starts fresh next month.`;
    case 'ALREADY_EARNED':
      return 'You already earned XP for this.';
    default:
      return 'We could not add XP this time.';
  }
}

export type SaleVisitXpResult =
  | { xpAwarded: number; reason: null; message: null; newXp: number; newRank: string; rankIncreased: boolean }
  | { xpAwarded: 0; reason: NoSaleVisitXpReason; message: string; newXp?: undefined; newRank?: undefined; rankIncreased: false };

/** organizerId is looked up when the caller did not load it. */
export interface XpSale {
  id: string;
  organizerId?: string | null;
}

export interface SaleVisitXpParams {
  userId: string;
  sale: XpSale;
  type: SaleVisitXpType;
  baseXp: number;
  description: string;
  /** One award of this type per sale: ever, or per UTC day. Left out: the caller has its own rule. */
  once?: 'ever' | 'day';
  /** Applied after the Hunt Pass multiplier and before the clamp, for the crew bonus. */
  multiplier?: number;
  /** Unique ledger key for this award. */
  idempotencyKey?: string;
}

const none = (reason: NoSaleVisitXpReason): SaleVisitXpResult => ({
  xpAwarded: 0,
  reason,
  message: noSaleVisitXpMessage(reason),
  rankIncreased: false,
});

/** Does this member run the sale: its organizer account, or on that organizer's workspace team? Throws when unknown. */
async function runsSale(userId: string, sale: XpSale): Promise<boolean> {
  const organizerId =
    sale.organizerId ?? (await prisma.sale.findUnique({ where: { id: sale.id }, select: { organizerId: true } }))?.organizerId;
  if (!organizerId) throw new Error(`sale ${sale.id} has no organizer`);
  return runsOrganizerSales(userId, organizerId);
}

export async function awardSaleVisitXp(params: SaleVisitXpParams): Promise<SaleVisitXpResult> {
  const { userId, sale, type, baseXp, description, once, multiplier = 1, idempotencyKey } = params;
  try {
    const ownSale = await runsSale(userId, sale);
    if (ownSale && type !== 'SALE_CHECKIN') return none('OWN_SALE');

    return await withUserXpLock(userId, async (tx): Promise<SaleVisitXpResult> => {
      const now = new Date();
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

      if (once) {
        const earned = await tx.pointsTransaction.findFirst({
          where: { userId, type, saleId: sale.id, ...(once === 'day' ? { createdAt: { gte: dayStart } } : {}) },
          select: { id: true },
        });
        if (earned) return none('ALREADY_EARNED');
      }

      // A check-in that earns nothing still leaves its row in the ledger: "already checked in today" and the crew
      // bonus of the others both read it.
      const nothing = async (reason: NoSaleVisitXpReason): Promise<SaleVisitXpResult> => {
        if (type === 'SALE_CHECKIN') {
          await tx.pointsTransaction.create({ data: { userId, type, points: 0, saleId: sale.id, description } });
        }
        return none(reason);
      };
      if (ownSale) return nothing('OWN_SALE');

      const budget = { userId, type: { in: [...SALE_VISIT_XP_TYPES] }, points: { gt: 0 } };
      const today = await tx.pointsTransaction.findMany({
        where: { ...budget, createdAt: { gte: dayStart } },
        select: { saleId: true },
      });
      const otherSales = new Set(today.map((row) => row.saleId).filter((id) => id !== sale.id));
      if (otherSales.size >= VISIT_XP_LIMITS.salesPerDay) return nothing('DAILY_LIMIT');

      const month = await tx.pointsTransaction.aggregate({
        where: { ...budget, createdAt: { gte: monthStart } },
        _sum: { points: true },
      });
      const left = VISIT_XP_LIMITS.xpPerMonth - (month._sum.points ?? 0);
      if (left <= 0) return nothing('MONTHLY_LIMIT');

      const user = await tx.user.findUnique({ where: { id: userId }, select: HUNT_PASS_SELECT });
      const xp = Math.min(Math.round(withHuntPassBonus(user, baseXp) * multiplier), left);
      const award = await awardXp(
        userId,
        type,
        xp,
        { saleId: sale.id, description, preMultipliedHuntPassXp: true, ...(idempotencyKey ? { idempotencyKey } : {}) },
        tx
      );
      if (!award) return none('UNAVAILABLE');
      return {
        xpAwarded: award.xpAwarded,
        reason: null,
        message: null,
        newXp: award.newXp,
        newRank: award.newRank,
        rankIncreased: award.rankIncreased,
      };
    });
  } catch (error) {
    console.error(`[saleVisitXp] ${type} award failed for user ${userId} at sale ${sale.id}, nothing awarded:`, error);
    return none('UNAVAILABLE');
  }
}

/**
 * Does this member run the sale themself (organizer account or workspace team)? For XP outside the shared budget (item
 * and treasure hunt scans). When it cannot be checked the answer is yes, so nothing is awarded.
 */
export async function isOwnSaleForXp(userId: string, sale: XpSale): Promise<boolean> {
  try {
    return await runsSale(userId, sale);
  } catch (error) {
    console.error(`[saleVisitXp] could not check whether user ${userId} runs sale ${sale.id}:`, error);
    return true;
  }
}
