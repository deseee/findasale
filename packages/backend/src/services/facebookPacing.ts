// Pacing for the extension's Facebook actions. The server decides, per organizer and across all browsers, when the
// extension may press a remove or renew control, records renewal failures (with back-off) and counts auto-replies.
// Tables: OrganizerFacebookPacing (settings and the next slot) and FacebookActionLog (permits and results).
import { prisma } from '../lib/prisma';

import { takeBatchSlot, DEFAULT_PUBLISH_BATCH_SIZE, MAX_PUBLISH_BATCH_SIZE, BatchState } from './facebookPublishBatch';

export const DEFAULT_DAILY_ACTION_CAP = 160;
export const MAX_DAILY_ACTION_CAP = 200;
export const DEFAULT_DAILY_PUBLISH_CAP = 160; // new listings, counted apart from removals and renewals
export const MAX_DAILY_PUBLISH_CAP = 200;
const PUBLISH_REPEAT_MS = 24 * 60 * 60 * 1000; // same window as the publish claim: a retry is not counted twice
export const DEFAULT_DAILY_REPLY_CAP = 20;
export const MAX_DAILY_REPLY_CAP = 100;
export const DEFAULT_PACING_TIMEZONE = 'America/Detroit';
export const DAY_START_HOUR = 9;
export const DAY_END_HOUR = 21;
export const GROUP_SIZE: [number, number] = [25, 30]; // one sitting
export const GAP_MS: [number, number] = [10 * 1000, 45 * 1000]; // between actions inside a sitting
export const BREAK_MS: [number, number] = [40 * 60 * 1000, 80 * 60 * 1000]; // after a sitting
export const SITTING_STALE_MS = 30 * 60 * 1000; // idle this long past the next slot and the next action starts a new sitting
export const CONTINUE_WINDOW_MS = 5 * 60 * 1000; // further clicks of the same removal
export const ITEM_CLAIM_MS = 30 * 60 * 1000; // one attempt per item and action, whichever browser asks
export const REMOVALS_FIRST_MS = 30 * 60 * 1000;
export const RENEW_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
export const RENEW_MAX_FAILURES = 3;

export type PaceAction = 'REMOVE' | 'RENEW';
export interface PacingRow {
  organizerId: string;
  dailyActionCap: number | null;
  dailyReplyCap: number | null;
  nextAllowedAt: Date | null;
  groupLeft: number;
  replyDay: string | null;
  replyCount: number;
  removalsPendingAt: Date | null;
}
export interface ActionRow {
  id: string;
  itemId: string;
  action: string;
  browserId: string | null;
  permitted: boolean;
  outcome: string; // PERMITTED | OK | FAILED | CLEARED
  reason: string | null;
  createdAt: Date;
}
export type PermitResult =
  | { granted: true; remainingToday: number }
  | { granted: false; reason: string; retryAfterMs: number };

// Typed by hand so this file does not depend on a regenerated client at test time.
const db = () => prisma as unknown as { organizerFacebookPacing: any; facebookActionLog: any };

const between = (range: [number, number], rand: () => number): number =>
  Math.round(range[0] + rand() * (range[1] - range[0]));

export function validTimezone(tz: string | null | undefined): string {
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch { /* unknown zone */ }
  }
  return DEFAULT_PACING_TIMEZONE;
}

/** Local calendar day, hour and milliseconds since local midnight. */
export function localClock(now: Date, tz: string): { day: string; hour: number; msIntoDay: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
  const hour = Number(get('hour'));
  const msIntoDay = ((hour * 60 + Number(get('minute'))) * 60 + Number(get('second'))) * 1000 + now.getUTCMilliseconds();
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour, msIntoDay };
}

/** 0 inside the daytime window, else the wait until it next opens. */
export function msUntilDaytime(now: Date, tz: string): number {
  const c = localClock(now, tz);
  const open = DAY_START_HOUR * 3600000;
  if (c.hour >= DAY_START_HOUR && c.hour < DAY_END_HOUR) return 0;
  return c.hour < DAY_START_HOUR ? open - c.msIntoDay : 24 * 3600000 - c.msIntoDay + open;
}

