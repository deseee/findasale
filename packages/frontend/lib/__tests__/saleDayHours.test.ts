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
import SaleDayHoursFields from '../../components/SaleDayHoursFields';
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
  assert.match(problems(withDay({ endTime: '08:00' })).hours!, /^Sat, Feb 20: Closing time must be after opening time/);
  assert.match(problems(withDay({ endTime: '' })).hours!, /^Sat, Feb 20: Set an opening and a closing time/);
  assert.deepEqual(problems(withDay({ endTime: '', closed: true })), {});
  assert.match(problems(form('2027-02-20', '2027-02-20', { dayHours: [h('2027-02-20', '15:00', '09:00')] })).hours!, /^Sat, Feb 20: Closing/);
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
  const rows = saleDayRows({ ...weekend, dayHours: weekend.dayHours.map((d, i) => (i === 1 ? { ...d, endTime: '08:00' } : d)) });
  assert.doesNotMatch(html({ rows }), /role="alert"/);
  const problem = problems({ ...weekend, dayHours: rows }).hours;
  assert.deepEqual(html({ rows, problem }).match(/role="alert"[^<]*/g)!.map((m) => m.replace(/.*>/, '')), ['Closing time must be after opening time. For a day that runs past midnight, close at 11:59 PM.']);
  // Nothing wrong with a day of its own: said once, below.
  assert.match(html({ problem: 'These hours are already over.' }), /already over\.<\/p><\/div>$/);
  assert.match(html({ rows: [], problem: "End date can't be before the start date" }), /role="alert".*before the start date/);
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
