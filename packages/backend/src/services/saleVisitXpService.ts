/**
 * XP for turning up at, looking at or sharing a sale (VISIT_XP_LIMITS). There are two groups, each with its own limit of
 * 2 sales a UTC day, so browsing never uses up the XP for being there:
 *   turning up          check-ins and photo station scans
 *   looking and sharing page views, photo shares and clicks on share links
 * Both groups together pay at most 100 XP a calendar month.
 *  - A member's budget is read and spent under withUserXpLock, so requests at the same moment cannot overspend it.
 *  - The Hunt Pass 1.5x and any crew bonus are applied first, then clamped to what is left of the month.
 *  - A sale the member runs themself (its organizer account or that organizer's workspace team) never earns it.
 *  - Anything that goes wrong awards nothing.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { HUNT_PASS_SELECT, withHuntPassBonus } from '../lib/huntPass';
import { runsOrganizerSales } from '../utils/saleStaffAccess';
import { awardXp, VISIT_XP_LIMITS, withUserXpLock } from './xpService';

export const SALE_VISIT_XP_TYPES = ['VISIT', 'SALE_CHECKIN', 'PHOTO_STATION_SCAN', 'SHARE'] as const;
export type SaleVisitXpType = (typeof SALE_VISIT_XP_TYPES)[number];

/** Being at the sale. The other types are looking at it and sharing it. */
const TURNING_UP: readonly SaleVisitXpType[] = ['SALE_CHECKIN', 'PHOTO_STATION_SCAN'];
const LOOKING: readonly SaleVisitXpType[] = ['VISIT', 'SHARE'];
/** The types that share one daily limit with this one. */
const dailyGroup = (type: SaleVisitXpType): SaleVisitXpType[] => [...(TURNING_UP.includes(type) ? TURNING_UP : LOOKING)];

export type NoSaleVisitXpReason = 'OWN_SALE' | 'DAILY_LIMIT' | 'MONTHLY_LIMIT' | 'ALREADY_EARNED' | 'UNAVAILABLE';

/** Why no XP was added, shown to shoppers as is. The daily limit reads differently for the two groups. */
export function noSaleVisitXpMessage(reason: NoSaleVisitXpReason, type: SaleVisitXpType = 'SALE_CHECKIN'): string {
  switch (reason) {
    case 'OWN_SALE':
      return 'You run this sale, so it does not earn you XP.';
    case 'DAILY_LIMIT':
      return TURNING_UP.includes(type)
        ? `You already earned XP for turning up at ${VISIT_XP_LIMITS.salesPerDay} sales today, which is the daily limit. You can earn more tomorrow.`
        : `You already earned XP for looking at or sharing ${VISIT_XP_LIMITS.salesPerDay} sales today, which is the daily limit. Checking in at a sale has its own limit.`;
    case 'MONTHLY_LIMIT':
      return `You reached this month's limit of ${VISIT_XP_LIMITS.xpPerMonth} XP for visiting, checking in at and sharing sales. It starts fresh next month.`;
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

const none = (reason: NoSaleVisitXpReason, type: SaleVisitXpType): SaleVisitXpResult => ({
  xpAwarded: 0,
  reason,
  message: noSaleVisitXpMessage(reason, type),
  rankIncreased: false,
});

/**
 * The reason and message an answer to the member may carry. UNAVAILABLE carries neither: an account flagged for fraud
 * gets it every time, so naming it would give the flag away.
 */
export function noXpNote(award: SaleVisitXpResult): { noXpReason?: NoSaleVisitXpReason; noXpMessage?: string } {
  return award.reason && award.reason !== 'UNAVAILABLE' ? { noXpReason: award.reason, noXpMessage: award.message } : {};
}

const monthStartUtc = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/** What is left of this month's XP for visits, check-ins, scans and shares together. */
async function leftThisMonth(db: Pick<Prisma.TransactionClient, 'pointsTransaction'>, userId: string, now: Date): Promise<number> {
  const month = await db.pointsTransaction.aggregate({
    where: { userId, type: { in: [...SALE_VISIT_XP_TYPES] }, points: { gt: 0 }, createdAt: { gte: monthStartUtc(now) } },
    _sum: { points: true },
  });
  return VISIT_XP_LIMITS.xpPerMonth - (month._sum.points ?? 0);
}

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
    if (ownSale && type !== 'SALE_CHECKIN') return none('OWN_SALE', type);

    return await withUserXpLock(userId, async (tx): Promise<SaleVisitXpResult> => {
      const now = new Date();
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

      if (once) {
        const earned = await tx.pointsTransaction.findFirst({
          where: { userId, type, saleId: sale.id, ...(once === 'day' ? { createdAt: { gte: dayStart } } : {}) },
          select: { id: true },
        });
        if (earned) return none('ALREADY_EARNED', type);
      }

      // A check-in that earns nothing still leaves its row in the ledger: "already checked in today" and the crew
      // bonus of the others both read it.
      const nothing = async (reason: NoSaleVisitXpReason): Promise<SaleVisitXpResult> => {
        if (type === 'SALE_CHECKIN') {
          await tx.pointsTransaction.create({ data: { userId, type, points: 0, saleId: sale.id, description } });
        }
        return none(reason, type);
      };
      if (ownSale) return nothing('OWN_SALE');

      const today = await tx.pointsTransaction.findMany({
        where: { userId, type: { in: dailyGroup(type) }, points: { gt: 0 }, createdAt: { gte: dayStart } },
        select: { saleId: true },
      });
      const otherSales = new Set(today.map((row) => row.saleId).filter((id) => id !== sale.id));
      if (otherSales.size >= VISIT_XP_LIMITS.salesPerDay) return nothing('DAILY_LIMIT');

      const left = await leftThisMonth(tx, userId, now);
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
      if (!award) return none('UNAVAILABLE', type);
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
    return none('UNAVAILABLE', type);
  }
}

/**
 * Does this member run the sale themself (organizer account or workspace team)? For XP outside these limits (item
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

/**
 * Why someone who already checked in today cannot earn more by coming back tomorrow: they run the sale, or this month's
 * XP is used up. Null when tomorrow does pay, or when it cannot be checked.
 */
export async function repeatCheckinMessage(userId: string, sale: XpSale): Promise<string | null> {
  if (await isOwnSaleForXp(userId, sale)) return noSaleVisitXpMessage('OWN_SALE');
  try {
    if ((await leftThisMonth(prisma as unknown as Prisma.TransactionClient, userId, new Date())) <= 0) {
      return noSaleVisitXpMessage('MONTHLY_LIMIT');
    }
  } catch (error) {
    console.error(`[saleVisitXp] could not read this month's XP of user ${userId}:`, error);
  }
  return null;
}