export function msUntilTomorrowOpen(now: Date, tz: string): number {
  return 24 * 3600000 - localClock(now, tz).msIntoDay + DAY_START_HOUR * 3600000;
}

/** The slot after this action: short uneven gap inside a group, a long break after the group's last one. */
export function nextSlot(groupLeft: number, rand: () => number = Math.random): { groupLeft: number; gapMs: number } {
  const size = groupLeft > 0 ? groupLeft : GROUP_SIZE[0] + Math.floor(rand() * (GROUP_SIZE[1] - GROUP_SIZE[0] + 1));
  const left = Math.max(0, size - 1);
  return { groupLeft: left, gapMs: between(left === 0 ? BREAK_MS : GAP_MS, rand) };
}

// Named columns on purpose: removals and renewals keep working while the dailyPublishCap column is not migrated yet.
const PACING_SELECT = {
  organizerId: true, dailyActionCap: true, dailyReplyCap: true, nextAllowedAt: true, groupLeft: true, replyDay: true,
  replyCount: true, removalsPendingAt: true,
};

export async function loadPacing(organizerId: string): Promise<PacingRow> {
  return db().organizerFacebookPacing.upsert({ where: { organizerId }, create: { organizerId }, update: {}, select: PACING_SELECT });
}

/** The organizer's new-listings-per-day number; the default when unset (or the column does not exist yet). */
export async function publishCapOf(organizerId: string): Promise<number> {
  try {
    const row = await db().organizerFacebookPacing.findUnique({ where: { organizerId }, select: { dailyPublishCap: true } });
    return row?.dailyPublishCap ?? DEFAULT_DAILY_PUBLISH_CAP;
  } catch {
    return DEFAULT_DAILY_PUBLISH_CAP;
  }
}

export async function publishesToday(organizerId: string, now: Date, tz: string): Promise<number> {
  const since = new Date(now.getTime() - localClock(now, tz).msIntoDay);
  return db().facebookActionLog.count({ where: { organizerId, action: 'PUBLISH', permitted: true, createdAt: { gte: since } } });
}

const recentPublish = (organizerId: string, itemId: string, now: Date): Promise<ActionRow | null> =>
  db().facebookActionLog.findFirst({
    where: { organizerId, itemId, action: 'PUBLISH', permitted: true, createdAt: { gte: new Date(now.getTime() - PUBLISH_REPEAT_MS) } },
    orderBy: { createdAt: 'desc' },
  });

const BATCH_SELECT = { publishBatchSize: true, publishBatchLeft: true, publishBatchStartedAt: true, publishLastAt: true, publishNextAt: true };

export async function publishBatchSizeOf(organizerId: string): Promise<number> {
  try {
    const row = await db().organizerFacebookPacing.findUnique({ where: { organizerId }, select: { publishBatchSize: true } });
    return row?.publishBatchSize ?? DEFAULT_PUBLISH_BATCH_SIZE;
  } catch {
    return DEFAULT_PUBLISH_BATCH_SIZE;
  }
}

export type PublishSlot = { ok: true; breakUntil?: Date } | { ok: false; reason: 'daily_cap' | 'batch_break'; waitUntil?: Date };

/**
 * Ask for one new listing, across all of the organizer's browsers: the daily number first, then the current batch. New
 * listings have no daytime window. A retry of an item already granted costs nothing.
 */
