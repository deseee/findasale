/**
 * Different hours on different days in create-sale and edit-sale: which days get a box, what is wrong with them, what is
 * sent, and that edit-sale leaves stored days alone until someone changes them. The server's side is in
 * packages/backend/src/__tests__/saleDayHours.test.ts.
 * Run: npm test   (node:test through tsx)
 */
process.env.TZ = 'America/Detroit';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SaleDayHoursFields, { TIME_PAIR } from '../../components/SaleDayHoursFields';
import {
  describeSaleDates,
  describeSaleDays,
  hasNoRealDates,
  MAX_SALE_DAYS,
  saleDateProblems,
  saleDatesToSave,
  saleDatesTouched,
  saleDayRows,
  saleHoursFieldsOf,
  storedSaleDateProblem,
  withSameHoursEachDay,
  type SaleDayHours,
  type SaleHoursFields,
} from '../saleDateForm';
import { saleDayKeys } from '../saleDates';

const now = new Date(2026, 11, 29, 14, 0); // Dec 29 2026, 2 PM
const form = (startDate: string, endDate: string, over: Partial<SaleHoursFields> = {}): SaleHoursFields => ({
  startDate, endDate, startTime: '09:00', endTime: '15:00', sameHoursEachDay: false, dayHours: [], ...over,
});
const h = (date: string, startTime = '09:00', endTime = '15:00'): SaleDayHours => ({ date, startTime, endTime });
const hours = (f: SaleHoursFields) => saleDayRows(f).map((r) => `${r.date} ${r.closed ? 'closed' : `${r.startTime}-${r.endTime}`}`);
const problems = (f: SaleHoursFields) => saleDateProblems(f, { now });
/** Fri Feb 19 to Sun Feb 21 2027 */
const weekend = form('2027-02-19', '2027-02-21', {
  dayHours: [h('2027-02-19', '09:00', '13:00'), h('2027-02-20', '09:00', '16:00'), h('2027-02-21', '10:00', '14:00')],
});

test('every day between the dates gets the usual hours until its own are typed', () => {
  assert.deepEqual(hours(form('2027-02-19', '2027-02-21')), ['2027-02-19 09:00-15:00', '2027-02-20 09:00-15:00', '2027-02-21 09:00-15:00']);
  assert.deepEqual(hours(form('2027-02-20', '2027-02-20')), ['2027-02-20 09:00-15:00']);
  assert.deepEqual(hours(form('2027-12-31', '2028-01-01')).map((r) => r.slice(0, 10)), ['2027-12-31', '2028-01-01']);
  assert.deepEqual(hours(form('2027-03-13', '2027-03-15')).length, 3); // the clocks change on the 14th
  assert.deepEqual(hours(form('2027-02-20', '')), []);
});

test('the days follow the dates, and what was typed comes back', () => {
  assert.deepEqual(hours({ ...weekend, endDate: '2027-02-20' }), ['2027-02-19 09:00-13:00', '2027-02-20 09:00-16:00']);
  assert.deepEqual(hours({ ...weekend, startDate: '2027-02-18' })[0], '2027-02-18 09:00-15:00');
  assert.deepEqual(hours(weekend), ['2027-02-19 09:00-13:00', '2027-02-20 09:00-16:00', '2027-02-21 10:00-14:00']);
  // Another week, or another year: the same hours in the same order.
  assert.deepEqual(hours({ ...weekend, startDate: '2028-02-25', endDate: '2028-02-27' }), ['2028-02-25 09:00-13:00', '2028-02-26 09:00-16:00', '2028-02-27 10:00-14:00']);
});

