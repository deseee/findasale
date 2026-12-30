/**
 * The referral bonus: 500 XP for the referrer once a friend made a first purchase. payReferralPurchaseReward is the only
 * place that pays it. The purchase itself, the daily age-gate job, an admin's approval and POST /api/referrals/claim/:id
 * all come through here, so whoever asks first gets it paid and nobody gets it paid twice.
 */
import type { Prisma, ReferralReward } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { provenPurchases, type ProvenPurchase } from './referralPurchaseProof';
import { evaluateReferralFraud, getAccountAgeDays, MIN_ACCOUNT_AGE_DAYS } from './referralFraudService';
import { REFUND_XP_CLAWBACK, awardXp, withUserXpLock, XP_AWARDS } from './xpService';

const TYPE = 'REFERRAL_FIRST_PURCHASE';
const DAY_MS = 24 * 60 * 60 * 1000;

export type ReferralRewardResult =
  | { state: 'PAID'; xpAwarded: number }
  /** NOT_FOUND also stands for a reward whose friend's account is gone. UNAVAILABLE: nothing was decided, ask again later. */
  | { state: 'ALREADY_PAID' | 'NO_PURCHASE' | 'TOO_NEW' | 'IN_REVIEW' | 'NOT_FOUND' | 'UNAVAILABLE'; xpAwarded: 0 };

const not = (state: Exclude<ReferralRewardResult['state'], 'PAID'>): ReferralRewardResult => ({ state, xpAwarded: 0 });

/**
 * Was this reward paid before? Every purchase of the friend is looked at, whatever became of it, because the payment names
 * the one it was paid for. A payment that a refund took back does not count: the next real purchase earns it.
 */
async function alreadyPaid(db: Pick<Prisma.TransactionClient, 'pointsTransaction' | 'purchase'>, reward: ReferralReward): Promise<boolean> {
  const theirs = await db.purchase.findMany({ where: { userId: reward.referredUserId }, select: { id: true } });
  const rows = await db.pointsTransaction.findMany({
    where: {
      userId: reward.referrerId,
      OR: [
        { type: { in: [TYPE, REFUND_XP_CLAWBACK] }, purchaseId: { in: theirs.map((purchase) => purchase.id) } },
        // How the age-gate job marked its payments until 2026-12-30
        { type: TYPE, description: `First purchase referral bonus (deferred from ${reward.awardedAt.toISOString()})` },
      ],
    },
    select: { type: true, purchaseId: true },
  });
  const takenBack = new Set(rows.filter((row) => row.type === REFUND_XP_CLAWBACK).map((row) => row.purchaseId));
  return rows.some((row) => row.type === TYPE && !(row.purchaseId && takenBack.has(row.purchaseId)));
}

/**
 * Pays the bonus if it is due: the friend has a proven purchase (services/referralPurchaseProof.ts), their account is old
 * enough, and the fraud review is clear or approved. Safe to call any number of times. Never throws.
 */
export async function payReferralPurchaseReward(rewardId: string): Promise<ReferralRewardResult> {
  try {
    const load = () =>
      prisma.referralReward.findUnique({ where: { id: rewardId }, include: { referredUser: { select: { createdAt: true } } } });
    let reward = await load();
    if (!reward?.referredUser) return not('NOT_FOUND');
    if (await alreadyPaid(prisma as unknown as Prisma.TransactionClient, reward)) return not('ALREADY_PAID');

    const [purchase]: ProvenPurchase[] = await provenPurchases(reward.referredUserId, reward.referrerId);
    if (!purchase) return not('NO_PURCHASE');

    if (reward.fraudReviewStatus === 'CLEAR') {
      // This can put the reward up for review, so the status is read again after it
      await evaluateReferralFraud(reward.referrerId, reward.referredUserId, reward.id);
      reward = await load();
      if (!reward?.referredUser) return not('NOT_FOUND');
    }
    if (!['CLEAR', 'APPROVED'].includes(reward.fraudReviewStatus)) return not('IN_REVIEW');

    const ageDays = getAccountAgeDays(reward.referredUser.createdAt);
    if (ageDays < MIN_ACCOUNT_AGE_DAYS) {
      await prisma.referralReward.update({
        where: { id: reward.id },
        data: { deferredUntil: new Date(Date.now() + (MIN_ACCOUNT_AGE_DAYS - ageDays) * DAY_MS), deferredReason: 'ACCOUNT_AGE_GATE' },
      });
      return not('TOO_NEW');
    }

    const due = reward;
    return await withUserXpLock(due.referrerId, async (tx): Promise<ReferralRewardResult> => {
      if (await alreadyPaid(tx, due)) return not('ALREADY_PAID');
      const award = await awardXp(due.referrerId, TYPE, XP_AWARDS.REFERRAL_FIRST_PURCHASE, {
        purchaseId: purchase.purchaseIds[0],
        holdUntil: new Date(purchase.paidAt.getTime() + DAY_MS),
        description: 'First purchase referral bonus',
      }, tx);
      if (!award) return not('UNAVAILABLE');
      await tx.referralReward.update({ where: { id: due.id }, data: { redeemedAt: new Date(), deferredUntil: null, deferredReason: null } });
      return { state: 'PAID', xpAwarded: award.xpAwarded };
    });
  } catch (error) {
    console.error(`[referralReward] could not settle reward ${rewardId}, nothing paid:`, error);
    return not('UNAVAILABLE');
  }
}

/** What the referrer reads when they claim a reward and nothing is paid now. */
export function noReferralRewardMessage(state: ReferralRewardResult['state']): string {
  switch (state) {
    case 'ALREADY_PAID':
      return 'The XP for this friend is already in your balance.';
    case 'NO_PURCHASE':
      return 'You get this XP once your friend makes their first purchase of $1 or more, paid by card, at a sale you do not run.';
    case 'TOO_NEW':
      return `Your friend's account is less than ${MIN_ACCOUNT_AGE_DAYS} days old. The XP is added on its own after that.`;
    case 'IN_REVIEW':
      return 'This referral has not been cleared yet, so its XP cannot be added. If a review clears it, the XP is added on its own.';
    default:
      return 'We could not add this XP right now. Please try again later.';
  }
}
