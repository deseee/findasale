/**
 * Which time zone a sale is in. Kept apart from saleDays.ts so the public gates can use it without the database client.
 */
export const DEFAULT_SALE_DAYS_TIMEZONE = 'America/Detroit';

/**
 * Most-populated IANA zone per US state / territory and Canadian province. Used only when the organizer has no timezone set.
 * KEEP IN SYNC with packages/frontend/lib/saleDates.ts (checked by its test).
 */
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

function isValidTimeZone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The zone the organizer's setting or the sale's state gives, or null when neither does. */
export function knownSaleTimeZone(state: string | null | undefined, organizerTimeZone?: string | null): string | null {
  if (isValidTimeZone(organizerTimeZone)) return organizerTimeZone;
  return (state ? STATE_TIME_ZONES[state.trim().toUpperCase()] : undefined) ?? null;
}

/** The sale's local time zone: organizer setting, else the sale's state, else the platform default. */
export function saleTimeZone(state: string | null | undefined, organizerTimeZone?: string | null): string {
  return knownSaleTimeZone(state, organizerTimeZone) ?? DEFAULT_SALE_DAYS_TIMEZONE;
}

export type SaleDateField = 'startDate' | 'endDate';

/** What the functions below need from a sale. Required, so a query that forgets one doesn't compile. */
export interface DatedSale {
  /** A storefront that is always open. Its stored start and end are placeholders and are never shown. */
  isOngoing?: boolean | null;
  startDate: Date | string;
  endDate: Date | string;
  state: string | null;
  sourceName: string | null;
  organizer?: { timezone?: string | null } | null;
}

const secondsOfUtcDay = (value: Date | string): number => {
  const d = new Date(value);
  return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
};
const LAST_SECOND_OF_DAY = 86399;

/**
 * Importers that store days with no time, as 00:00:00 UTC. Add a new one here if it does the same. GarageSaleFinder
 * passes on a time if a page ever has one, so its rows are still checked for midnight. The others store real times:
 * EstateSales.NET sends UTC instants. Facebook Events has a start and an end, or start + 24 h when Facebook gives no end;
 * when it gives only a day, that is stored as 00:00:00 to 23:59:59. Facebook Marketplace, Google Places, HERE,
 * Foursquare, OSM and the flea market backfill use the time of the import.
 */
export const DAY_ONLY_SOURCES: readonly string[] = ['GarageSaleFinder'];

/**
 * Sources that have sent us listings with altered dates, in the data and in the text alike (GarageSaleFinder, Dec 2026). What the
 * real date was can't be told from such a listing, so nothing is worked out from it: a new one that ends before it starts is
 * refused (ingestScrapedListing), and a stored one stays as it is (repairedSaleEnd, saleAutoCloseCron, and its town in
 * importedPlaceRepairJob).
 */
export const ALTERED_DATE_SOURCES: readonly string[] = ['GarageSaleFinder'];

/**
 * True when the sale's dates are days with no time. The clock can't tell on its own: a 7 PM to 7 PM sale in Detroit in
 * winter is midnight UTC at both ends too, so midnight counts only for the importers above. 00:00:00 to 23:59:59 is a
 * day whatever the source: it is what a date sent without a time is stored as, and nothing with a real time has seconds.
 * The same answer goes to the website as `datesAreDayOnly` (packages/frontend/lib/saleDates.ts).
 */
export function datesAreDayOnly(sale: Pick<DatedSale, 'startDate' | 'endDate' | 'sourceName'>): boolean {
  if (secondsOfUtcDay(sale.startDate) !== 0) return false;
  const end = secondsOfUtcDay(sale.endDate);
  return end === LAST_SECOND_OF_DAY || (end === 0 && DAY_ONLY_SOURCES.includes(sale.sourceName ?? ''));
}

/** The two fields sent beside startDate and endDate. Without a selected sourceName the page falls back to its own rule. */
export function saleDateFields(sale: Omit<DatedSale, 'sourceName'> & { sourceName?: string | null }): {
  saleTimeZone: string;
  datesAreDayOnly?: boolean;
} {
  return {
    saleTimeZone: saleTimeZone(sale.state, sale.organizer?.timezone),
    ...(sale.sourceName === undefined ? {} : { datesAreDayOnly: datesAreDayOnly({ ...sale, sourceName: sale.sourceName }) }),
  };
}

