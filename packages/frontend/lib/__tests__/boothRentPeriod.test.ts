/** boothRentPeriod: the days a rent charge covers, read in UTC. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRentPeriod, formatStartDate, rentChargeStatusLabel } from '../boothRentPeriod';

const december = { periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z' };

test('a whole month is just the month, also when coversFrom is missing', () => {
  assert.equal(formatRentPeriod(december), 'December 2026');
  assert.equal(formatRentPeriod({ ...december, coversFrom: null }), 'December 2026');
});

test('part of a month names the first and the last covered day', () => {
  assert.equal(formatRentPeriod({ ...december, coversFrom: '2026-12-20T00:00:00.000Z' }), 'December 20 to 31, 2026');
  assert.equal(formatRentPeriod({ ...december, coversFrom: '2026-12-31T00:00:00.000Z' }), 'December 31, 2026');
});

test('a time zone west of UTC does not shift the days', () => {
  const before = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    assert.equal(formatRentPeriod({ periodStart: '2028-02-01T00:00:00.000Z', periodEnd: '2028-03-01T00:00:00.000Z', coversFrom: '2028-02-10T00:00:00.000Z' }), 'February 10 to 29, 2028');
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test('no status is shown as a raw code', () => {
  assert.equal(rentChargeStatusLabel('COMPLETED'), 'Paid');
  assert.equal(rentChargeStatusLabel('FAILED_FINAL'), 'Not paid, no more tries');
  assert.equal(rentChargeStatusLabel('UNPAID'), 'Not paid, to be paid directly');
  assert.equal(rentChargeStatusLabel('PAID_BY_HAND'), 'Paid directly');
  assert.equal(rentChargeStatusLabel('SOMETHING_NEW'), 'Pending');
});

test('a start date is read in UTC', () => {
  assert.equal(formatStartDate('2027-01-27T00:30:00.000Z'), 'January 27, 2027');
});
