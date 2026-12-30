/**
 * Per-day open/close windows for a sale (2026-12-17).
 *
 * Why: a Sale only stores one startDate and one endDate. A three-day estate sale with different hours
 * each day (Fri 9-1, Sat 9-4, Sun 10-2) came out of the calendar download as ONE event running from
 * Friday 9 AM straight through Sunday 2 PM, and the sale page showed only the first and last day.
 *
 * Where the days come from, in order:
 *   1. "explicit": rows in the SaleDay table (EstateSales.NET importer, organizer per-day hours).
 *   2. "derived":  a multi-day sale with no rows is split into one window per calendar day, using the
 *                  start's local opening time and the end's local closing time. This matches how the
 *                  create-sale form works (one start time and one end time that apply to every day).
 *   3. "single":   anything else (one-day sales, date-only sales, ongoing storefronts, overnight hours,
 *                  very long windows) keeps the old single startDate -> endDate window. So does an imported sale: its
 *                  start and end are not a form's "same hours each day". The end is only the last closing, and the start
 *                  of some is the moment of the import, so daily hours would be hours that nobody stated.
 *
 * resolveSaleDays is the one place that decides this, for the calendar file, the marketing kit and, as saleDaysSource in
 * GET /sales/:id, for the website (saleDayWindows in packages/frontend/lib/saleDates.ts).
 *
 * Every database read/write here is wrapped so that a missing SaleDay table (migration not yet applied)
 * degrades to "no explicit days" instead of failing the request.
 */
import { prisma } from '../lib/prisma';
import { DAY_ONLY_SOURCES, datesAreDayOnly, saleTimeZone, type DatedSale } from './saleTimeZone';

export { DEFAULT_SALE_DAYS_TIMEZONE, STATE_TIME_ZONES, saleTimeZone } from './saleTimeZone';

export interface SaleDayWindow {
  startsAt: Date;
  endsAt: Date;
}

export type SaleDaysSource = 'explicit' | 'derived' | 'single';