export async function takePublishSlot(organizerId: string, timezone: string | null | undefined, itemId: string, now: Date = new Date(), random: () => number = Math.random): Promise<PublishSlot> {
  if (await recentPublish(organizerId, itemId, now)) return { ok: true };
  const cap = await publishCapOf(organizerId);
  if ((await publishesToday(organizerId, now, validTimezone(timezone))) >= cap) return { ok: false, reason: 'daily_cap' };
  let row: any;
  try {
    await loadPacing(organizerId);
    row = await db().organizerFacebookPacing.findUnique({ where: { organizerId }, select: BATCH_SELECT });
  } catch {
    return { ok: true }; // batch columns not migrated yet: the daily number and the extension's own gap still hold
  }
  if (!row) return { ok: true };
  const state: BatchState = {
    publishBatchLeft: row.publishBatchLeft ?? 0, publishBatchStartedAt: row.publishBatchStartedAt ?? null,
    publishLastAt: row.publishLastAt ?? null, publishNextAt: row.publishNextAt ?? null,
  };
  const slot = takeBatchSlot(state, now, row.publishBatchSize ?? DEFAULT_PUBLISH_BATCH_SIZE, cap, random);
  if (!slot.ok) return { ok: false, reason: 'batch_break', waitUntil: slot.waitUntil };
  // Compare-and-swap: two browsers asking at once never take the same slot.
  const saved = await db().organizerFacebookPacing.updateMany({
    where: { organizerId, publishBatchLeft: state.publishBatchLeft, publishLastAt: state.publishLastAt }, data: slot.state,
  });
  if (saved.count !== 1) return { ok: false, reason: 'batch_break', waitUntil: new Date(now.getTime() + 60 * 1000) };
  return slot.breakUntil ? { ok: true, breakUntil: slot.breakUntil } : { ok: true };
}

/** Count a granted publish claim, once per item. */
export async function recordPublish(organizerId: string, itemId: string, browserId: string, now: Date = new Date()): Promise<void> {
  if (await recentPublish(organizerId, itemId, now)) return;
  await db().facebookActionLog.create({
    data: { organizerId, itemId, action: 'PUBLISH', browserId, permitted: true, outcome: 'PERMITTED', createdAt: now },
  });
}

export const actionCapOf = (row: { dailyActionCap?: number | null } | null): number =>
  row?.dailyActionCap ?? DEFAULT_DAILY_ACTION_CAP;
export const replyCapOf = (row: { dailyReplyCap?: number | null } | null): number =>
  row?.dailyReplyCap ?? DEFAULT_DAILY_REPLY_CAP;

export async function permitsToday(organizerId: string, now: Date, tz: string): Promise<number> {
  const since = new Date(now.getTime() - localClock(now, tz).msIntoDay);
  return db().facebookActionLog.count({ where: { organizerId, action: { in: ['REMOVE', 'RENEW'] }, permitted: true, createdAt: { gte: since } } });
}

const removalsWaiting = (row: PacingRow, now: Date): boolean =>
  !!row.removalsPendingAt && now.getTime() - row.removalsPendingAt.getTime() < REMOVALS_FIRST_MS;

/** Whether a new action could be permitted right now. Consumes nothing. */
export async function paceStatus(organizerId: string, timezone: string | null | undefined, now: Date = new Date(), action?: PaceAction) {
  const tz = validTimezone(timezone);
  const row = await loadPacing(organizerId);
  const remainingToday = Math.max(0, actionCapOf(row) - (await permitsToday(organizerId, now, tz)));
  const no = (reason: string, retryAfterMs: number) => ({ allowedNow: false, reason, retryAfterMs, remainingToday });
  const night = msUntilDaytime(now, tz);
  if (night > 0) return no('night', night);
  if (remainingToday <= 0) return no('daily_cap', msUntilTomorrowOpen(now, tz));
  if (action === 'RENEW' && removalsWaiting(row, now)) return no('removals_first', 10 * 60 * 1000);
  const wait = row.nextAllowedAt ? row.nextAllowedAt.getTime() - now.getTime() : 0;
  if (wait > 0) return no('gap', wait);
  return { allowedNow: true, reason: null as string | null, retryAfterMs: 0, remainingToday };
}

/**
 * Ask to press a remove or renew control for one item. 'continue' covers the further clicks of an already permitted
 * removal by the same browser. The slot is taken with a conditional write, so two browsers cannot both win it.
 */
