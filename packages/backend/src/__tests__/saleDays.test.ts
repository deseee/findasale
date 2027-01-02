/**
 * Per-day sale hours (utils/saleDays.ts): time zone choice, deriving daily windows, input clean-up.
 */
jest.mock('../lib/prisma', () => ({ prisma: { saleDay: { findMany: jest.fn().mockResolvedValue([]) } } }));

import { saleTimeZone, deriveDailyWindows, sanitizeSaleDays, zonedWallTimeToUtc, resolveSaleDays } from '../utils/saleDays';
import { buildSaleIcs } from '../utils/icalBuilder';

describe('saleDays', () => {
  it('picks the organizer time zone, then the state, then Michigan', () => {
    expect(saleTimeZone('NJ', null)).toBe('America/New_York');
    expect(saleTimeZone('CA', 'America/Chicago')).toBe('America/Chicago');
    expect(saleTimeZone('CA', 'Not/AZone')).toBe('America/Los_Angeles');
    expect(saleTimeZone(null, null)).toBe('America/Detroit');
  });

  it('converts a local wall time across a DST change', () => {
    expect(zonedWallTimeToUtc(2026, 3, 7, 9, 0, 'America/Detroit').toISOString()).toBe('2026-03-07T14:00:00.000Z');
    expect(zonedWallTimeToUtc(2026, 3, 9, 9, 0, 'America/Detroit').toISOString()).toBe('2026-03-09T13:00:00.000Z');
  });

  it('derives one window per day from the opening and closing times', () => {
    const w = deriveDailyWindows(new Date('2026-12-18T14:00:00Z'), new Date('2026-12-20T19:00:00Z'), 'America/New_York');
    expect(w?.map((d) => [d.startsAt.toISOString(), d.endsAt.toISOString()])).toEqual([
      ['2026-12-18T14:00:00.000Z', '2026-12-18T19:00:00.000Z'],
      ['2026-12-19T14:00:00.000Z', '2026-12-19T19:00:00.000Z'],
      ['2026-12-20T14:00:00.000Z', '2026-12-20T19:00:00.000Z'],
    ]);
  });

  it('does not derive days for one-day, date-only or very long sales', () => {
    expect(deriveDailyWindows(new Date('2026-12-18T14:00:00Z'), new Date('2026-12-18T19:00:00Z'), 'America/New_York')).toBeNull();
    expect(deriveDailyWindows(new Date('2026-12-18T00:00:00Z'), new Date('2026-12-20T00:00:00Z'), 'America/New_York')).toBeNull();
    expect(deriveDailyWindows(new Date('2026-12-01T14:00:00Z'), new Date('2026-12-30T19:00:00Z'), 'America/New_York')).toBeNull();
  });

  // Midnight UTC on March 13 is 7 PM in Detroit, and 23:59:59 UTC on the 15th is 7:59 PM once the clocks have changed on the 14th.
  it.each(['America/Detroit', 'America/Los_Angeles', 'UTC'])('days with no time are one all-day event, clock change or not (%s)', async (zone) => {
    const sale = { id: 's1', startDate: new Date('2027-03-13T00:00:00Z'), endDate: new Date('2027-03-15T23:59:59Z'), state: 'MI', sourceName: null };
    const r = await resolveSaleDays(sale, zone);
    expect(r.source).toBe('single');
    expect(r.days).toEqual([{ startsAt: sale.startDate, endsAt: sale.endDate }]);
    const ics = buildSaleIcs({ ...sale, title: 'Yard sale', days: r.days, dayOnly: true } as any, { frontendUrl: 'https://finda.sale', includeWatermark: false });
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(ics).toContain('DTSTART;VALUE=DATE:20270313\r\nDTEND;VALUE=DATE:20270316');
  });

  it('a sale with real hours still gets one window per day across the clock change', () => {
    const w = deriveDailyWindows(new Date('2027-03-13T14:00:00Z'), new Date('2027-03-14T20:00:00Z'), 'America/Detroit');
    expect(w?.map((d) => d.startsAt.toISOString())).toEqual(['2027-03-13T14:00:00.000Z', '2027-03-14T13:00:00.000Z']);
  });

  it('cleans input: sorts, drops bad, overlapping and over-24h windows', () => {
    const out = sanitizeSaleDays([
      { startsAt: '2026-12-19T14:00:00Z', endsAt: '2026-12-19T21:00:00Z' },
      { startsAt: '2026-12-18T14:00:00Z', endsAt: '2026-12-18T18:00:00Z' },
      { startsAt: 'nope', endsAt: '2026-12-18T18:00:00Z' },
      { startsAt: '2026-12-19T15:00:00Z', endsAt: '2026-12-19T16:00:00Z' },
      { startsAt: '2026-12-21T10:00:00Z', endsAt: '2026-12-22T12:00:00Z' },
    ]);
    expect(out.map((d) => d.startsAt.toISOString())).toEqual(['2026-12-18T14:00:00.000Z', '2026-12-19T14:00:00.000Z']);
    expect(sanitizeSaleDays('x')).toEqual([]);
  });

  it('resolves to derived days when none are stored, and single for an ongoing sale', async () => {
    const sale = { id: 's1', startDate: new Date('2026-12-18T14:00:00Z'), endDate: new Date('2026-12-20T19:00:00Z'), state: 'NJ', sourceName: null };
    const r = await resolveSaleDays(sale, null);
    expect(r.source).toBe('derived');
    expect(r.days).toHaveLength(3);
    expect(r.timeZone).toBe('America/New_York');
    expect((await resolveSaleDays({ ...sale, isOngoing: true }, null)).source).toBe('single');
    // An import never said that every day has these hours. The hours of each day, when it did give them, are kept.
    const imported = { ...sale, sourceName: 'FacebookEvents' };
    expect(await resolveSaleDays(imported, null)).toMatchObject({ source: 'single', days: [{ startsAt: sale.startDate, endsAt: sale.endDate }] });
    expect(await resolveSaleDays(imported, null, r.days)).toMatchObject({ source: 'explicit', days: r.days });
  });
});
