/**
 * A vendor booth is inside a mall, so a booth sale in create-sale gets the mall's address, map position and hours. That
 * happens once per booth, when the organizer goes on with "Vendor Booth" (Continue, or Save draft): the arrow keys and a
 * wrong tap only pass through it. What was typed before comes back when the sale becomes another kind; whatever the
 * organizer changed after the mall was filled in stays.
 *
 * Pure: no React. Tested in lib/__tests__/boothVenue.test.ts.
 */
import type { SaleHoursFields } from './saleDateForm';
import { sameAddress, type AddressParts, type PlacedAddress } from './typedAddress';

/** The mall of a booth, as GET /vendor-booth/my-booths sends it. Older malls don't have all of it. */
export interface BoothHub {
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  lat: number;
  lng: number;
  /** Typed by the mall's owner: "Sat-Sun 9am-4pm" */
  hoursText: string | null;
  // organizer.hours added 2026-09-25 (structured-hours-preference follow-up): the mall's own structured Business Hours,
  // when set and unambiguous, take precedence over hoursText -- see resolveStructuredHours below. May be missing on older
  // API responses, and is commonly an empty array (no Business Hours saved yet).
  organizer?: { hours: Array<{ dayOfWeek: number; openTime: string; closeTime: string }> } | null;
}

type Venue = AddressParts & Pick<SaleHoursFields, 'startTime' | 'endTime' | 'dayHours'> & { placed: PlacedAddress | null };
/** What was typed, and what it was replaced with. */
export interface BeforeBooth {
  typed: Venue;
  filled: Venue;
}

interface BoothForm extends Venue, Pick<SaleHoursFields, 'sameHoursEachDay'> {
  saleType: string;
  vendorBoothId: string | null;
  /** The booth whose mall was filled in. It is never filled in again for that booth, so the organizer's changes stay. */
  hubAutoFillAppliedForBoothId: string | null;
  beforeBooth: BeforeBooth | null;
}

const venueOf = ({ address, city, state, zip, placed, startTime, endTime, dayHours }: Venue): Venue =>
  ({ address, city, state, zip, placed, startTime, endTime, dayHours });

/** The form with the address and hours of its booth's mall. The same form when there is nothing to fill in (yet). */
export function withBoothVenue<T extends BoothForm>(form: T, booths: Array<{ id: string; hub?: BoothHub | null }> | null): T {
  if (form.saleType !== 'BOOTH' || !form.vendorBoothId || form.hubAutoFillAppliedForBoothId === form.vendorBoothId) return form;
  const hub = booths?.find((b) => b.id === form.vendorBoothId)?.hub;
  if (!hub) return form;
  const typed = withoutBoothVenue(form); // another booth was picked first
  // The mall's own Business Hours, else its line of text when that is clear, else what the form has.
  const hours = resolveStructuredHours(hub.organizer?.hours) ?? (hub.hoursText ? parseHoursTextToRange(hub.hoursText) : null);
  const address = hub.address ? { address: hub.address, city: hub.city ?? '', state: hub.state ?? '', zip: hub.zip ?? '' } : null;
  const filled: T = {
    ...typed,
    // All of the mall's address or nothing: its position must not end up with a city left over from another draft.
    ...(address ? { ...address, placed: { ...address, lat: hub.lat, lng: hub.lng } } : {}),
    ...(hours ? { ...hours, ...(form.sameHoursEachDay ? { dayHours: [] } : {}) } : {}),
  };
  return { ...filled, hubAutoFillAppliedForBoothId: form.vendorBoothId, beforeBooth: { typed: venueOf(typed), filled: venueOf(filled) } };
}

/** The form when it is no booth sale any more: with what was typed before, except where the organizer changed the mall's. */
export function withoutBoothVenue<T extends BoothForm>(form: T): T {
  const left: T = { ...form, hubAutoFillAppliedForBoothId: null, beforeBooth: null };
  if (!form.beforeBooth) return left;
  const { typed, filled } = form.beforeBooth;
  if (sameAddress(form, filled)) {
    const { address, city, state, zip, placed } = typed;
    Object.assign(left, { address, city, state, zip, placed });
  }
  if (form.startTime === filled.startTime && form.endTime === filled.endTime) {
    Object.assign(left, { startTime: typed.startTime, endTime: typed.endTime });
    if (form.dayHours.length === 0) left.dayHours = typed.dayHours;
  }
  return left;
}

// vendor-booth-hub-autofill-adr follow-up (2026-09-25): best-effort parser for a hub's
// freeform hoursText (e.g. "Tue - Sat 11 am - 6 pm", "Sat-Sun 9am-4pm", "9:00 AM - 5:00 PM")
// into a single open/close time pair for the wizard's Step 2 time fields. Deliberately
// conservative: a hub describes one set of hours covering all its open days, not per-day
// variation, so this only succeeds when the text contains EXACTLY two time-of-day tokens
// (the open time and the close time) -- day names/ranges ("Tue - Sat") contain no time
// tokens and are ignored naturally. Any other shape (zero tokens, e.g. "By appointment
// only"; more than two, e.g. per-day-variable hours) returns null and the caller leaves
// the existing read-only hint text as the fallback rather than guessing. A wrong auto-fill
// is worse than no auto-fill.
export function parseHoursTextToRange(hoursText: string): { startTime: string; endTime: string } | null {
  const TIME_TOKEN = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi;
  // Fixed 2026-09-25 (CI ci-typecheck run): tsconfig target is es5 with no
  // downlevelIteration, so spreading a RegExpStringIterator ([...x.matchAll(...)]) fails
  // TS2802. Array.from(iterable) compiles fine under es5 -- it's a normal function call,
  // not a language-level iteration the compiler needs to transpile.
  const matches = Array.from(hoursText.matchAll(TIME_TOKEN));
  if (matches.length !== 2) return null;

  const toMinutes24 = (m: RegExpMatchArray): string | null => {
    let hour = parseInt(m[1], 10);
    const minute = m[2] ? parseInt(m[2], 10) : 0;
    const meridiem = m[3].toLowerCase();
    if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
    if (meridiem === 'am') {
      if (hour === 12) hour = 0;
    } else {
      if (hour !== 12) hour += 12;
    }
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  };

  const startTime = toMinutes24(matches[0]);
  const endTime = toMinutes24(matches[1]);
  if (!startTime || !endTime || startTime === endTime) return null;
  return { startTime, endTime };
}

// structured-hours-preference follow-up (2026-09-25): resolves the mall's own structured
// Business Hours (OrganizerHours -- per-day-of-week, HH:MM 24h strings, empty string means
// closed that day) into a single open/close pair, when unambiguous. Takes precedence over
// parseHoursTextToRange in the auto-fill effect below, per Patrick's direction: prefer
// structured Business Hours when set and unambiguous, else fall back to the hoursText
// parser, else leave the fields blank with the existing read-only hint. Same conservative
// principle as parseHoursTextToRange -- a wrong auto-fill is worse than no auto-fill, so a
// venue with genuinely different hours on different open days (per-day-variable) returns
// null rather than guessing which day's hours to use.
export function resolveStructuredHours(
  hours: Array<{ dayOfWeek: number; openTime: string; closeTime: string }> | undefined
): { startTime: string; endTime: string } | null {
  if (!hours || hours.length === 0) return null;
  const openDays = hours.filter((h) => h.openTime !== '' && h.closeTime !== '');
  if (openDays.length === 0) return null;
  const first = openDays[0];
  const allSame = openDays.every((h) => h.openTime === first.openTime && h.closeTime === first.closeTime);
  if (!allSame) return null;
  return { startTime: first.openTime, endTime: first.closeTime };
}