/** Takes out the column a list selects only for saleDateFields. */
export function hideSourceName<T extends { sourceName?: unknown }>(sale: T) {
  const { sourceName: _sourceName, ...rest } = sale;
  return rest;
}

/** A sale for an answer: adds saleDateFields, and takes out sourceName and the organizer's zone, which are never sent. */
export function withSaleDateFields<T extends DatedSale>(sale: T) {
  const { organizer, ...rest } = hideSourceName(sale);
  const { timezone: _timezone, ...publicOrganizer } = organizer ?? {};
  return {
    ...rest,
    ...(Object.keys(publicOrganizer).length > 0 ? { organizer: publicOrganizer as Omit<NonNullable<T['organizer']>, 'timezone'> } : {}),
    ...saleDateFields(sale),
  };
}

/** The zone to read both dates in. Days with no time are stored in UTC and read a day early in any US zone. */
const zoneOfDates = (sale: DatedSale): string =>
  datesAreDayOnly(sale) ? 'UTC' : saleTimeZone(sale.state, sale.organizer?.timezone);

const WEEKDAY_AND_DATE: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' };

/** "Fri, Dec 18", or whatever `options` asks for, on the calendar at the sale. For emails, posts and printed sheets. */
export function formatSaleDate(sale: DatedSale, field: SaleDateField, options: Intl.DateTimeFormatOptions = WEEKDAY_AND_DATE): string {
  if (sale.isOngoing) return 'Always open';
  return new Date(sale[field]).toLocaleDateString('en-US', { ...options, timeZone: zoneOfDates(sale) });
}

/** True when the sale starts and ends on the same calendar day. */
export function isOneDaySale(sale: DatedSale): boolean {
  const day = (field: SaleDateField) => saleIsoDate(sale, field).slice(0, 10);
  return day('startDate') === day('endDate');
}

/**
 * "Fri, Dec 18 – Sun, Dec 20", or just "Fri, Dec 18" when the sale is one day. `end` is how the last day is written, and the
 * only day of a one-day sale. The website has the same (formatSaleDateRange in packages/frontend/lib/saleDates.ts).
 */
export function formatSaleDateRange(
  sale: DatedSale,
  { start = WEEKDAY_AND_DATE, end = start, separator = ' – ' }: { start?: Intl.DateTimeFormatOptions; end?: Intl.DateTimeFormatOptions; separator?: string } = {}
): string {
  if (sale.isOngoing) return 'Always open';
  const last = formatSaleDate(sale, 'endDate', end);
  return isOneDaySale(sale) ? last : `${formatSaleDate(sale, 'startDate', start)}${separator}${last}`;
}

/** "7:00 PM" at the sale, or '' when the listing gives only a day. */
export function formatSaleTime(sale: DatedSale, field: SaleDateField): string {
  if (datesAreDayOnly(sale)) return '';
  return new Date(sale[field])
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zoneOfDates(sale) })
    .replace(/\u202f/g, ' ');
}

/** "Fri, Dec 18, 7:00 PM", or just the date when the listing gives only a day. */
export function formatSaleDateTime(sale: DatedSale, field: SaleDateField): string {
  return [formatSaleDate(sale, field), formatSaleTime(sale, field)].filter(Boolean).join(', ');
}

/** For structured data: "2026-12-18" for a day, else local time with its offset ("2026-12-18T19:00:00-05:00"). */
export function saleIsoDate(sale: DatedSale, field: SaleDateField): string {
  const at = new Date(sale[field]);
  const timeZone = zoneOfDates(sale);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const day = `${p.year}-${p.month}-${p.day}`;
  if (datesAreDayOnly(sale)) return day;
  const local = `${day}T${p.hour}:${p.minute}:${p.second}`;
  const offset = Math.round((Date.parse(`${local}Z`) - at.getTime()) / 60000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
}
