/**
 * Rank Perks System Utilities
 * Source of truth for all Explorer's Guild rank logic
 * No DB calls — pure functions for rank calculation and benefits lookup
 */

import { higherRank, rankForXp, RANK_ORDER, RANK_THRESHOLDS, type ExplorerRankName } from '../lib/explorerRank';

export type ExplorerRank = ExplorerRankName;

export interface RankBenefits {
  rank: ExplorerRank;
  holdDurationMinutes: number;
  maxConcurrentHolds: number;
  enRouteGraceHolds: number;
  wishlistSlots: number | 'unlimited';
  confirmationSkipsPerSale: number | 'all';
  autoConfirmAllHolds: boolean;
  legendaryEarlyAccessHours: number;
  maxTreasureTrails: number | 'unlimited';
  cosmetics: {
    unlocked: string[];
  };
  microSinksAvailable: {
    scoutReveal: boolean;
    haulUnboxing: boolean;
    bumpPost: boolean;
  };
}

export { RANK_THRESHOLDS };

/**
 * Calculate explorer rank from XP
 * @param guildXp Cumulative XP balance
 * @returns Explorer rank
 */
export function calculateRankFromXp(guildXp: number): ExplorerRank {
  return rankForXp(guildXp);
}

/**
 * Get all benefits unlocked by a specific rank
 * Pure function — no DB calls, safe to call from anywhere
 */
export function getRankBenefits(rank: ExplorerRank | string = 'INITIATE'): RankBenefits {
  const normalizedRank = (rank as ExplorerRank) || 'INITIATE';

  const benefitsMap: Record<ExplorerRank, RankBenefits> = {
    INITIATE: {
      rank: 'INITIATE',
      holdDurationMinutes: 30,
      maxConcurrentHolds: 1,
      enRouteGraceHolds: 1,
      wishlistSlots: 1,
      confirmationSkipsPerSale: 0,
      autoConfirmAllHolds: false,
      legendaryEarlyAccessHours: 0,
      maxTreasureTrails: 0,
      cosmetics: { unlocked: [] },
      microSinksAvailable: {
        scoutReveal: false,
        haulUnboxing: false,
        bumpPost: false,
      },
    },
    SCOUT: {
      rank: 'SCOUT',
      holdDurationMinutes: 45,
      maxConcurrentHolds: 1,
      enRouteGraceHolds: 2,
      wishlistSlots: 3,
      confirmationSkipsPerSale: 0,
      autoConfirmAllHolds: false,
      legendaryEarlyAccessHours: 1,
      maxTreasureTrails: 0,
      cosmetics: { unlocked: ['scout_badge', 'scout_map_pin'] },
      microSinksAvailable: {
        scoutReveal: true,
        haulUnboxing: true,
        bumpPost: true,
      },
    },
    RANGER: {
      rank: 'RANGER',
      holdDurationMinutes: 60,
      maxConcurrentHolds: 2,
      enRouteGraceHolds: 2,
      wishlistSlots: 10,
      confirmationSkipsPerSale: 1,
      autoConfirmAllHolds: false,
      legendaryEarlyAccessHours: 2,
      maxTreasureTrails: 3,
      cosmetics: { unlocked: ['ranger_badge', 'ranger_map_pin', 'collector_badges'] },
      microSinksAvailable: {
        scoutReveal: true,
        haulUnboxing: true,
        bumpPost: true,
      },
    },
    SAGE: {
      rank: 'SAGE',
      holdDurationMinutes: 75,
      maxConcurrentHolds: 3,
      enRouteGraceHolds: 3,
      wishlistSlots: 15,
      confirmationSkipsPerSale: 2,
      autoConfirmAllHolds: false,
      legendaryEarlyAccessHours: 4,
      maxTreasureTrails: 'unlimited',
      cosmetics: { unlocked: ['sage_badge', 'sage_map_pin', 'collector_badges', 'leaderboard_visibility'] },
      microSinksAvailable: {
        scoutReveal: true,
        haulUnboxing: true,
        bumpPost: true,
      },
    },
    GRANDMASTER: {
      rank: 'GRANDMASTER',
      holdDurationMinutes: 90,
      maxConcurrentHolds: 3,
      enRouteGraceHolds: 3,
      wishlistSlots: 'unlimited',
      confirmationSkipsPerSale: 'all',
      autoConfirmAllHolds: true,
      legendaryEarlyAccessHours: 6,
      maxTreasureTrails: 'unlimited',
      cosmetics: { unlocked: ['grandmaster_badge', 'custom_map_pin_unlock', 'all_cosmetics_free'] },
      microSinksAvailable: {
        scoutReveal: true,
        haulUnboxing: true,
        bumpPost: true,
      },
    },
  };

  return benefitsMap[normalizedRank] || benefitsMap.INITIATE;
}

export interface RankProgressInfo {
  currentRank: ExplorerRank;
  currentXp: number;
  nextRank: ExplorerRank | null;
  nextRankXp: number;
  xpToNextRank: number;
  percentToNextRank: number;
}

/**
 * Get rank progression info for UI (next rank threshold, XP remaining).
 * Pass the XP ever earned (lib/explorerRank xpTowardRank), and the rank the member holds as heldRank: a rank already
 * reached is kept, and spending XP can leave the balance below it.
 */
export function getRankProgressInfo(guildXp: number, heldRank: ExplorerRank = 'INITIATE'): RankProgressInfo {
  const currentRank = higherRank(heldRank, rankForXp(guildXp));
  const nextRank = RANK_ORDER[RANK_ORDER.indexOf(currentRank) + 1] ?? null;
  const nextRankXp = nextRank ? RANK_THRESHOLDS[nextRank] : Infinity;
  const xpToNextRank = Math.max(0, nextRankXp - guildXp);
  const currentRankXp = RANK_THRESHOLDS[currentRank];
  const percentToNextRank = nextRank
    ? Math.max(0, Math.round(((guildXp - currentRankXp) / (nextRankXp - currentRankXp)) * 100))
    : 100;

  return {
    currentRank,
    currentXp: guildXp,
    nextRank,
    nextRankXp,
    xpToNextRank,
    percentToNextRank,
  };
}

// Export constants for frontend use
export const RANK_NAMES: Record<ExplorerRank, string> = {
  INITIATE: 'Initiate',
  SCOUT: 'Scout',
  RANGER: 'Ranger',
  SAGE: 'Sage',
  GRANDMASTER: 'Grandmaster',
};

export const RANK_COLORS: Record<ExplorerRank, string> = {
  INITIATE: '#6B7280',
  SCOUT: '#3B82F6',
  RANGER: '#10B981',
  SAGE: '#F59E0B',
  GRANDMASTER: '#8B5CF6',
};
