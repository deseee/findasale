/**
 * The weather on the organizer dashboard. A store that is always open showed the day it was made ("Mon, Jun 29, 79 / 58") in
 * December, and an average of the month looked like a forecast.
 * Run: npm test   (node:test through tsx)
 */
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as any).React = React; // the .tsx files get the classic JSX transform here
const { default: WeatherStrip, partOfMonth } = require('../../components/WeatherStrip.tsx');

afterEach(() => mock.timers.reset());
const strip = (sale: object, now = '2026-12-30T17:00:00Z') => {
  mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const html = renderToStaticMarkup(React.createElement(WeatherStrip, { sale: { status: 'PUBLISHED', city: 'Paw Paw', state: 'MI', ...sale } }));
  mock.timers.reset();
  return html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
};

test('a store that is always open shows today', () => {
  const text = strip({ isOngoing: true, startDate: '2026-06-29T14:00:00Z', endDate: '2026-07-29T14:00:00Z' });
  assert.match(text, /Today, Paw Paw\|34° \/ 22°F/);
  assert.match(text, /Typical for late December in Grand Rapids, MI\. Not a forecast\./);
  assert.doesNotMatch(text, /Jun|79/);
});

test('so does a sale that is under way, on the calendar at the sale', () => {
  const sale = { startDate: '2026-12-29T14:00:00Z', endDate: '2027-01-02T21:00:00Z' };
  assert.match(strip(sale), /Today.*late December/);
  assert.match(strip(sale, '2027-01-01T03:00:00Z'), /late December/); // still Dec 31 in Paw Paw
  assert.match(strip(sale, '2027-01-01T06:00:00Z'), /31° \/ 17°F.*early January/);
});

test('a sale to come shows its first day, a day without a time too', () => {
  assert.match(strip({ startDate: '2027-01-15T14:00:00Z', endDate: '2027-01-16T21:00:00Z' }), /Fri, Jan 15, Paw Paw.*mid January/);
  assert.match(strip({ datesAreDayOnly: true, startDate: '2027-02-01T00:00:00Z', endDate: '2027-02-01T23:59:59Z' }), /Mon, Feb 1, .*early February/);
});

test('a sale that is over has none, and neither has a draft that is far off', () => {
  assert.equal(strip({ startDate: '2026-12-20T14:00:00Z', endDate: '2026-12-21T21:00:00Z' }), '');
  assert.equal(strip({ status: 'DRAFT', startDate: '2027-02-15T14:00:00Z', endDate: '2027-02-16T21:00:00Z' }), '');
  assert.match(strip({ status: 'DRAFT', startDate: '2027-01-04T14:00:00Z', endDate: '2027-01-05T21:00:00Z' }), /Jan 4/);
  assert.equal(strip({}), '');
});

test('early, mid and late', () => {
  assert.deepEqual(['2026-12-01', '2026-12-10', '2026-12-11', '2026-12-20', '2026-12-21', '2026-12-31'].map(partOfMonth),
    ['early December', 'early December', 'mid December', 'mid December', 'late December', 'late December']);
});
