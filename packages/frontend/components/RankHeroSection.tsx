import React from 'react';
import Link from 'next/link';
import { Compass } from 'lucide-react';
import RankBadge, { ExplorerRank } from './RankBadge';
import RankProgressBar from './RankProgressBar';
import { grandmasterEarlyAccessPerk } from '../lib/huntPass';

interface RankHeroSectionProps {
  rank: ExplorerRank;
  rankXp: number; // XP earned toward the next rank (spent XP included), not the balance
  xpToNext: number;
  userName?: string;
  xpToNextRank?: number; // Amount of XP needed to reach next rank
  huntPassIncluded?: boolean; // the server says this member's rank includes the pass (huntPassSource 'rank')
}

// Rank-specific perks (top 4-5 for display)
const RANK_PERKS: Record<ExplorerRank, string[]> = {
  INITIATE: ['Hold items for 30 minutes', 'Save 1 item to wishlist'],
  SCOUT: [
    'Hold items for 45 minutes',
    'Save up to 3 items',
    '1-hour early access to Legendary items',
    'Scout Reveal + Haul Unboxing unlocked',
  ],
  RANGER: [
    'Hold items for 60 minutes',
    'Hold 2 items at once',
    '2-hour early access',
    'Save up to 10 items',
    'Treasure Trails: 3/week',
  ],
  SAGE: [
    'Hold items for 75 minutes',
    'Hold 3 items at once',
    '4-hour early access',
    'Leaderboard visibility',
    'Treasure Trails: unlimited',
  ],
  GRANDMASTER: [
    'Hold items for 90 minutes',
    'All holds auto-confirm',
    grandmasterEarlyAccessPerk(false),
    'Unlimited wishlist',
    'All cosmetics unlocked',
  ],
};

// Rank thresholds for XP progress (must match backend RANK_THRESHOLDS)
const RANK_THRESHOLDS: Record<ExplorerRank, number> = {
  INITIATE: 0,
  SCOUT: 500,
  RANGER: 2000,
  SAGE: 5000,
  GRANDMASTER: 12000,
};

// Map current rank to next rank
const NEXT_RANK_MAP: Record<ExplorerRank, ExplorerRank | null> = {
  INITIATE: 'SCOUT',
  SCOUT: 'RANGER',
  RANGER: 'SAGE',
  SAGE: 'GRANDMASTER',
  GRANDMASTER: null,
};

// Rank-specific hero section styles (gradient background and border colors)
const getRankHeroStyles = (rank: ExplorerRank): string => {
  switch (rank) {
    case 'INITIATE':
      return 'bg-gradient-to-r from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20 border-amber-200 dark:border-amber-700/40';
    case 'SCOUT':
      return 'bg-gradient-to-r from-green-50 to-teal-50 dark:from-green-900/20 dark:to-teal-900/20 border-green-300 dark:border-green-700/40';
    case 'RANGER':
      return 'bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-900/20 dark:to-indigo-900/20 border-blue-300 dark:border-blue-700/40';
    case 'SAGE':
      return 'bg-gradient-to-r from-purple-50 to-pink-50 dark:from-purple-900/20 dark:to-pink-900/20 border-purple-300 dark:border-purple-700/40';
    case 'GRANDMASTER':
      return 'bg-gradient-to-r from-gray-900 to-gray-800 dark:from-gray-800 dark:to-slate-700 border-yellow-400 dark:border-yellow-400';
  }
};

// Rank-specific text colors. The Grandmaster card is dark in both themes, the others follow the theme.
const THEMED_TEXT = { body: 'text-gray-700 dark:text-gray-200', link: 'text-sage-700 hover:text-sage-900 dark:text-sage-300 dark:hover:text-sage-100' };
const getRankTextColors = (
  rank: ExplorerRank,
): { title: string; subtitle: string; body: string; link: string } => {
  switch (rank) {
    case 'INITIATE':
      return {
        title: 'text-amber-900 dark:text-amber-200',
        subtitle: 'text-amber-700 dark:text-amber-400',
        ...THEMED_TEXT,
      };
    case 'SCOUT':
      return {
        title: 'text-green-900 dark:text-green-200',
        subtitle: 'text-green-800 dark:text-green-400',
        ...THEMED_TEXT,
      };
    case 'RANGER':
      return {
        title: 'text-blue-900 dark:text-blue-200',
        subtitle: 'text-blue-700 dark:text-blue-300',
        ...THEMED_TEXT,
      };
    case 'SAGE':
      return {
        title: 'text-purple-900 dark:text-purple-200',
        subtitle: 'text-purple-700 dark:text-purple-300',
        ...THEMED_TEXT,
      };
    case 'GRANDMASTER':
      return {
        title: 'text-yellow-400 dark:text-yellow-300',
        subtitle: 'text-yellow-300 dark:text-yellow-400',
        body: 'text-gray-200',
        link: 'text-yellow-300 hover:text-yellow-200',
      };
  }
};

