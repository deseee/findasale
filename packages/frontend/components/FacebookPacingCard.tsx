import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import Skeleton from './Skeleton';

/**
 * Facebook limits card, on pages/organizer/marketplace-extension.tsx. The server paces the extension's Facebook
 * removals and renewals (daytime, a few sittings, one daily number) and caps automatic replies. Backed by
 * GET/PATCH /api/organizers/me/facebook-pacing. Also lists renewals that failed 3 times and need a manual check.
 * Types are local on purpose (a @findasale/shared import breaks the Vercel build).
 */
type Review = { id: string; title: string; failures: number; reason: string | null };
type Data = {
  settings: { dailyActionCap: number; dailyReplyCap: number; dailyPublishCap?: number; publishBatchSize?: number };
  usedToday: number;
  listedToday?: number;
  paused: boolean;
  renewalReview: Review[];
};

const QUERY_KEY = ['facebook-pacing'];
const ENDPOINT = '/organizers/me/facebook-pacing';
const FIELDS: { key: 'dailyPublishCap' | 'publishBatchSize' | 'dailyActionCap' | 'dailyReplyCap'; label: string; min: number; max: number }[] = [
  { key: 'dailyPublishCap', label: 'New listings per day', min: 1, max: 200 },
  { key: 'publishBatchSize', label: 'New listings per batch', min: 1, max: 50 },
  { key: 'dailyActionCap', label: 'Removals and renewals per day', min: 1, max: 200 },
  { key: 'dailyReplyCap', label: 'Automatic replies per day (0 turns sending off)', min: 0, max: 100 },
];

const FacebookPacingCard: React.FC = () => {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery<Data>({
    queryKey: QUERY_KEY,
    queryFn: async () => (await api.get(ENDPOINT)).data,
    staleTime: 30 * 1000,
  });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');

  const onError = (err: any) => setMessage(err?.response?.data?.message || 'That did not save. Try again.');
  const save = useMutation({
    mutationFn: async (body: Record<string, number>) => (await api.patch(ENDPOINT, body)).data as Data,
    onSuccess: (next) => {
      queryClient.setQueryData(QUERY_KEY, next);
      setDraft({});
      setMessage('Saved.');
    },
    onError,
  });
  const retry = useMutation({
    mutationFn: async (itemId: string) => (await api.post(ENDPOINT + '/retry-renewal', { itemId })).data as Data,
    onSuccess: (next) => {
      queryClient.setQueryData(QUERY_KEY, next);
      setMessage('It will be tried again.');
    },
    onError,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const body: Record<string, number> = {};
    for (const f of FIELDS) {
      const raw = draft[f.key];
      if (raw === undefined || raw === '') continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < f.min || n > f.max) {
        setMessage(f.label + ': enter a whole number from ' + f.min + ' to ' + f.max + '.');
        return;
      }
      body[f.key] = n;
    }
    if (Object.keys(body).length) save.mutate(body);
  };

  return (
    <div className="mb-8 rounded-lg border border-warm-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5">
      <h2 className="text-lg font-semibold text-warm-900 dark:text-gray-100">Facebook daily limits</h2>
      <p className="mt-1 text-sm text-warm-600 dark:text-gray-300">
        The extension removes and renews Facebook listings between 9am and 9pm, in a few sittings with breaks between
        them. Removals go first. New listings go out in batches with breaks, day or night, and stop at the daily number.
      </p>
      {isLoading && <Skeleton className="mt-4 h-24 w-full" />}
      {isError && (
        <p className="mt-4 text-sm text-red-600 dark:text-red-400">
          These settings did not load.{' '}
          <button type="button" className="underline" onClick={() => refetch()}>
            Try again
          </button>
        </p>
      )}
      {data && (
        <>
          {data.paused && (
            <p className="mt-3 rounded-md bg-amber-50 dark:bg-amber-900/30 p-3 text-sm text-warm-900 dark:text-amber-100">
              Facebook is paused. Nothing is done on Facebook until you un-pause it in the FindA.Sale extension.
            </p>
          )}
          <p className="mt-3 text-sm text-warm-700 dark:text-gray-200">New listings today: {data.listedToday ?? 0}. Removals and renewals today: {data.usedToday}</p>
          <form onSubmit={submit} className="mt-3 space-y-3">
            {FIELDS.map((f) => (
              <label key={f.key} className="block text-sm text-warm-800 dark:text-gray-200">
                {f.label}
                <input
                  type="number"
                  inputMode="numeric"
                  min={f.min}
                  max={f.max}
                  value={draft[f.key] ?? String(data.settings[f.key] ?? '')}
                  onChange={(e) => {
                    setMessage('');
                    setDraft({ ...draft, [f.key]: e.target.value });
                  }}
                  className="mt-1 block w-32 rounded-md border border-warm-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-warm-900 dark:text-gray-100"
                />
              </label>
            ))}
            <button
              type="submit"
              disabled={save.isPending || !Object.keys(draft).length}
              className="inline-flex min-h-[44px] items-center rounded-md bg-amber-600 hover:bg-amber-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {save.isPending ? 'Saving...' : 'Save limits'}
            </button>
          </form>
          {message && (
            <p className="mt-2 text-sm text-warm-700 dark:text-gray-300" role="status">
              {message}
            </p>
          )}
          {data.renewalReview.length > 0 && (
            <div className="mt-5">
              <h3 className="text-sm font-semibold text-warm-900 dark:text-gray-100">Renewals to check by hand</h3>
              <ul className="mt-2 space-y-3">
                {data.renewalReview.map((r) => (
                  <li key={r.id} className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <span className="text-sm text-warm-700 dark:text-gray-300">
                      <strong>{r.title}</strong>
                      {r.reason ? ': ' + r.reason : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => retry.mutate(r.id)}
                      disabled={retry.isPending}
                      className="min-h-[44px] shrink-0 rounded-md border border-warm-300 dark:border-gray-600 px-3 py-2 text-sm text-warm-900 dark:text-gray-100 disabled:opacity-50"
                    >
                      Try again
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default FacebookPacingCard;
