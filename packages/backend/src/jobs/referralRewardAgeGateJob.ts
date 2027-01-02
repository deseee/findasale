import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { prisma } from '../lib/prisma';
import { clearVelocityOnlyHolds } from '../services/referralFraudService';
import { awardReferralStampForReferee } from '../services/loyaltyService';
import { hasSettledPurchaseWhere } from '../services/referralPurchaseProof';
import { payOrganizerReferralPurchases, payReferralPurchaseReward } from '../services/referralRewardService';

/**
 * D-XP-004 Phase 4: Referral Reward Age Gate Cron
 * Runs daily at 2 AM UTC
 * Processes the referral rewards that waited and are now eligible:
 * - deferredUntil <= now (the account was too new, or the purchase less than 14 days old), or
 * - not paid yet although the friend has a purchase that old, whatever became of the note that it waits
 * - Has services/referralRewardService.ts pay them: it checks the account age, the purchase and the review, and pays once
 * Then the same for organizers who referred an organizer.
 */

export async function processDeferredReferralRewards(now: Date = new Date()): Promise<void> {
  for (const friendId of await clearVelocityOnlyHolds()) await awardReferralStampForReferee(friendId);

  const eligibleRewards = await prisma.referralReward.findMany({
    where: {
      fraudReviewStatus: { in: ['CLEAR', 'APPROVED'] },
      OR: [{ deferredUntil: { lte: now } }, { redeemedAt: null, referredUser: hasSettledPurchaseWhere(now) }],
    },
    select: { id: true },
  });
  console.log(`[referralRewardAgeGateCron] Found ${eligibleRewards.length} rewards eligible for processing`);

  for (const { id } of eligibleRewards) {
    const { state } = await payReferralPurchaseReward(id); // never throws
    // Settled, or the purchase is gone (refunded): a new purchase looks at the reward again. The rest is tried tomorrow.
    if (state === 'ALREADY_PAID' || state === 'NO_PURCHASE') {
      await prisma.referralReward
        .update({
          where: { id },
          data: { deferredUntil: null, deferredReason: null, ...(state === 'ALREADY_PAID' ? { redeemedAt: now } : {}) },
        })
        .catch((err: unknown) => console.error(`[referralRewardAgeGateCron] Failed to clear reward ${id}:`, err));
    }
    console.log(`[referralRewardAgeGateCron] Reward ${id}: ${state}`);
  }

  const organizers = await payOrganizerReferralPurchases(); // never throws
  if (organizers > 0) console.log(`[referralRewardAgeGateCron] Paid ${organizers} organizer referral(s)`);
}

export function scheduleReferralRewardAgeGateCron() {
  // 0 2 * * * = every day at 2 AM UTC
  cron.schedule('20 2 * * *', cronGuard({ jobName: 'referralRewardAgeGateJob' }, async () => {
    try {
      console.log('[referralRewardAgeGateCron] Starting at', new Date().toISOString());

      await processDeferredReferralRewards();

      console.log('[referralRewardAgeGateCron] Completed successfully');
    } catch (error) {
      console.error('[referralRewardAgeGateCron] Job failed:', error);
    }
  }));

  console.log('[referralRewardAgeGateCron] Scheduled (0 2 * * *)');
}