export interface ResolvedSaleDays {
  days: SaleDayWindow[];
  source: SaleDaysSource;
  timeZone: string;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function localParts(d: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(d);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute') };
}

/** Milliseconds the zone is ahead of UTC at instant `d`. */
function zoneOffsetMs(d: Date, timeZone: string): number {
  const p = localParts(d, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - (d.getTime() - (d.getTime() % 60000));
}

/** The UTC instant for a wall-clock time in a zone (DST-aware, two-pass). */
export function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let result = guess - zoneOffsetMs(new Date(guess), timeZone);
  result = guess - zoneOffsetMs(new Date(result), timeZone);
  return new Date(result);
}

/** A sale that is open past midnight is open for this long at most. Longer says the end is simply wrong. */
const MAX_OVERNIGHT_MS = 12 * 3600000;

/**
 * The end to store for an imported sale whose end is before its start, or null when the end is fine. Sources do send this:
 * GarageSaleFinder gave Dec 30 as the end of sales on Jan 1 to 6, and saleAutoCloseCron closes a sale by its end.
 *  - A day without a time ends when that day does, 23:59:59 UTC like every other day.
 *  - 8 PM to 1 AM on the same date runs past midnight, so it closes the next morning.
 *  - Anything else ends when its first day does, on the clock at the sale.
 */
export function repairedSaleEnd(sale: DatedSale): Date | null {
  const start = new Date(sale.startDate);
  const end = new Date(sale.endDate);
  if (!(end.getTime() < start.getTime())) return null;
  if (datesAreDayOnly(sale) || (isMidnightUtc(start) && DAY_ONLY_SOURCES.includes(sale.sourceName ?? ''))) {
    return new Date(start.getTime() + 86399000);
  }
  const timeZone = saleTimeZone(sale.state, sale.organizer?.timezone);
  const s = localParts(start, timeZone);
  const e = localParts(end, timeZone);
  if (s.year === e.year && s.month === e.month && s.day === e.day) {
    const nextMorning = zonedWallTimeToUtc(e.year, e.month, e.day + 1, e.hour, e.minute, timeZone);
    if (nextMorning.getTime() - start.getTime() <= MAX_OVERNIGHT_MS) return nextMorning;
  }
  return new Date(zonedWallTimeToUtc(s.year, s.month, s.day + 1, 0, 0, timeZone).getTime() - 1000);
}

const MAX_DERIVED_DAYS = 14;
/** KEEP IN SYNC with MAX_SALE_DAYS in packages/frontend/lib/saleDateForm.ts (checked by its test). */
export const MAX_EXPLICIT_DAYS = 31;

function isMidnightUtc(d: Date): boolean {
  return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
}

/**
 * Split a multi-day sale into one window per local calendar day, same opening and closing time each day.
 * Returns null when that reading doesn't fit (one day, no times, overnight hours, too long).
 */
export function deriveDailyWindows(start: Date, end: Date, timeZone: string): SaleDayWindow[] | null {
  if (!(start instanceof Date) || !(end instanceof Date)) return null;
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  if (end.getTime() <= start.getTime()) return null;
  // Days with no time have no hours to repeat, whether the last one is stored as 00:00:00 or 23:59:59. The second kind
  // looked like "7:00 PM to 7:59 PM" when the clocks went forward during the sale.
  if (isMidnightUtc(start) && isMidnightUtc(end)) return null;
  if (datesAreDayOnly({ startDate: start, endDate: end, sourceName: null })) return null;

  const s = localParts(start, timeZone);
  const e = localParts(end, timeZone);
  const startDay = Date.UTC(s.year, s.month - 1, s.day);
  const endDay = Date.UTC(e.year, e.month - 1, e.day);
  const dayCount = Math.round((endDay - startDay) / 86400000) + 1;
  if (dayCount < 2 || dayCount > MAX_DERIVED_DAYS) return null;

  const openMinutes = s.hour * 60 + s.minute;
  const closeMinutes = e.hour * 60 + e.minute;
  if (closeMinutes <= openMinutes) return null; // overnight or inconsistent hours

  const days: SaleDayWindow[] = [];
  for (let i = 0; i < dayCount; i++) {
    const date = new Date(startDay + i * 86400000);
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    days.push({
      startsAt: zonedWallTimeToUtc(y, m, d, s.hour, s.minute, timeZone),
      endsAt: zonedWallTimeToUtc(y, m, d, e.hour, e.minute, timeZone),
    });
  }
  return days;
}

/**
 * Clean a list of windows from any source (API JSON, scraper payload, organizer form): parse dates,
 * drop invalid or empty windows, sort, drop exact duplicates and overlaps, cap the count.
 */
export function sanitizeSaleDays(input: unknown): SaleDayWindow[] {
  if (!Array.isArray(input)) return [];
  const parsed: SaleDayWindow[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const startsAt = new Date(r.startsAt as any);
    const endsAt = new Date(r.endsAt as any);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) continue;
    if (endsAt.getTime() <= startsAt.getTime()) continue;
    if (endsAt.getTime() - startsAt.getTime() > 24 * 3600000) continue; // one window = at most one day
    parsed.push({ startsAt, endsAt });
  }
  parsed.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const out: SaleDayWindow[] = [];
  for (const w of parsed) {
    const prev = out[out.length - 1];
    if (prev && w.startsAt.getTime() < prev.endsAt.getTime()) continue; // overlap or duplicate
    out.push(w);
    if (out.length >= MAX_EXPLICIT_DAYS) break;
  }
  return out;
}

function sameWindows(a: SaleDayWindow[], b: SaleDayWindow[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (w, i) => w.startsAt.getTime() === b[i].startsAt.getTime() && w.endsAt.getTime() === b[i].endsAt.getTime()
  );
}

let warnedMissingTable = false;
function handleSaleDayDbError(err: unknown, where: string): void {
  const code = (err as any)?.code;
  const message = String((err as any)?.message ?? err);
  if (code === 'P2021' || /SaleDay.*does not exist|relation "SaleDay"/i.test(message)) {
    if (!warnedMissingTable) {
      warnedMissingTable = true;
      console.warn(`[saleDays] SaleDay table not found (${where}); using single start/end windows until the migration is applied`);
    }
    return;
  }
  console.error(`[saleDays] ${where} failed:`, message);
}

/** Explicit windows stored for a sale, oldest first. Empty when none (or when the table is missing). */
export async function loadSaleDays(saleId: string): Promise<SaleDayWindow[]> {
  try {
    const rows = await prisma.saleDay.findMany({
      where: { saleId },
      orderBy: { startsAt: 'asc' },
      select: { startsAt: true, endsAt: true },
    });
    return rows.map((r) => ({ startsAt: r.startsAt, endsAt: r.endsAt }));
  } catch (err) {
    handleSaleDayDbError(err, 'loadSaleDays');
    return [];
  }
}

export type ReplaceSaleDaysResult = 'replaced' | 'cleared' | 'unchanged' | 'unavailable';

/**
 * Store exactly these windows for a sale (an empty list clears them). Writes nothing when the stored
 * windows already match, so the daily scraper can call this for every listing it sees.
 */
