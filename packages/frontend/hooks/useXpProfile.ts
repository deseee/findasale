import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';
import { ExplorerRank } from '../components/RankBadge';

export interface XpProfileData {
  guildXp: number; // the balance; spending lowers it
  spendableXp: number;
  explorerRank: ExplorerRank;
  huntPassActive: boolean;
  huntPassExpiry: string | null;
  /** true for a paid or trial pass, and for Grandmasters (included free) */
  hasHuntPass?: boolean;
  huntPassSource?: 'rank' | 'paid' | null;
  rankProgress: {
    currentXp: number; // XP earned toward the next rank, spent XP included
    nextRankXp: number;
    nextRank: ExplorerRank | null; // null if at GRANDMASTER
  };
}

/**
 * useXpProfile — fetches the authenticated user's guild XP, explorer rank, and rank progress.
 * Returns null data when unauthenticated (query is disabled).
 */
const useXpProfile = (enabled = true) => {
  return useQuery<XpProfileData>({
    queryKey: ['xpProfile'],
    queryFn: async () => {
      const response = await api.get('/xp/profile');
      return response.data as XpProfileData;
    },
    enabled,
    staleTime: 300_000, // 300 seconds
  });
};

export default useXpProfile;