test('a sale moved by a day or more takes its hours along, day by day', () => {
  const pair = form('2027-02-19', '2027-02-20', { dayHours: [h('2027-02-19', '09:00', '13:00'), h('2027-02-20', '11:00', '16:00')] });
  // Saturday used to keep its 11 to 4 and Sunday got the usual hours.
  assert.deepEqual(hours({ ...pair, startDate: '2027-02-20', endDate: '2027-02-21' }), ['2027-02-20 09:00-13:00', '2027-02-21 11:00-16:00']);
  assert.deepEqual(hours({ ...pair, startDate: '2027-02-18', endDate: '2027-02-19' }), ['2027-02-18 09:00-13:00', '2027-02-19 11:00-16:00']);
  // The two date boxes change one after the other. In between, each date keeps its own hours.
  assert.deepEqual(hours({ ...pair, endDate: '2027-02-21' }), ['2027-02-19 09:00-13:00', '2027-02-20 11:00-16:00', '2027-02-21 09:00-15:00']);
  assert.deepEqual(hours({ ...pair, startDate: '2027-02-20' }), ['2027-02-20 11:00-16:00']);
  // Over the night the clocks change, with a closed day and two openings on one day.
  const busy = form('2027-03-12', '2027-03-14', {
    dayHours: [h('2027-03-12', '09:00', '12:00'), h('2027-03-12', '14:00', '18:00'), { ...h('2027-03-13'), closed: true }, h('2027-03-14', '10:00', '11:00')],
  });
  assert.deepEqual(hours({ ...busy, startDate: '2027-03-13', endDate: '2027-03-15' }), [
    '2027-03-13 09:00-12:00', '2027-03-13 14:00-18:00', '2027-03-14 closed', '2027-03-15 10:00-11:00',
  ]);
});

test('a half-typed year makes no thousands of rows', () => {
  for (const [start, end] of [['0002-02-20', '2027-02-21'], ['0202-02-20', '2027-02-21'], ['2027-02-20', '9027-02-21'], ['2027-02-20', '0002-02-21']]) {
    assert.deepEqual(saleDayRows(form(start, end)), []);
  }
});

test(`up to ${MAX_SALE_DAYS} days, the same as the server`, () => {
  const server = fs.readFileSync(path.join(__dirname, '../../../backend/src/utils/saleDays.ts'), 'utf8');
  assert.match(server, new RegExp(`MAX_EXPLICIT_DAYS = ${MAX_SALE_DAYS};`));
  assert.equal(saleDayRows(form('2027-01-01', '2027-01-31')).length, 31);
  assert.deepEqual(problems(form('2027-01-01', '2027-01-31')), {});
  assert.match(problems(form('2027-01-01', '2027-02-01')).endDate!, /up to 31 days/);
  assert.deepEqual(problems(form('2027-01-01', '2027-02-01', { sameHoursEachDay: true })), {});
});

test('each day is checked, and the message names it', () => {
  assert.deepEqual(problems(weekend), {});
  const withDay = (over: Partial<SaleDayHours>) => ({ ...weekend, dayHours: weekend.dayHours.map((d, i) => (i === 1 ? { ...d, ...over } : d)) });
  // 9 AM to 11 AM the next day, when Sunday opens at 10.
  assert.match(problems({ ...weekend, dayHours: weekend.dayHours.map((d, i) => (i === 1 ? { ...d, startTime: '12:00', endTime: '11:00' } : d)) }).hours!, /^Sun, Feb 21: Sat, Feb 20 closes at 11:00 AM on this day/);
  assert.match(problems(withDay({ endTime: '' })).hours!, /^Sat, Feb 20: Set an opening and a closing time/);
  assert.deepEqual(problems(withDay({ endTime: '', closed: true })), {});
  const lunch = form('2027-02-20', '2027-02-20', { dayHours: [h('2027-02-20', '09:00', '13:00'), h('2027-02-20', '12:00', '16:00')] });
  assert.match(problems(lunch).hours!, /^Sat, Feb 20: These hours overlap the ones before/);
  // Hours in the boxes that are hidden now don't count.
  assert.deepEqual(problems({ ...weekend, startTime: '15:00', endTime: '' }), {});
  // The last day decides whether the sale is over.
  const today = form('2026-12-29', '2026-12-29', { dayHours: [h('2026-12-29', '09:00', '13:00')] });
  assert.match(problems(today).hours!, /already over/);
  assert.deepEqual(saleDateProblems(today, { now, allowPast: true }), {});
  // The rules for the dates themselves stay.
  assert.ok(problems({ ...weekend, startDate: '2027-02-22' }).endDate);
  assert.ok(problems({ ...weekend, startDate: '2026-12-01' }).startDate);
});

test('only a day in the middle can be closed', () => {
  const dayHours = weekend.dayHours.map((d) => ({ ...d, closed: true }));
  assert.deepEqual(hours({ ...weekend, dayHours }), ['2027-02-19 09:00-13:00', '2027-02-20 closed', '2027-02-21 10:00-14:00']);
});

