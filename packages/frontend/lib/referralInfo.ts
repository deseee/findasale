/**
 * What inviting a friend pays, and how the numbers on the referral pages are read.
 * The amounts are the server's (backend services/xpService.ts and referralPurchaseProof.ts); the test compares them.
 */
export const REFERRAL_XP = { signup: 20, signupMonthlyLimit: 100, firstPurchase: 500, settleDays: 14 } as const;

export const REFERRAL_SIGNUP_TEXT = `when a friend signs up with your link, up to ${REFERRAL_XP.signupMonthlyLimit} XP a month`;

export const REFERRAL_PURCHASE_TEXT =
  `for their first purchase of $1 or more paid by card at a sale you don't run. It is added about ${REFERRAL_XP.settleDays} days after the purchase, if it was not refunded`;

export interface ReferralNumbers {
  joined: number;
  bonusesPaid: number;
  waiting: number;
}

/** pendingRewards counts the friends whose purchase bonus has not been paid yet; for all the others it has. */
export function referralNumbers(stats?: { totalReferrals?: number; pendingRewards?: number } | null): ReferralNumbers {
  const joined = Math.max(0, stats?.totalReferrals ?? 0);
  const waiting = Math.min(joined, Math.max(0, stats?.pendingRewards ?? 0));
  return { joined, bonusesPaid: joined - waiting, waiting };
}
