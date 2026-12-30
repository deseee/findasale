/**
 * The dates and hours an organizer types for a sale: one rule for create-sale and edit-sale, and the way back and forth
 * between the form fields and what is stored: two instants, and one window per day when the hours differ. The server keeps
 * its own copy of the checks (packages/backend/src/utils/saleDateOrder.ts and saleDays.ts).
 *
 * The fields are days and clock times where the organizer is, so everything here uses LOCAL calendar parts.
 * `new Date("2027-02-20")` is midnight UTC, which is the evening before in every US zone.
 *
 * Pure: no React. Tested in lib/__tests__/saleDateForm.test.ts.
 */
import { isDayOnly, saleDayKey, type SaleDateField, type SaleDates } from './saleDates';

/** Values of <input type="date"> ("2027-02-20") and <input type="time"> ("09:00"). '' when not filled in. */
export interface SaleDateFields {
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
}

/**
 * The hours of one day of the sale. A closing time that isn't after the opening time is on the next day (closesNextDay).
 * A closed day keeps its times, so opening it again brings them back.
 */
export interface SaleDayHours {
  date: string;
  startTime: string;
  endTime: string;
  closed?: boolean;
}

/**
 * With sameHoursEachDay off, every day has its own hours. dayHours is what was typed so far, by date; the days themselves
 * always follow the start and end date (saleDayRows), so changing a date and back again loses nothing.
 */
export interface SaleHoursFields extends SaleDateFields {
  sameHoursEachDay: boolean;
  dayHours: SaleDayHours[];
}
/** The four fields alone mean the same hours each day. */
type FormFields = SaleDateFields & Partial<SaleHoursFields>;

/** The most days that can have their own hours. KEEP IN SYNC with MAX_EXPLICIT_DAYS in packages/backend/src/utils/saleDays.ts. */
export const MAX_SALE_DAYS = 31;

/** A stored sale, as GET /sales/:id sends it. */
export interface StoredSale extends SaleDates {
  saleDays?: { startsAt: string; endsAt: string }[];
  /** 'explicit' when the organizer (or the import) gave the days their own hours. */
  saleDaysSource?: string;
  saleType?: string | null;
  isOngoing?: boolean | null;
  sourceName?: string | null;
  status?: string | null;
}

/** What is wrong, by the field it is shown under. Empty when the dates are fine. */
export interface SaleDateProblems {
  startDate?: string;
  endDate?: string;
  hours?: string;
}

const DEFAULT_START_TIME = '09:00';
const DEFAULT_END_TIME = '15:00';

const two = (n: number) => String(n).padStart(2, '0');

/** "2027-02-20" for the day `d` falls on where the organizer is. */
export function localDateString(d: Date = new Date()): string {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Local midnight of "2027-02-20". */
export function parseLocalDate(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y, m - 1, d);
}

const localInstant = (day: string, time: string) => new Date(`${day}T${time}`);

