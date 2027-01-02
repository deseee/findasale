import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { holdsPlace, noteLinePlace, readLineState, type LineState } from '../lib/linePlace';
import { useToast } from '../components/ToastContext';

/** The signed-in shopper's place in a sale's line, asked again every `refreshMs` only while they hold one. */
export function useLinePlace(saleId: string, userId: string, refreshMs = 15000) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const queryKey = ['my-line-position', saleId, userId];

  const query = useQuery<LineState | null>({
    queryKey,
    queryFn: async () => {
      try {
        const res = await api.get(`/lines/${saleId}/my-position`);
        return readLineState(200, res.data);
      } catch (err: any) {
        if (err?.response?.status === 404) return readLineState(404, err.response.data);
        throw err;
      }
    },
    retry: 1,
    refetchInterval: (current: any) => (holdsPlace(current.state.data) ? refreshMs : false),
  });

  const { data, isSuccess } = query;
  const inLine = holdsPlace(data);
  useEffect(() => {
    if (isSuccess) noteLinePlace(saleId, userId, inLine);
  }, [isSuccess, saleId, userId, inLine]);

  const change = (send: () => Promise<unknown>, done: string, failed: string) => ({
    mutationFn: send,
    onSuccess: () => {
      showToast(done, 'success');
      return queryClient.invalidateQueries({ queryKey });
    },
    onError: (err: any) => {
      showToast(err?.response?.data?.message ?? failed, 'error');
      queryClient.invalidateQueries({ queryKey });
    },
  });
  const join = useMutation(change(() => api.post(`/lines/${saleId}/join`), 'You joined the line', 'Could not join the line'));
  const leave = useMutation(change(() => api.delete(`/lines/${saleId}/leave`), 'You left the line', 'Could not leave the line'));

  return { ...query, join, leave };
}