/** Fri Feb 19 6 PM to 1 AM and Sat Feb 20 6 PM to 1 AM, as GET /sales/:id sends it. */
const nights = {
  startDate: '2027-02-19T23:00:00.000Z',
  endDate: '2027-02-21T06:00:00.000Z',
  saleDaysSource: 'explicit',
  saleDays: [
    { startsAt: '2027-02-19T23:00:00.000Z', endsAt: '2027-02-20T06:00:00.000Z' },
    { startsAt: '2027-02-20T23:00:00.000Z', endsAt: '2027-02-21T06:00:00.000Z' },
  ],
};

test('a sale that runs past midnight can be edited one night at a time', () => {
  const shown = saleHoursFieldsOf(nights);
  assert.deepEqual(hours(shown), ['2027-02-19 18:00-01:00', '2027-02-20 18:00-01:00']);
  const later = { ...shown, dayHours: shown.dayHours.map((d, i) => (i === 0 ? { ...d, endTime: '02:00' } : d)) };
  assert.equal(storedSaleDateProblem(later, nights, now), null); // was refused until every night closed by 11:59 PM
  assert.deepEqual(saleDatesToSave(later, nights), {
    startDate: nights.startDate,
    endDate: nights.endDate,
    saleDays: [{ ...nights.saleDays[0], endsAt: '2027-02-20T07:00:00.000Z' }, nights.saleDays[1]],
  });
  assert.deepEqual(describeSaleDays(later), ['Fri, Feb 19: 6:00 PM to 2:00 AM (next day)', 'Sat, Feb 20: 6:00 PM to 1:00 AM (next day)']);
});

test('so can one where only the zone of this browser puts the closing past midnight', () => {
  // Noon to 10 PM in Los Angeles is 3 PM to 1 AM here.
  const west = {
    startDate: '2027-02-19T20:00:00.000Z', endDate: '2027-02-21T06:00:00.000Z', saleDaysSource: 'explicit', saleTimeZone: 'America/Los_Angeles',
    saleDays: [
      { startsAt: '2027-02-19T20:00:00.000Z', endsAt: '2027-02-20T06:00:00.000Z' },
      { startsAt: '2027-02-20T20:00:00.000Z', endsAt: '2027-02-21T06:00:00.000Z' },
    ],
  };
  const shown = saleHoursFieldsOf(west);
  const earlier = { ...shown, dayHours: shown.dayHours.map((d, i) => (i === 1 ? { ...d, startTime: '14:00' } : d)) };
  assert.equal(storedSaleDateProblem(earlier, west, now), null);
  assert.deepEqual(saleDatesToSave(earlier, west).saleDays, [west.saleDays[0], { ...west.saleDays[1], startsAt: '2027-02-20T19:00:00.000Z' }]);
});

test('past midnight up to 24 hours, never into the next opening', () => {
  const two = (first: [string, string], second: [string, string]) =>
    problems(form('2027-02-19', '2027-02-20', { dayHours: [h('2027-02-19', ...first), h('2027-02-20', ...second)] })).hours;
  assert.equal(two(['18:00', '09:00'], ['09:00', '15:00']), undefined); // closes the minute the next day opens
  assert.match(two(['18:00', '09:01'], ['09:00', '15:00'])!, /^Sat, Feb 20: Fri, Feb 19 closes at 9:01 AM on this day/);
  assert.equal(two(['09:00', '00:00'], ['00:00', '00:00']), undefined); // until midnight, then a whole day
  // A closed day in between is no opening to run into.
  const gap = form('2027-02-19', '2027-02-21', { dayHours: [h('2027-02-19', '18:00', '17:00'), { ...h('2027-02-20'), closed: true }, h('2027-02-21')] });
  assert.deepEqual(problems(gap), {});
  // The clocks go back on Nov 7 2027: 24 hours on the clock are 25, which the server refuses.
  assert.match(problems(form('2027-11-06', '2027-11-06', { dayHours: [h('2027-11-06', '18:00', '18:00')] })).hours!, /up to 24 hours/);
  assert.deepEqual(problems(form('2027-11-06', '2027-11-06', { dayHours: [h('2027-11-06', '18:00', '17:00')] })), {});
  // Tonight's closing is tomorrow, so the hours aren't over.
  assert.deepEqual(problems(form('2026-12-29', '2026-12-29', { dayHours: [h('2026-12-29', '12:00', '01:00')] })), {});
});

