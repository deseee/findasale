/**
 * Booth rent for part of a month, in whole UTC days. The first day counts; periodEnd is the day AFTER the last one.
 * Pure: no database, no clock.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

export function utcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Whole days from `from` (counted) up to `to` (not counted). */
export function daysBetween(from: Date, to: Date): number {
  return Math.round((utcDay(to).getTime() - utcDay(from).getTime()) / DAY_MS);
}

/** The first day to charge: the latest of the given dates. */
export function latestUtcDay(...dates: Date[]): Date {
  return utcDay(new Date(Math.max(...dates.map((d) => d.getTime()))));
}

/** The day after `d`, at midnight UTC. */
export function nextUtcDay(d: Date): Date {
  return new Date(utcDay(d).getTime() + DAY_MS);
}

/** The calendar month `d` is in, or one some months before or after it. */
export function utcMonth(d: Date, offset = 0): { start: Date; end: Date } {
  const at = (n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
  return { start: at(offset), end: at(offset + 1) };
}

export interface RentChange {
  changedAt: Date;
  oldFeeCents: number;
  newFeeCents: number;
}

/** The monthly rent that applied on one day. On the day of a change the lower rent counts. */
function rentOnDay(day: Date, rentNowCents: number, changes: RentChange[]): number {
  const start = day.getTime();
  const later = changes.filter((c) => c.changedAt.getTime() >= start).sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime());
  const sameDay = later.filter((c) => c.changedAt.getTime() < start + DAY_MS);
  return Math.min(later[0]?.oldFeeCents ?? rentNowCents, ...sameDay.map((c) => c.newFeeCents));
}

/**
 * The share of a period's rent that falls on coversFrom and the days after it, up to coversTo (not counted).
 * `changes` holds every rent change since coversFrom; each day counts at the rent of that day. Rounded once, at the end.
 */
export function prorateRentCents(
  rentCents: number,
  coversFrom: Date,
  periodStart: Date,
  periodEnd: Date,
  changes: RentChange[] = [],
  coversTo: Date = periodEnd
): number {
  const total = daysBetween(periodStart, periodEnd);
  const end = Math.min(utcDay(coversTo).getTime(), utcDay(periodEnd).getTime());
  let sum = 0;
  for (let day = latestUtcDay(coversFrom, periodStart); day.getTime() < end; day = nextUtcDay(day)) {
    sum += rentOnDay(day, rentCents, changes);
  }
  return Math.round(sum / total);
}

const month = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });

/** "December 20" */
export function formatRentDay(d: Date): string {
  return `${month(d)} ${d.getUTCDate()}`;
}

/** "January 27, 2027" */
export function formatRentDate(d: Date): string {
  return `${formatRentDay(d)}, ${d.getUTCFullYear()}`;
}

/** The covered days in plain words, last day included: "December 2026", "December 20 to 31, 2026", "December 31, 2026". */
export function formatRentPeriod(from: Date, periodEnd: Date): string {
  const last = new Date(utcDay(periodEnd).getTime() - DAY_MS);
  const year = last.getUTCFullYear();
  if (from.getUTCFullYear() !== year) return `${formatRentDay(from)}, ${from.getUTCFullYear()} to ${formatRentDay(last)}, ${year}`;
  if (from.getUTCMonth() !== last.getUTCMonth()) return `${formatRentDay(from)} to ${formatRentDay(last)}, ${year}`;
  if (from.getUTCDate() === last.getUTCDate()) return `${formatRentDay(last)}, ${year}`;
  if (from.getUTCDate() === 1 && utcDay(periodEnd).getUTCDate() === 1) return `${month(last)} ${year}`;
  return `${formatRentDay(from)} to ${last.getUTCDate()}, ${year}`;
}

/**
 * Why a charge covers only part of its period: the booth started that day, or it had started earlier and automatic payment
 * began that day. Null for a full period, or when the booth's dates no longer explain it.
 */
export function partPeriodReason(coversFrom: Date | null | undefined, boothStart: Date | null | undefined): 'BOOTH' | 'AUTO_PAY' | null {
  if (!coversFrom || !boothStart) return null;
  const days = daysBetween(boothStart, coversFrom);
  return days === 0 ? 'BOOTH' : days > 0 ? 'AUTO_PAY' : null;
}
