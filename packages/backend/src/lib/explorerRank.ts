/**
 * Explorer rank, one rule for the whole backend:
 *   rank = the higher of the stored rank (User.explorerRank) and the rank the XP ever earned reaches (xpTowardRank).
 * Spending XP lowers the balance, never the rank, and spent XP still counts toward the next one. Only XP whose purchase was
 * refunded or charged back stops counting, and a rank that only it reached goes with it (xpService lowerRankAfterClawBack).
 * A stored rank that lags still reads correctly. An account flagged for fraud keeps the rank it has and gets no other.
 * Every select that feeds effectiveRank spreads RANK_SELECT (or loads the whole row).
 * Keep this file free of imports so any module (and any test mock setup) can load it.
 */
export type ExplorerRankName = 'INITIATE' | 'SCOUT' | 'RANGER' | 'SAGE' | 'GRANDMASTER';

export const RANK_ORDER: ExplorerRankName[] = ['INITIATE', 'SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'];

/** XP at which each rank is reached. */
export const RANK_THRESHOLDS: Record<ExplorerRankName, number> = {
  INITIATE: 0,
  SCOUT: 500,
  RANGER: 2000,
  SAGE: 5000,
  GRANDMASTER: 12000,
};

export interface RankedUser {
  explorerRank?: string | null;
  guildXp?: number | null;
  lifetimeXpEarned?: number | null;
  fraudSuspect?: boolean | null;
}

/** Every column effectiveRank reads. Read them, never send them on. */
export const RANK_SELECT = { explorerRank: true, guildXp: true, lifetimeXpEarned: true, fraudSuspect: true } as const;

/**
 * The XP that counts toward a rank: everything ever earned. guildXp is the spendable balance and goes down when XP is
 * spent, clawed back or expires, so it only decides for accounts whose lifetimeXpEarned was never filled in (XP from
 * before that column existed).
 */
export function xpTowardRank(user: Pick<RankedUser, 'guildXp' | 'lifetimeXpEarned'> | null | undefined): number {
  return Math.max(user?.guildXp ?? 0, user?.lifetimeXpEarned ?? 0);
}

/**
 * A balance for a response. A refund after the XP was spent leaves the balance below zero until new XP covers it; nobody is
 * shown less than 0. Only for showing: the ledger and guildXp keep the real number.
 */
export function shownXp(balance: number | null | undefined): number {
  return Math.max(0, balance ?? 0);
}

/** The rank an XP total reaches. Not a member's rank on its own: use effectiveRank for that. */
export function rankForXp(xp: number | null | undefined): ExplorerRankName {
  const total = xp ?? 0;
  for (let i = RANK_ORDER.length - 1; i > 0; i--) {
    if (total >= RANK_THRESHOLDS[RANK_ORDER[i]]) return RANK_ORDER[i];
  }
  return 'INITIATE';
}

/** The higher of two ranks; a missing or unknown rank counts as INITIATE. */
export function higherRank(a: string | null | undefined, b: string | null | undefined): ExplorerRankName {
  const top = Math.max(RANK_ORDER.indexOf(a as ExplorerRankName), RANK_ORDER.indexOf(b as ExplorerRankName), 0);
  return RANK_ORDER[top];
}

/** The rank a member holds. */
export function effectiveRank(user: RankedUser | null | undefined): ExplorerRankName {
  return higherRank(user?.explorerRank, user?.fraudSuspect ? null : rankForXp(xpTowardRank(user)));
}

/** A user object for a response: the rank they hold, without the columns it was worked out from. */
export function withHeldRank<T extends RankedUser>(user: T): Omit<T, keyof RankedUser> & { explorerRank: ExplorerRankName } {
  const { guildXp: _balance, lifetimeXpEarned: _earned, fraudSuspect: _flag, explorerRank: _stored, ...rest } = user;
  return { ...rest, explorerRank: effectiveRank(user) };
}

/** Prisma User where-fragment: members who hold this rank or a higher one. Combine it with goodStandingWhere (lib/huntPass). */
export function rankAtLeastWhere(rank: ExplorerRankName) {
  return {
    OR: [
      { explorerRank: { in: RANK_ORDER.slice(RANK_ORDER.indexOf(rank)) } },
      { guildXp: { gte: RANK_THRESHOLDS[rank] } },
      { lifetimeXpEarned: { gte: RANK_THRESHOLDS[rank] } },
    ],
  };
}
