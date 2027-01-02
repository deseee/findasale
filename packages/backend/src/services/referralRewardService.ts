/**
 * The referral bonus: 500 XP for the referrer once a friend's first purchase has stood for 14 days (SETTLE_DAYS).
 * payReferralPurchaseReward is the only place that pays it. The daily job, an admin's approval and
 * POST /api/referrals/claim/:id all come through here, so whoever asks first gets it paid and nobody gets it paid twice.
 * The purchase itself only has the reward reviewed and scheduled.
 * payOrganizerReferralPurchases does the same for an organizer's referral of another organizer.
 */
import type { Prisma, ReferralReward } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { goodStandingWhere } from '../lib/huntPass';
import { hasSettledPurchaseWhere, provenPurchases, SETTLE_DAYS, settledPurchases, settlesAt } from './referralPurchaseProof';
import { evaluateReferralFraud, getAccountAgeDays, MIN_ACCOUNT_AGE_DAYS } from './referralFraudService';
import { REFUND_XP_CLAWBACK, awardXp, takeBackRefundedPurchaseXp, withUserXpLock, XP_AWARDS } from './xpService';

const TYPE = 'REFERRAL_FIRST_PURCHASE';
const DESCRIPTION = 'First purchase referral bonus';
const DAY_MS = 24 * 60 * 60 * 1000;

export type ReferralRewardResult =
  | { state: 'PAID'; xpAwarded: number }
  /** NOT_FOUND also stands for a reward whose friend's account is gone. UNAVAILABLE: nothing was decided, ask again later. */
  | { state: 'ALREADY_PAID' | 'NO_PURCHASE' | 'SETTLING' | 'TOO_NEW' | 'IN_REVIEW' | 'NOT_FOUND' | 'UNAVAILABLE'; xpAwarded: 0 };

const not = (state: Exclude<ReferralRewardResult['state'], 'PAID'>): ReferralRewardResult => ({ state, xpAwarded: 0 });

type LedgerDb = Pick<Prisma.TransactionClient, 'pointsTransaction' | 'purchase' | 'referralReward'>;

/**
 * The oldest payments name neither a purchase nor a friend. One belongs to a friend who had bought something at the sale it
 * names, so it counts for each of those. When none of them had, nobody can tell, and it counts for every reward the referrer
 * had at the time: rather one bonus too few than the same one twice.
 */
async function oldPaymentStandsFor(db: LedgerDb, reward: ReferralReward): Promise<boolean> {
  const old = await db.pointsTransaction.findMany({
    where: { userId: reward.referrerId, type: TYPE, purchaseId: null, description: { startsWith: DESCRIPTION }, createdAt: { gte: reward.createdAt } },
    select: { saleId: true, createdAt: true, description: true },
  });
  const unnamed = old.filter((row) => !row.description?.includes('(deferred from ')); // those name their reward
  if (unnamed.length === 0) return false;
  const rewards = await db.referralReward.findMany({ where: { referrerId: reward.referrerId }, select: { referredUserId: true, createdAt: true } });
  for (const { saleId, createdAt } of unnamed) {
    const friends = rewards.filter((other) => other.createdAt <= createdAt).map((other) => other.referredUserId);
    const buyers = saleId === null ? [] : await db.purchase.findMany({
      where: { saleId, userId: { in: friends }, createdAt: { lte: createdAt } },
      select: { userId: true },
      distinct: ['userId'],
    });
    if (buyers.length === 0 || buyers.some((buyer) => buyer.userId === reward.referredUserId)) return true;
  }
  return false;
}

/**
 * Was this reward paid before? Every purchase of the friend is looked at, whatever became of it, because the payment names
 * the one it was paid for. A payment that a refund took back does not count: the next real purchase earns it.
 */
async function alreadyPaid(db: LedgerDb, reward: ReferralReward): Promise<boolean> {
  const theirs = await db.purchase.findMany({ where: { userId: reward.referredUserId }, select: { id: true } });
  const rows = await db.pointsTransaction.findMany({
    where: {
      userId: reward.referrerId,
      OR: [
        { type: { in: [TYPE, REFUND_XP_CLAWBACK] }, purchaseId: { in: theirs.map((purchase) => purchase.id) } },
        // How the age-gate job marked its payments until 2026-12-30
        { type: TYPE, description: `${DESCRIPTION} (deferred from ${reward.awardedAt.toISOString()})` },
      ],
    },
    select: { type: true, purchaseId: true },
  });
  const takenBack = new Set(rows.filter((row) => row.type === REFUND_XP_CLAWBACK).map((row) => row.purchaseId));
  if (rows.some((row) => row.type === TYPE && !(row.purchaseId && takenBack.has(row.purchaseId)))) return true;
  return oldPaymentStandsFor(db, reward);
}

/**
 * Pays the bonus if it is due: the friend has a proven purchase that has settled (services/referralPurchaseProof.ts), their
 * account is old enough, and the fraud review is clear or approved. Safe to call any number of times. Never throws.
 * The review comes before the wait, so what has to be looked at by hand is looked at while the purchase settles.
 */
