/**
 * Virtual line rules, shared by Start Line, Join Line, sale check-in and the organizer actions (2026-12-29).
 *
 * A line exists only when the organizer OPENED it (Start Line, even with nobody to add). It belongs to one sale day,
 * taken from the sale's opening hours (so a sale running past midnight keeps its line), can be opened from 24 hours
 * before that day opens, and closes when the day's hours end. Entries last touched before the line was opened are
 * ignored: never revived, renumbered or deleted, so attendance history stays.
 *
 * Storage is a marker row in SmsSendLog (sentCount 0, so it never counts against the text cap): no migration, and
 * any read failure means "line not open".
 */
import type { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { datesAreDayOnly, saleTimeZone } from '../utils/saleTimeZone';
import { loadSaleDays, zonedWallTimeToUtc } from '../utils/saleDays';
import { saleHasProFeatures, SaleEntitlementFields } from './saleProFeatures';

export const LINE_OPEN_MARKER = '[line] open';
// "Close Line": no new people. Written and counted like the open marker; Start Line writes the reopen.
export const LINE_CLOSE_MARKER = '[line] closed';
export const LINE_REOPEN_MARKER = '[line] reopened';
/** SmsSendLog.message prefix listing the shoppers a "line is open" or "joined" text reached. */
export const LINE_TOLD_PREFIX = '[line] told ';

export const LINE_OPEN_LEAD_MS = 24 * 3600000; // how early a day's line may be opened
export const LINE_MANAGE_GRACE_MS = 2 * 3600000; // the organizer can finish the line after closing time
const ROLLOVER_HOUR = 4; // permanent storefronts: a new line day starts at 4 AM

export interface LineSale {
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  state?: string | null;
  sourceName?: string | null;
  isOngoing?: boolean | null;
}

export interface LineWindow {
  startsAt: Date;
  endsAt: Date;
}

const localParts = (value: Date | string, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(value));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute') };
};

const dayNumber = (p: { year: number; month: number; day: number }) => Date.UTC(p.year, p.month - 1, p.day) / 86400000;
const dayIn = (value: Date | string, timeZone: string) => dayNumber(localParts(value, timeZone));

const dayOnlySale = (sale: LineSale) =>
  !!sale.startDate &&
  !!sale.endDate &&
  datesAreDayOnly({ startDate: sale.startDate, endDate: sale.endDate, sourceName: sale.sourceName ?? null });

/** Wall-clock time on a day number (days since 1970) in a zone. */
const at = (day: number, hour: number, minute: number, timeZone: string) => {
  const d = new Date(day * 86400000);
  return zonedWallTimeToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, timeZone);
};

/** One window per sale day, oldest first. Explicit per-day hours win. */
export function lineWindows(sale: LineSale, timeZone: string, now: Date, explicit: LineWindow[] = []): LineWindow[] {
  if (explicit.length > 0) return explicit;
  if (sale.isOngoing || !sale.startDate || !sale.endDate) {
    const p = localParts(now, timeZone);
    const day = dayNumber(p) - (p.hour < ROLLOVER_HOUR ? 1 : 0);
    return [{ startsAt: at(day, ROLLOVER_HOUR, 0, timeZone), endsAt: at(day + 1, ROLLOVER_HOUR, 0, timeZone) }];
  }
  const start = new Date(sale.startDate);
  const end = new Date(sale.endDate);
  if (dayOnlySale(sale)) {
    // Days with no time are stored as UTC calendar days.
    const first = dayIn(start, 'UTC');
    const count = Math.min(dayIn(end, 'UTC') - first + 1, 62);
    return Array.from({ length: Math.max(count, 1) }, (_, i) => ({
      startsAt: at(first + i, 0, 0, timeZone),
      endsAt: at(first + i + 1, 0, 0, timeZone),
    }));
  }
  if (end.getTime() - start.getTime() <= 24 * 3600000) return [{ startsAt: start, endsAt: end }];
  const s = localParts(start, timeZone);
  const e = localParts(end, timeZone);
  const overnight = e.hour * 60 + e.minute <= s.hour * 60 + s.minute;
  const count = Math.min(Math.max(dayNumber(e) - dayNumber(s) + (overnight ? 0 : 1), 1), 62);
  return Array.from({ length: count }, (_, i) => ({
    startsAt: at(dayNumber(s) + i, s.hour, s.minute, timeZone),
    endsAt: at(dayNumber(s) + i + (overnight ? 1 : 0), e.hour, e.minute, timeZone),
  }));
}

export interface LineSaleRecord extends LineSale {
  id: string;
  organizerId: string;
  status: string;
  deletedAt?: Date | null;
}

/** Explicit per-day hours. Read before taking the lock: a failed query inside a transaction would abort it. */
export async function loadLineHours(sale: LineSaleRecord): Promise<LineWindow[]> {
  return sale.isOngoing ? [] : loadSaleDays(sale.id);
}

