/**
 * Hunt Pass entitlement, derived at read time. One rule for the whole backend:
 *   entitled = a paid (or trial) pass that has not expired, OR Grandmaster rank (lib/explorerRank) on an account
 *   in good standing (not deleted, suspended or flagged for fraud).
 * The included pass lasts as long as the rank does, and spending XP or a new year never ends that. Nothing here writes anything:
 * reaching Grandmaster never sets huntPass* columns and never touches a subscription or a charge.
 * Every select that feeds these helpers spreads HUNT_PASS_SELECT (or loads the whole row).
 * It only imports lib/explorerRank, which imports nothing, so any module and any test mock setup can load it.
 */
import { effectiveRank, RANK_SELECT, RANK_THRESHOLDS, type RankedUser } from './explorerRank';

export interface HuntPassUser extends RankedUser {
  huntPassActive?: boolean | null;
  huntPassExpiry?: Date | string | null;
  suspendedAt?: Date | string | null;
  deletedAt?: Date | string | null;
}

export type HuntPassSource = 'rank' | 'paid' | null;

export const HUNT_PASS_INCLUDED_CODE = 'HUNT_PASS_INCLUDED';

/** Notification type of the one-time "you pay for a pass your rank includes" notice (jobs/squareBillingChargeJob.ts). */
export const HUNT_PASS_INCLUDED_NOTICE = 'HUNT_PASS_INCLUDED_NOTICE';

/** Notification types about a sign-up charge Square never answered (services/huntPassSignupSettlement.ts), each told once. */
export const HUNT_PASS_SIGNUP_NOTICE_PREFIX = 'huntpass_signup_';

/** Also in the rank-up notice of someone who pays (services/xpService.ts), so nobody is told twice. */
export const PAID_PASS_STILL_RENEWS = 'Your paid Hunt Pass subscription still renews at $4.99';

/** The columns behind the rank-included pass. Read them, never send them on. */
export const RANK_PASS_SELECT = {
  ...RANK_SELECT,
  suspendedAt: true,
  deletedAt: true,
} as const;

/** Every column hasHuntPass reads. */
export const HUNT_PASS_SELECT = {
  huntPassActive: true,
  huntPassExpiry: true,
  ...RANK_PASS_SELECT,
} as const;

/** A bought or trial pass whose period has not ended. */
export function hasPaidHuntPass(user: HuntPassUser | null | undefined, now: Date = new Date()): boolean {
  return Boolean(user?.huntPassActive && user.huntPassExpiry && new Date(user.huntPassExpiry) > now);
}

/** Included at no cost with the Grandmaster rank. */
export function hasRankHuntPass(user: HuntPassUser | null | undefined): boolean {
  if (!user || user.fraudSuspect || user.suspendedAt || user.deletedAt) return false;
  return effectiveRank(user) === 'GRANDMASTER';
}

export function hasHuntPass(user: HuntPassUser | null | undefined, now: Date = new Date()): boolean {
  return hasRankHuntPass(user) || hasPaidHuntPass(user, now);
}

/** 'rank' wins over 'paid' (it never ends); whether they also pay is hasPaidHuntPass. */
export function huntPassSource(user: HuntPassUser | null | undefined, now: Date = new Date()): HuntPassSource {
  if (hasRankHuntPass(user)) return 'rank';
  return hasPaidHuntPass(user, now) ? 'paid' : null;
}

/** XP with the Hunt Pass 1.5x applied when the user holds one. */
export function withHuntPassBonus(user: HuntPassUser | null | undefined, xp: number): number {
  return hasHuntPass(user) ? Math.round(xp * 1.5) : xp;
}

/** Prisma User where-fragment: accounts that are not deleted, suspended or flagged for fraud. */
export function goodStandingWhere() {
  return { fraudSuspect: false, suspendedAt: null, deletedAt: null };
}

/** Prisma User where-fragment matching hasRankHuntPass. */
export function rankHuntPassWhere() {
  return {
    OR: [
      { explorerRank: 'GRANDMASTER' as const },
      { guildXp: { gte: RANK_THRESHOLDS.GRANDMASTER } },
      { lifetimeXpEarned: { gte: RANK_THRESHOLDS.GRANDMASTER } },
    ],
    ...goodStandingWhere(),
  };
}

/** Prisma User where-fragment for "everyone who holds a Hunt Pass". */
export function huntPassHolderWhere(now: Date = new Date()) {
  return {
    OR: [{ huntPassActive: true, huntPassExpiry: { gt: now } }, rankHuntPassWhere()],
  };
}

/** The two derived fields every user payload carries next to the raw huntPass* columns. */
export function huntPassFields(user: HuntPassUser | null | undefined, now: Date = new Date()) {
  return { hasHuntPass: hasHuntPass(user, now), huntPassSource: huntPassSource(user, now) };
}
