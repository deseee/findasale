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

/** The sale's local time zone: organizer setting, else the sale's state, else the platform default. */
export function saleTimeZone(state: string | null | undefined, organizerTimeZone?: string | null): string {
  if (isValidTimeZone(organizerTimeZone)) return organizerTimeZone;
  const fromState = state ? STATE_TIME_ZONES[state.trim().toUpperCase()] : undefined;
  return fromState || DEFAULT_SALE_DAYS_TIMEZONE;
}

const secondsOfUtcDay = (d: Date): number => d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
const LAST_SECOND_OF_DAY = 86399;

/**
 * The zone to read each end of a sale in. Imported listings store days with no time: 00:00:00 UTC, with 00:00:00 or
 * 23:59:59 UTC for the last one. Those stay in UTC. One midnight on its own proves nothing, since 8 PM in Detroit in
 * summer is midnight UTC too, so both ends have to look like that. No form can produce 23:59:59, so that is always a day.
 * Same rule as packages/frontend/lib/saleDates.ts.
 */
export function saleDateZones(start: Date, end: Date, timeZone: string): { start: string; end: string } {
  const endSecond = secondsOfUtcDay(end);
  const daysOnly = secondsOfUtcDay(start) === 0 && (endSecond === 0 || endSecond === LAST_SECOND_OF_DAY);
  return {
    start: daysOnly ? 'UTC' : timeZone,
    end: daysOnly || endSecond === LAST_SECOND_OF_DAY ? 'UTC' : timeZone,
  };
}
