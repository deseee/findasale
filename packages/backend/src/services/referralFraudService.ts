import { prisma } from '../lib/prisma';
import { tellAdmins } from '../lib/claimReview';
import { createNotification } from '../lib/notificationService';

// D-XP-004: Referral Fraud Gate — observational service
// Phase 3: Device/IP fraud detection (observational mode, no blocking)
// Phase 4: Account age gate, IP velocity checks

// Observational mode flag — flip to true in Phase 4 to activate blocking
const FRAUD_GATE_ACTIVE = false;

/**
 * Minimum account age in days before XP reward is eligible
 * Used in Phase 4 for account age gate
 */
export const MIN_ACCOUNT_AGE_DAYS = 7;

/**
 * Fraud score threshold for automatic deferral
 * Scores >= 50 trigger review needed before XP award
 */
const FRAUD_GATE_THRESHOLD = 50;

/**
 * Check if multiple accounts share the same device fingerprint
 * and used the same referral code
 * Returns score 0-100: High = suspicious
 */
export async function checkDeviceAbuse(
  referrerId: string,
  referredUserId: string
): Promise<number> {
  try {
    // Get the referred user's device fingerprint
    const referredUser = await prisma.user.findUnique({
      where: { id: referredUserId },
      select: { deviceFingerprint: true }
    });

    if (!referredUser?.deviceFingerprint) {
      return 0; // No fingerprint data
    }

    // Count other users with same device fingerprint who used the same referral code
    const sharedDeviceCount = await prisma.referral.count({
      where: {
        referrerId,
        referredUser: {
          deviceFingerprint: referredUser.deviceFingerprint
        },
        referredUserId: { not: referredUserId } // Exclude self
      }
    });

    // Scoring: 3+ shared device accounts = highly suspicious
    if (sharedDeviceCount >= 3) return 80;
    if (sharedDeviceCount >= 2) return 40;
    return 0; // One or zero other accounts with same device
  } catch (error) {
    console.error('[referralFraud] checkDeviceAbuse error:', error);
    return 0; // Fail open: don't block on errors
  }
}

/**
 * Check if referrer has sent 5+ referrals in past 7 days
 * (IP velocity check — rapid referral velocity is suspicious)
 * Returns score 0-100
 */
export async function checkReferralVelocity(referrerId: string): Promise<number> {
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    // Count ReferralReward records for this referrer in last 7 days
    const recentReferralCount = await prisma.referralReward.count({
      where: {
        referrerId,
        createdAt: { gte: sevenDaysAgo }
      }
    });

    // Scoring: 10+ referrals in 7 days = very high velocity
    if (recentReferralCount >= 10) return 90;
    if (recentReferralCount >= 5) return 50;
    return 0; // Normal velocity
  } catch (error) {
    console.error('[referralFraud] checkReferralVelocity error:', error);
    return 0; // Fail open
  }
}

/**
 * The second sign that a burst of sign-ups needs before it holds a reward: the friend uses the device or the payment card of
 * the referrer, or of one other friend. (No sign-up IP is stored for an account, so that cannot be compared.)
 */
export async function sharedIdentitySignal(referrerId: string, referredUserId: string): Promise<'SHARED_DEVICE' | 'SHARED_PAYMENT_CARD' | null> {
  try {
    const friend = await prisma.user.findUnique({
      where: { id: referredUserId },
      select: { deviceFingerprint: true, stripeCardFingerprint: true },
    });
    const others = await prisma.referral.findMany({ where: { referrerId, referredUserId: { not: referredUserId } }, select: { referredUserId: true } });
    const same = async (where: { deviceFingerprint: string } | { stripeCardFingerprint: string }) =>
      (await prisma.user.count({ where: { id: { in: [referrerId, ...others.map((other) => other.referredUserId)] }, ...where } })) > 0;
    if (friend?.deviceFingerprint && (await same({ deviceFingerprint: friend.deviceFingerprint }))) return 'SHARED_DEVICE';
    if (friend?.stripeCardFingerprint && (await same({ stripeCardFingerprint: friend.stripeCardFingerprint }))) return 'SHARED_PAYMENT_CARD';
    return null;
  } catch (error) {
    console.error('[referralFraud] sharedIdentitySignal error:', error);
    return null; // Fail open, like the other checks
  }
}
const SHARED_IDENTITY_SCORE = 40;

/** A reward went up for review: the admins hear it, and the member that it is being checked. Never throws. */
async function tellAboutReview(referrerId: string): Promise<void> {
  await tellAdmins({
    type: 'referral_reward_review',
    title: 'A referral reward is waiting for your review',
    body: 'A referral looks like it could be one person with several accounts, so its XP is on hold until you approve or reject it.',
    link: '/admin/referral-fraud-signals',
  });
  await createNotification({
    userId: referrerId,
    type: 'referral_reward_review',
    title: 'We are checking one of your referrals',
    body: "We look at some referrals by hand before their XP is added. You don't need to do anything: once it is cleared, the XP is added on its own.",
    link: '/shopper/referrals',
    channel: 'OPERATIONAL',
  }).catch((err) => console.error('[referralFraud] could not tell the member about a review:', err));
}

