import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';

/**
 * Items that were removed from Facebook and are therefore not listed again automatically. The organizer picks the ones
 * to offer again. Nothing is published here: released items simply return to the listing queue.
 * Response shape mirrors packages/backend/src/controllers/facebookRelistController.ts.
 */
interface HeldItem {
  id: string;
  title: string;
  price: number | null;
  removedAt: string | null;
  blockedReason: string | null;
}

const FacebookRelistHoldsCard: React.FC = () => {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const { data, isLoading, isError, refetch } = useQuery<{ items: HeldItem[] }>({
    queryKey: ['facebook-relist-holds'],
    queryFn: async () => (await api.get('/organizers/me/facebook-relist-holds')).data,
  });
  const release = useMutation({
    mutationFn: async (itemIds: string[]) => (await api.post('/organizers/me/facebook-relist-holds/release', { itemIds })).data,
    onSuccess: () => {
      setSelected([]);
      queryClient.invalidateQueries({ queryKey: ['facebook-relist-holds'] });
    },
  });

  if (isLoading) return null;
  if (isError) {
    return (
      <p className="mt-6 text-sm text-warm-600 dark:text-warm-400">
        We could not load your removed Facebook items.{' '}
        <button type="button" onClick={() => refetch()} className="underline">Try again</button>
      </p>
    );
  }
  const items = data?.items ?? [];
  if (!items.length) return null;
  const allowed = items.filter((i) => !i.blockedReason).map((i) => i.id);
  const toggle = (id: string) => setSelected((prev) => (prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]));

  return (
    <div className="border-t border-warm-200 dark:border-gray-700 pt-6 mt-6">
      <h3 className="text-sm font-semibold text-warm-700 dark:text-gray-300 mb-1">Removed from Facebook</h3>
      <p className="text-sm text-warm-600 dark:text-warm-400 mb-3">
        These are not listed again automatically. Check that each one is no longer on Facebook before you allow it.
      </p>
      {allowed.length > 1 && (
        <button
          type="button"
          onClick={() => setSelected(selected.length === allowed.length ? [] : allowed)}
          className="text-sm text-amber-600 hover:underline mb-2"
        >
          {selected.length === allowed.length ? 'Clear selection' : `Select all ${allowed.length}`}
        </button>
      )}
      <ul className="max-h-80 overflow-y-auto divide-y divide-warm-200 dark:divide-gray-700 border border-warm-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800">
        {items.map((i) => (
          <li key={i.id} className="p-3">
            <label className="flex items-start gap-3 text-sm text-warm-900 dark:text-warm-100">
              <input
                type="checkbox"
                className="mt-1"
                disabled={!!i.blockedReason}
                checked={selected.includes(i.id)}
                onChange={() => toggle(i.id)}
              />
              <span className="min-w-0 break-words">
                {i.title}
                {i.price != null && <span className="text-warm-500 dark:text-gray-400"> (${Number(i.price).toFixed(2)})</span>}
                {i.blockedReason && <span className="block text-xs text-warm-500 dark:text-gray-400">{i.blockedReason}</span>}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {release.isError && <p className="text-sm text-red-600 mt-2">That did not save. Please try again.</p>}
      <button
        type="button"
        disabled={!selected.length || release.isPending}
        onClick={() => release.mutate(selected)}
        className="mt-3 w-full sm:w-auto bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white font-bold py-3 px-4 rounded-lg transition-colors"
      >
        {release.isPending ? 'Saving...' : 'Allow listing again'}
      </button>
    </div>
  );
};

export default FacebookRelistHoldsCard;
