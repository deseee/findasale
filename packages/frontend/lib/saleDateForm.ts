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

/** The hours of one day of the sale. A closed day keeps its times, so opening it again brings them back. */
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
 * One row per day of the sale: the hours typed for it, or the usual ones. A sale moved to other dates keeps its hours in the
 * same order. The first and last day can't be closed, or the sale would start or end on another day. Empty without both
 * dates, and when there are more days than the server takes.
 */
export function saleDayRows(fields: FormFields): SaleDayHours[] {
  const days = daysBetween(fields.startDate, fields.endDate);
  if (days.length > MAX_SALE_DAYS) return [];
  const typed = fields.dayHours ?? [];
  const sameDates = typed.some((h) => days.includes(h.date));
  return days.flatMap((date, i) => {
    const own = sameDates ? typed.filter((h) => h.date === date) : typed.slice(i, i + 1);
    const rows = own.length > 0 ? own : [{ date, startTime: fields.startTime, endTime: fields.endTime }];
    const canClose = i > 0 && i < days.length - 1;
    return rows.map(({ startTime, endTime, closed }) => ({ date, startTime, endTime, ...(closed && canClose ? { closed } : {}) }));
  });
}

/** What is wrong with one of those rows. */
export function saleDayProblem(rows: SaleDayHours[], i: number): string | undefined {
  const { date, startTime, endTime, closed } = rows[i];
  if (closed) return undefined;
  if (!startTime || !endTime) return 'Set an opening and a closing time';
  if (endTime <= startTime) return 'Closing time must be after opening time. For a day that runs past midnight, close at 11:59 PM.';
  const before = rows[i - 1];
  if (before && before.date === date && !before.closed && startTime < before.endTime) return 'These hours overlap the ones before';
  return undefined;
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
  if (!allowPast && localInstant(last.date, last.endTime) <= now) return { hours: HOURS_ARE_OVER };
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
  const open: SaleDayHours[] = stored.map((w) => ({
    date: localDateString(new Date(w.startsAt)),
    startTime: localTimeString(new Date(w.startsAt)),
    endTime: localTimeString(new Date(w.endsAt)),
  }));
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

/** What to send to the server. saleDays: null means the same hours each day. */
export interface SaleDatesToSave {
  startDate?: string;
  endDate?: string;
  saleDays?: { startsAt: string; endsAt: string }[] | null;
}

/**
 * Fields nobody touched keep exactly what is stored, so saving a new title can't give an imported listing hours it never
 * had, move it by a day, or drop the hours of its days.
 */
export function saleDatesToSave(fields: FormFields, stored: StoredSale): SaleDatesToSave {
  if (stored.startDate && stored.endDate && !hasNoRealDates(stored) && !saleDatesTouched(fields, stored)) {
    return { startDate: new Date(stored.startDate).toISOString(), endDate: new Date(stored.endDate).toISOString() };
  }
  const saleDays = (fields.sameHoursEachDay === false ? saleDayRows(fields) : [])
    .filter((h) => !h.closed)
    .map((h) => ({ startsAt: localInstant(h.date, h.startTime).toISOString(), endsAt: localInstant(h.date, h.endTime).toISOString() }));
  if (saleDays.length > 0) return { startDate: saleDays[0].startsAt, endDate: saleDays[saleDays.length - 1].endsAt, saleDays };
  return {
    startDate: fields.startDate ? localInstant(fields.startDate, fields.startTime).toISOString() : undefined,
    endDate: fields.endDate ? localInstant(fields.endDate, fields.endTime).toISOString() : undefined,
    ...(fields.sameHoursEachDay === undefined ? {} : { saleDays: null }),
  };
}

function clockTime(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${two(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "Sat, Feb 20" */
export function dayName(value: string, options: Intl.DateTimeFormatOptions = {}): string {
  return parseLocalDate(value).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...options });
}

/** "9:00 AM to 3:00 PM" */
const hoursText = (startTime: string, endTime: string) => `${clockTime(startTime)} to ${clockTime(endTime)}`;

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
  const { startTime, endTime } = rows[0] ?? fields;
  return startTime && endTime ? `${days} · ${hoursText(startTime, endTime)}` : days;
}

/** "Fri, Feb 19: 9:00 AM to 1:00 PM" for each day, when the hours differ by day. */
export function describeSaleDays(fields: FormFields): string[] {
  const rows = fields.sameHoursEachDay === false ? saleDayRows(fields) : [];
  if (rows.length < 2) return [];
  return rows.map((h) => `${dayName(h.date)}: ${h.closed ? 'Closed' : hoursText(h.startTime, h.endTime)}`);
}
