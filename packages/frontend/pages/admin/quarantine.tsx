/**
 * Admin: what the automatic quarantine did, why, and undoing it (2026-12-27).
 * Backend: GET /api/admin/quarantine, POST /api/admin/quarantine/:id/release (controllers/adminQuarantineController.ts).
 */
import React, { useEffect, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import api from '../../lib/api';
import { loginPath } from '../../lib/loginArrival';

interface Action {
  id: string;
  createdAt: string;
  kind: 'ACCOUNT' | 'SESSIONS' | 'SOURCE';
  userId: string | null;
  source: string | null;
  reasons: string[];
  expiresAt: string | null;
  releasedAt: string | null;
  user: { id: string; name: string | null; email: string } | null;
}

const KIND_LABEL: Record<Action['kind'], string> = {
  ACCOUNT: 'Account suspended',
  SESSIONS: 'Signed out everywhere',
  SOURCE: 'Scripts refused from this address',
};

const th = 'text-left px-3 py-2 text-gray-600 dark:text-gray-300 font-medium whitespace-nowrap';
const td = 'px-3 py-2 text-gray-900 dark:text-gray-100 align-top';

export default function QuarantinePage() {
  const router = useRouter();
  const [actions, setActions] = useState<Action[] | null>(null);
  const [error, setError] = useState('');
  const [releasing, setReleasing] = useState('');

  const load = () => {
    setError('');
    api
      .get('/admin/quarantine')
      .then((res) => setActions(res.data.actions))
      .catch((err) => {
        if (err.response?.status === 401 || err.response?.status === 403) router.push(loginPath());
        else setError("Couldn't load the quarantine list.");
      });
  };

  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const release = async (id: string) => {
    setReleasing(id);
    setError('');
    try {
      await api.post(`/admin/quarantine/${id}/release`);
      load();
    } catch {
      setError("Couldn't undo that. Try again.");
    } finally {
      setReleasing('');
    }
  };

  const fmt = (iso: string) =>
    new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  const state = (a: Action): string => {
    if (a.releasedAt) return `Undone ${fmt(a.releasedAt)}`;
    if (a.expiresAt) return new Date(a.expiresAt) > new Date() ? `Until ${fmt(a.expiresAt)}` : 'Ended';
    return a.kind === 'SESSIONS' ? 'Done' : 'In force';
  };
  const canUndo = (a: Action): boolean =>
    !a.releasedAt && (a.kind === 'ACCOUNT' || (a.kind === 'SOURCE' && !!a.expiresAt && new Date(a.expiresAt) > new Date()));

  return (
    <>
      <Head>
        <title>Automatic quarantine. Admin | FindA.Sale</title>
      </Head>
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
        <div className="max-w-7xl mx-auto px-4 py-8">
          <Link href="/admin" className="text-sm text-violet-600 dark:text-violet-400 hover:underline">
            ← Admin
          </Link>
          <h1 className="mt-2 text-2xl font-bold text-gray-900 dark:text-gray-100">Automatic quarantine</h1>
          <p className="mt-1 mb-6 text-sm text-gray-500 dark:text-gray-400">
            Accounts and addresses the site acted on by itself. Nothing is deleted. Undo restores the account and puts
            back the listings that were hidden; the person signs in again.
          </p>

          {error && (
            <div className="mb-4 flex items-center gap-3">
              <p className="text-red-600 dark:text-red-400">{error}</p>
              <button type="button" onClick={load} className="min-h-[44px] px-3 text-sm underline text-gray-700 dark:text-gray-300">
                Try again
              </button>
            </div>
          )}
          {!actions && !error && <p className="text-gray-500 dark:text-gray-400">Loading…</p>}
          {actions?.length === 0 && <p className="text-sm text-gray-500 dark:text-gray-400">Nothing has been quarantined.</p>}

          {!!actions?.length && (
            <div className="bg-white dark:bg-gray-800 shadow rounded-lg overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/50">
                    <th className={th}>When</th>
                    <th className={th}>Who</th>
                    <th className={th}>What was done</th>
                    <th className={th}>Why</th>
                    <th className={th}>Now</th>
                    <th className={th}><span className="sr-only">Undo</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {actions.map((a) => (
                    <tr key={a.id}>
                      <td className={`${td} whitespace-nowrap`}>{fmt(a.createdAt)}</td>
                      <td className={td}>
                        <span className="block break-all">{a.user?.name || a.source || a.userId}</span>
                        {a.user && <span className="block text-xs text-gray-500 dark:text-gray-400 break-all">{a.user.email}</span>}
                      </td>
                      <td className={td}>{KIND_LABEL[a.kind]}</td>
                      <td className={td}>{a.reasons.join(', ')}</td>
                      <td className={`${td} whitespace-nowrap`}>{state(a)}</td>
                      <td className={td}>
                        {canUndo(a) && (
                          <button
                            type="button"
                            disabled={releasing === a.id}
                            onClick={() => release(a.id)}
                            className="min-h-[44px] px-3 text-sm font-medium text-violet-600 dark:text-violet-400 hover:underline disabled:opacity-50"
                          >
                            {releasing === a.id ? 'Undoing…' : 'Undo'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
