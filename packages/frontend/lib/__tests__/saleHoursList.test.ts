/**
 * The days and hours on a sale page. A weekend sale with the same hours each day showed "Saturday 9:00 AM" and "Sunday 3:00 PM",
 * so when Saturday closes and Sunday opens was missing. The days come from the server's own code here.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SaleHoursList from '../../components/SaleHoursList';
import { saleDayWindows, saleIsoDate, type SaleWithDays } from '../saleDates';

type Days = { startsAt: Date; endsAt: Date }[];
const { deriveDailyWindows, resolveSaleDays } = require('../../../backend/src/utils/saleDays') as {
  deriveDailyWindows: (start: Date, end: Date, timeZone: string) => Days | null;
  resolveSaleDays: (sale: object, zone: string, stored: Days) => Promise<{ source: string; days: Days }>;
};

/** What GET /sales/:id sends (resolveSaleDays). */
function sale(startDate: string, endDate: string, over: SaleWithDays = {}): SaleWithDays {
  const derived = deriveDailyWindows(new Date(startDate), new Date(endDate), 'America/Detroit');
  const days = (derived ?? [{ startsAt: new Date(startDate), endsAt: new Date(endDate) }]).map((d) => ({ startsAt: d.startsAt.toISOString(), endsAt: d.endsAt.toISOString() }));
  return { startDate, endDate, saleTimeZone: 'America/Detroit', datesAreDayOnly: false, saleDays: days, saleDaysSource: derived ? 'derived' : 'single', sourceName: null, ...over };
}
const html = (s: SaleWithDays, now: Date | null = null) => renderToStaticMarkup(React.createElement(SaleHoursList, { sale: s, now }));
const lines = (s: SaleWithDays) =>
  html(s).split(/<div /).slice(1).map((row) => `<div ${row}`.replace(/<p .*/, '').replace(/<[^>]+>/g, '|').split('|').filter(Boolean).join(': '));

/** Sat Feb 20 9 AM to Sun Feb 21 2027 3 PM */
const [SAT_9, SUN_3] = ['2027-02-20T14:00:00.000Z', '2027-02-21T20:00:00.000Z'];

test('the same hours each day: both days say when they open and close', () => {
  assert.deepEqual(lines(sale(SAT_9, SUN_3)), ['Saturday, February 20: 9:00 AM – 3:00 PM', 'Sunday, February 21: 9:00 AM – 3:00 PM']);
  // Over the night the clocks change (March 14), a day in between included.
  assert.deepEqual(lines(sale('2027-03-13T14:00:00.000Z', '2027-03-15T19:00:00.000Z')), [
    'Saturday, March 13: 9:00 AM – 3:00 PM', 'Sunday, March 14: 9:00 AM – 3:00 PM', 'Monday, March 15: 9:00 AM – 3:00 PM',
  ]);
});

test('nights and imported ranges get no hours that nobody gave: the two times say what they are', () => {
  const ends = ['Saturday, February 20: Starts 9:00 AM', 'Sunday, February 21: Ends 3:00 PM'];
  assert.deepEqual(lines(sale(SAT_9, SUN_3, { sourceName: 'FacebookEvents' })), ends);
  assert.deepEqual(lines(sale(SAT_9, SUN_3, { saleDays: undefined, saleDaysSource: undefined })), ends); // an old cached answer
  // Friday 6 PM to Sunday 1 AM
  assert.deepEqual(lines(sale('2027-02-19T23:00:00.000Z', '2027-02-21T06:00:00.000Z')), ['Friday, February 19: Starts 6:00 PM', 'Sunday, February 21: Ends 1:00 AM']);
});

test('days with hours of their own keep them, imported or not', () => {
  const saleDays = [{ startsAt: SAT_9, endsAt: '2027-02-20T18:00:00.000Z' }, { startsAt: '2027-02-21T15:00:00.000Z', endsAt: SUN_3 }];
  for (const sourceName of [null, 'EstateSales.NET']) {
    assert.deepEqual(lines(sale(SAT_9, SUN_3, { saleDays, saleDaysSource: 'explicit', sourceName })), ['Saturday, February 20: 9:00 AM – 1:00 PM', 'Sunday, February 21: 10:00 AM – 3:00 PM']);
  }
  // One evening past midnight is one day, not two.
  const night = { startsAt: '2027-02-19T23:00:00.000Z', endsAt: '2027-02-20T06:00:00.000Z' };
  assert.deepEqual(lines(sale(night.startsAt, night.endsAt, { saleDays: [night], saleDaysSource: 'explicit' })), ['Friday, February 19: 6:00 PM – 1:00 AM']);
});

test('the server says the same: it has daily hours for the calendar file exactly when this list does', async () => {
  const nights = ['2027-02-19T23:00:00.000Z', '2027-02-21T06:00:00.000Z'];
  for (const [startDate, endDate] of [[SAT_9, SUN_3], nights, ['2027-02-20T00:00:00.000Z', '2027-02-21T23:59:59.000Z']]) {
    for (const sourceName of [null, 'FacebookEvents', 'GarageSaleFinder']) {
      const { source, days } = await resolveSaleDays({ id: 's', startDate, endDate, state: 'MI', sourceName }, 'America/Detroit', []);
      assert.equal(saleDayWindows(sale(startDate, endDate, { sourceName })) !== null, days.length > 1, `${startDate} ${sourceName}`);
      assert.equal(source, days.length > 1 ? 'derived' : 'single');
    }
  }
});

test('one day, and days without a time, stay as they were', () => {
  assert.deepEqual(lines(sale(SAT_9, '2027-02-20T20:00:00.000Z')), ['Saturday, February 20: 9:00 AM – 3:00 PM']);
  const days = sale('2027-02-20T00:00:00.000Z', '2027-02-21T23:59:59.000Z', { datesAreDayOnly: true, sourceName: 'GarageSaleFinder' });
  assert.deepEqual(lines(days), ['Saturday, February 20', 'Sunday, February 21']);
});

test('today is marked by the clock at the sale', () => {
  const marked = (now: string | null) => html(sale(SAT_9, SUN_3), now ? new Date(now) : null).split(/<div /).slice(1).map((row) => row.includes('font-medium'));
  assert.deepEqual(marked(null), [false, false]);
  assert.deepEqual(marked('2027-02-21T03:00:00Z'), [true, false]); // still Saturday evening in Detroit
  assert.deepEqual(marked('2027-02-21T06:00:00Z'), [false, true]);
});

test('the sale page shows this list, and search data keeps the start and end of the whole sale', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../pages/sales/[id].tsx'), 'utf8');
  assert.match(page, /<SaleHoursList sale=\{sale\} now=\{mounted \? new Date\(\) : null\} \/>/);
  assert.match(page, /'startDate': saleIsoDate\(initialData, 'startDate'\)/);
  assert.equal(saleIsoDate(sale(SAT_9, SUN_3), 'startDate'), '2027-02-20T09:00:00-05:00');
  assert.equal(saleIsoDate(sale(SAT_9, SUN_3), 'endDate'), '2027-02-21T15:00:00-05:00');
});