// Next rank unlock preview copy
const NEXT_RANK_PERKS: Record<ExplorerRank, string> = {
  INITIATE:
    'Scout Reveal, longer holds, and 3 wishlist slots',
  SCOUT:
    '60-min holds, 2 concurrent holds, and Treasure Trails',
  RANGER:
    '75-min holds, 3 concurrent holds, and 4-hour early access',
  SAGE:
    'auto-confirm holds, 6-hour early access, free Hunt Pass so you see Legendary items right away, all cosmetics free',
  GRANDMASTER: 'Peak rank achieved. All perks unlocked 👑',
};

export const RankHeroSection: React.FC<RankHeroSectionProps> = ({
  rank,
  rankXp,
  xpToNext,
  userName = 'Explorer',
  xpToNextRank = 0,
  huntPassIncluded = false,
}) => {
  const perks = RANK_PERKS[rank].map((perk) =>
    perk === grandmasterEarlyAccessPerk(false) ? grandmasterEarlyAccessPerk(huntPassIncluded) : perk
  );
  const displayPerks = perks.slice(0, 4);
  const textColors = getRankTextColors(rank);
  const NEXT_RANK_MAP: Record<ExplorerRank, ExplorerRank | null> = {
    INITIATE: 'SCOUT',
    SCOUT: 'RANGER',
    RANGER: 'SAGE',
    SAGE: 'GRANDMASTER',
    GRANDMASTER: null,
  };
  const nextRank = NEXT_RANK_MAP[rank];
  const nextRankThreshold = nextRank ? RANK_THRESHOLDS[nextRank] : RANK_THRESHOLDS.GRANDMASTER;
  const calculatedXpToNext = Math.max(0, nextRankThreshold - rankXp);

  return (
    <div className={`rounded-lg border-2 p-5 mb-4 ${getRankHeroStyles(rank)}`}>
      {/* Header: Rank Badge + Title */}
      {/* On a phone the name goes under the badge: beside it there is no room for a longer one */}
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3 mb-6">
        <RankBadge rank={rank} size="lg" />
        <div className="flex-1 min-w-[12rem]">
          <h1 className={`text-3xl font-bold ${textColors.title} mb-1 [overflow-wrap:anywhere]`}>
            {userName}
          </h1>
          <p className={`text-lg ${textColors.subtitle} font-semibold`}>
            {rank.charAt(0) + rank.slice(1).toLowerCase()} Explorer
          </p>
        </div>
      </div>

      {/* XP Progress */}
      <div className="mb-6">
        <RankProgressBar
          currentXp={rankXp}
          nextRankXp={xpToNext}
          currentRank={rank}
          nextRank={NEXT_RANK_MAP[rank]}
          onDark={rank === 'GRANDMASTER'}
        />
      </div>

      {/* Current Rank Perks - Single Line */}
      <div className="mb-4">
        <p className={`text-sm ${textColors.body} mb-3`}>
          {displayPerks.join(' · ')}
        </p>
        <Link
          href="/shopper/ranks"
          className={`text-sm font-semibold ${textColors.link} inline-flex items-center gap-1`}
        >
          See all perks →
        </Link>
      </div>

      {/* XP Stats & Next Rank Preview */}
      <div className="mt-6 space-y-2">
        {rank === 'GRANDMASTER' ? (
          <div>
            <p className={`text-lg font-semibold ${textColors.title}`}>
              {NEXT_RANK_PERKS.GRANDMASTER}
            </p>
          </div>
        ) : (
          <div>
            <p className={`text-base font-semibold ${textColors.title}`}>
              {calculatedXpToNext.toLocaleString()} XP to{' '}
              {nextRank ? nextRank.charAt(0) + nextRank.slice(1).toLowerCase() : 'Grandmaster'}. Unlock {NEXT_RANK_PERKS[rank]}
            </p>
            <p className={`text-xs ${textColors.subtitle}`}>
              {rankXp.toLocaleString()} / {nextRankThreshold.toLocaleString()} XP
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

export default RankHeroSection;
