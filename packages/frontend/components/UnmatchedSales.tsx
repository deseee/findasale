/**
 * Marketplace sales that fit no item here, on the Sold tab: a listing made on the marketplace itself, or one whose title was
 * changed there. Shown until the organizer has seen it, so a sale never goes missing without a word.
 */
import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { useToast } from './ToastContext';
import { channelLabel, formatDollars, soldDateText } from '../lib/soldDetails';

interface UnmatchedSale {
  id: string;
  channel: string;
  title: string;
  price: number | null;
  soldAt: string | null;
}

const KEY = ['unmatched-sales'];

const UnmatchedSales: React.FC = () => {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { data } = useQuery<UnmatchedSale[]>({ queryKey: KEY, queryFn: async () => (await api.get('/organizers/me/unmatched-sales')).data.sales, staleTime: 60 * 1000 });
  const seen = useMutation({
    mutationFn: async (id: string) => api.delete(`/organizers/me/unmatched-sales/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
    onError: () => showToast('Could not save this. Try again.', 'error'),
  });
  if (!data?.length) return null;
  return (
    <section aria-label="Sales that fit no item here" className="mx-4 my-3 p-3 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-gray-900 text-sm text-warm-900 dark:text-warm-100" data-testid="unmatched-sales">
      <p className="font-semibold">{data.length === 1 ? 'A marketplace sale fits no item here' : `${data.length} marketplace sales fit no item here`}</p>
      <p className="mt-1 text-xs text-warm-700 dark:text-warm-300">If you have the item listed under another name, mark it sold.</p>
      <ul className="mt-2 space-y-1 text-xs text-warm-700 dark:text-warm-300">
        {data.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="font-semibold text-warm-900 dark:text-warm-100">{s.title}</span>
            <span>{channelLabel(s.channel)}</span>
            <span>{soldDateText({ soldAt: s.soldAt, soldAtBasis: 'ORDER' })}</span>
            <span>{s.price === null ? 'Price not recorded' : `Sold for ${formatDollars(s.price)}`}</span>
            <button
              type="button"
              onClick={() => seen.mutate(s.id)}
              disabled={seen.isPending}
              aria-label={`Take "${s.title}" off this list`}
              className="py-1 font-semibold text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200 underline underline-offset-2 disabled:opacity-50"
            >
              Done
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
};

export default UnmatchedSales;
