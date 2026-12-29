/**
 * saleDates: the day a sale starts and ends, as people at the sale see it.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  STATE_TIME_ZONES,
  dayKeyIn,
  formatSaleDate,
  formatSaleTime,
  isDayOnly,
  saleDayKey,
  saleIsoDate,
  saleTimeZoneOf,
} from '../saleDates';
import { buildListingEvent } from '../seo/eventJsonLd';

const LONG = { weekday: 'long', month: 'long', day: 'numeric' } as const;

test('a Friday 7 PM start in Detroit is Friday', () => {
  const winter = { startDate: '2026-12-19T00:00:00.000Z', endDate: '2026-12-19T02:00:00.000Z', state: 'MI' };
  assert.equal(formatSaleDate(winter, 'startDate', LONG), 'Friday, December 18');
  assert.equal(formatSaleTime(winter, 'startDate'), '7:00 PM');
  assert.equal(formatSaleDate(winter, 'endDate'), 'Dec 18');
  const summer = { startDate: '2026-07-17T23:00:00Z', endDate: '2026-07-18T21:00:00Z', saleTimeZone: 'America/Detroit' };
  assert.equal(formatSaleDate(summer, 'startDate', LONG), 'Friday, July 17');
});

test('an 8 PM EDT end and a 5 PM PDT end are midnight UTC and still the same day', () => {
  const east = { startDate: '2026-07-17T13:00:00Z', endDate: '2026-07-19T00:00:00Z', state: 'MI' };
  assert.equal(formatSaleDate(east, 'endDate', LONG), 'Saturday, July 18');
  assert.equal(formatSaleTime(east, 'endDate'), '8:00 PM');
  assert.equal(isDayOnly(east, 'endDate'), false);
  const west = { startDate: '2026-07-17T16:00:00Z', endDate: '2026-07-19T00:00:00Z', state: 'CA' };
  assert.equal(formatSaleDate(west, 'endDate', LONG), 'Saturday, July 18');
  assert.equal(formatSaleTime(west, 'endDate'), '5:00 PM');
});

test('imported days keep their day and have no time', () => {
  for (const endDate of ['2026-11-01T00:00:00.000Z', '2026-11-01T23:59:59.000Z', '2026-11-01T23:59:59.999Z']) {
    const sale = { startDate: '2026-10-31T00:00:00.000Z', endDate, state: 'MI' };
    assert.equal(formatSaleDate(sale, 'startDate'), 'Oct 31', endDate);
    assert.equal(formatSaleDate(sale, 'endDate'), 'Nov 1', endDate);
    assert.equal(formatSaleTime(sale, 'startDate') + formatSaleTime(sale, 'endDate'), '', endDate);
  }
});

test('a 23:59:59 end is a day even when the start has a time', () => {
  const sale = { startDate: '2026-10-31T13:00:00Z', endDate: '2026-11-01T23:59:59Z', state: 'GU' };
  assert.equal(formatSaleDate(sale, 'endDate'), 'Nov 1');
  assert.equal(formatSaleTime(sale, 'endDate'), '');
  assert.equal(formatSaleTime(sale, 'startDate'), '11:00 PM');
});

test('dates can be Date objects, and a missing or broken one is empty', () => {
  assert.equal(formatSaleDate({ startDate: new Date('2026-12-19T00:00:00Z'), endDate: new Date('2026-12-19T03:00:00Z') }, 'startDate'), 'Dec 18');
  for (const startDate of [undefined, null, '', 'soon']) {
    assert.equal(formatSaleDate({ startDate }, 'startDate'), '');
    assert.equal(saleDayKey({ startDate }, 'startDate'), '');
    assert.equal(saleIsoDate({ startDate }, 'startDate'), '');
  }
});

test('the zone is the one the API sends, then the state, then Michigan', () => {
  assert.equal(saleTimeZoneOf({ saleTimeZone: 'America/Chicago', state: 'CA' }), 'America/Chicago');
  assert.equal(saleTimeZoneOf({ saleTimeZone: 'Not/AZone', state: ' ca ' }), 'America/Los_Angeles');
  assert.equal(saleTimeZoneOf({ state: 'BC' }), 'America/Vancouver');
  assert.equal(saleTimeZoneOf({}), 'America/Detroit');
});

test('the zone list matches the backend one, and every zone exists', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../../backend/src/utils/saleTimeZone.ts'), 'utf8');
  const block = source.slice(source.indexOf('STATE_TIME_ZONES'), source.indexOf('};'));
  const backend = Object.fromEntries([...block.matchAll(/\b([A-Z]{2}): '([^']+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(backend, STATE_TIME_ZONES);
  for (const timeZone of Object.values(STATE_TIME_ZONES)) new Intl.DateTimeFormat('en-US', { timeZone });
});

test('day keys compare as text', () => {
  const thursdayEvening = { startDate: '2026-12-17T23:00:00Z', endDate: '2026-12-18T02:00:00Z', state: 'MI' };
  assert.equal(saleDayKey(thursdayEvening, 'endDate'), '2026-12-17');
  assert.equal(saleDayKey({ startDate: '2026-12-18T00:00:00Z', endDate: '2026-12-20T00:00:00Z' }, 'startDate'), '2026-12-18');
  assert.equal(dayKeyIn(new Date('2026-12-18T03:00:00Z'), 'America/Detroit'), '2026-12-17');
});

test('structured data carries the local time with its offset, or just the day', () => {
  const timed = { startDate: '2026-12-19T00:00:00Z', endDate: '2026-07-19T00:30:00Z', state: 'MI' };
  assert.equal(saleIsoDate(timed, 'startDate'), '2026-12-18T19:00:00-05:00');
  assert.equal(saleIsoDate(timed, 'endDate'), '2026-07-18T20:30:00-04:00');
  assert.equal(Date.parse(saleIsoDate(timed, 'startDate')), Date.parse(timed.startDate));
  assert.equal(saleIsoDate({ startDate: '2026-07-01T12:00:00Z', state: 'NL' }, 'startDate'), '2026-07-01T09:30:00-02:30');
  assert.equal(saleIsoDate({ startDate: '2026-07-01T12:00:00Z', state: 'GU' }, 'startDate'), '2026-07-01T22:00:00+10:00');
  const event = buildListingEvent({ id: 's1', title: 'Sale', city: 'Paw Paw', state: 'MI', startDate: '2026-10-31T00:00:00.000Z', endDate: '2026-11-01T23:59:59.000Z' });
  assert.equal(event?.startDate, '2026-10-31');
  assert.equal(event?.endDate, '2026-11-01');
  assert.equal(buildListingEvent({ id: 's1', title: 'Sale', city: 'Paw Paw', state: 'MI', startDate: null }), null);
});
