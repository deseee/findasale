/**
 * saleDateForm: the dates and hours an organizer types for a sale. A one-day sale has to get through create-sale and
 * edit-sale, and back out of what was stored.
 * Run: npm test   (node:test through tsx)
 */
process.env.TZ = 'America/Detroit'; // the fields are local days; CI runs in UTC, where a day that slips can't be seen
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  describeSaleDates,
  firstSaleDateProblem,
  localDateString,
  saleDateFieldsOf,
  saleDateProblems,
  saleDatesToSave,
  saleDatesTouched,
  shownSaleDateProblems,
} from '../saleDateForm';

const now = new Date(2026, 11, 29, 14, 0); // Dec 29 2026, 2 PM
const fields = (startDate: string, endDate: string, startTime = '09:00', endTime = '15:00') => ({ startDate, endDate, startTime, endTime });
const problems = (...f: Parameters<typeof fields>) => saleDateProblems(fields(...f), { now });

test('a sale of one day is fine, and so is a longer one', () => {
  assert.deepEqual(problems('2027-02-20', '2027-02-20'), {}); // refused with "End date must be after start date"
  assert.deepEqual(problems('2027-02-19', '2027-02-21'), {});
  assert.deepEqual(problems('2027-02-20', '2027-02-21', '18:00', '01:00'), {}); // open past midnight
});

test('a one-day sale that closes before it opens, or at the same time, is refused under the hours', () => {
  for (const [open, close] of [['15:00', '09:00'], ['09:00', '09:00'], ['18:00', '01:00']]) {
    const found = problems('2027-02-20', '2027-02-20', open, close);
    assert.deepEqual(Object.keys(found), ['hours']);
    assert.match(found.hours!, /Closing time must be after opening time/);
  }
});

test('an end before the start is refused under the end date, across months and years too', () => {
  for (const [start, end] of [['2027-02-20', '2027-02-19'], ['2027-10-01', '2027-09-30'], ['2028-01-01', '2027-12-31']]) {
    assert.deepEqual(problems(start, end), { endDate: "End date can't be before the start date" });
  }
});

test('days and hours that are over can only stay on a sale that exists', () => {
  assert.ok(problems('2026-12-28', '2026-12-30').startDate);
  assert.deepEqual(problems('2026-12-29', '2026-12-29'), {}); // today, still an hour to go
  assert.match(problems('2026-12-29', '2026-12-29', '09:00', '13:00').hours!, /already over/);
  assert.deepEqual(saleDateProblems(fields('2026-07-04', '2026-07-04'), { now, allowPast: true }), {});
  assert.ok(saleDateProblems(fields('2026-07-04', '2026-07-03'), { now, allowPast: true }).endDate);
});

test('open dates are no problem here, a date without its time is', () => {
  assert.deepEqual(problems('', ''), {});
  assert.deepEqual(problems('2027-02-20', ''), {});
  assert.ok(problems('2027-02-20', '2027-02-21', '', '15:00').hours);
  assert.ok(problems('2027-02-20', '2027-02-20', '09:00', '').hours);
});

test('a message goes away once the dates are fine, and none appears while a date is half typed', () => {
  const marked = problems('2027-02-20', '2027-02-19'); // leaving the field
  assert.ok(shownSaleDateProblems(marked, problems('2027-02-20', '2027-02-18')).endDate);
  assert.equal(firstSaleDateProblem(shownSaleDateProblems(marked, problems('2027-02-20', '2027-02-21'))), null);
  assert.equal(firstSaleDateProblem(shownSaleDateProblems(marked, problems('2027-02-20', '2027-02-20'))), null);
  assert.equal(firstSaleDateProblem(shownSaleDateProblems({}, problems('2027-02-20', '0002-02-20'))), null);
});

test('create-sale and edit-sale use this rule and none of their own', () => {
  const page = (name: string) => fs.readFileSync(path.join(__dirname, '../../pages/organizer', name), 'utf8');
  const create = page('create-sale.tsx');
  assert.equal(create.match(/saleDateProblems\(form\)/g)!.length, 3); // while typing, on Continue, when a draft is refused
  assert.doesNotMatch(create, /ed <= sd|must be after start date/);
  const edit = page('edit-sale/[id].tsx');
  assert.match(edit, /const dateProblem = isStorefront \? null : storedSaleDateProblem\(formData, sale \?\? \{\}\)/); // tested in saleDayHours.test.ts
  assert.match(edit, /if \(dateProblem\) \{\s*showToast\(/);
  assert.doesNotMatch(edit, /[^d]saleDateProblems?\(/);
});

test('a one-day evening sale opens in edit-sale as one day and is saved as it was', () => {
  // Sat Feb 20 2027, 5 PM to 9 PM in Detroit: it ends on the 21st in UTC, which edit-sale used to show and then save.
  const stored = { startDate: '2027-02-20T22:00:00.000Z', endDate: '2027-02-21T02:00:00.000Z', datesAreDayOnly: false };
  const shown = saleDateFieldsOf(stored);
  assert.deepEqual(shown, fields('2027-02-20', '2027-02-20', '17:00', '21:00'));
  assert.deepEqual(saleDatesToSave(shown, stored), { startDate: stored.startDate, endDate: stored.endDate });
  assert.deepEqual(saleDatesToSave({ ...shown, endTime: '22:00' }, stored), { startDate: stored.startDate, endDate: '2027-02-21T03:00:00.000Z' });
});

test('a listing with days only keeps them until the organizer changes something', () => {
  const stored = { startDate: '2027-02-20T00:00:00.000Z', endDate: '2027-02-20T23:59:59.000Z', datesAreDayOnly: true };
  const shown = saleDateFieldsOf(stored);
  assert.deepEqual(shown, fields('2027-02-20', '2027-02-20'));
  assert.deepEqual(saleDatesToSave(shown, stored), { startDate: stored.startDate, endDate: stored.endDate });
  assert.deepEqual(saleDatesToSave({ ...shown, startTime: '08:00' }, stored), {
    startDate: '2027-02-20T13:00:00.000Z',
    endDate: '2027-02-20T20:00:00.000Z',
  });
  assert.equal(saleDatesTouched(shown, stored), false);
  assert.equal(saleDatesTouched({ ...shown, endDate: '2027-02-21' }, stored), true);
  assert.deepEqual(saleDatesToSave(fields('', ''), {}), { startDate: undefined, endDate: undefined });
});

test('the review step names one day once', () => {
  assert.equal(describeSaleDates(fields('2027-02-20', '2027-02-20')), 'Sat, Feb 20, 2027 · 9:00 AM to 3:00 PM');
  assert.equal(describeSaleDates(fields('2027-02-19', '2027-02-21', '00:30', '12:00')), 'Fri, Feb 19, 2027 to Sun, Feb 21, 2027 · 12:30 AM to 12:00 PM');
});

test('today is the local day in the evening, when UTC is a day ahead', () => {
  assert.equal(localDateString(new Date('2026-12-30T01:00:00Z')), '2026-12-29');
});
