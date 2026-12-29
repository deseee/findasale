/**
 * Hunt Pass entitlement, derived at read time. One rule for the whole backend:
 *   entitled = a paid (or trial) pass that has not expired, OR explorerRank GRANDMASTER.
 * Ranks are permanent, so a Grandmaster's included pass is permanent too. Nothing here writes anything:
 * reaching Grandmaster never sets huntPass* columns and never touches a subscription or a charge.
 * Every select that feeds these helpers needs huntPassActive, huntPassExpiry AND explorerRank.
 * Keep this file free of imports so any module (and any test mock setup) can load it.
 */
export interface HuntPassUser {
  huntPassActive?: boolean | null;
  huntPassExpiry?: Date | string | null;
  explorerRank?: string | null;
}

export type HuntPassSource = 'rank' | 'paid' | null;

export const HUNT_PASS_INCLUDED_CODE = 'HUNT_PASS_INCLUDED';

/** A bought or trial pass whose period has not ended. */
export function hasPaidHuntPass(user: HuntPassUser | null | undefined, now: Date = new Date()): boolean {
  return Boolean(user?.huntPassActive && user.huntPassExpiry && new Date(user.huntPassExpiry) > now);
}

/** Included at no cost with the Grandmaster rank. */
export function hasRankHuntPass(user: HuntPassUser | null | undefined): boolean {
  return user?.explorerRank === 'GRANDMASTER';
}

export function hasHuntPass(user: HuntPassUser | null | undefined, now: Date = new Date()): boolean {
  return hasRankHuntPass(user) || hasPaidHuntPass(user, now);
}

/** 'rank' wins over 'paid' (it never ends); whether they also pay is hasPaidHuntPass. */
export function huntPassSource(user: HuntPassUser | null | undefined, now: Date = new Date()): HuntPassSource {
  if (hasRankHuntPass(user)) return 'rank';
  return hasPaidHuntPass(user, now) ? 'paid' : null;
}

/** Prisma User where-fragment for "everyone who holds a Hunt Pass". */
export function huntPassHolderWhere(now: Date = new Date()) {
  return {
    OR: [
      { huntPassActive: true, huntPassExpiry: { gt: now } },
      { explorerRank: 'GRANDMASTER' as const },
    ],
  };
}

/** The two derived fields every user payload carries next to the raw huntPass* columns. */
export function huntPassFields(user: HuntPassUser | null | undefined, now: Date = new Date()) {
  return { hasHuntPass: hasHuntPass(user, now), huntPassSource: huntPassSource(user, now) };
}
