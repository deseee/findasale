import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { prisma } from '../lib/prisma';
import { payReferralPurchaseReward } from '../services/referralRewardService';

/**
 * D-XP-004 Phase 4: Referral Reward Age Gate Cron
 * Runs daily at 2 AM UTC
 * Processes deferred referral rewards that are now eligible:
 * - Checks if deferredUntil <= now
 * - Has services/referralRewardService.ts pay them: it checks the account age, the purchase and the review, and pays once
 */

export async function processDeferredReferralRewards(now: Date = new Date()): Promise<void> {
  const eligibleRewards = await prisma.referralReward.findMany({
    where: { deferredUntil: { lte: now }, deferredReason: 'ACCOUNT_AGE_GATE', fraudReviewStatus: { in: ['CLEAR', 'APPROVED'] } },
    select: { id: true },
  });
  console.log(`[referralRewardAgeGateCron] Found ${eligibleRewards.length} rewards eligible for processing`);

  for (const { id } of eligibleRewards) {
    const { state } = await payReferralPurchaseReward(id); // never throws
    // Settled, or the purchase is gone (refunded): a new purchase looks at the reward again. The rest is tried tomorrow.
    if (state === 'ALREADY_PAID' || state === 'NO_PURCHASE') {
      await prisma.referralReward
        .update({ where: { id }, data: { deferredUntil: null, deferredReason: null } })
        .catch((err: unknown) => console.error(`[referralRewardAgeGateCron] Failed to clear reward ${id}:`, err));
    }
    console.log(`[referralRewardAgeGateCron] Reward ${id}: ${state}`);
  }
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
