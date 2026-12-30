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
  moveOutDateOf,
  moveOutDateToSave,
  moveOutInstant,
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
  assert.equal(create.match(/saleDateProblems\((?:form|toSave)\)/g)!.length, 3); // while typing, on Continue, when a draft is refused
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

test('the move-out date of a dorm sale stays where it is, however often the sale is saved', () => {
  const zones = ['America/Detroit', 'America/Los_Angeles', 'Pacific/Honolulu', 'UTC', 'Europe/Berlin', 'Pacific/Auckland'];
  try {
    for (const zone of zones) {
      process.env.TZ = zone;
      for (const typed of ['2099-05-01', '2099-11-30', '2099-12-31', '2027-03-14']) {
        let stored: { moveOutDate: string | null } = { moveOutDate: moveOutInstant(typed) };
        for (let save = 0; save < 3; save++) {
          assert.equal(moveOutDateOf(stored), typed, `${zone} ${typed}`); // was read in UTC: the day after in every US zone
          assert.deepEqual(moveOutDateToSave(moveOutDateOf(stored), stored), {}); // a new title sends no date
          stored = { ...stored, ...moveOutDateToSave(moveOutDateOf(stored), stored) };
        }
      }
    }
  } finally {
    process.env.TZ = zones[0];
  }
  const stored = { moveOutDate: '2099-05-02T03:59:59.000Z' };
  assert.equal(moveOutDateOf(stored), '2099-05-01');
  assert.deepEqual(moveOutDateToSave('2099-05-03', stored), { moveOutDate: '2099-05-04T03:59:59.000Z' });
  assert.deepEqual(moveOutDateToSave('', stored), { moveOutDate: null }); // emptying the box did nothing
  assert.deepEqual([moveOutDateOf({}), moveOutDateToSave('', {}), moveOutDateToSave('', { moveOutDate: null })], ['', {}, {}]);
});

test('no date on create-sale, edit-sale or the pickup slots in it is read or written in UTC', () => {
  const file = (name: string) => fs.readFileSync(path.join(__dirname, '../..', name), 'utf8');
  for (const name of ['pages/organizer/create-sale.tsx', 'pages/organizer/edit-sale/[id].tsx', 'components/PickupSlotManager.tsx', 'components/RedateSalePrompt.tsx']) {
    assert.doesNotMatch(file(name), /toISOString\(\)\s*\.(?:slice|split|substring|substr)/, name);
  }
  assert.match(file('pages/organizer/edit-sale/[id].tsx'), /moveOutDate: moveOutDateOf\(sale\)/);
  assert.match(file('pages/organizer/edit-sale/[id].tsx'), /_saleType === 'DORM_DASH' \? \{ dormBuilding, \.\.\.moveOutDateToSave\(moveOutDate, sale \?\? \{\}\) \}/);
  assert.match(file('pages/organizer/create-sale.tsx'), /moveOutDate: moveOutInstant\(f\.moveOutDate\)/);
});

test('create-sale sends emptied text as empty, so a draft saved before loses it too', () => {
  const create = fs.readFileSync(path.join(__dirname, '../../pages/organizer/create-sale.tsx'), 'utf8');
  for (const field of ['description', 'notes', 'entranceNote']) {
    assert.match(create, new RegExp(`\\n      ${field}: f\\.${field},`));
    assert.doesNotMatch(create, new RegExp(`f\\.${field} (?:\\|\\| undefined|\\?)`));
  }
  assert.match(create, /dormBuilding: f\.dormBuilding \|\| null/);
});