export async function payReferralPurchaseReward(rewardId: string): Promise<ReferralRewardResult> {
  try {
    const load = () =>
      prisma.referralReward.findUnique({ where: { id: rewardId }, include: { referredUser: { select: { createdAt: true } } } });
    let reward = await load();
    if (!reward?.referredUser) return not('NOT_FOUND');
    if (await alreadyPaid(prisma as unknown as Prisma.TransactionClient, reward)) return not('ALREADY_PAID');

    const [first] = await provenPurchases(reward.referredUserId, reward.referrerId);
    if (!first) return not('NO_PURCHASE');

    if (reward.fraudReviewStatus === 'CLEAR') {
      // This can put the reward up for review, so the status is read again after it
      await evaluateReferralFraud(reward.referrerId, reward.referredUserId, reward.id);
      reward = await load();
      if (!reward?.referredUser) return not('NOT_FOUND');
    }
    if (!['CLEAR', 'APPROVED'].includes(reward.fraudReviewStatus)) return not('IN_REVIEW');

    const [purchase] = await settledPurchases(reward.referredUserId, reward.referrerId);
    if (!purchase) {
      await prisma.referralReward.update({
        where: { id: reward.id },
        data: { deferredUntil: settlesAt(first), deferredReason: 'PURCHASE_SETTLING' },
      });
      return not('SETTLING');
    }

    const ageDays = getAccountAgeDays(reward.referredUser.createdAt);
    if (ageDays < MIN_ACCOUNT_AGE_DAYS) {
      await prisma.referralReward.update({
        where: { id: reward.id },
        data: { deferredUntil: new Date(Date.now() + (MIN_ACCOUNT_AGE_DAYS - ageDays) * DAY_MS), deferredReason: 'ACCOUNT_AGE_GATE' },
      });
      return not('TOO_NEW');
    }

    const due = reward;
    const result = await withUserXpLock(due.referrerId, async (tx): Promise<ReferralRewardResult> => {
      if (await alreadyPaid(tx, due)) return not('ALREADY_PAID');
      const award = await awardXp(due.referrerId, TYPE, XP_AWARDS.REFERRAL_FIRST_PURCHASE, {
        purchaseId: purchase.purchaseIds[0],
        description: DESCRIPTION,
      }, tx);
      if (!award) return not('UNAVAILABLE');
      await tx.referralReward.update({ where: { id: due.id }, data: { redeemedAt: new Date(), deferredUntil: null, deferredReason: null } });
      return { state: 'PAID', xpAwarded: award.xpAwarded };
    });
    // A refund that landed while this was being paid found nothing to take back yet. Does nothing when the payment stands.
    if (result.state === 'PAID') await takeBackRefundedPurchaseXp(purchase.purchaseIds[0]);
    return result;
  } catch (error) {
    console.error(`[referralReward] could not settle reward ${rewardId}, nothing paid:`, error);
    return not('UNAVAILABLE');
  }
}

/**
 * Pays organizers the 500 XP for an organizer they referred who bought something at a sale of somebody else: once, and only
 * when the purchase has settled. The PENDING referral is what waits, so nothing is lost between runs. Called daily. Never
 * throws. Returns how many were paid.
 */
export async function payOrganizerReferralPurchases(): Promise<number> {
  let paid = 0;
  try {
    const waiting = await prisma.organizerReferral.findMany({
      where: { status: 'PENDING', referrer: goodStandingWhere(), referee: hasSettledPurchaseWhere() },
      select: { id: true, referrerId: true, refereeId: true },
    });
    for (const { id, referrerId, refereeId } of waiting) {
      try {
        const [purchase] = await settledPurchases(refereeId, referrerId);
        if (!purchase) continue;
        const done = await withUserXpLock(referrerId, async (tx) => {
          if ((await tx.organizerReferral.findUnique({ where: { id }, select: { status: true } }))?.status !== 'PENDING') return false;
          const award = await awardXp(referrerId, 'ORGANIZER_REFERRAL_PURCHASE', XP_AWARDS.ORGANIZER_REFERRAL_PURCHASE, {
            purchaseId: purchase.purchaseIds[0],
            description: 'Referred organizer completed external purchase',
          }, tx);
          if (!award) return false;
          await tx.organizerReferral.update({ where: { id }, data: { status: 'CREDITED' } });
          return true;
        });
        if (done) {
          paid++;
          await takeBackRefundedPurchaseXp(purchase.purchaseIds[0]); // refunded while it was being paid
        }
      } catch (error) {
        console.error(`[referralReward] could not pay organizer referral ${id}, nothing paid:`, error);
      }
    }
  } catch (error) {
    console.error('[referralReward] could not read the organizer referrals:', error);
  }
  return paid;
}

/** What the referrer reads when they claim a reward and nothing is paid now. */
export function noReferralRewardMessage(state: ReferralRewardResult['state']): string {
  switch (state) {
    case 'ALREADY_PAID':
      return 'The XP for this friend is already in your balance.';
    case 'NO_PURCHASE':
      return 'You get this XP once your friend makes their first purchase of $1 or more, paid by card, at a sale you do not run.';
    case 'SETTLING':
      return `Your friend bought something less than ${SETTLE_DAYS} days ago. The XP is added on its own once the purchase is ${SETTLE_DAYS} days old and was not refunded.`;
    case 'TOO_NEW':
      return `Your friend's account is less than ${MIN_ACCOUNT_AGE_DAYS} days old. The XP is added on its own after that.`;
    case 'IN_REVIEW':
      return 'This referral has not been cleared yet, so its XP cannot be added. If a review clears it, the XP is added on its own.';
    default:
      return 'We could not add this XP right now. Please try again later.';
  }
}
