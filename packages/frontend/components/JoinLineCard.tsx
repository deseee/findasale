/**
 * The shopper's side of the virtual line on the public sale page: join, see your place, leave.
 * The server decides whether this sale has a line (backend lib/lineQueue.ts lineJoinBlock); when it does not,
 * this renders nothing. Signed-in shoppers only.
 */
import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { useToast } from './ToastContext';

interface LineState {
  canJoin: boolean;
  closed?: boolean;
  position?: number;
  aheadOfYou?: number;
  status?: 'WAITING' | 'NOTIFIED' | 'ENTERED' | 'CANCELLED';
}

const JoinLineCard: React.FC<{ saleId: string; userId: string }> = ({ saleId, userId }) => {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const queryKey = ['my-line-position', saleId, userId];

  const { data, isError, refetch } = useQuery<LineState | null>({
    queryKey,
    queryFn: async () => {
      try {
        const res = await api.get(`/lines/${saleId}/my-position`);
        return res.data.open === false ? null : (res.data as LineState);
      } catch (err: any) {
        // Not in the line yet: the 404 says whether joining is possible.
        if (err?.response?.status === 404) return { canJoin: !!err.response.data?.canJoin, closed: !!err.response.data?.closed };
        throw err;
      }
    },
    retry: 1,
    // Keep the position live only while the shopper holds a place.
    refetchInterval: (query: any) => {
      const status = query.state.data?.status;
      return status === 'WAITING' || status === 'NOTIFIED' ? 15000 : false;
    },
  });

  const onError = (fallback: string) => (err: any) => {
    showToast(err?.response?.data?.message ?? fallback, 'error');
    queryClient.invalidateQueries({ queryKey });
  };
  const join = useMutation({
    mutationFn: () => api.post(`/lines/${saleId}/join`),
    onSuccess: () => {
      showToast('You joined the line', 'success');
      return queryClient.invalidateQueries({ queryKey });
    },
    onError: onError('Could not join the line'),
  });
  const leave = useMutation({
    mutationFn: () => api.delete(`/lines/${saleId}/leave`),
    onSuccess: () => {
      showToast('You left the line', 'success');
      return queryClient.invalidateQueries({ queryKey });
    },
    onError: onError('Could not leave the line'),
  });

  const inLine = data?.status === 'WAITING' || data?.status === 'NOTIFIED';
  const entered = data?.status === 'ENTERED';

  // Nothing to show while loading, and nothing for a sale without a line.
  if (isError && !data) {
    return (
      <div className="rounded-xl border border-black/10 dark:border-white/10 bg-[#FBF8F2] dark:bg-[#121826] p-4 text-sm">
        Could not check the line for this sale.{' '}
        <button type="button" onClick={() => refetch()} className="underline font-medium">
          Retry
        </button>
      </div>
    );
  }
  if (data?.closed && !inLine && !entered) {
    return (
      <div role="status" className="rounded-xl border border-black/10 dark:border-white/10 bg-[#FBF8F2] dark:bg-[#121826] p-4 text-sm">
        The line for this sale is closed to new people.
      </div>
    );
  }
  if (!data || (!inLine && !entered && !data.canJoin)) return null;

  return (
    <section
      aria-label="Virtual line"
      className={`rounded-xl border p-4 flex flex-col sm:flex-row sm:items-center gap-3 ${
        data.status === 'NOTIFIED'
          ? 'border-amber-400 dark:border-amber-500 bg-amber-50 dark:bg-amber-900/30'
          : 'border-black/10 dark:border-white/10 bg-[#FBF8F2] dark:bg-[#121826]'
      }`}
    >
      <div className="flex-1 min-w-0" role="status">
        {data.status === 'NOTIFIED' ? (
          <p className="font-semibold text-amber-900 dark:text-amber-200">You&apos;re up. Head to the entrance now.</p>
        ) : data.status === 'WAITING' ? (
          <>
            <p className="font-semibold">You&apos;re #{data.position} in line</p>
            <p className="text-sm opacity-70">
              {data.aheadOfYou ? `${data.aheadOfYou} ahead of you` : 'You are next'}
            </p>
          </>
        ) : entered ? (
          <p className="font-semibold">You have gone in. Enjoy the sale.</p>
        ) : (
          <>
            <p className="font-semibold">This sale has a virtual line</p>
            <p className="text-sm opacity-70">Get a number and wait wherever you like.</p>
          </>
        )}
      </div>
      {inLine ? (
        <button
          type="button"
          onClick={() => leave.mutate()}
          disabled={leave.isPending}
          className="w-full sm:w-auto min-h-[44px] px-4 rounded-lg border border-gray-300 dark:border-gray-600 text-sm font-medium hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          {leave.isPending ? 'Leaving…' : 'Leave Line'}
        </button>
      ) : !entered ? (
        <button
          type="button"
          onClick={() => join.mutate()}
          disabled={join.isPending}
          className="w-full sm:w-auto min-h-[44px] px-5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50"
        >
          {join.isPending ? 'Joining…' : 'Join Line'}
        </button>
      ) : null}
    </section>
  );
};

export default JoinLineCard;
