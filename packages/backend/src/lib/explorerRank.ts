/**
 * Explorer rank, one rule for the whole backend:
 *   rank = the higher of the stored rank (User.explorerRank) and the rank the XP balance (User.guildXp) reaches.
 * Ranks are permanent: spending XP lowers the balance, never the stored rank. A stored rank that lags the balance
 * still reads correctly. Every select that feeds effectiveRank needs explorerRank AND guildXp.
 * Keep this file free of imports so any module (and any test mock setup) can load it.
 */
export type ExplorerRankName = 'INITIATE' | 'SCOUT' | 'RANGER' | 'SAGE' | 'GRANDMASTER';

export const RANK_ORDER: ExplorerRankName[] = ['INITIATE', 'SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'];

/** XP balance at which each rank is reached. */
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
}

/** The rank an XP balance reaches. */
export function rankForXp(xp: number | null | undefined): ExplorerRankName {
  const balance = xp ?? 0;
  for (let i = RANK_ORDER.length - 1; i > 0; i--) {
    if (balance >= RANK_THRESHOLDS[RANK_ORDER[i]]) return RANK_ORDER[i];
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
  return higherRank(user?.explorerRank, rankForXp(user?.guildXp));
}

/** A user object for a response: the rank they hold, without the balance it was worked out from. */
export function withHeldRank<T extends RankedUser>(user: T): Omit<T, 'guildXp' | 'explorerRank'> & { explorerRank: ExplorerRankName } {
  const { guildXp: _balance, explorerRank: _stored, ...rest } = user;
  return { ...rest, explorerRank: effectiveRank(user) };
}

/** Prisma User where-fragment: members who hold this rank or a higher one. */
export function rankAtLeastWhere(rank: ExplorerRankName) {
  return {
    OR: [
      { explorerRank: { in: RANK_ORDER.slice(RANK_ORDER.indexOf(rank)) } },
      { guildXp: { gte: RANK_THRESHOLDS[rank] } },
    ],
  };
}