export interface LineSession {
  openedAt: Date;
  window: LineWindow;
  /** False once the day's hours are over or the organizer closed the line. */
  acceptingJoins: boolean;
  /** The organizer tapped Close Line: nobody new joins, the people in line are still called. */
  closedByOrganizer: boolean;
  isCurrent(entry: { updatedAt?: Date | string | null }): boolean;
  current<T extends { updatedAt?: Date | string | null }>(entries: T[]): T[];
}

const session = (openedAt: Date, window: LineWindow, now: Date, closed: boolean): LineSession => ({
  openedAt,
  window,
  acceptingJoins: !closed && now < window.endsAt,
  closedByOrganizer: closed,
  isCurrent: (e) => !e.updatedAt || new Date(e.updatedAt) >= openedAt,
  current(entries) {
    return entries.filter((e) => this.isCurrent(e));
  },
});

type Db = Pick<Prisma.TransactionClient, 'smsSendLog'>;
// The extended client's types differ only nominally from Prisma.TransactionClient.
export const lineDb = prisma as unknown as Db;

/** The line as stored, read through the given client. Use getLineSession outside a transaction. */
export async function readLineSession(
  db: Db,
  sale: LineSaleRecord,
  timeZone: string,
  hours: LineWindow[],
  now: Date = new Date()
): Promise<LineSession | null> {
  const where = { organizerId: sale.organizerId, saleId: sale.id };
  const marker = await db.smsSendLog.findFirst({
    where: { ...where, message: LINE_OPEN_MARKER },
    orderBy: { createdAt: 'desc' },
  });
  if (!marker) return null;
  const window = lineWindows(sale, timeZone, marker.createdAt, hours).find((w) => w.endsAt > marker.createdAt);
  if (!window || now.getTime() >= window.endsAt.getTime() + LINE_MANAGE_GRACE_MS) return null;
  // The sale was moved after the line was opened.
  if (window.startsAt.getTime() - marker.createdAt.getTime() > LINE_OPEN_LEAD_MS) return null;
  const since = { gte: marker.createdAt };
  const closes = await db.smsSendLog.count({ where: { ...where, message: LINE_CLOSE_MARKER, createdAt: since } });
  const reopens = await db.smsSendLog.count({ where: { ...where, message: LINE_REOPEN_MARKER, createdAt: since } });
  return session(marker.createdAt, window, now, closes > reopens);
}

/** A bookkeeping row: sentCount 0, so it never counts against the text cap. */
export async function writeLineMarker(db: Db, organizerId: string, saleId: string, message: string, at: Date = new Date()) {
  await db.smsSendLog.create({
    data: {
      organizerId, saleId, message,
      segments: 0, recipientCount: 0, sentCount: 0, status: 'COMPLETE', createdAt: at,
    },
  });
}

/**
 * The line that is open right now, or null. Fails closed. A deleted sale keeps its line only so the people in it can
 * look up their place and leave, and the organizer can see who was there: nobody joins it (lineJoinBlock,
 * joinOpenLine), and every action that moves the line answers 404 for a deleted sale before it gets here.
 */
export async function getLineSession(
  sale: LineSaleRecord,
  organizerTimeZone?: string | null,
  now: Date = new Date()
): Promise<LineSession | null> {
  if (sale.status !== 'PUBLISHED') return null;
  try {
    const timeZone = saleTimeZone(sale.state ?? null, organizerTimeZone);
    return await readLineSession(lineDb, sale, timeZone, await loadLineHours(sale), now);
  } catch (err) {
    console.warn('[line] could not read the line state:', (err as Error)?.message);
    return null;
  }
}

export type OpenLineResult =
  | { line: LineSession; checkinsSince: Date }
  /** The earlier day's line still has people in it; opening the next day ends it. */
  | { peopleStillWaiting: number };

/**
 * Opens (or reopens) the line for the current or next sale day. Null when no day starts within 24 hours.
 * Call inside withLineLock, with hours from loadLineHours read before it.
 */
export async function openLineSession(
  tx: Prisma.TransactionClient,
  sale: LineSaleRecord,
  organizerTimeZone: string | null | undefined,
  hours: LineWindow[],
  confirmEndPrevious: boolean,
  now: Date = new Date()
): Promise<OpenLineResult | null> {
  const timeZone = saleTimeZone(sale.state ?? null, organizerTimeZone);
  const windows = lineWindows(sale, timeZone, now, hours);
  const index = windows.findIndex((w) => w.endsAt > now);
  const window = windows[index];
  if (!window || window.startsAt.getTime() - now.getTime() > LINE_OPEN_LEAD_MS) return null;
  // Who counts as "checked in for this day": since the previous day closed.
  const checkinsSince =
    sale.isOngoing || !sale.startDate
      ? window.startsAt
      : windows[index - 1]?.endsAt ?? new Date(window.startsAt.getTime() - LINE_OPEN_LEAD_MS);

  const open = await readLineSession(tx, sale, timeZone, hours, now);
  if (open && open.window.endsAt.getTime() === window.endsAt.getTime()) {
    if (!open.closedByOrganizer) return { line: open, checkinsSince };
    await writeLineMarker(tx, sale.organizerId, sale.id, LINE_REOPEN_MARKER, now);
    return { line: session(open.openedAt, window, now, false), checkinsSince };
  }
  if (open && !confirmEndPrevious) {
    const stillThere = open
      .current(await tx.lineEntry.findMany({ where: { saleId: sale.id } }))
      .filter((e) => e.status === 'WAITING' || e.status === 'NOTIFIED').length;
    if (stillThere > 0) return { peopleStillWaiting: stillThere };
  }

  await writeLineMarker(tx, sale.organizerId, sale.id, LINE_OPEN_MARKER, now);
  return { line: session(now, window, now, false), checkinsSince };
}

