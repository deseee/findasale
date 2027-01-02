/**
 * Virtual Line Queue Manager — Sprint T4
 * Real-time organizer view of the virtual line for a sale.
 * Replaces placeholder that called a non-existent /sales/:id/queue endpoint.
 *
 * Features:
 *  - Waiting / Notified / Entered breakdown
 *  - "Call Next" — SMS the next person in line
 *  - "Close Line" stops new people joining; Start Line reopens it
 *  - "Notify All" — position update SMS blast to all waiting shoppers
 *  - "Mark as Entered", "Skip" (to the end) and "Remove" per person, with how long each has waited
 *  - "Start Line" opens the line for the sale day (nobody can join before that) and adds checked-in shoppers and
 *    text subscribers who are not in it yet
 *  - Auto-polls every 10 seconds
 *  - A deleted or cancelled sale keeps its page: who was waiting, with nothing left to press
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/router';
import api from '../../../lib/api';
import Head from 'next/head';
import Link from 'next/link';
import { useAuth } from '../../../components/AuthContext';
import { useToast } from '../../../components/ToastContext';
import { useOrganizerTier } from '../../../hooks/useOrganizerTier';
import { useRedirectWhen } from '../../../hooks/useRedirect';
import TierGate from '../../../components/TierGate';
import ConfirmDialog from '../../../components/ConfirmDialog';
import LineNotYours from '../../../components/LineNotYours';

interface LineEntry {
  id: string;
  position: number;
  status: 'WAITING' | 'NOTIFIED' | 'ENTERED' | 'CANCELLED';
  notifiedAt: string | null;
  enteredAt: string | null;
  waitingSince?: string;
  user: { name: string; phone: string | null };
}

interface StartResult {
  lineCount: number;
  addedCount: number;
  sms?: { sent: number; failed: number; blocked: string | null; skippedByCap?: number };
  smsNote?: string;
}

const START_LINE_MESSAGE = [
  'This opens the line for this sale day, even if nobody is waiting yet. Until you do, shoppers cannot join it. You can open it up to 24 hours before the day starts, and it closes when the sale closes.',
  "It adds anyone who checked in for this day and is not in the line yet, then your sale's text subscribers who are not in it yet. Nobody already in line is moved or removed.",
  'People who confirmed text updates get a "line is open" text with their number, once per day (8:00 AM to 9:00 PM only). If the daily text limit is reached, run it again after the limit resets.',
  'On a multi-day sale, run it each day: every day has its own line.',
].join('\n\n');

const describeStart = (r: StartResult): string => {
  const added = r.addedCount === 0 ? 'No one new to add' : `Added ${r.addedCount} ${r.addedCount === 1 ? 'person' : 'people'}`;
  const texts = r.smsNote
    ? r.smsNote
    : r.sms?.blocked
    ? 'Texts were not sent.'
    : `${r.sms?.sent ?? 0} text${r.sms?.sent === 1 ? '' : 's'} sent${r.sms?.failed ? `, ${r.sms.failed} failed` : ''}.`;
  return `The line is open. ${added}. ${r.lineCount} in line. ${texts}`;
};

const waitedFor = (since: string | undefined, now: Date): string => {
  if (!since) return '';
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / 60000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

const STATUS_LABEL: Record<LineEntry['status'], string> = {
  WAITING: 'Waiting',
  NOTIFIED: 'Notified',
  ENTERED: 'Entered',
  CANCELLED: 'Left',
};
const STATUS_COLOR: Record<LineEntry['status'], string> = {
  WAITING: 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
  NOTIFIED: 'bg-blue-50 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
  ENTERED: 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300',
  CANCELLED: 'bg-warm-100 text-warm-500 dark:bg-gray-800 dark:text-gray-400',
};

const LineQueuePage = () => {
  const router = useRouter();
  const { id: saleId } = router.query as { id: string };
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const { tierLoading } = useOrganizerTier();
  const isOrganizer = !!user?.roles?.includes('ORGANIZER');
  // The server decides per sale: PRO/TEAMS, or a SIMPLE organizer's own sale with the paid $9.99 upgrade
  // (backend lib/saleProFeatures.ts). A 403 TIER_REQUIRED from the status endpoint shows the upgrade card.
  const [planLocked, setPlanLocked] = useState(false);
  const [notYours, setNotYours] = useState(false);
  const [saleDeleted, setSaleDeleted] = useState(false);

  const [entries, setEntries] = useState<LineEntry[]>([]);
  const [saleTitle, setSaleTitle] = useState('');
  const [lineOpen, setLineOpen] = useState<boolean | null>(null);
  const [acceptingJoins, setAcceptingJoins] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  // Set when starting the next day would end an earlier line that still has people in it.
  const [endPreviousMessage, setEndPreviousMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [now, setNow] = useState<Date>(new Date());
  const hasLoadedOnce = useRef(false);
  const [confirmStart, setConfirmStart] = useState(false);
  const [startResult, setStartResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<LineEntry | null>(null);

  const loadStatus = useCallback(async () => {
    if (!saleId || tierLoading) return;
    // Once the server has said this sale's plan does not include the line, stop polling an endpoint that
    // would only answer 403 again.
    if (planLocked || notYours || !isOrganizer) {
      setIsLoading(false);
      return;
    }
    try {
      const res = await api.get(`/lines/${saleId}/status?detail=1`);
      // A plain list means an older server that does not report whether the line is open.
      setEntries(Array.isArray(res.data) ? res.data : res.data.entries);
      setSaleTitle(Array.isArray(res.data) ? '' : res.data.saleTitle ?? '');
      setLineOpen(Array.isArray(res.data) ? null : res.data.open);
      setAcceptingJoins(Array.isArray(res.data) ? false : !!res.data.acceptingJoins);
      setSaleDeleted(!Array.isArray(res.data) && !!res.data.saleDeleted);
      setLoadError(null);
      setLastSyncedAt(new Date());
      hasLoadedOnce.current = true;
    } catch (err: any) {
      if (err?.response?.status === 403 && err?.response?.data?.code === 'TIER_REQUIRED') {
        setPlanLocked(true);
        return;
      }
      const code = err?.response?.data?.code;
      if (err?.response?.status === 403 && (!code || code === 'ORGANIZER_PROFILE_REQUIRED')) {
        setNotYours(true); // another organizer's sale, for example the one whose team they are on
        return;
      }
      // Only surface the error on first-load failure.
      // Subsequent poll failures stay silent; staleness indicator handles them.
      if (!hasLoadedOnce.current) {
        setLoadError("Couldn't load the line. Tap to retry.");
      }
    } finally {
      setIsLoading(false);
    }
  }, [saleId, tierLoading, planLocked, notYours, isOrganizer]);

  useEffect(() => {
    loadStatus();
    const interval = setInterval(loadStatus, 10000);
    return () => clearInterval(interval);
  }, [loadStatus]);

  // Tick "Updated Xs ago" indicator every 5s so staleness is visible to user.
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 5000);
    return () => clearInterval(tick);
  }, []);

  const needsLogin = !authLoading && !user;
  useRedirectWhen(needsLogin && router.isReady, `/login?redirect=${encodeURIComponent(`/organizer/line-queue/${saleId}`)}`);

  // No hooks below this point.
  if (needsLogin) return null;
  if (!authLoading && (!isOrganizer || notYours)) return <LineNotYours />;

  const handleAction = async (
    label: string,
    apiCall: () => Promise<any>,
    successMsg: string | ((data: any) => string)
  ) => {
    setActionLoading(label);
    try {
      const res = await apiCall();
      showToast(typeof successMsg === 'function' ? successMsg(res?.data) : successMsg, 'success');
      await loadStatus();
    } catch (err: any) {
      showToast(err?.response?.data?.message ?? `Failed: ${label}`, 'error');
      if (err?.response?.status === 404) await loadStatus(); // the sale was deleted, or that person has left
    } finally {
      setActionLoading(null);
    }
  };

  const startLine = async (confirmEndPrevious = false) => {
    setConfirmStart(false);
    setEndPreviousMessage(null);
    setStartResult(null);
    setActionLoading('start');
    try {
      const res = await api.post(`/lines/${saleId}/start`, confirmEndPrevious ? { confirmEndPrevious: true } : {});
      setStartResult({ ok: true, text: describeStart(res.data) });
      await loadStatus();
    } catch (err: any) {
      if (err?.response?.data?.code === 'PREVIOUS_LINE_ACTIVE') {
        setEndPreviousMessage(err.response.data.message);
        return;
      }
      setStartResult({ ok: false, text: err?.response?.data?.message ?? 'Could not start the line. Try again.' });
      if (err?.response?.status === 404) await loadStatus();
    } finally {
      setActionLoading(null);
    }
  };

  const waiting = entries.filter(e => e.status === 'WAITING');
  const notified = entries.filter(e => e.status === 'NOTIFIED');
  const entered = entries.filter(e => e.status === 'ENTERED');
  const active = entries.filter(e => (saleDeleted ? e.status === 'WAITING' || e.status === 'NOTIFIED' : e.status !== 'CANCELLED'));

  return (
    <>
      <Head>
        <title>Virtual Line Manager | FindA.Sale</title>
      </Head>

      <TierGate
        unlocked={!planLocked}
        requiredTier="PRO"
        featureName="Line Queue"
        description="Manage a virtual line at your sale and text shoppers when it is their turn. The line queue is included with PRO and TEAMS, or with the optional $9.99 upgrade for a single sale, because every text message has a real cost."
      >
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
        <div className="max-w-2xl mx-auto px-4 pt-6 pb-24">

          {/* Header */}
          <div className="flex items-center gap-3 mb-2">
            <Link href="/organizer/dashboard" className="text-warm-500 hover:text-warm-700 dark:text-gray-400 dark:hover:text-gray-300 p-2 rounded hover:bg-warm-100 dark:hover:bg-gray-800" aria-label="Go back">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </Link>
            <h1 className="min-w-0 text-2xl font-bold text-warm-900 dark:text-gray-100">
              Virtual Line
              {saleTitle && (
                <span className="block text-base font-semibold text-warm-700 dark:text-gray-300 break-words">{saleTitle}</span>
              )}
            </h1>
          </div>

          {/* Staleness indicator — shows when last successful poll was, warns if >30s stale */}
          {lastSyncedAt && (() => {
            const secondsSinceSync = Math.floor((now.getTime() - lastSyncedAt.getTime()) / 1000);
            const isStale = secondsSinceSync > 30;
            return (
              <p className={`text-xs mb-4 ml-12 ${isStale ? 'text-amber-700 dark:text-amber-400' : 'text-warm-600 dark:text-gray-400'}`}>
                Updated {secondsSinceSync < 5 ? 'just now' : `${secondsSinceSync}s ago`}
                {isStale && ' ⚠ Not updating'}
              </p>
            );
          })()}
          {!lastSyncedAt && <div className="mb-4" />}

          {saleDeleted && (
            <div role="status" className="mb-6 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-4 text-amber-900 dark:text-amber-200">
              <p className="font-semibold">This sale was called off</p>
              <p className="text-sm mt-1">
                Its line is over, so nobody can join or be called.{' '}
                {active.length === 0
                  ? 'Nobody was waiting.'
                  : `${active.length === 1 ? 'This person was' : `These ${active.length} people were`} still in line. Their page says the sale was called off.`}
              </p>
              <Link href="/organizer/sales" className="inline-block mt-2 text-sm font-semibold underline">
                Go to your sales
              </Link>
            </div>
          )}

          {!isLoading && !saleDeleted && (
          <>
          {/* Stats bar */}
          <div className="grid grid-cols-3 gap-3 mb-6">
            <div className="card p-4 text-center bg-white dark:bg-gray-800">
              <p className="text-3xl font-bold text-amber-700 dark:text-amber-400">{waiting.length}</p>
              <p className="text-xs text-warm-600 dark:text-gray-400 mt-1">Waiting</p>
            </div>
            <div className="card p-4 text-center bg-white dark:bg-gray-800">
              <p className="text-3xl font-bold text-blue-700 dark:text-blue-400">{notified.length}</p>
              <p className="text-xs text-warm-600 dark:text-gray-400 mt-1">Notified</p>
            </div>
            <div className="card p-4 text-center bg-white dark:bg-gray-800">
              <p className="text-3xl font-bold text-green-700 dark:text-green-400">{entered.length}</p>
              <p className="text-xs text-warm-600 dark:text-gray-400 mt-1">Entered</p>
            </div>
          </div>

          {/* Start Line */}
          <div className="mb-4">
            <button
              disabled={actionLoading !== null || !saleId}
              onClick={() => setConfirmStart(true)}
              className={
                acceptingJoins
                  ? 'w-full border border-warm-300 dark:border-gray-700 text-warm-800 dark:text-gray-300 py-2 rounded-xl text-sm font-semibold hover:bg-warm-100 dark:hover:bg-gray-700 disabled:opacity-40 transition-colors'
                  : 'w-full bg-green-700 hover:bg-green-800 text-white py-3 rounded-xl font-semibold disabled:opacity-40 transition-colors'
              }
            >
              {actionLoading === 'start' ? 'Starting…' : acceptingJoins ? 'Start Line again (adds new check-ins)' : 'Start Line'}
            </button>
            {startResult && (
              <p
                role={startResult.ok ? 'status' : 'alert'}
                className={`mt-2 text-sm rounded-lg p-3 ${
                  startResult.ok
                    ? 'bg-green-50 text-green-800 dark:bg-green-900/30 dark:text-green-300'
                    : 'bg-red-50 text-red-800 dark:bg-red-900/30 dark:text-red-300'
                }`}
              >
                {startResult.text}
              </p>
            )}
            <p className="mt-2 text-xs text-warm-600 dark:text-gray-400">
              {lineOpen === false
                ? 'The line is not open, so shoppers cannot join yet. '
                : lineOpen
                ? acceptingJoins
                  ? 'The line is open. '
                  : 'The line is closed to new people. Finish the people already in it. '
                : ''}
              {lineOpen ? 'Start Line is safe to run again. ' : ''}On a multi-day sale, start it each day.{' '}
              <Link href={`/organizer/print-kit/${saleId}`} className="underline">
                Print the entrance QR code
              </Link>
            </p>
          </div>

          <ConfirmDialog
            isOpen={confirmStart}
            title="Start the line?"
            message={START_LINE_MESSAGE}
            confirmLabel="Start Line"
            onConfirm={() => startLine()}
            onCancel={() => setConfirmStart(false)}
          />
          <ConfirmDialog
            isOpen={!!endPreviousMessage}
            title="End the earlier line?"
            message={`${endPreviousMessage ?? ''} To keep calling them, cancel and finish that line first.`}
            confirmLabel="Start next day"
            variant="danger"
            onConfirm={() => startLine(true)}
            onCancel={() => setEndPreviousMessage(null)}
          />
          {acceptingJoins && (
            <button
              disabled={actionLoading !== null}
              onClick={() => setConfirmClose(true)}
              className="w-full mb-4 border border-warm-300 dark:border-gray-700 text-warm-800 dark:text-gray-300 py-3 rounded-xl font-semibold hover:bg-warm-100 dark:hover:bg-gray-700 disabled:opacity-40"
            >
              {actionLoading === 'close' ? 'Closing…' : 'Close Line'}
            </button>
          )}
          <ConfirmDialog
            isOpen={confirmClose}
            title="Close the line?"
            message="Nobody new can join. Everyone already in line keeps their place and can still be called. Start Line opens it again."
            confirmLabel="Close Line"
            onConfirm={() => {
              setConfirmClose(false);
              handleAction('close', () => api.post(`/lines/${saleId}/close`), 'The line is closed to new people');
            }}
            onCancel={() => setConfirmClose(false)}
          />
          <ConfirmDialog
            isOpen={!!removeTarget}
            title="Remove from line?"
            message={`${removeTarget?.user.name ?? 'This shopper'} will lose their place. Use this only if they have left. They can join again at the end.`}
            confirmLabel="Remove"
            variant="danger"
            onConfirm={() => {
              const target = removeTarget;
              setRemoveTarget(null);
              if (target) {
                handleAction(
                  `remove-${target.id}`,
                  () => api.post(`/lines/entry/${target.id}/remove`),
                  `${target.user.name} removed from the line`
                );
              }
            }}
            onCancel={() => setRemoveTarget(null)}
          />

          {/* Action buttons */}
          <div className="flex gap-3 mb-6">
            <button
              disabled={waiting.length === 0 || actionLoading !== null}
              onClick={() => handleAction(
                'callNext',
                () => api.post(`/lines/${saleId}/next`),
                (data) =>
                  data?.smsOutcome === 'sent'
                    ? 'Next person notified by text'
                    : 'Next person called. No text was sent, so call their number out loud.'
              )}
              className="flex-1 bg-amber-600 text-white py-3 rounded-xl font-semibold disabled:opacity-40 hover:bg-amber-700 dark:hover:bg-amber-700 transition-colors"
            >
              {actionLoading === 'callNext' ? 'Sending…' : waiting.length === 0 ? 'Nobody waiting' : `Call Next #${waiting[0].position}`}
            </button>
            <button
              disabled={waiting.length === 0 || actionLoading !== null}
              onClick={() => handleAction(
                'notifyAll',
                () => api.post(`/lines/${saleId}/notify`),
                (data) =>
                  data?.smsSent
                    ? `Position update texted to ${data.smsSent} shopper${data.smsSent !== 1 ? 's' : ''}`
                    : 'No texts were sent'
              )}
              className="flex-1 bg-white dark:bg-gray-800 border border-warm-300 dark:border-gray-700 text-warm-800 dark:text-gray-300 py-3 rounded-xl font-semibold disabled:opacity-40 hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
            >
              {actionLoading === 'notifyAll' ? 'Sending…' : 'Notify All'}
            </button>
          </div>
          </>
          )}

          {isLoading && (
            <div className="text-center text-warm-500 dark:text-gray-400 py-10">Loading line…</div>
          )}

          {!isLoading && loadError && entries.length === 0 && (
            <div className="text-center py-12">
              <p className="text-4xl mb-3">⚠️</p>
              <p className="text-warm-700 dark:text-gray-300 font-medium mb-4">{loadError}</p>
              <button
                onClick={() => {
                  setLoadError(null);
                  setIsLoading(true);
                  loadStatus();
                }}
                className="bg-amber-600 text-white px-6 py-2 rounded-xl font-semibold hover:bg-amber-700 transition-colors"
              >
                Retry
              </button>
            </div>
          )}

          {!isLoading && !loadError && !saleDeleted && active.length === 0 && (
            <div className="text-center py-12">
              <p className="text-4xl mb-3">🏁</p>
              <p className="text-warm-600 dark:text-gray-400 font-medium">No one in line yet.</p>
              <p className="text-warm-600 dark:text-gray-400 text-sm mt-1">
                {lineOpen === false
                  ? 'Tap Start Line to open it.'
                  : 'Shoppers can join from the sale page or the entrance QR code.'}
              </p>
            </div>
          )}

          {!isLoading && active.length > 0 && (
            <div className="space-y-3">
              {active.map(entry => (
                <div key={entry.id} className="card p-4 flex flex-wrap items-center gap-3 bg-white dark:bg-gray-800">
                  <div className="w-10 h-10 rounded-full bg-amber-100 dark:bg-amber-900 flex items-center justify-center flex-shrink-0">
                    <span className="font-bold text-amber-800 dark:text-amber-200 text-sm">#{entry.position}</span>
                  </div>
                  {/* On a phone the name gets the row to itself, with the status and buttons below it */}
                  <div className="flex-1 min-w-[calc(100%-3.25rem)] sm:min-w-0">
                    <p className="font-semibold text-warm-900 dark:text-gray-100 break-words">{entry.user.name}</p>
                    <p className="text-xs text-warm-600 dark:text-gray-400">
                      {entry.user.phone ?? (saleDeleted ? 'No phone number' : 'No phone. Cannot SMS')}
                    </p>
                    {entry.status === 'WAITING' && entry.waitingSince && (
                      <p className="text-xs text-warm-600 dark:text-gray-400">
                        Waiting {waitedFor(entry.waitingSince, now)}
                      </p>
                    )}
                  </div>
                  <div className="flex w-full sm:w-auto items-center justify-between gap-2 flex-shrink-0">
                    <span className={`text-xs px-2 py-1 rounded-full font-medium ${STATUS_COLOR[entry.status]}`}>
                      {STATUS_LABEL[entry.status]}
                    </span>
                    {!saleDeleted && (entry.status === 'WAITING' || entry.status === 'NOTIFIED') && (
                      <button
                        disabled={actionLoading !== null}
                        onClick={() => handleAction(
                          `enter-${entry.id}`,
                          () => api.post(`/lines/entry/${entry.id}/entered`),
                          `${entry.user.name} marked as entered`
                        )}
                        aria-label={`Mark ${entry.user.name} as entered`}
                        className="text-xs bg-green-700 text-white px-3 py-2 rounded-lg hover:bg-green-800 disabled:opacity-40 transition-colors"
                      >
                        {actionLoading === `enter-${entry.id}` ? '…' : 'Entered ✓'}
                      </button>
                    )}
                  </div>
                  {!saleDeleted && (entry.status === 'WAITING' || entry.status === 'NOTIFIED') && (
                    <div className="w-full flex justify-end gap-2">
                      <button
                        disabled={actionLoading !== null}
                        onClick={() => handleAction(
                          `skip-${entry.id}`,
                          () => api.post(`/lines/entry/${entry.id}/skip`),
                          `${entry.user.name} moved to the end of the line`
                        )}
                        aria-label={`Skip ${entry.user.name}: move to the end of the line`}
                        className="text-xs border border-warm-300 dark:border-gray-600 text-warm-800 dark:text-gray-300 px-3 py-2 rounded-lg hover:bg-warm-100 dark:hover:bg-gray-700 disabled:opacity-40"
                      >
                        {actionLoading === `skip-${entry.id}` ? '…' : 'Skip'}
                      </button>
                      <button
                        disabled={actionLoading !== null}
                        onClick={() => setRemoveTarget(entry)}
                        aria-label={`Remove ${entry.user.name} from the line`}
                        className="text-xs border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 px-3 py-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-40"
                      >
                        {actionLoading === `remove-${entry.id}` ? '…' : 'Remove'}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

        </div>
      </div>
      </TierGate>
    </>
  );
};

export default LineQueuePage;