export async function requestPermit(input: {
  organizerId: string;
  timezone: string | null | undefined;
  itemId: string;
  action: PaceAction;
  browserId: string;
  step?: 'begin' | 'continue';
  now?: Date;
  rand?: () => number;
}): Promise<PermitResult> {
  const now = input.now ?? new Date();
  const tz = validTimezone(input.timezone);
  const { organizerId, itemId, action, browserId } = input;
  const no = (reason: string, retryAfterMs: number): PermitResult => ({ granted: false, reason, retryAfterMs });

  const recent: ActionRow | null = await db().facebookActionLog.findFirst({
    where: { organizerId, itemId, action, permitted: true, createdAt: { gte: new Date(now.getTime() - ITEM_CLAIM_MS) } },
    orderBy: { createdAt: 'desc' },
  });
  if (input.step === 'continue') {
    const live = recent && recent.browserId === browserId && recent.outcome === 'PERMITTED'
      && now.getTime() - recent.createdAt.getTime() <= CONTINUE_WINDOW_MS;
    return live ? { granted: true, remainingToday: 0 } : no('no_permit', 0);
  }
  if (recent) return no(recent.browserId === browserId ? 'recently_tried' : 'claimed_elsewhere', ITEM_CLAIM_MS);

  const night = msUntilDaytime(now, tz);
  if (night > 0) return no('night', night);
  const row = await loadPacing(organizerId);
  const used = await permitsToday(organizerId, now, tz);
  const cap = actionCapOf(row);
  if (used >= cap) return no('daily_cap', msUntilTomorrowOpen(now, tz));
  if (action === 'RENEW' && removalsWaiting(row, now)) {
    return no('removals_first', 10 * 60 * 1000);
  }
  const wait = row.nextAllowedAt ? row.nextAllowedAt.getTime() - now.getTime() : 0;
  if (wait > 0) return no('gap', wait);

  const stale = !!row.nextAllowedAt && now.getTime() - row.nextAllowedAt.getTime() > SITTING_STALE_MS;
  const slot = nextSlot(stale ? 0 : row.groupLeft, input.rand);
  const won = await db().organizerFacebookPacing.updateMany({
    where: { organizerId, nextAllowedAt: row.nextAllowedAt },
    data: { nextAllowedAt: new Date(now.getTime() + slot.gapMs), groupLeft: slot.groupLeft },
  });
  if (!won.count) return no('gap', GAP_MS[0]);
  await db().facebookActionLog.create({
    data: { organizerId, itemId, action, browserId, permitted: true, outcome: 'PERMITTED', createdAt: now },
  });
  return { granted: true, remainingToday: cap - used - 1 };
}

/** Removals go first: remember that the extension was just handed Facebook removals (or that none are left). */
export async function noteRemovalsPending(organizerId: string, pending: boolean, now: Date = new Date()): Promise<void> {
  const removalsPendingAt = pending ? now : null;
  await db().organizerFacebookPacing.upsert({
    where: { organizerId }, create: { organizerId, removalsPendingAt }, update: { removalsPendingAt },
  });
}

export interface RenewalFailureState { failures: number; lastFailedAt: Date | null; reason: string | null }

/** Failures since the last success or organizer reset. A permit with no result after 30 minutes counts as one. */
export function renewalFailureState(rows: ActionRow[], since: Date | null, now: Date = new Date()): RenewalFailureState {
  const sorted = rows
    .filter((r) => !since || r.createdAt.getTime() >= since.getTime())
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const out: RenewalFailureState = { failures: 0, lastFailedAt: null, reason: null };
  for (const r of sorted) {
    if (r.outcome === 'OK' || r.outcome === 'CLEARED') break;
    const silent = r.outcome === 'PERMITTED' && r.permitted && now.getTime() - r.createdAt.getTime() > ITEM_CLAIM_MS;
    if (r.outcome !== 'FAILED' && !silent) continue;
    out.failures += 1;
    if (!out.lastFailedAt) {
      out.lastFailedAt = r.createdAt;
      out.reason = silent ? 'no_result' : r.reason;
    }
  }
  return out;
}

export async function renewalRows(organizerId: string, itemIds: string[]): Promise<ActionRow[]> {
  if (!itemIds.length) return [];
  return db().facebookActionLog.findMany({ where: { organizerId, action: 'RENEW', itemId: { in: itemIds } } });
}

async function openRenewalPermit(organizerId: string, itemId: string, now: Date): Promise<ActionRow | null> {
  return db().facebookActionLog.findFirst({
    where: { organizerId, itemId, action: 'RENEW', outcome: 'PERMITTED', createdAt: { gte: new Date(now.getTime() - ITEM_CLAIM_MS) } },
    orderBy: { createdAt: 'desc' },
  });
}

