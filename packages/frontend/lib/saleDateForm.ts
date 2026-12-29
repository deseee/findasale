/**
 * The dates and hours an organizer types for a sale: one rule for create-sale and edit-sale, and the way back and forth
 * between the four form fields and the two instants that are stored. The server keeps its own copy of the order check
 * (packages/backend/src/utils/saleDateOrder.ts).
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

/**
 * A sale may start and end on the same day as long as it closes after it opens. Blank dates are not a problem here:
 * whether they are required depends on the sale. `allowPast` is for a sale that exists already, whose dates may be over.
 */
export function saleDateProblems(
  { startDate, endDate, startTime, endTime }: SaleDateFields,
  { allowPast = false, now = new Date() }: { allowPast?: boolean; now?: Date } = {}
): SaleDateProblems {
  const problems: SaleDateProblems = {};
  if (!allowPast && startDate && parseLocalDate(startDate) < parseLocalDate(localDateString(now))) {
    problems.startDate = 'Start date must be today or in the future';
  }
  if (startDate && endDate && parseLocalDate(endDate) < parseLocalDate(startDate)) {
    problems.endDate = "End date can't be before the start date";
  } else if ((startDate && !startTime) || (endDate && !endTime)) {
    problems.hours = 'Set an opening and a closing time';
  } else if (!startDate || !endDate) {
    return problems;
  } else if (startDate === endDate && endTime <= startTime) {
    problems.hours = 'Closing time must be after opening time. If you close after midnight, set the end date to the next day.';
  } else if (!allowPast && !problems.startDate && localInstant(endDate, endTime) <= now) {
    problems.hours = 'These hours are already over. Pick a later date or closing time.';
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

/** The form fields for a stored sale. A listing that has only days gets the form's usual hours. */
export function saleDateFieldsOf(sale: SaleDates): SaleDateFields {
  const day = (field: SaleDateField) => {
    if (!sale[field]) return '';
    return isDayOnly(sale, field) ? saleDayKey(sale, field) : localDateString(new Date(sale[field]!));
  };
  const time = (field: SaleDateField, fallback: string) => {
    if (!sale[field] || isDayOnly(sale, field)) return fallback;
    const d = new Date(sale[field]!);
    return `${two(d.getHours())}:${two(d.getMinutes())}`;
  };
  return {
    startDate: day('startDate'),
    endDate: day('endDate'),
    startTime: time('startDate', DEFAULT_START_TIME),
    endTime: time('endDate', DEFAULT_END_TIME),
  };
}

/** False while the four fields still say what is stored. */
export function saleDatesTouched(fields: SaleDateFields, stored: SaleDates): boolean {
  const before = saleDateFieldsOf(stored);
  return (Object.keys(before) as (keyof SaleDateFields)[]).some((k) => before[k] !== fields[k]);
}

/**
 * The two instants to save. Fields nobody touched keep exactly what is stored, so saving a new title can't give an
 * imported listing hours it never had, or move it by a day.
 */
export function saleDatesToSave(fields: SaleDateFields, stored: SaleDates): { startDate?: string; endDate?: string } {
  if (stored.startDate && stored.endDate && !saleDatesTouched(fields, stored)) {
    return { startDate: new Date(stored.startDate).toISOString(), endDate: new Date(stored.endDate).toISOString() };
  }
  return {
    startDate: fields.startDate ? localInstant(fields.startDate, fields.startTime).toISOString() : undefined,
    endDate: fields.endDate ? localInstant(fields.endDate, fields.endTime).toISOString() : undefined,
  };
}

function clockTime(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${two(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "Sat, Feb 20, 2027 · 9:00 AM to 3:00 PM", or "Fri, Feb 19, 2027 to Sun, Feb 21, 2027 · ..." for more days. */
export function describeSaleDates({ startDate, endDate, startTime, endTime }: SaleDateFields): string {
  const day = (value: string) =>
    parseLocalDate(value).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const days = startDate === endDate ? day(startDate) : `${day(startDate)} to ${day(endDate)}`;
  return startTime && endTime ? `${days} · ${clockTime(startTime)} to ${clockTime(endTime)}` : days;
}