export async function replaceSaleDays(saleId: string, days: SaleDayWindow[]): Promise<ReplaceSaleDaysResult> {
  const clean = sanitizeSaleDays(days);
  try {
    const existing = await prisma.saleDay.findMany({
      where: { saleId },
      orderBy: { startsAt: 'asc' },
      select: { startsAt: true, endsAt: true },
    });
    if (sameWindows(existing, clean)) return 'unchanged';
    await prisma.$transaction([
      prisma.saleDay.deleteMany({ where: { saleId } }),
      ...(clean.length
        ? [prisma.saleDay.createMany({ data: clean.map((w) => ({ saleId, startsAt: w.startsAt, endsAt: w.endsAt })) })]
        : []),
    ]);
    return clean.length ? 'replaced' : 'cleared';
  } catch (err) {
    handleSaleDayDbError(err, 'replaceSaleDays');
    return 'unavailable';
  }
}

/**
 * These days at the sale's new dates, each with its own hours: the first on the new first day, and so on. Empty when they
 * don't fit, because the sale got shorter or longer. The clock at the sale stays the same when the clocks change in between.
 */
export function moveSaleDays(days: SaleDayWindow[], start: Date, end: Date, timeZone: string): SaleDayWindow[] {
  if (days.length === 0) return [];
  const dayNumber = (d: Date) => {
    const p = localParts(d, timeZone);
    return Math.round(Date.UTC(p.year, p.month - 1, p.day) / 86400000);
  };
  const shift = dayNumber(start) - dayNumber(days[0].startsAt);
  const move = (d: Date) => {
    const p = localParts(d, timeZone);
    return zonedWallTimeToUtc(p.year, p.month, p.day + shift, p.hour, p.minute, timeZone);
  };
  const moved = days.map((w) => ({ startsAt: move(w.startsAt), endsAt: move(w.endsAt) }));
  return dayNumber(moved[moved.length - 1].endsAt) === dayNumber(end) ? moved : [];
}

/**
 * These days with the first one opening at `start`, for a sale that got only a new start: all of them move by the same days
 * and hours, on the clock at the sale. `onlyADay`: `start` is midnight UTC of a day sent without a time, so the hours stay.
 */
export function moveSaleDaysToStart(days: SaleDayWindow[], start: Date, timeZone: string, onlyADay = false): SaleDayWindow[] {
  if (days.length === 0) return [];
  /** What the clock and calendar at the sale say, as a number to count with. */
  const wall = (d: Date) => {
    const p = localParts(d, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
  const first = wall(days[0].startsAt);
  const shift = onlyADay ? start.getTime() - (first - (first % 86400000)) : wall(start) - first;
  const move = (d: Date) => {
    const to = new Date(wall(d) + shift);
    return zonedWallTimeToUtc(to.getUTCFullYear(), to.getUTCMonth() + 1, to.getUTCDate(), to.getUTCHours(), to.getUTCMinutes(), timeZone);
  };
  return days.map((w, i) => ({ startsAt: i === 0 && !onlyADay ? start : move(w.startsAt), endsAt: move(w.endsAt) }));
}

export interface SaleForDays {
  id: string;
  startDate: Date | string;
  endDate: Date | string;
  state?: string | null;
  isOngoing?: boolean | null;
  /** Set on an imported listing. Required, so a query that forgets it doesn't compile. */
  sourceName: string | null;
}

/** The windows to show and to put in the calendar file, with where they came from. */
export async function resolveSaleDays(
  sale: SaleForDays,
  organizerTimeZone?: string | null,
  preloadedExplicit?: SaleDayWindow[]
): Promise<ResolvedSaleDays> {
  const timeZone = saleTimeZone(sale.state, organizerTimeZone);
  const start = new Date(sale.startDate);
  const end = new Date(sale.endDate);

  const explicit = preloadedExplicit ?? (await loadSaleDays(sale.id));
  if (explicit.length > 0) return { days: explicit, source: 'explicit', timeZone };

  if (!sale.isOngoing && !sale.sourceName) {
    const derived = deriveDailyWindows(start, end, timeZone);
    if (derived) return { days: derived, source: 'derived', timeZone };
  }
  return { days: [{ startsAt: start, endsAt: end }], source: 'single', timeZone };
}

/** JSON-safe shape for API responses. */
export function serializeSaleDays(days: SaleDayWindow[]): { startsAt: string; endsAt: string }[] {
  return days.map((d) => ({ startsAt: d.startsAt.toISOString(), endsAt: d.endsAt.toISOString() }));
}
