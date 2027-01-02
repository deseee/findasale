/**
 * The calendar day (and time) a sale starts and ends, as people at the sale see it.
 *
 * Sales are stored in UTC, where a Friday 7 PM start in Detroit is already Saturday. Imported listings are the
 * opposite case: only days, stored as 00:00:00 UTC (the last one sometimes as 23:59:59 UTC), which read as the day
 * before in any US zone. Every page that shows a sale's dates goes through here, so both come out right, and the server
 * and the browser print the same text wherever the visitor is.
 *
 * Pure: no React and no browser globals. Tested in lib/__tests__/saleDates.test.ts.
 */

type DateInput = string | Date | null | undefined;

export interface SaleDates {
  /** A storefront that is always open. Its stored start and end are placeholders and are never shown. */
  isOngoing?: boolean | null;
  startDate?: DateInput;
  endDate?: DateInput;
  /** IANA zone from the API: the organizer's setting, else the one for the sale's state. */
  saleTimeZone?: string | null;
  /**
   * From the API, which knows where the sale came from: true when its dates are days with no time. Missing only in an
   * answer cached before the API sent it.
   */
  datesAreDayOnly?: boolean | null;
  /** Used when an answer has no saleTimeZone. */
  state?: string | null;
}

export type SaleDateField = 'startDate' | 'endDate';

export const DEFAULT_SALE_TIME_ZONE = 'America/Detroit';

/** KEEP IN SYNC with STATE_TIME_ZONES in packages/backend/src/utils/saleTimeZone.ts (the test compares them). */
export const STATE_TIME_ZONES: Record<string, string> = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago',
  CA: 'America/Los_Angeles', CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York',
  DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York', HI: 'Pacific/Honolulu',
  ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis', IA: 'America/Chicago',
  KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago',
  MS: 'America/Chicago', MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago',
  NV: 'America/Los_Angeles', NH: 'America/New_York', NJ: 'America/New_York', NM: 'America/Denver',
  NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago', OH: 'America/New_York',
  OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago',
  UT: 'America/Denver', VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles',
  WV: 'America/New_York', WI: 'America/Chicago', WY: 'America/Denver', PR: 'America/Puerto_Rico',
  GU: 'Pacific/Guam', VI: 'America/St_Thomas', AS: 'Pacific/Pago_Pago', MP: 'Pacific/Guam',
  AB: 'America/Edmonton', BC: 'America/Vancouver', MB: 'America/Winnipeg', NB: 'America/Moncton',
  NL: 'America/St_Johns', NS: 'America/Halifax', NT: 'America/Edmonton', NU: 'America/Iqaluit',
  ON: 'America/Toronto', PE: 'America/Halifax', QC: 'America/Toronto', SK: 'America/Regina',
  YT: 'America/Whitehorse',
};

function toDate(value: DateInput): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isTimeZone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The sale's own time zone. */
export function saleTimeZoneOf(sale: SaleDates): string {
  if (isTimeZone(sale.saleTimeZone)) return sale.saleTimeZone;
  return STATE_TIME_ZONES[(sale.state ?? '').trim().toUpperCase()] ?? DEFAULT_SALE_TIME_ZONE;
}

const LAST_SECOND_OF_DAY = 86399;
const secondsOfUtcDay = (d: Date): number => d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();

/**
 * True when this end of the sale is a day with no time. The API decides that (datesAreDayOnly in
 * packages/backend/src/utils/saleTimeZone.ts). Without its answer the clock has to do, and one midnight on its own proves
 * nothing: 8 PM in Detroit in summer, 7 PM in winter and 5 PM in Los Angeles are all midnight UTC. So a midnight counts
 * only when both ends of the sale look like days. 23:59:59 always counts, since the sale form has no seconds.
 */
export function isDayOnly(sale: SaleDates, field: SaleDateField): boolean {
  if (typeof sale.datesAreDayOnly === 'boolean') return sale.datesAreDayOnly;
  const start = toDate(sale.startDate);
  const end = toDate(sale.endDate);
  if (field === 'endDate' && end && secondsOfUtcDay(end) === LAST_SECOND_OF_DAY) return true;
  if (!start && !end) return false;
  if (start && secondsOfUtcDay(start) !== 0) return false;
  return !end || secondsOfUtcDay(end) === 0 || secondsOfUtcDay(end) === LAST_SECOND_OF_DAY;
}

const zoneFor = (sale: SaleDates, field: SaleDateField): string => (isDayOnly(sale, field) ? 'UTC' : saleTimeZoneOf(sale));

const SHORT_DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
/** "Dec 18, 2026" */
export const SHORT_DAY_AND_YEAR: Intl.DateTimeFormatOptions = { ...SHORT_DAY, year: 'numeric' };
/** "12/18/2026" */
export const NUMERIC_DATE: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' };

const ALWAYS_OPEN = 'Always open';

/** "Dec 18", or whatever `options` asks for. '' when there is no usable date. "Always open" for a storefront. */
export function formatSaleDate(sale: SaleDates, field: SaleDateField, options: Intl.DateTimeFormatOptions = SHORT_DAY): string {
  if (sale.isOngoing) return ALWAYS_OPEN;
  const d = toDate(sale[field]);
  return d ? d.toLocaleDateString('en-US', { ...options, timeZone: zoneFor(sale, field) }) : '';
}