test('24 hours stay 24 hours in the night the clocks go forward', () => {
  const allDay = { startDate: '2027-03-13T14:00:00.000Z', endDate: '2027-03-14T14:00:00.000Z', saleDaysSource: 'explicit', saleDays: [{ startsAt: '2027-03-13T14:00:00.000Z', endsAt: '2027-03-14T14:00:00.000Z' }] };
  assert.deepEqual(hours(saleHoursFieldsOf(allDay)), ['2027-03-13 09:00-09:00']); // 9 AM to 10 AM would read as one hour
});

test('switching to the same hours each day keeps the last night, and switching back brings the nights back', () => {
  const shown = saleHoursFieldsOf(nights);
  const same = withSameHoursEachDay(shown, true);
  assert.deepEqual([same.startDate, same.startTime, same.endDate, same.endTime], ['2027-02-19', '18:00', '2027-02-21', '01:00']);
  assert.deepEqual(saleDatesToSave(same, nights), { startDate: nights.startDate, endDate: nights.endDate, saleDays: null }); // ended on Saturday at 1 AM
  const back = withSameHoursEachDay(same, false);
  assert.deepEqual([back.endDate, hours(back)], ['2027-02-20', hours(shown)]);
  assert.equal(saleDatesTouched(back, nights), false);

  // Typed that way in create-sale, where the days have no hours of their own yet.
  const typed = form('2027-02-19', '2027-02-21', { startTime: '18:00', endTime: '01:00', sameHoursEachDay: true });
  const split = withSameHoursEachDay(typed, false);
  assert.deepEqual(hours(split), ['2027-02-19 18:00-01:00', '2027-02-20 18:00-01:00']);
  assert.equal(withSameHoursEachDay(split, true).endDate, '2027-02-21');
});

test('switching takes the end from the last day for every other sale too, and loses no hours', () => {
  const same = withSameHoursEachDay(weekend, true);
  assert.deepEqual([same.startTime, same.endDate, same.endTime], ['09:00', '2027-02-21', '14:00']);
  assert.deepEqual(hours(withSameHoursEachDay(same, false)), hours(weekend));
  // Friday evening, then Saturday morning: the end is earlier on the clock than the start, but not past midnight.
  const mixed = form('2027-02-19', '2027-02-20', { dayHours: [h('2027-02-19', '18:00', '22:00'), h('2027-02-20', '10:00', '14:00')] });
  assert.deepEqual(hours(withSameHoursEachDay(withSameHoursEachDay(mixed, true), false)), hours(mixed));
  const moved = { ...withSameHoursEachDay(mixed, true), startDate: '2027-02-26', endDate: '2027-02-27' };
  assert.deepEqual(hours(withSameHoursEachDay(moved, false)), ['2027-02-26 18:00-22:00', '2027-02-27 10:00-14:00']);
  // Without dates there is nothing to take over.
  assert.deepEqual(withSameHoursEachDay(form('', ''), true), form('', '', { sameHoursEachDay: true }));
  assert.equal(withSameHoursEachDay(weekend, false), weekend);
});

test('what is sent: a window per open day, from which the start and end follow', () => {
  const closedSaturday = { ...weekend, dayHours: weekend.dayHours.map((d, i) => ({ ...d, closed: i === 1 })) };
  assert.deepEqual(saleDatesToSave(closedSaturday, {}), {
    startDate: '2027-02-19T14:00:00.000Z',
    endDate: '2027-02-21T19:00:00.000Z',
    saleDays: [
      { startsAt: '2027-02-19T14:00:00.000Z', endsAt: '2027-02-19T18:00:00.000Z' },
      { startsAt: '2027-02-21T15:00:00.000Z', endsAt: '2027-02-21T19:00:00.000Z' },
    ],
  });
  // Switched back on: the usual hours count, and the server forgets the days of an earlier save.
  assert.deepEqual(saleDatesToSave({ ...weekend, sameHoursEachDay: true }, {}), {
    startDate: '2027-02-19T14:00:00.000Z', endDate: '2027-02-21T20:00:00.000Z', saleDays: null,
  });
  // An online sale may leave both dates open.
  assert.deepEqual(saleDatesToSave(form('', ''), {}), { startDate: undefined, endDate: undefined, saleDays: null });
});