export async function recordRenewalFailure(organizerId: string, itemId: string, reason: string, now: Date = new Date()): Promise<void> {
  const clean = reason.slice(0, 300);
  const open = await openRenewalPermit(organizerId, itemId, now);
  if (open) {
    await db().facebookActionLog.updateMany({ where: { id: open.id }, data: { outcome: 'FAILED', reason: clean } });
    return;
  }
  const repeat = await db().facebookActionLog.findFirst({
    where: { organizerId, itemId, action: 'RENEW', outcome: 'FAILED', createdAt: { gte: new Date(now.getTime() - 60 * 60 * 1000) } },
  });
  if (repeat) return; // the same attempt reported twice
  await db().facebookActionLog.create({
    data: { organizerId, itemId, action: 'RENEW', permitted: false, outcome: 'FAILED', reason: clean, createdAt: now },
  });
}

export async function recordRenewalSuccess(organizerId: string, itemId: string, now: Date = new Date()): Promise<void> {
  const open = await openRenewalPermit(organizerId, itemId, now);
  if (open) {
    await db().facebookActionLog.updateMany({ where: { id: open.id }, data: { outcome: 'OK' } });
    return;
  }
  await db().facebookActionLog.create({
    data: { organizerId, itemId, action: 'RENEW', permitted: false, outcome: 'OK', createdAt: now },
  });
}

/** The organizer checked an item by hand and wants it tried again. */
export async function clearRenewalFailures(organizerId: string, itemId: string, now: Date = new Date()): Promise<void> {
  await db().facebookActionLog.create({
    data: { organizerId, itemId, action: 'RENEW', permitted: false, outcome: 'CLEARED', createdAt: now },
  });
}

/** Take one of today's auto-reply slots. False when the daily cap is used up. */
export async function claimReplySlot(organizerId: string, timezone: string | null | undefined, now: Date = new Date()): Promise<boolean> {
  const row = await loadPacing(organizerId);
  const cap = replyCapOf(row);
  if (cap <= 0) return false;
  const day = localClock(now, validTimezone(timezone)).day;
  // A new day resets the count; both writes are conditional, so parallel requests cannot pass the cap.
  const reset = await db().organizerFacebookPacing.updateMany({
    where: { organizerId, OR: [{ replyDay: null }, { replyDay: { not: day } }] },
    data: { replyDay: day, replyCount: 1 },
  });
  if (reset.count) return true;
  const taken = await db().organizerFacebookPacing.updateMany({
    where: { organizerId, replyDay: day, replyCount: { lt: cap } },
    data: { replyCount: { increment: 1 } },
  });
  return taken.count > 0;
}

export type PacingSettings = { dailyActionCap?: number; dailyReplyCap?: number; dailyPublishCap?: number; publishBatchSize?: number };
export type PacingPatch = { ok: true; data: PacingSettings } | { ok: false; message: string };

export function parsePacingPatch(body: unknown): PacingPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: 'Body must be an object' };
  const limits: Record<string, [number, number]> = {
    dailyActionCap: [1, MAX_DAILY_ACTION_CAP],
    dailyReplyCap: [0, MAX_DAILY_REPLY_CAP],
    dailyPublishCap: [1, MAX_DAILY_PUBLISH_CAP],
    publishBatchSize: [1, MAX_PUBLISH_BATCH_SIZE],
  };
  const data: Record<string, number> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    const range = limits[key];
    if (!range) return { ok: false, message: 'Unknown field: ' + key };
    if (typeof value !== 'number' || !Number.isInteger(value) || value < range[0] || value > range[1]) {
      return { ok: false, message: `${key} must be a whole number from ${range[0]} to ${range[1]}` };
    }
    data[key] = value;
  }
  if (!Object.keys(data).length) return { ok: false, message: 'Nothing to update' };
  return { ok: true, data };
}

export async function savePacingSettings(organizerId: string, data: PacingSettings): Promise<void> {
  await db().organizerFacebookPacing.upsert({ where: { organizerId }, create: { organizerId, ...data }, update: data, select: { organizerId: true } });
}
