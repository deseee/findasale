import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../components/AuthContext';
import api from '../lib/api';

/**
 * Fetch all challenges (past, current, upcoming)
 */
export const useAllChallenges = () => {
  return useQuery({
    queryKey: ['challenges', 'all'],
    queryFn: async () => (await api.get('/challenges')).data,
    staleTime: 1000 * 60 * 60, // 1 hour
  });
};

/**
 * Fetch active challenges with objectives
 */
export const useActiveChallenges = () => {
  return useQuery({
    queryKey: ['challenges', 'active'],
    queryFn: async () => (await api.get('/challenges/active')).data,
    staleTime: 1000 * 60 * 15, // 15 minutes
  });
};

/**
 * Fetch authenticated user's progress on all active challenges
 */
export const useMyChallengeProgress = () => {
  const { user } = useAuth();

  return useQuery({
    queryKey: ['challenges', 'my-progress', user?.id],
    queryFn: async () => (await api.get('/challenges/my-progress')).data,
    enabled: !!user,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
};

/**
 * Fetch leaderboard for a specific challenge
 */
export const useLeaderboard = (challengeId: string) => {
  return useQuery({
    queryKey: ['challenges', 'leaderboard', challengeId],
    queryFn: async () => (await api.get(`/challenges/${encodeURIComponent(challengeId)}/leaderboard`)).data,
    enabled: !!challengeId,
    staleTime: 1000 * 60 * 30, // 30 minutes
  });
};