/** True when the sale starts and ends on the same calendar day. */
export function isOneDaySale(sale: SaleDates): boolean {
  const start = saleDayKey(sale, 'startDate');
  return start !== '' && start === saleDayKey(sale, 'endDate');
}

/** A sale as GET /sales/:id sends it. */
export interface SaleWithDays extends SaleDates {
  saleDays?: { startsAt: string; endsAt: string }[] | null;
  /** 'explicit': the days have hours of their own. 'derived': the server read the start and end as the same hours each day. */
  saleDaysSource?: string | null;
  /** Set on an imported listing. */
  sourceName?: string | null;
}

/**
 * The opening and closing time of every day, or null when only the start and end of the sale are known. An organizer who picks
 * "Same hours each day" stores exactly those two, so there every day has these hours ('derived'; the server leaves out nights,
 * days without a time, imports and anything over two weeks: resolveSaleDays in packages/backend/src/utils/saleDays.ts). The end
 * of an import is only its last closing, so nothing is known of the days between. An answer cached before the server left
 * imports out still calls them 'derived', so they are looked at here too.
 */
export function saleDayWindows(sale: SaleWithDays): { startsAt: string; endsAt: string }[] | null {
  const days = sale.saleDays ?? [];
  if (sale.saleDaysSource === 'explicit') return days.length > 1 || (days.length === 1 && !isOneDaySale(sale)) ? days : null;
  return sale.saleDaysSource === 'derived' && !sale.sourceName && days.length > 1 ? days : null;
}

/**
 * Every calendar day the sale is open, first to last: ["2026-12-18", "2026-12-19"]. A one-day sale has one. When the days
 * have their own hours, a day between them can be closed.
 */
export function saleDayKeys(sale: SaleDates & { saleDays?: { startsAt: string }[] | null; saleDaysSource?: string | null }): string[] {
  if (sale.saleDaysSource === 'explicit' && sale.saleDays?.length) {
    const zone = saleTimeZoneOf(sale);
    return sale.saleDays.map((d) => dayKeyIn(new Date(d.startsAt), zone)).filter((day, i, all) => all.indexOf(day) === i);
  }
  const last = saleDayKey(sale, 'endDate');
  const days: string[] = [];
  for (let day = saleDayKey(sale, 'startDate'); day && day <= last; ) {
    days.push(day);
    day = new Date(Date.parse(day) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  return days;
}

/**
 * "Dec 18 – Dec 20, 2026", or just "Dec 18, 2026" when the sale is one day. `end` is how the last day is written, and the
 * only day of a one-day sale. `missing` stands in for a date that isn't there.
 */
export function formatSaleDateRange(
  sale: SaleDates,
  {
    start = SHORT_DAY,
    end = start,
    separator = ' – ',
    missing = '',
  }: { start?: Intl.DateTimeFormatOptions; end?: Intl.DateTimeFormatOptions; separator?: string; missing?: string } = {}
): string {
  if (sale.isOngoing) return ALWAYS_OPEN;
  const last = formatSaleDate(sale, 'endDate', end) || missing;
  return isOneDaySale(sale) ? last : `${formatSaleDate(sale, 'startDate', start) || missing}${separator}${last}`;
}

/** "7:00 PM" in the sale's time zone, or '' when the listing gives only a day. */
export function formatSaleTime(sale: SaleDates, field: SaleDateField): string {
  const d = toDate(sale[field]);
  if (!d || isDayOnly(sale, field)) return '';
  // Some browsers put a narrow no-break space before PM and others a plain one.
  return d
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: saleTimeZoneOf(sale) })
    .replace(/\u202f/g, ' ');
}

function localParts(d: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(d);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** "2026-12-18": the calendar day of `at` in a time zone. */
export function dayKeyIn(at: Date, timeZone: string): string {
  const p = localParts(at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** "2026-12-18": the day this end of the sale falls on. Comparable as text. '' when there is no usable date. */
export function saleDayKey(sale: SaleDates, field: SaleDateField): string {
  const d = toDate(sale[field]);
  return d ? dayKeyIn(d, zoneFor(sale, field)) : '';
}

/**
 * For structured data: "2026-12-18" for a day, else local time with its offset ("2026-12-18T19:00:00-05:00"). The same
 * instant written in UTC says the 19th, which is what search results would print. '' when there is no usable date.
 */
export function saleIsoDate(sale: SaleDates, field: SaleDateField): string {
  const d = toDate(sale[field]);
  if (!d) return '';
  if (isDayOnly(sale, field)) return saleDayKey(sale, field);
  const p = localParts(d, saleTimeZoneOf(sale));
  const local = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  const offset = Math.round((Date.parse(`${local}Z`) - d.getTime()) / 60000);
  const abs = Math.abs(offset);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

/** What says nobody could confirm a sale's dates: a flat flag from list APIs, or the imported listing's metadata. */
export interface DateConfirmation {
  dateUnconfirmed?: boolean | null;
  scrapedMetadata?: unknown;
}

export function isDateUnconfirmed(sale: DateConfirmation | null | undefined): boolean {
  if (!sale) return false;
  return sale.dateUnconfirmed === true || (sale.scrapedMetadata as { dateUnconfirmed?: unknown } | null | undefined)?.dateUnconfirmed === true;
}
