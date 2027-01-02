/**
 * /shopper/guild-primer - Explorer's Guild Walkthrough Guide
 *
 * Complete guide to the Explorer's Guild rank system, XP earning paths,
 * seasonal adventures, and rank thresholds.
 */

import { useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useAuth } from '../../components/AuthContext';
import useXpProfile from '../../hooks/useXpProfile';

type ExplorerRank = 'INITIATE' | 'SCOUT' | 'RANGER' | 'SAGE' | 'GRANDMASTER';

interface RankInfo {
  rank: ExplorerRank;
  minXp: number;
  maxXp: number;
  emoji: string;
  label: string;
  milestone: string;
  perks: string[];
}

const RANK_THRESHOLDS: RankInfo[] = [
  {
    rank: 'INITIATE',
    minXp: 0,
    maxXp: 499,
    emoji: '🧭',
    label: 'Initiate',
    milestone: 'Everyone starts here',
    perks: ['Hold items for 30 minutes', 'Save 1 item to wishlist'],
  },
  {
    rank: 'SCOUT',
    minXp: 500,
    maxXp: 1999,
    emoji: '🔍',
    label: 'Scout',
    milestone: 'First milestone',
    perks: ['Hold items for 45 minutes', 'Save up to 3 items', '1-hour early access to Legendary items', 'Scout Reveal + Haul Unboxing unlocked'],
  },
  {
    rank: 'RANGER',
    minXp: 2000,
    maxXp: 4999,
    emoji: '🎯',
    label: 'Ranger',
    milestone: 'Serious hunter',
    perks: ['Hold items for 60 minutes', 'Hold 2 items at once', '2-hour early access', 'Save up to 10 items', 'Treasure Trails: 3/week'],
  },
  {
    rank: 'SAGE',
    minXp: 5000,
    maxXp: 11999,
    emoji: '✨',
    label: 'Sage',
    milestone: 'Expert collector',
    perks: ['Hold items for 75 minutes', 'Hold 3 items at once', '4-hour early access', 'Leaderboard visibility', 'Treasure Trails: unlimited'],
  },
  {
    rank: 'GRANDMASTER',
    minXp: 12000,
    maxXp: Infinity,
    emoji: '👑',
    label: 'Grandmaster',
    milestone: 'Mastery achieved',
    perks: ['Hold items for 90 minutes', 'All holds auto-confirm', '6-hour early access', 'Unlimited wishlist', 'All cosmetics unlocked', 'Hunt Pass included free: see Rare and Legendary items right away'],
  },
];

