/**
 * The market's share of a booth's sales. A lower share counts at once; a raise waits until the vendor accepts it or until 30 days
 * after the notice was sent. Pure: no database. Everything that works out or shows the share reads it through currentRevenueShare.
 */
import { MS_PER_DAY } from '../utils/billingPeriod';

export const SHARE_NOTICE_DAYS = 30;

export interface BoothShareFields {
  revenueSharePercent: number;
  pendingRevenueSharePercent?: number | null;
  pendingRevenueShareSetAt?: Date | null;
  pendingRevenueShareStartsAt?: Date | null;
}

/** Written whenever no raise waits any more. */
export const NO_WAITING_SHARE = {
  pendingRevenueSharePercent: null,
  pendingRevenueShareSetAt: null,
  pendingRevenueShareStartsAt: null,
  pendingRevenueShareTriedAt: null,
};

const hasStarted = (b: BoothShareFields, now: Date) => !!b.pendingRevenueShareStartsAt && b.pendingRevenueShareStartsAt <= now;

/** The share that applies to a sale made at `now`. */
export function currentRevenueShare(booth: BoothShareFields, now: Date = new Date()): number {
  return booth.pendingRevenueSharePercent != null && hasStarted(booth, now) ? booth.pendingRevenueSharePercent : booth.revenueSharePercent;
}

/** A raise that has not started yet. startsAt is null while the notice has not gone out. */
export function waitingRevenueShare(booth: BoothShareFields, now: Date = new Date()): { percent: number; startsAt: Date | null } | null {
  if (booth.pendingRevenueSharePercent == null || hasStarted(booth, now)) return null;
  return { percent: booth.pendingRevenueSharePercent, startsAt: booth.pendingRevenueShareStartsAt ?? null };
}

export const shareNoticeEnd = (sentAt: Date): Date => new Date(sentAt.getTime() + SHARE_NOTICE_DAYS * MS_PER_DAY);

export interface RevenueShareChange {
  /** RAISE waits for the vendor, NOW counts at once, WITHDRAWN takes a waiting raise back. */
  kind: 'RAISE' | 'NOW' | 'WITHDRAWN';
  from: number;
  to: number;
  data: Record<string, number | Date | null>;
}

/** What setting a new share does, or null when nothing changes. Nobody has agreed to an unclaimed booth yet, and it cannot sell, so its share is simply set. */
export function planRevenueShareChange(booth: BoothShareFields & { userId: string | null }, to: number, now: Date = new Date()): RevenueShareChange | null {
  const from = currentRevenueShare(booth, now);
  const waiting = waitingRevenueShare(booth, now);
  if (to === from) return waiting ? { kind: 'WITHDRAWN', from: waiting.percent, to, data: { revenueSharePercent: to, ...NO_WAITING_SHARE } } : null;
  if (to < from || !booth.userId) return { kind: 'NOW', from, to, data: { revenueSharePercent: to, ...NO_WAITING_SHARE } };
  if (waiting?.percent === to) return null;
  return {
    kind: 'RAISE',
    from,
    to,
    data: { ...NO_WAITING_SHARE, revenueSharePercent: from, pendingRevenueSharePercent: to, pendingRevenueShareSetAt: now },
  };
}