/**
 * Until 2026-12-30 many sign-ups in a week were enough to hold a reward. Those holds are lifted here, and the reward is
 * judged again by today's rule when it is paid. Claiming a held one marked it redeemed and never paid it, so that mark goes
 * and the reward is due now: services/referralRewardService.ts looks in the ledger before it pays, and one that was paid is
 * only marked again. Returns the friends whose reward was cleared. Called daily.
 */
export async function clearVelocityOnlyHolds(): Promise<string[]> {
  const held = await prisma.referralReward.findMany({
    where: { fraudReviewStatus: 'PENDING_REVIEW', deviceFraudScore: 0, ipFraudScore: { gt: 0 } },
    select: { id: true, referredUserId: true },
  });
  if (held.length === 0) return [];
  const ids = held.map((reward) => reward.id);
  await prisma.$transaction([
    prisma.referralReward.updateMany({
      where: { id: { in: ids }, fraudReviewStatus: 'PENDING_REVIEW', redeemedAt: { not: null } },
      data: { redeemedAt: null, deferredUntil: new Date() },
    }),
    prisma.referralReward.updateMany({ where: { id: { in: ids }, fraudReviewStatus: 'PENDING_REVIEW' }, data: { fraudReviewStatus: 'CLEAR' } }),
    prisma.referralFraudSignal.updateMany({
      where: { referralRewardId: { in: ids }, reviewOutcome: 'PENDING' },
      data: { reviewOutcome: 'APPROVED', reviewedAt: new Date(), notes: 'Cleared automatically: many sign-ups alone no longer hold a reward.' },
    }),
  ]);
  return held.map((reward) => reward.referredUserId);
}

/**
 * Get account age in days
 */
export function getAccountAgeDays(createdAt: Date): number {
  const ageMs = Date.now() - createdAt.getTime();
  return Math.floor(ageMs / (24 * 60 * 60 * 1000));
}

/**
 * Composite fraud evaluation
 * Runs device abuse and referral velocity checks
 * Puts the reward up for review, with a ReferralFraudSignal record, if the score is over 30. A burst of sign-ups alone never
 * does: someone who tells a whole club about us is who we want. It takes a second sign (sharedIdentitySignal).
 * Returns: { shouldDefer, fraudScore, signals }
 *
 * In Phase 3 (observational): logs signals but never sets shouldDefer = true
 * In Phase 4 (active): sets shouldDefer = true if score >= FRAUD_GATE_THRESHOLD
 */
export async function evaluateReferralFraud(
  referrerId: string,
  referredUserId: string,
  referralRewardId: string
): Promise<{ shouldDefer: boolean; fraudScore: number; signals: string[] }> {
  try {
    const signals: string[] = [];
    let compositeScore = 0;

    // Check device abuse
    const deviceScore = await checkDeviceAbuse(referrerId, referredUserId);
    if (deviceScore > 0) {
      signals.push('DEVICE_ABUSE');
      compositeScore += deviceScore;
    }

    // Check referral velocity
    const velocityScore = await checkReferralVelocity(referrerId);
    if (velocityScore > 0) {
      signals.push('IP_VELOCITY');
      compositeScore += velocityScore;
    }

    const sharedIdentity = velocityScore > 0 && deviceScore === 0 ? await sharedIdentitySignal(referrerId, referredUserId) : null;
    if (sharedIdentity) {
      signals.push(sharedIdentity);
      compositeScore += SHARED_IDENTITY_SCORE;
    }

    // Average the scores to normalize to 0-100
    const fraudScore = signals.length > 0 ? Math.floor(compositeScore / signals.length) : 0;

    // Hold the reward and record why. Only the caller that moves it out of CLEAR does, so it is recorded and told once.
    if (fraudScore > 30 && (deviceScore > 0 || sharedIdentity)) {
      const held = await prisma.$transaction(async (tx) => {
        const { count } = await tx.referralReward.updateMany({
          where: { id: referralRewardId, fraudReviewStatus: 'CLEAR' },
          data: {
            deviceFraudScore: sharedIdentity ? SHARED_IDENTITY_SCORE : deviceScore,
            ipFraudScore: velocityScore,
            fraudReviewStatus: 'PENDING_REVIEW'
          }
        });
        if (count !== 1) return false;
        await tx.referralFraudSignal.create({
          data: {
            referralRewardId,
            referrerId,
            referredUserId,
            signalType: signals[0] || 'UNKNOWN',
            confidenceScore: fraudScore,
            flags: signals,
            reviewOutcome: 'PENDING'
          }
        });
        return true;
      });
      if (held) await tellAboutReview(referrerId);
    }

    // Phase 3: Observational mode — never defer
    // Phase 4: Flip FRAUD_GATE_ACTIVE to true to enable automatic deferral
    const shouldDefer = FRAUD_GATE_ACTIVE && fraudScore >= FRAUD_GATE_THRESHOLD;

    return {
      shouldDefer,
      fraudScore,
      signals
    };
  } catch (error) {
    console.error('[referralFraud] evaluateReferralFraud error:', error);
    return {
      shouldDefer: false,
      fraudScore: 0,
      signals: []
    };
  }
}
