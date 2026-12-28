/** services/boothRentPeriod.ts: whole UTC days, the first day counted, periodEnd not. */
import { daysBetween, formatRentPeriod, latestUtcDay, partPeriodReason, prorateRentCents } from '../services/boothRentPeriod';

const d = (s: string) => new Date(s.length === 10 ? `${s}T00:00:00Z` : s);

it('takes the share of 28, 29, 30 and 31-day months, and a full month to the cent', () => {
  const cases: Array<[string, string, string, number, number]> = [
    ['2027-02-01', '2027-03-01', '2027-02-15', 28, 14],
    ['2028-02-01', '2028-03-01', '2028-02-29', 29, 1],
    ['2026-11-01', '2026-12-01', '2026-11-16', 30, 15],
    ['2026-12-01', '2027-01-01', '2026-12-20', 31, 12],
  ];
  for (const [start, end, from, total, covered] of cases) {
    expect(daysBetween(d(start), d(end))).toBe(total);
    expect(daysBetween(d(from), d(end))).toBe(covered);
    expect(prorateRentCents(33333, d(from), d(start), d(end))).toBe(Math.round((33333 * covered) / total));
    expect(prorateRentCents(33333, d(start), d(start), d(end))).toBe(33333);
  }
});

it('counts the whole starting day, whatever the hour, and never leaves 0 to the full amount', () => {
  const [start, end] = [d('2026-12-01'), d('2027-01-01')];
  expect(prorateRentCents(3100, d('2026-12-31T23:59:59Z'), start, end)).toBe(100);
  expect(prorateRentCents(3100, d('2027-01-05'), start, end)).toBe(0);
  expect(prorateRentCents(3100, d('2026-10-05'), start, end)).toBe(3100);
  expect(latestUtcDay(start, d('2026-12-20T18:30:00Z'), d('2026-12-05')).toISOString()).toBe('2026-12-20T00:00:00.000Z');
});

it('names the covered days with the last day included', () => {
  const text = (from: string, end: string) => formatRentPeriod(d(from), d(end));
  expect(text('2026-12-01', '2027-01-01')).toBe('December 2026');
  expect(text('2026-12-20', '2027-01-01')).toBe('December 20 to 31, 2026');
  expect(text('2026-12-31', '2027-01-01')).toBe('December 31, 2026');
  expect(text('2028-02-10', '2028-03-01')).toBe('February 10 to 29, 2028');
  expect(text('2026-11-20', '2027-01-01')).toBe('November 20 to December 31, 2026');
  expect(text('2026-12-20', '2027-02-01')).toBe('December 20, 2026 to January 31, 2027');
});

it('says why a charge is for part of the period only when the dates explain it', () => {
  const from = d('2026-12-20');
  expect(partPeriodReason(from, d('2026-12-20T15:00:00Z'))).toBe('BOOTH');
  expect(partPeriodReason(from, d('2026-10-01'))).toBe('AUTO_PAY');
  expect(partPeriodReason(from, d('2026-12-28'))).toBeNull();
  expect(partPeriodReason(null, d('2026-10-01'))).toBeNull();
});