test('the review step lists the days, or gives one line when there is one', () => {
  assert.equal(describeSaleDates(weekend), 'Fri, Feb 19, 2027 to Sun, Feb 21, 2027');
  assert.deepEqual(describeSaleDays(weekend), ['Fri, Feb 19: 9:00 AM to 1:00 PM', 'Sat, Feb 20: 9:00 AM to 4:00 PM', 'Sun, Feb 21: 10:00 AM to 2:00 PM']);
  const one = form('2027-02-20', '2027-02-20', { dayHours: [h('2027-02-20', '08:00', '12:00')] });
  assert.equal(describeSaleDates(one), 'Sat, Feb 20, 2027 · 8:00 AM to 12:00 PM');
  assert.deepEqual([describeSaleDays(one), describeSaleDays({ ...weekend, sameHoursEachDay: true })], [[], []]);
});

/** Friday and Sunday as GET /sales/:id sends them. */
const stored = {
  startDate: '2027-02-19T14:00:00.000Z',
  endDate: '2027-02-21T19:00:00.000Z',
  datesAreDayOnly: false,
  saleTimeZone: 'America/Detroit',
  saleDaysSource: 'explicit',
  saleDays: [
    { startsAt: '2027-02-19T14:00:00.000Z', endsAt: '2027-02-19T18:00:00.000Z' },
    { startsAt: '2027-02-21T15:00:00.000Z', endsAt: '2027-02-21T19:00:00.000Z' },
  ],
};

test('edit-sale shows stored days, with the day in between closed, and does not send them until something changes', () => {
  const shown = saleHoursFieldsOf(stored);
  assert.equal(shown.sameHoursEachDay, false);
  assert.deepEqual(hours(shown), ['2027-02-19 09:00-13:00', '2027-02-20 closed', '2027-02-21 10:00-14:00']);
  assert.equal(saleDatesTouched(shown, stored), false);
  assert.deepEqual(saleDatesToSave(shown, stored), { startDate: stored.startDate, endDate: stored.endDate }); // no saleDays: the server keeps them

  const longerSunday = { ...shown, dayHours: shown.dayHours.map((d) => (d.date === '2027-02-21' ? { ...d, endTime: '16:00' } : d)) };
  const sent = saleDatesToSave(longerSunday, stored);
  assert.deepEqual(sent.saleDays, [stored.saleDays[0], { ...stored.saleDays[1], endsAt: '2027-02-21T21:00:00.000Z' }]);
  assert.equal(sent.endDate, '2027-02-21T21:00:00.000Z');

  assert.equal(saleDatesToSave({ ...shown, sameHoursEachDay: true }, stored).saleDays, null);
});

test('edit-sale: the same hours each day stay that way, and two openings on one day are kept', () => {
  const plain = { ...stored, saleDaysSource: 'derived' };
  assert.equal(saleHoursFieldsOf(plain).sameHoursEachDay, true);
  assert.deepEqual(saleDatesToSave(saleHoursFieldsOf(plain), plain), { startDate: stored.startDate, endDate: stored.endDate });
  assert.equal(saleDatesToSave({ ...saleHoursFieldsOf(plain), sameHoursEachDay: false }, plain).saleDays!.length, 3);

  const lunch = { ...stored, saleDays: [stored.saleDays[0], { startsAt: '2027-02-19T19:00:00.000Z', endsAt: '2027-02-19T21:00:00.000Z' }, stored.saleDays[1]] };
  assert.deepEqual(hours(saleHoursFieldsOf(lunch)).slice(0, 2), ['2027-02-19 09:00-13:00', '2027-02-19 14:00-16:00']);
  assert.deepEqual(problems(saleHoursFieldsOf(lunch)), {});
});

test('a sale left always open can be saved without dates, and its dates are left out', () => {
  // It was a storefront once: another type now, still isOngoing, with placeholder dates.
  for (const status of ['DRAFT', 'PUBLISHED', 'ENDED']) {
    const left = { ...stored, saleType: 'YARD', isOngoing: true, status };
    const shown = saleHoursFieldsOf(left);
    assert.equal(storedSaleDateProblem(shown, left, now), null); // a new title used to need new dates in the future
    assert.deepEqual(saleDatesToSave(shown, left), {}); // saleDays: null would clear the stored days
    // A date that is typed has to make sense.
    assert.equal(storedSaleDateProblem({ ...shown, startDate: '2027-02-20' }, left, now), 'Set a start date and an end date');
    assert.equal(storedSaleDateProblem({ ...shown, startDate: '2027-02-20', endDate: '2027-02-20' }, left, now), null);
    const over = storedSaleDateProblem({ ...shown, startDate: '2026-07-04', endDate: '2026-07-04' }, left, now);
    if (status === 'ENDED') assert.equal(over, null); // when it really was
    else assert.match(over!, /today or in the future/);
  }
});

