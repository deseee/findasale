/**
 * How a sale's dates are read: the day at the sale, and no time when the listing never had one. The website has its own
 * copy (packages/frontend/lib/saleDates.ts); its test runs both on the same sales.
 */
import {
  datesAreDayOnly,
  formatSaleDate,
  formatSaleDateTime,
  formatSaleTime,
  saleDateFields,
  saleIsoDate,
  withSaleDateFields,
} from '../utils/saleTimeZone';

const sale = (startDate: string, endDate: string, sourceName: string | null = null, state = 'MI') => ({
  startDate: new Date(startDate), endDate: new Date(endDate), sourceName, state,
});

describe('datesAreDayOnly', () => {
  it.each([
    ['7 PM to 7 PM in a Detroit winter, made on the site', '2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', null, false],
    ['8 PM to 8 PM in a Detroit summer, made on the site', '2027-07-03T00:00:00Z', '2027-07-04T00:00:00Z', null, false],
    ['Facebook event with an end 24 h later', '2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', 'Facebook Events', false],
    ['EstateSales.NET instants', '2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', 'EstateSalesNet', false],
    ['GarageSaleFinder days', '2027-01-02T00:00:00Z', '2027-01-03T23:59:59Z', 'GarageSaleFinder', true],
    ['GarageSaleFinder days stored before the end was moved', '2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', 'GarageSaleFinder', true],
    ['GarageSaleFinder page with times', '2027-01-02T14:00:00Z', '2027-01-02T21:00:00Z', 'GarageSaleFinder', false],
    ['dates sent without a time', '2027-01-02T00:00:00Z', '2027-01-03T23:59:59Z', null, true],
  ])('%s', (_name, start, end, source, expected) => {
    expect(datesAreDayOnly(sale(start, end, source))).toBe(expected);
  });
});

it('writes the day and time at the sale', () => {
  const winter = sale('2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z');
  expect(formatSaleDateTime(winter, 'startDate')).toBe('Fri, Jan 1, 7:00 PM');
  expect(formatSaleDate(winter, 'endDate')).toBe('Sat, Jan 2');
  expect(formatSaleDateTime(sale('2027-07-03T00:00:00Z', '2027-07-04T00:00:00Z', null, 'CA'), 'startDate')).toBe('Fri, Jul 2, 5:00 PM');
  expect(formatSaleDate({ ...winter, organizer: { timezone: 'Pacific/Guam' } }, 'startDate')).toBe('Sat, Jan 2');
  const days = sale('2027-01-02T00:00:00Z', '2027-01-03T23:59:59Z', 'GarageSaleFinder');
  expect(formatSaleDateTime(days, 'startDate')).toBe('Sat, Jan 2');
  expect(formatSaleTime(days, 'endDate')).toBe('');
  expect(saleIsoDate(days, 'endDate')).toBe('2027-01-03');
  expect(saleIsoDate(winter, 'startDate')).toBe('2027-01-01T19:00:00-05:00');
});

describe('fields in answers', () => {
  it('leaves the flag out when the query did not select sourceName, so the page uses its own rule', () => {
    const { sourceName: _left, ...row } = sale('2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z');
    expect(saleDateFields(row)).toEqual({ saleTimeZone: 'America/Detroit' });
  });

  it('never sends sourceName or the zone of the organizer', () => {
    const row = { id: 's1', ...sale('2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', 'GarageSaleFinder') };
    const out = withSaleDateFields({ ...row, organizer: { id: 'o1', timezone: 'America/Chicago' } });
    expect(out).toEqual({
      id: 's1', state: 'MI', startDate: row.startDate, endDate: row.endDate,
      organizer: { id: 'o1' }, saleTimeZone: 'America/Chicago', datesAreDayOnly: true,
    });
    expect(withSaleDateFields({ ...row, organizer: { timezone: null } })).not.toHaveProperty('organizer');
  });
});