/** Days since 1970, to count with: two days can be 47 or 49 hours apart when the clocks change. */
function dayNumber(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

function addDays(day: string, count: number): string {
  const d = parseLocalDate(day);
  d.setDate(d.getDate() + count);
  return localDateString(d);
}

type Hours = Pick<SaleDayHours, 'startTime' | 'endTime'>;

/** Open past midnight: 6 PM to 1 AM ends the day after. The same time twice is 24 hours. */
export const closesNextDay = ({ startTime, endTime }: Hours): boolean => !!startTime && !!endTime && endTime <= startTime;

const opensAt = (h: SaleDayHours) => localInstant(h.date, h.startTime);
const closingDay = (h: SaleDayHours) => (closesNextDay(h) ? addDays(h.date, 1) : h.date);
const closesAt = (h: SaleDayHours) => localInstant(closingDay(h), h.endTime);

/** Every day from the first to the last. Stops one past the most the server takes: a half-typed year is centuries away. */
function daysBetween(first: string, last: string): string[] {
  const days: string[] = [];
  if (!first || !last) return days;
  const day = parseLocalDate(first);
  while (localDateString(day) <= last && days.length <= MAX_SALE_DAYS) {
    days.push(localDateString(day));
    day.setDate(day.getDate() + 1);
  }
  return days;
}

/**
 * One row per day of the sale: the hours typed for it, or the usual ones. A sale that moves to other dates takes its hours
 * along: the first day's stay on the first day. When it gets longer or shorter instead, every date keeps its own. The first
 * and last day can't be closed, or the sale would start or end on another day. Empty without both dates, and when there are
 * more days than the server takes.
 */
export function saleDayRows(fields: FormFields): SaleDayHours[] {
  const days = daysBetween(fields.startDate, fields.endDate);
  if (days.length === 0 || days.length > MAX_SALE_DAYS) return [];
  const typed = fields.dayHours ?? [];
  const dates = typed.map((h) => h.date).sort();
  const sameLength = typed.length > 0 && dayNumber(dates[dates.length - 1]) - dayNumber(dates[0]) + 1 === days.length;
  const moved = typed.length > 0 && (sameLength || !typed.some((h) => days.includes(h.date))) ? dayNumber(days[0]) - dayNumber(dates[0]) : 0;
  return days.flatMap((date, i) => {
    const own = typed.filter((h) => dayNumber(h.date) + moved === dayNumber(date));
    const rows = own.length > 0 ? own : [{ startTime: fields.startTime, endTime: fields.endTime, closed: false }];
    const canClose = i > 0 && i < days.length - 1;
    return rows.map(({ startTime, endTime, closed }) => ({ date, startTime, endTime, ...(closed && canClose ? { closed } : {}) }));
  });
}

/**
 * Switches "Same hours each day" on or off without moving the end of the sale. With the same hours each day the end date is
 * the day the sale closes for the last time; with hours per day it is the last day it opens. Those differ when the last day
 * runs past midnight.
 */
export function withSameHoursEachDay<T extends SaleHoursFields>(fields: T, same: boolean): T {
  if (same === fields.sameHoursEachDay) return fields;
  if (same) {
    const rows = saleDayRows(fields);
    if (rows.length === 0) return { ...fields, sameHoursEachDay: true };
    const last = rows[rows.length - 1];
    return { ...fields, sameHoursEachDay: true, dayHours: rows, endDate: closingDay(last), startTime: rows[0].startTime, endTime: last.endTime };
  }
  // The days typed before are still there unless a time was changed since, which clears them.
  const lastDay = fields.dayHours[fields.dayHours.length - 1] ?? fields;
  const lastNightEnds = !!fields.startDate && fields.endDate > fields.startDate && closesNextDay(lastDay);
  return { ...fields, sameHoursEachDay: false, endDate: lastNightEnds ? addDays(fields.endDate, -1) : fields.endDate };
}

const LONGEST_DAY = 24 * 60 * 60 * 1000;

/** What is wrong with one of those rows. */
export function saleDayProblem(rows: SaleDayHours[], i: number): string | undefined {
  const row = rows[i];
  if (row.closed) return undefined;
  if (!row.startTime || !row.endTime) return 'Set an opening and a closing time';
  // Only when the clocks go back that night: 24 hours on the clock are 25 then.
  if (closesAt(row).getTime() - opensAt(row).getTime() > LONGEST_DAY) return 'A day can be open for up to 24 hours. The clocks go back this night, so close an hour earlier.';
  const before = rows.slice(0, i).reverse().find((h) => !h.closed && h.startTime && h.endTime);
  if (!before || opensAt(row) >= closesAt(before)) return undefined;
  if (before.date === row.date) return 'These hours overlap the ones before';
  return `${dayName(before.date)} closes at ${clockTime(before.endTime)} on this day. Open after that, or close earlier the day before.`;
}

/** "Closes the next day (Sat, Feb 20) at 1:00 AM", for a day that runs past midnight. */
export function closesNextDayText(row: SaleDayHours): string | undefined {
  if (row.closed || !closesNextDay(row)) return undefined;
  return `${row.startTime === row.endTime ? 'Open 24 hours. ' : ''}Closes the next day (${dayName(closingDay(row))}) at ${clockTime(row.endTime)}`;
}

const HOURS_ARE_OVER = 'These hours are already over. Pick a later date or closing time.';

function perDayProblems(fields: FormFields, allowPast: boolean, now: Date): SaleDateProblems {
  const rows = saleDayRows(fields);
  if (rows.length === 0) {
    return { endDate: `Hours per day work for up to ${MAX_SALE_DAYS} days. Pick an earlier end date, or use the same hours each day.` };
  }
  const wrong = rows.findIndex((_, i) => saleDayProblem(rows, i));
  if (wrong >= 0) return { hours: `${dayName(rows[wrong].date)}: ${saleDayProblem(rows, wrong)}` };
  const last = rows[rows.length - 1];
  if (!allowPast && closesAt(last) <= now) return { hours: HOURS_ARE_OVER };
  return {};
}

/**
 * A sale may start and end on the same day as long as it closes after it opens. Blank dates are not a problem here:
 * whether they are required depends on the sale. `allowPast` is for a sale that exists already, whose dates may be over.
 */
export function saleDateProblems(
  fields: FormFields,
  { allowPast = false, now = new Date() }: { allowPast?: boolean; now?: Date } = {}
): SaleDateProblems {
  const { startDate, endDate, startTime, endTime } = fields;
  const problems: SaleDateProblems = {};
  if (!allowPast && startDate && parseLocalDate(startDate) < parseLocalDate(localDateString(now))) {
    problems.startDate = 'Start date must be today or in the future';
  }
  if (startDate && endDate && parseLocalDate(endDate) < parseLocalDate(startDate)) {
    problems.endDate = "End date can't be before the start date";
  } else if (fields.sameHoursEachDay === false && startDate && endDate) {
    Object.assign(problems, perDayProblems(fields, allowPast || !!problems.startDate, now));
  } else if ((startDate && !startTime) || (endDate && !endTime)) {
    problems.hours = 'Set an opening and a closing time';
  } else if (!startDate || !endDate) {
    return problems;
  } else if (startDate === endDate && endTime <= startTime) {
    problems.hours = 'Closing time must be after opening time. If you close after midnight, set the end date to the next day.';
  } else if (!allowPast && !problems.startDate && localInstant(endDate, endTime) <= now) {
    problems.hours = HOURS_ARE_OVER;
  }
  return problems;
}

/** The message to show when only one fits, or null when the dates are fine. */
export function firstSaleDateProblem(problems: SaleDateProblems): string | null {
  return problems.startDate ?? problems.endDate ?? problems.hours ?? null;
}

/**
 * The messages to show while the organizer is still typing. `marked` are the problems found when a field was last left (or
 * Continue was pressed). A half-typed date gets no new message, and a marked one goes away as soon as its problem is gone.
 */
export function shownSaleDateProblems(marked: SaleDateProblems, now: SaleDateProblems): SaleDateProblems {
  return {
    startDate: marked.startDate && now.startDate,
    endDate: marked.endDate && now.endDate,
    hours: marked.hours && now.hours,
  };
}

const localTimeString = (d: Date) => `${two(d.getHours())}:${two(d.getMinutes())}`;

/** The form fields for a stored sale. A listing that has only days gets the form's usual hours. */
export function saleDateFieldsOf(sale: SaleDates): SaleDateFields {
  const day = (field: SaleDateField) => {
    if (!sale[field]) return '';
    return isDayOnly(sale, field) ? saleDayKey(sale, field) : localDateString(new Date(sale[field]!));
  };
  const time = (field: SaleDateField, fallback: string) =>
    !sale[field] || isDayOnly(sale, field) ? fallback : localTimeString(new Date(sale[field]!));
  return {
    startDate: day('startDate'),
    endDate: day('endDate'),
    startTime: time('startDate', DEFAULT_START_TIME),
    endTime: time('endDate', DEFAULT_END_TIME),
  };
}

/** True when the stored dates are only placeholders: a storefront, or a sale that was one and was left always open. */
export function hasNoRealDates(sale: StoredSale): boolean {
  return sale.saleType === 'RETAIL' || (!!sale.isOngoing && !sale.sourceName);
}

/** The same with the hours of each day, for a sale whose days have their own. Days without hours in between are closed. */
export function saleHoursFieldsOf(sale: StoredSale): SaleHoursFields {
  const stored = (sale.saleDaysSource === 'explicit' && sale.saleDays) || [];
  if (hasNoRealDates(sale)) return { ...saleDateFieldsOf({}), sameHoursEachDay: true, dayHours: [] };
  if (stored.length === 0) return { ...saleDateFieldsOf(sale), sameHoursEachDay: true, dayHours: [] };
  const open: SaleDayHours[] = stored.map((w) => {
    const [from, to] = [new Date(w.startsAt), new Date(w.endsAt)];
    const [date, startTime, endTime] = [localDateString(from), localTimeString(from), localTimeString(to)];
    // 24 hours in the night the clocks go forward are 25 on the clock, which would read as one hour.
    return { date, startTime, endTime: localDateString(to) > date && endTime > startTime ? startTime : endTime };
  });
  const [first, last] = [open[0], open[open.length - 1]];
  const usual = { startTime: first.startTime, endTime: first.endTime };
  const closed = daysBetween(first.date, last.date)
    .filter((date) => !open.some((h) => h.date === date))
    .map((date) => ({ date, ...usual, closed: true }));
  return {
    startDate: first.date,
    endDate: last.date,
    ...usual,
    sameHoursEachDay: false,
    dayHours: [...open, ...closed].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

/** False while the fields still say what is stored. */
export function saleDatesTouched(fields: FormFields, stored: StoredSale): boolean {
  const said = (f: FormFields) =>
    JSON.stringify(
      f.sameHoursEachDay === false
        ? [f.startDate, f.endDate, saleDayRows(f).map((h) => (h.closed ? h.date : [h.date, h.startTime, h.endTime]))]
        : [f.startDate, f.endDate, f.startTime, f.endTime]
    );
  return said(fields) !== said(saleHoursFieldsOf(stored));
}

/**
 * Why a stored sale can't be saved with these dates, or null. `fields` are those of a sale that has dates now (not a
 * storefront). Dates nobody touched never stand in the way of a new title, however odd they are. A storefront has none yet,
 * so it needs them to become another kind of sale. Dates that are over are fine for a sale that had dates or has ended.
 */
export function storedSaleDateProblem(fields: FormFields, stored: StoredSale, now: Date = new Date()): string | null {
  if (stored.saleType !== 'RETAIL' && !saleDatesTouched(fields, stored)) return null;
  if (!fields.startDate || !fields.endDate) return 'Set a start date and an end date';
  return firstSaleDateProblem(saleDateProblems(fields, { allowPast: !hasNoRealDates(stored) || stored.status === 'ENDED', now }));
}

/** What to send to the server. saleDays: null means the same hours each day. */
export interface SaleDatesToSave {
  startDate?: string;
  endDate?: string;
  saleDays?: { startsAt: string; endsAt: string }[] | null;
}

/**
 * Fields nobody touched keep exactly what is stored, so saving a new title can't give an imported listing hours it never
 * had, move it by a day, or drop the hours of its days. A sale without real dates stays that way.
 */
export function saleDatesToSave(fields: FormFields, stored: StoredSale): SaleDatesToSave {
  const touched = saleDatesTouched(fields, stored);
  if (hasNoRealDates(stored) && !touched) return {}; // the form shows none, and the server keeps what it has
  if (stored.startDate && stored.endDate && !touched) {
    return { startDate: new Date(stored.startDate).toISOString(), endDate: new Date(stored.endDate).toISOString() };
  }
  const saleDays = (fields.sameHoursEachDay === false ? saleDayRows(fields) : [])
    .filter((h) => !h.closed)
    .map((h) => ({ startsAt: opensAt(h).toISOString(), endsAt: closesAt(h).toISOString() }));
  if (saleDays.length > 0) return { startDate: saleDays[0].startsAt, endDate: saleDays[saleDays.length - 1].endsAt, saleDays };
  return {
    startDate: fields.startDate ? localInstant(fields.startDate, fields.startTime).toISOString() : undefined,
    endDate: fields.endDate ? localInstant(fields.endDate, fields.endTime).toISOString() : undefined,
    ...(fields.sameHoursEachDay === undefined ? {} : { saleDays: null }),
  };
}

/**
 * The move-out date of a dorm sale is a day without a time, stored as the last second of that day where it was typed. In UTC
 * that is the next day in every US zone, so it is read with the local calendar like the dates of the sale.
 */
export const moveOutDateOf = (stored: { moveOutDate?: string | null }): string =>
  stored.moveOutDate ? localDateString(new Date(stored.moveOutDate)) : '';

/** The instant to store for a typed move-out date. null clears it. */
export const moveOutInstant = (typed: string): string | null => (typed ? localInstant(typed, '23:59:59').toISOString() : null);

/** What edit-sale sends: nothing while the box still says what is stored. */
export const moveOutDateToSave = (typed: string, stored: { moveOutDate?: string | null }): { moveOutDate?: string | null } =>
  typed === moveOutDateOf(stored) ? {} : { moveOutDate: moveOutInstant(typed) };

function clockTime(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${two(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "Sat, Feb 20" */
export function dayName(value: string, options: Intl.DateTimeFormatOptions = {}): string {
  return parseLocalDate(value).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...options });
}

/** "9:00 AM to 3:00 PM" */
const hoursText = ({ startTime, endTime }: Hours) => `${clockTime(startTime)} to ${clockTime(endTime)}`;
/** "6:00 PM to 1:00 AM (next day)", for the hours of one day. */
const dayHoursText = (h: Hours) => `${hoursText(h)}${closesNextDay(h) ? ' (next day)' : ''}`;

/**
 * "Sat, Feb 20, 2027 · 9:00 AM to 3:00 PM", or "Fri, Feb 19, 2027 to Sun, Feb 21, 2027 · ..." for more days. Without hours
 * when they differ by day: describeSaleDays has those.
 */
export function describeSaleDates(fields: FormFields): string {
  const { startDate, endDate } = fields;
  const day = (value: string) => dayName(value, { year: 'numeric' });
  const days = startDate === endDate ? day(startDate) : `${day(startDate)} to ${day(endDate)}`;
  const rows = fields.sameHoursEachDay === false ? saleDayRows(fields) : [];
  if (rows.length > 1) return days;
  const one: Hours = rows[0] ?? fields;
  if (!one.startTime || !one.endTime) return days;
  return `${days} · ${rows[0] ? dayHoursText(one) : hoursText(one)}`;
}

/** "Fri, Feb 19: 9:00 AM to 1:00 PM" for each day, when the hours differ by day. */
export function describeSaleDays(fields: FormFields): string[] {
  const rows = fields.sameHoursEachDay === false ? saleDayRows(fields) : [];
  if (rows.length < 2) return [];
  return rows.map((h) => `${dayName(h.date)}: ${h.closed ? 'Closed' : dayHoursText(h)}`);
}