test('a storefront needs dates to become another kind of sale; dates that nobody touched never stand in the way', () => {
  const shop = { ...stored, saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' };
  assert.equal(storedSaleDateProblem(saleHoursFieldsOf(shop), shop, now), 'Set a start date and an end date');
  const odd = { startDate: '2026-02-20T15:00:00.000Z', endDate: '2026-02-20T15:00:00.000Z', saleType: 'YARD' };
  assert.equal(storedSaleDateProblem(saleHoursFieldsOf(odd), odd, now), null);
  assert.match(storedSaleDateProblem({ ...saleHoursFieldsOf(odd), endTime: '08:00' }, odd, now)!, /Closing time must be after/);
});

test('a storefront has placeholder dates, so edit-sale starts without any and asks for new ones', () => {
  for (const sale of [{ ...stored, saleDays: [], saleType: 'RETAIL', isOngoing: true }, { ...stored, saleType: 'YARD', isOngoing: true }]) {
    assert.equal(hasNoRealDates(sale), true);
    const shown = saleHoursFieldsOf(sale);
    assert.deepEqual([shown.startDate, shown.endDate, shown.sameHoursEachDay], ['', '', true]);
    assert.deepEqual(saleDatesToSave({ ...shown, startDate: '2027-02-20', endDate: '2027-02-20' }, sale), {
      startDate: '2027-02-20T14:00:00.000Z', endDate: '2027-02-20T20:00:00.000Z', saleDays: null,
    });
  }
  assert.equal(hasNoRealDates({ ...stored, saleType: 'FLEA_MARKET', isOngoing: true, sourceName: 'Foursquare' }), false); // an imported venue
});

test('pickup slots are offered on open days only', () => {
  assert.deepEqual(saleDayKeys(stored), ['2027-02-19', '2027-02-21']);
  assert.deepEqual(saleDayKeys({ ...stored, saleDaysSource: 'derived' }), ['2027-02-19', '2027-02-20', '2027-02-21']);
});

// ── the boxes themselves ──

type Props = React.ComponentProps<typeof SaleDayHoursFields>;
const boxes = (over: Partial<Props> = {}): Props => ({ rows: saleDayRows(weekend), hasDates: true, onChange: () => undefined, input: {}, ...over });
const html = (over?: Partial<Props>) => renderToStaticMarkup(React.createElement(SaleDayHoursFields, boxes(over)));
/** The onChange of the box with this label. */
function box(props: Props, label: string): (target: { value?: string; checked?: boolean }) => void {
  const find = (node: any): any => {
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    if (!node?.props) return undefined;
    return node.type === 'input' && node.props['aria-label'] === label ? node : find(node.props.children);
  };
  const input = find(SaleDayHoursFields(props));
  assert.ok(input, `no box called ${label}`);
  return (target) => input.props.onChange({ target });
}

test('there is an open and a close box for every day, and the first and last day have no Closed', () => {
  const page = html();
  assert.equal(page.match(/type="time"/g)!.length, 6);
  for (const label of ['Open, Fri, Feb 19', 'Close, Sat, Feb 20', 'Close, Sun, Feb 21']) assert.ok(page.includes(`aria-label="${label}"`), label);
  assert.deepEqual(page.match(/aria-label="Closed on [^"]+"/g), ['aria-label="Closed on Sat, Feb 20"']);
  assert.match(html({ rows: [], hasDates: false }), /Pick the start and end date first/);
  assert.match(html({ rows: [], hasDates: true }), /up to 31 days/);
});

test('typing in a box changes that day only, and Closed hides its boxes', () => {
  let typed: SaleDayHours[] = [];
  const props = boxes({ onChange: (d) => (typed = d) });
  box(props, 'Close, Sat, Feb 20')({ value: '18:00' });
  assert.deepEqual(hours({ ...weekend, dayHours: typed }), ['2027-02-19 09:00-13:00', '2027-02-20 09:00-18:00', '2027-02-21 10:00-14:00']);
  box(props, 'Closed on Sat, Feb 20')({ checked: true });
  assert.equal(hours({ ...weekend, dayHours: typed })[1], '2027-02-20 closed');
  assert.equal(html({ rows: typed }).match(/type="time"/g)!.length, 4);
});

test('what is wrong shows under that day, once it is time to say so', () => {
  const rows = saleDayRows({ ...weekend, dayHours: weekend.dayHours.map((d, i) => (i === 1 ? { ...d, endTime: '' } : d)) });
  assert.doesNotMatch(html({ rows }), /role="alert"/);
  const problem = problems({ ...weekend, dayHours: rows }).hours;
  assert.deepEqual(html({ rows, problem }).match(/role="alert"[^<]*/g)!.map((m) => m.replace(/.*>/, '')), ['Set an opening and a closing time']);
  // Nothing wrong with a day of its own: said once, below.
  assert.match(html({ problem: 'These hours are already over.' }), /already over\.<\/p><\/div>$/);
  assert.match(html({ rows: [], problem: "End date can't be before the start date" }), /role="alert".*before the start date/);
});

test('a day that runs past midnight says so under its boxes', () => {
  assert.doesNotMatch(html(), /next day/);
  const rows = saleDayRows(saleHoursFieldsOf(nights));
  const page = html({ rows });
  assert.match(page, /role="status"[^>]*>Closes the next day \(Sat, Feb 20\) at 1:00 AM</);
  assert.match(page, /Closes the next day \(Sun, Feb 21\) at 1:00 AM</);
  assert.match(html({ rows: [h('2027-02-19', '09:00', '09:00')] }), /Open 24 hours\. Closes the next day \(Sat, Feb 20\) at 9:00 AM/);
});

test('both pages switch the hours in the way that keeps the last night, and leave "AM" room on a phone', () => {
  const page = (name: string) => fs.readFileSync(path.join(__dirname, '../../pages/organizer', name), 'utf8');
  for (const source of [page('create-sale.tsx'), page('edit-sale/[id].tsx')]) {
    assert.match(source, /withSameHoursEachDay\(/);
    assert.doesNotMatch(source, /sameHoursEachDay: (e\.target|!)/); // the switch alone moves the end
    // Every pair of time boxes goes through TIME_PAIR.
    for (const before of source.split('type="time"').slice(0, -1)) {
      assert.doesNotMatch(before.slice(before.lastIndexOf('<div style={TIME_PAIR}>') + 1).slice(-900), /grid-cols-2|'1fr 1fr'/);
    }
  }
  const min = Number(/minmax\(min\(100%, (\d+)px\)/.exec(String(TIME_PAIR.gridTemplateColumns))![1]);
  // The card on create-sale is 360 - 2 x 28 (page) - 2 x 23 (card) = 258px wide on the smallest phone: one box per row.
  assert.ok(2 * min + Number(TIME_PAIR.gap) > 258 && min >= 150, String(min));
});

test('both pages show the boxes, send the days, and wrap their date boxes on a phone', () => {
  const page = (name: string) => fs.readFileSync(path.join(__dirname, '../../pages/organizer', name), 'utf8');
  const create = page('create-sale.tsx');
  const edit = page('edit-sale/[id].tsx');
  assert.match(create, /!form\.sameHoursEachDay \? \(\s*<SaleDayHoursFields/);
  assert.match(edit, /!formData\.sameHoursEachDay \? \([\s\S]{0,120}<SaleDayHoursFields/);
  assert.match(create, /: saleDatesToSave\(f, \{\}\)/);
  assert.match(create, /\.\.\.describeSaleDays\(form\)/);
  // Two date boxes of 156px were 41px too wide for the card at 390px.
  for (const source of [create, edit, fs.readFileSync(path.join(__dirname, '../../components/PickupSlotManager.tsx'), 'utf8')]) {
    const parts = source.split('type="date"');
    for (const text of parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join(''))) {
      const grid = text.slice(Math.max(text.lastIndexOf('gridTemplateColumns'), text.lastIndexOf('className="grid ')));
      assert.doesNotMatch(grid.slice(0, 80), /'1fr 1fr'|className="grid grid-cols-2 gap/);
    }
  }
});