/** True once the sale is over. Permanent storefronts never end. */
export function saleIsOver(sale: LineSale, organizerTimeZone?: string | null, now: Date = new Date()): boolean {
  if (sale.isOngoing || !sale.endDate) return false;
  if (!dayOnlySale(sale)) return now > new Date(sale.endDate);
  return dayIn(now, saleTimeZone(sale.state ?? null, organizerTimeZone)) > dayIn(sale.endDate, 'UTC');
}

/**
 * Why this sale may not have shoppers joining a line, or null. Drafts, cancelled, deleted and ended sales have no
 * line, and neither does a sale whose organizer's plan does not include it (nobody could run it).
 */
export function lineJoinBlock(
  sale: LineSale & SaleEntitlementFields & { status: string; deletedAt?: Date | null },
  organizer: { id: string; subscriptionTier?: string | null; timezone?: string | null } | null | undefined
): { status: number; message: string } | null {
  if (sale.deletedAt) return { status: 404, message: 'Sale not found' };
  if (sale.status !== 'PUBLISHED') return { status: 400, message: 'Line is not open for this sale' };
  if (saleIsOver(sale, organizer?.timezone)) return { status: 400, message: 'This sale has ended' };
  if (!saleHasProFeatures(sale, organizer)) return { status: 400, message: 'This sale does not use a virtual line' };
  return null;
}

/** Serializes line changes for one sale, so two scans at once cannot get the same number. */
export function withLineLock<T>(saleId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`line:${saleId}`}))`;
      // The extended client's transaction type differs only nominally from Prisma.TransactionClient.
      return fn(tx as unknown as Prisma.TransactionClient);
    },
    { maxWait: 10000, timeout: 20000 }
  );
}

/** The number after the last one handed out in the open line. Call inside withLineLock. */
export async function nextPosition(tx: Prisma.TransactionClient, saleId: string, line: LineSession): Promise<number> {
  const entries = line.current(await tx.lineEntry.findMany({ where: { saleId } }));
  return entries.reduce((max, e) => Math.max(max, e.position), 0) + 1;
}

/**
 * Puts a shopper in the open line unless they already hold a place in it. A shopper who left, or whose entry is from
 * before the line opened, goes to the end. Call inside withLineLock.
 */
export async function ensureInLine(tx: Prisma.TransactionClient, saleId: string, userId: string, line: LineSession) {
  const existing = await tx.lineEntry.findUnique({ where: { saleId_userId: { saleId, userId } } });
  const stale = !!existing && !line.isCurrent(existing);
  if (existing && !stale && existing.status !== 'CANCELLED') return { entry: existing, added: false, leftToday: false };

  const position = await nextPosition(tx, saleId, line);
  const entry = existing
    ? await tx.lineEntry.update({ where: { id: existing.id }, data: { position, status: 'WAITING' } })
    : await tx.lineEntry.create({ data: { saleId, userId, position, status: 'WAITING' } });
  // leftToday: they left (or were removed) from this line and are coming back.
  return { entry, added: true, leftToday: !!existing && !stale };
}

/**
 * Joins the open line. The line is read again inside the lock, so nobody joins after Close Line or takes a number
 * from a line that was just replaced. Someone who already holds a place gets it back even when the line no longer
 * takes new people (added: false). Null when they have no place and may not take one.
 */
export async function joinOpenLine(
  sale: LineSaleRecord,
  organizerTimeZone: string | null | undefined,
  userId: string,
  mayJoin: boolean = true
) {
  if (sale.deletedAt || sale.status !== 'PUBLISHED') return null;
  const timeZone = saleTimeZone(sale.state ?? null, organizerTimeZone);
  const hours = await loadLineHours(sale);
  return withLineLock(sale.id, async (tx) => {
    const line = await readLineSession(tx, sale, timeZone, hours);
    if (!line) return null;
    const existing = await tx.lineEntry.findUnique({ where: { saleId_userId: { saleId: sale.id, userId } } });
    if (existing && line.isCurrent(existing) && existing.status !== 'CANCELLED') {
      return { entry: existing, added: false, leftToday: false };
    }
    if (!mayJoin || !line.acceptingJoins) return null;
    return ensureInLine(tx, sale.id, userId, line);
  });
}