const GuildPrimerPage = () => {
  const { user } = useAuth();
  const { data: xpProfile, isLoading } = useXpProfile(Boolean(user));
  const [expandedRank, setExpandedRank] = useState<ExplorerRank | null>(null);

  const currentRank = xpProfile?.explorerRank as ExplorerRank | undefined;
  const spendableXp = xpProfile?.spendableXp ?? 0;
  const rankProgress = xpProfile?.rankProgress;

  return (
    <>
      <Head>
        <title>Explorer's Guild - FindA.Sale</title>
      </Head>
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
        <div className="max-w-4xl mx-auto px-4 py-12">
          {/* Hero Section */}
          <div className="text-center mb-16">
            <div className="text-7xl mb-4">🗺️</div>
            <h1 className="text-4xl font-bold text-warm-900 dark:text-warm-100 mb-3">
              Explorer's Guild
            </h1>
            <p className="text-xl text-warm-600 dark:text-warm-400 mb-8">
              Your Journey to Mastery
            </p>
            <p className="text-lg text-warm-600 dark:text-warm-400">
              Earn XP, climb ranks, and grab the rewards at each tier. Every action counts.
            </p>

            {/* Personalized Progress Bar */}
            {user && xpProfile && rankProgress && currentRank && !isLoading && (
              <div className="mt-12 bg-white dark:bg-gray-800 rounded-lg p-8 border border-warm-200 dark:border-gray-700">
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <p className="text-sm text-warm-600 dark:text-warm-400 mb-1">Your Current Rank</p>
                    <p className="text-2xl font-bold text-warm-900 dark:text-warm-100">
                      {RANK_THRESHOLDS.find((r) => r.rank === currentRank)?.emoji} {RANK_THRESHOLDS.find((r) => r.rank === currentRank)?.label}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm text-warm-600 dark:text-warm-400 mb-1">XP to spend</p>
                    <p className="text-2xl font-bold text-purple-600 dark:text-purple-300">{spendableXp.toLocaleString()}</p>
                  </div>
                </div>

                {rankProgress.nextRank && (
                  <>
                    <p className="text-sm text-warm-600 dark:text-warm-400 mb-2">
                      Progress to {RANK_THRESHOLDS.find((r) => r.rank === rankProgress.nextRank)?.label}
                    </p>
                    <div className="bg-warm-200 dark:bg-gray-700 rounded-full h-3 overflow-hidden mb-2">
                      <div
                        className="bg-purple-600 dark:bg-purple-400 h-full transition-all"
                        style={{
                          width: `${Math.min(100, (rankProgress.currentXp / rankProgress.nextRankXp) * 100)}%`,
                        }}
                      />
                    </div>
                    <p className="text-xs text-warm-600 dark:text-warm-400">
                      {rankProgress.currentXp.toLocaleString()} / {rankProgress.nextRankXp.toLocaleString()} XP earned. XP you spend still counts here.
                    </p>
                  </>
                )}
                {!rankProgress.nextRank && (
                  <p className="text-sm text-sage-700 dark:text-sage-300 font-semibold">You've reached Grandmaster! 👑</p>
                )}
              </div>
            )}

            {!user && (
              <div className="mt-12 bg-sage-50 dark:bg-gray-800 border border-sage-200 dark:border-gray-600 rounded-lg p-6">
                <p className="text-warm-900 dark:text-gray-100">
                  <Link href="/login" className="font-semibold text-sage-700 dark:text-sage-400 underline hover:text-sage-700 dark:hover:text-sage-300">
                    Log in
                  </Link>{' '}
                  to see your personal progress toward your next rank.
                </p>
              </div>
            )}
          </div>

          {/* The Rank Journey */}
          <div className="mb-16">
            <h2 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-8">
              The Rank Journey
            </h2>
            <div className="space-y-4">
              {RANK_THRESHOLDS.map((rankInfo) => (
                <div
                  key={rankInfo.rank}
                  className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-hidden"
                >
                  <button
                    onClick={() => setExpandedRank(expandedRank === rankInfo.rank ? null : rankInfo.rank)}
                    className="w-full px-6 py-4 flex items-center justify-between hover:bg-warm-50 dark:hover:bg-gray-700/50 transition-colors"
                  >
                    <div className="flex items-center gap-4 text-left">
                      <div className="text-4xl">{rankInfo.emoji}</div>
                      <div>
                        <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100">{rankInfo.label}</h3>
                        <p className="text-sm text-warm-600 dark:text-warm-400">
                          {rankInfo.minXp.toLocaleString()} – {rankInfo.maxXp === Infinity ? '∞' : rankInfo.maxXp.toLocaleString()} XP
                        </p>
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-sage-700 dark:text-sage-300 font-semibold mb-1">{rankInfo.milestone}</p>
                      <span className="text-warm-600 dark:text-warm-400">
                        {expandedRank === rankInfo.rank ? '−' : '+'}
                      </span>
                    </div>
                  </button>

                  {expandedRank === rankInfo.rank && (
                    <div className="px-6 py-4 bg-warm-50 dark:bg-gray-700/30 border-t border-warm-200 dark:border-gray-700">
                      <h4 className="font-semibold text-warm-900 dark:text-warm-100 mb-3">Perks:</h4>
                      <ul className="space-y-2">
                        {rankInfo.perks.map((perk, idx) => (
                          <li key={idx} className="flex items-start gap-2 text-warm-700 dark:text-warm-300">
                            <span className="text-purple-600 dark:text-purple-400 mt-0.5">✓</span>
                            <span>{perk}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* How to Earn XP */}
          <div className="mb-16">
            <h2 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-4">
              How to Earn XP
            </h2>
            <p className="text-warm-600 dark:text-warm-400 mb-8">
              XP isn't a grind. You earn it by doing what you already love. Hunt Pass subscribers earn 1.5× XP on almost every action.
            </p>

            {/* Archetype Cards */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
              <div className="bg-white dark:bg-gray-800 rounded-lg p-6 border border-warm-200 dark:border-gray-700">
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">
                  🔍 Bargain Hunter
                </h3>
                <p className="text-warm-600 dark:text-warm-400 text-sm mb-3">
                  Visits + purchases
                </p>
                <p className="text-xs text-warm-600 dark:text-warm-400">
                  Visit 20 sales a month and you earn 100 XP from visits alone, the most visits can earn in a month. Purchases come on top.
                </p>
              </div>

              <div className="bg-white dark:bg-gray-800 rounded-lg p-6 border border-warm-200 dark:border-gray-700">
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">
                  🎁 Quality Collector
                </h3>
                <p className="text-warm-600 dark:text-warm-400 text-sm mb-3">
                  High-value finds + haul posts
                </p>
                <p className="text-xs text-warm-600 dark:text-warm-400">
                  Curate your collection, earn as you go.
                </p>
              </div>

              <div className="bg-white dark:bg-gray-800 rounded-lg p-6 border border-warm-200 dark:border-gray-700">
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">
                  🤝 Social Connector
                </h3>
                <p className="text-warm-600 dark:text-warm-400 text-sm mb-3">
                  Referrals + shares
                </p>
                <p className="text-xs text-warm-600 dark:text-warm-400">
                  A friend you referred makes their first purchase = 500 XP, enough for Scout. It is added 14 days after they buy.
                </p>
              </div>
            </div>

            {/* Visiting & Exploring */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Visiting & Exploring</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Action</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">Base XP</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-purple-600 dark:text-purple-300">⭐ Hunt Pass</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Check in at a sale</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Once per sale per day. Turning up (check-ins and Photo Station scans) earns XP at 2 sales a day</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Look at a sale&apos;s page</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Once per sale per day. Looking and sharing earn XP at 2 sales a day, counted apart from turning up</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Comeback bonus</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">20</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">30</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">One-time. Returning after 2+ weeks away</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">RSVP to a sale</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">2</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">3</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Once per sale. Max 20 XP/month: 10 RSVPs, or 7 with Hunt Pass</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="mt-3 text-sm text-warm-600 dark:text-warm-400">
                Check-ins, page visits, Photo Station scans and shares together earn up to 100 XP a month. A sale you run yourself does not count.
              </p>
            </div>

            {/* Buying & Bidding */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Buying & Bidding</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Action</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">Base XP</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-purple-600 dark:text-purple-300">⭐ Hunt Pass</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">First purchase ever</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">50</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">75</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">One-time milestone. First purchase on platform</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Purchase</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">10</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">15</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Flat rate per card payment of $1 or more</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Auction win</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">20</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">30</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Flat bonus for competitive wins. Max 100 XP/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Item review</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Per review left on a purchased item</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Fulfill a bounty</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">25</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">38</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">When you deliver on an organizer's find request. Max 100 XP/month</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Community & Content */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Community & Content</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Action</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">Base XP</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-purple-600 dark:text-purple-300">⭐ Hunt Pass</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Haul post</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">15</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">23</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">In-app haul documentation. Max 4/month earn XP</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Haul post gets 2 likes from other people</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Once per haul post. Max 4 posts/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Social share</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Share a sale externally, once per sale. Counts with page visits: 2 sales a day, and part of the 100 XP a month for sales</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Community valuation</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Price opinion on an item. Max 20/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Appraisal selected</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">20</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">30</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Your valuation is part of the community estimate. Max 100 XP a day and 200 XP/month</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Streaks, Milestones & Referrals */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Streaks, Milestones & Referrals</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Action</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">Base XP</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-purple-600 dark:text-purple-300">⭐ Hunt Pass</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">7-day streak bonus</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">150</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Active week completion. Once/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">30-day anniversary</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">250</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">375</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Every 30 days since you joined, if you were active in them</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Explorer Profile complete</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">50</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">75</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">One-time. Specialties, categories, and keywords filled</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Referral. Friend signs up</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">20</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">30</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Awarded when referred user creates an account. Max 100 XP/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Referral. Friend's first purchase</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">500</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">750</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">The big payout. When they actually buy, by card and not at your own sale. Added 14 days after the purchase, if it was not refunded. No monthly limit</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Referral. Organizer's first sale</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">50</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">75</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">When your referred organizer goes live with a sale. Max 250 XP/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Discover a new organizer</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">10</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">15</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Manual submission. Max 1000 XP/month per shopper</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Organizer you introduced claims their storefront</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">200</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">300</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Verified claim. Max 1000 XP/month per shopper</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Organizer you introduced upgrades to PRO</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">300</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">450</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Within 60 days of introduction. One-time per organizer</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* In-Person: Hunt & Scan */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">In-Person: Hunt & Scan</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Action</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">Base XP</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-purple-600 dark:text-purple-300">⭐ Hunt Pass</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Photo Station scan</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">8</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Once per sale. Counts with check-ins: 2 sales a day, and part of the 100 XP a month for sales</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Treasure Hunt clue scan</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">3</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">+10%</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Per QR clue found. Each clue once. Hunt Pass adds +10% on top of your rank multiplier (not a flat bonus). Max 60 XP a day and 300 XP/month, item QR codes included</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Treasure Hunt completion</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">15</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">23</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Bonus for finding all clues. Max 200 XP/month</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* Treasure Trail tiered completion table */}
              <div className="mt-6">
                <h4 className="text-base font-semibold text-warm-900 dark:text-warm-100 mb-2">Treasure Trail Completion Bonus</h4>
                <p className="text-xs text-warm-600 dark:text-warm-400 mb-3">
                  Completion bonus scales with the number of stops. Earned once per trail. More stops = bigger reward. Stops, photos and bonuses together earn up to 150 XP a day and 450 XP a month.
                </p>
                <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-warm-100 dark:bg-gray-700">
                        <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Stops Completed</th>
                        <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">Base XP</th>
                        <th className="px-2 sm:px-4 py-3 text-right font-semibold text-purple-600 dark:text-purple-300">⭐ Hunt Pass</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                      <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                        <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">3 stops</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">40</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">60</td>
                      </tr>
                      <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                        <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">4 stops</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">50</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">75</td>
                      </tr>
                      <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                        <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">5 stops</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">60</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">90</td>
                      </tr>
                      <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                        <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">6 stops</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">70</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">105</td>
                      </tr>
                      <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                        <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">7+ stops</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">80</td>
                        <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">120</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* Organizer Bonuses */}
            <div className="mb-4">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Organizer Bonuses</h3>
              <p className="text-sm text-warm-600 dark:text-warm-400 mb-4">Running sales earns XP too. Organizers are full members of the Guild. Hunt Pass 1.5× applies here too.</p>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Action</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">First sale created</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">25</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">One-time milestone bonus</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Sale published</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">10</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">One-time. Your first sale going live</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Shopper signs up to your sale</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">10</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">When a shopper&apos;s first purchase ever is at your sale</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Haul post published from your sale</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">3</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">When a shopper hauls from your event</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Shopper completes your Treasure Trail</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">15</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Per unique shopper who finishes your trail. Max 100 XP/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Receive 5-star review</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">10</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Per verified 5-star rating from a shopper. Max 100 XP/month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Shopper condition rating received</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">5</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Per rating submitted on your items. Max 50/month</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Spend Your XP — XP Sinks */}
          <div className="mb-16">
            <h2 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-4">
              Spend Your XP. XP Sinks
            </h2>
            <p className="text-warm-600 dark:text-warm-400 mb-8">
              XP is currency. Spend it on cosmetics, gameplay boosts, organizer tools, and guild features.
            </p>

            {/* Cosmetics & Profile */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Cosmetics & Profile</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Item</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Custom Username Color</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">1,000</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Ranger+ / Permanent</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Custom Frame Badge</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">2,500</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Sage+ / Permanent / One choice</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Custom Map Pin</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">1,000 or $10</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer GOLD / Permanent</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Profile Showcase Slot</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">250–500</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / Permanent (Bronze 250, Silver 350, Gold 500)</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Gameplay Boosts */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Gameplay Boosts</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Item</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Rarity Boost (1 Sale)</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">50 or $0.50</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / Until sale ends / Stackable</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Haul Visibility Boost</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">80 or $0.80</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / 7 days</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Bounty Visibility Boost</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">50 or $0.50</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer BRONZE / 7 days</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Wishlist Notification Boost</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100 or $1.00</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / 30 days</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Content Creation & Unlocks */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Content Creation & Unlocks</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Item</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Seasonal Challenge Access</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">250 or $2.50</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ (non-Hunt Pass) / 1 season</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Guide Publication</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100 or $1.00</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Ranger+ / Permanent</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Hunt Pass & Discounts */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Hunt Pass & Discounts</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Item</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Shopper Coupon Tier 1</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / $0.75 off $10+ / XP-only</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Shopper Coupon Tier 2</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">200</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / $2.00 off $25+ / XP-only</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Shopper Coupon Tier 3</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">500</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / $5.00 off $50+ / XP-only</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Hunt Pass Discount</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Scout+ / $1 off one month / One-time</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Early Access Cache</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Account age 30+ days / Weekly gacha spin</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Guild & Social */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Guild & Social</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Item</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Guild/Crew Creation</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">500</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">
                        One-time spend / Public crew, free to join / Max 50 members / Up to 3 crews per shopper /
                        Members get a crew leaderboard, a photo feed and a 1.25x check-in bonus.{' '}
                        <Link href="/shopper/crews" className="text-purple-600 dark:text-purple-300 underline">Browse or create a crew</Link>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Organizer Features */}
            <div className="mb-8">
              <h3 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">Organizer Features</h3>
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-warm-100 dark:bg-gray-700">
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Item</th>
                      <th className="px-2 sm:px-4 py-3 text-right font-semibold text-warm-900 dark:text-warm-100">XP</th>
                      <th className="px-2 sm:px-4 py-3 text-left font-semibold text-warm-900 dark:text-warm-100">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-warm-200 dark:divide-gray-700">
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Sale Bump</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">100 or $1.00</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer BRONZE / 1 hour</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Early Access Boost</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">200 or $2.00</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer GOLD / 1 week</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Listings Extension (10 listings)</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">250 or $2.50</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer SILVER+ / 1 month</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Event Sponsorship (7-day)</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">1,000 or $10</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer GOLD / 7 days</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Event Sponsorship (14-day)</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">1,800 or $18</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer GOLD / 14 days</td>
                    </tr>
                    <tr className="hover:bg-warm-50 dark:hover:bg-gray-700/50">
                      <td className="px-2 sm:px-4 py-3 text-warm-900 dark:text-warm-100">Treasure Trail Sponsor</td>
                      <td className="px-2 sm:px-4 py-3 text-right font-bold text-purple-600 dark:text-purple-300">150 or $1.50</td>
                      <td className="px-2 sm:px-4 py-3 text-warm-600 dark:text-warm-400 text-xs">Organizer BRONZE / Per trail</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Seasonal Adventures */}
          <div className="mb-16">
            <h2 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-4">
              Seasonal Adventures
            </h2>
            <p className="text-warm-600 dark:text-warm-400 mb-8">
              Every season brings new challenges, cosmetics, and a fresh leaderboard. Your rank never resets. Your competition does: the season board in the <Link href="/shopper/hall-of-fame" className="text-purple-600 dark:text-purple-300 underline">Hall of Fame</Link> starts over every January 1 (UTC).
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="bg-gradient-to-br from-green-50 to-emerald-50 dark:from-green-900/20 dark:to-emerald-900/20 rounded-lg p-6 border border-green-200 dark:border-green-700">
                <div className="text-4xl mb-3">🌱</div>
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">March to May: Spring Refresh</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">Hunt for furniture and art, visit new sales, and save your favorites.</p>
              </div>

              <div className="bg-gradient-to-br from-blue-50 to-cyan-50 dark:from-blue-900/20 dark:to-cyan-900/20 rounded-lg p-6 border border-blue-200 dark:border-blue-700">
                <div className="text-4xl mb-3">☀️</div>
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">June to August: Summer Clearance Chase</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">Find deals all summer and hunt for treasures at sales near you.</p>
              </div>

              <div className="bg-gradient-to-br from-orange-50 to-amber-50 dark:from-orange-900/20 dark:to-amber-900/20 rounded-lg p-6 border border-orange-200 dark:border-orange-700">
                <div className="text-4xl mb-3">🍂</div>
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">September to November: Fall Harvest Hunt</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">Track down collectibles and explore the season's best sales.</p>
              </div>

              <div className="bg-gradient-to-br from-indigo-50 to-purple-50 dark:from-indigo-900/20 dark:to-purple-900/20 rounded-lg p-6 border border-indigo-200 dark:border-indigo-700">
                <div className="text-4xl mb-3">❄️</div>
                <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-2">December to February: Holiday Treasure Hunt</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">Find gifts and festive decor at your favorite local sales. It runs straight through New Year.</p>
              </div>
            </div>
          </div>

          {/* The Prestige Layer */}
          <div className="mb-16 bg-gradient-to-br from-purple-50 to-pink-50 dark:from-purple-900/20 dark:to-pink-900/20 rounded-lg p-8 border-2 border-purple-200 dark:border-purple-700">
            <div className="flex items-start gap-4 mb-6">
              <div className="text-5xl">👑</div>
              <div>
                <h2 className="text-2xl font-bold text-warm-900 dark:text-warm-100">What Separates the Best</h2>
              </div>
            </div>

            <div className="space-y-4">
              <div>
                <h3 className="font-semibold text-warm-900 dark:text-warm-100 mb-1">Loot Legend Status</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">
                  Your best finds become a permanent public collection. Your rank appears next to your name everywhere.
                </p>
              </div>

              <div>
                <h3 className="font-semibold text-warm-900 dark:text-warm-100 mb-1">Presales & Exclusives</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">
                  Sage shoppers see Legendary items 4 hours before everyone else. Grandmasters get 6 hours by rank, and their free Hunt Pass opens Rare and Legendary items right away.
                </p>
              </div>

              <div>
                <h3 className="font-semibold text-warm-900 dark:text-warm-100 mb-1">Grandmaster Forever</h3>
                <p className="text-sm text-warm-600 dark:text-warm-400">
                  Grandmaster isn't about winning. It's about mastery. You've attended hundreds of sales, found rare gems, helped other hunters. That's what the badge means.
                </p>
              </div>
            </div>
          </div>

          {/* FAQ */}
          <div className="mb-16">
            <h2 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-8">
              Frequently Asked Questions
            </h2>

            <div className="space-y-4">
              {[
                {
                  q: 'Do I need Hunt Pass to earn XP?',
                  a: 'No. XP is free for all users. Hunt Pass gives you a 1.5x XP multiplier and seasonal challenge access.',
                },
                {
                  q: 'Can I lose my rank?',
                  a: 'No. A rank you have reached is yours to keep. Spending XP lowers your balance, not your rank, and nothing resets it: on January 1 your rank and your XP stay exactly as they were. The one exception is XP from a purchase that is refunded or charged back: that XP goes back, and so does a rank that only it reached. What starts over then (UTC) is the season board in the Hall of Fame, which ranks Sage and Grandmaster members by the XP they earn that year.',
                },
                {
                  q: "What's the fastest path to Scout?",
                  a: 'Visit 5 sales + make 2 purchases + refer 3 friends. You can hit 500 XP in a few weekends.',
                },
                {
                  q: 'Is this worth it if I only go to 5 sales a month?',
                  a: 'Yes. 5 visits = 25 XP/month. Add a purchase or two and a referral, and you\'ll reach Scout inside a year.',
                },
                {
                  q: 'What happens when I reach Grandmaster?',
                  a: 'Hunt Pass is included free with your Grandmaster rank. The pass lasts as long as the rank, so there is nothing to renew or to re-qualify for in January. If you already pay for Hunt Pass, that paid subscription keeps renewing until you cancel it on the Hunt Pass page.',
                },
              ].map((faq, idx) => (
                <details key={idx} className="bg-white dark:bg-gray-800 rounded-lg p-6 border border-warm-200 dark:border-gray-700">
                  <summary className="font-semibold text-warm-900 dark:text-warm-100 cursor-pointer">
                    {faq.q}
                  </summary>
                  <p className="text-warm-600 dark:text-warm-400 mt-3">{faq.a}</p>
                </details>
              ))}
            </div>
          </div>

          {/* Bottom CTAs */}
          <div className="flex flex-col sm:flex-row gap-4 justify-center">
            <Link href="/shopper/dashboard">
              <button className="py-3 px-8 bg-sage-600 hover:bg-sage-700 text-white font-bold rounded-lg transition-colors">
                Start My Journey
              </button>
            </Link>
            <Link href="/shopper/hunt-pass">
              <button className="py-3 px-8 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-lg transition-colors">
                Learn About Hunt Pass
              </button>
            </Link>
          </div>
        </div>
      </div>
    </>
  );
};

export default GuildPrimerPage;
