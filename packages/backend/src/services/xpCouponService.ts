import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { getSpendableXp, spendXp, XP_SINKS } from './xpService';

/**
 * xpCouponService.ts (2026-12-27)
 *
 * The one place that turns XP into a coupon. The monthly count, the XP spend and the coupon row are one transaction that
 * starts by locking the member's row, so two requests at once are handled one after the other: the second one counts the
 * coupon the first one made. POST /api/coupons/generate, /api/coupons/generate-from-xp and /api/xp/sink/coupon all use it.
 */

export const ORGANIZER_COUPON_MONTHLY_LIMIT = 5;

/** A refusal the caller answers with; nothing was spent or created. */
export class XpCouponError extends Error {
  constructor(
    public readonly kind: 'MONTHLY_LIMIT' | 'INSUFFICIENT_XP' | 'SPEND_FAILED' | 'CODE_COLLISION',
    message: string,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'XpCouponError';
  }

  get status(): number {
    return this.kind === 'MONTHLY_LIMIT' ? 429 : this.kind === 'CODE_COLLISION' ? 500 : 400;
  }
}

/** Generate an 8-char uppercase hex code, e.g. "A3F2C891" */
function generateCouponCode(): string {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function startOfMonth(): Date {
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  return monthStart;
}

interface IssueParams {
  userId: string;
  xpCost: number;
  monthlyLimit: number;
  /** Which of the member's coupons count toward the limit (userId and the month are added here). */
  countWhere: Prisma.CouponWhereInput;
  limitMessage: string;
  limitDetails?: Record<string, unknown>;
  spendDescription: string;
  coupon: {
    discountValue: number;
    minPurchaseAmount?: number;
    generatedFromXp?: boolean;
    xpTier?: string;
  };
}

async function issueXpCoupon(params: IssueParams) {
  const { userId, xpCost, monthlyLimit } = params;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;

    const generated = await tx.coupon.count({
      where: { userId, ...params.countWhere, createdAt: { gte: startOfMonth() } },
    });
    if (generated >= monthlyLimit) {
      throw new XpCouponError('MONTHLY_LIMIT', params.limitMessage, { generated, limit: monthlyLimit, ...params.limitDetails });
    }

    // Spendable, not total: newly earned XP is on hold (72 hours for purchases, 30 days after a Hunt Pass ends).
    const available = await getSpendableXp(userId, tx);
    if (available < xpCost) {
      throw new XpCouponError(
        'INSUFFICIENT_XP',
        `Not enough available XP. You have ${available} spendable XP (${xpCost} required). Newly earned XP is held for 72 hours.`,
        { required: xpCost, available }
      );
    }
    if (!(await spendXp(userId, xpCost, 'COUPON_GENERATE', { description: params.spendDescription }, tx))) {
      throw new XpCouponError('SPEND_FAILED', 'Failed to spend XP. Please try again.', { required: xpCost });
    }

    // Generate unique code, up to 3 tries on collision.
    let code = '';
    let taken = true;
    for (let attempt = 0; attempt < 3 && taken; attempt++) {
      code = generateCouponCode();
      taken = (await tx.coupon.findUnique({ where: { code }, select: { id: true } })) !== null;
    }
    if (taken) throw new XpCouponError('CODE_COLLISION', 'Failed to generate coupon code. Please try again.');

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // 30-day expiry
    const coupon = await tx.coupon.create({
      data: {
        code,
        userId, // who generated it, for the monthly limit
        discountType: 'FIXED',
        status: 'ACTIVE',
        sourcePurchaseId: null, // null = made with XP, not earned by a purchase
        xpSpent: xpCost,
        expiresAt,
        ...params.coupon,
      },
    });
    return { coupon, generatedThisMonth: generated + 1, monthlyLimit };
  });
}

/** Organizer: 50 XP for a $1-off code any shopper can use. Five a month, whichever button made them. */
export function issueOrganizerXpCoupon(userId: string) {
  return issueXpCoupon({
    userId,
    xpCost: XP_SINKS.COUPON_GENERATE,
    monthlyLimit: ORGANIZER_COUPON_MONTHLY_LIMIT,
    countWhere: { sourcePurchaseId: null }, // coupons made with XP have no sourcePurchaseId; purchase rewards do
    limitMessage: `Monthly limit reached. You can generate up to ${ORGANIZER_COUPON_MONTHLY_LIMIT} coupons per month.`,
    spendDescription: 'Generated $1-off shopper coupon',
    coupon: { discountValue: 1.0 },
  });
}

export interface ShopperCouponConfig {
  tier: string;
  xpCost: number;
  discount: number;
  minPurchase: number;
  monthlyLimit: number;
  huntPassStatus: 'active' | 'inactive';
}

/** Shopper: XP for a personal coupon. Each tier has its own monthly limit. */
export function issueShopperXpCoupon(userId: string, config: ShopperCouponConfig) {
  return issueXpCoupon({
    userId,
    xpCost: config.xpCost,
    monthlyLimit: config.monthlyLimit,
    countWhere: { generatedFromXp: true, xpTier: config.tier },
    limitMessage: `Monthly limit reached for this tier (${config.monthlyLimit}/month). Try a different tier or come back next month.`,
    limitDetails: { tier: config.tier, huntPassStatus: config.huntPassStatus },
    spendDescription: `Generated shopper coupon tier ${config.tier}: $${config.discount.toFixed(2)} off $${config.minPurchase}+`,
    coupon: { discountValue: config.discount, minPurchaseAmount: config.minPurchase, generatedFromXp: true, xpTier: config.tier },
  });
}
