/**
 * When a sale's street address opens: midnight at the sale on the day before it starts (lib/saleLocationPrivacy.ts).
 * A field that is missing may open it later, never earlier.
 */
import { getSaleAddressGate, GatedSaleDates } from '../lib/saleLocationPrivacy';
import { messageSaleLocation } from '../lib/messageSaleLocation';

const HOUR = 3600000;
/** The first hour, in UTC, at which a signed-in shopper sees the address. */
function opensAt(sale: GatedSaleDates, organizerTimeZone: string | null = null): string {
  const start = new Date(sale.startDate as string).getTime();
  for (let t = start - 72 * HOUR; t <= start + 48 * HOUR; t += HOUR) {
    const gate = getSaleAddressGate(sale, organizerTimeZone, true, new Date(t));
    const message = messageSaleLocation({ ...sale, address: '12 Oak St' }, organizerTimeZone, true, new Date(t));
    expect(message.visible).toBe(gate.visible);
    if (gate.visible) return new Date(t).toISOString().slice(0, 13);
  }
  return 'never';
}

const timed = (startDate: string, endDate: string, state: string): GatedSaleDates => ({ startDate, endDate, state, sourceName: null });
const nineAmDetroit = timed('2027-01-02T14:00:00Z', '2027-01-02T20:00:00Z', 'MI');
// Friday January 1, 7 PM, to Saturday 7 PM: midnight UTC at both ends
const sevenPmDetroit = timed('2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', 'MI');
const saturdayOnly = { startDate: '2027-01-02T00:00:00Z', endDate: '2027-01-02T23:59:59Z', sourceName: 'Facebook Events' };

it.each<[string, GatedSaleDates, string | null, string]>([
  ['9 AM Saturday in Detroit', nineAmDetroit, null, '2027-01-01T05'],
  ['7 PM Friday in Detroit, winter', sevenPmDetroit, 'America/Detroit', '2026-12-31T05'],
  ['9 AM Saturday in California, no organizer zone', timed('2027-01-02T17:00:00Z', '2027-01-02T23:00:00Z', 'CA'), null, '2027-01-01T08'],
  ['9 AM Saturday in Hawaii, no organizer zone', timed('2027-01-02T19:00:00Z', '2027-01-03T02:00:00Z', 'HI'), null, '2027-01-01T10'],
  ['organizer zone over the state', timed('2027-01-02T17:00:00Z', '2027-01-02T23:00:00Z', 'MI'), 'America/Los_Angeles', '2027-01-01T08'],
  // The organizer's zone and the state's differ: the later start day, and midnight must have passed in both.
  ['Detroit organizer, 9 AM Saturday in California', timed('2027-01-02T17:00:00Z', '2027-01-02T23:00:00Z', 'CA'), 'America/Detroit', '2027-01-01T08'],
  ['Detroit organizer, 9 AM Saturday in Hawaii', timed('2027-01-02T19:00:00Z', '2027-01-03T02:00:00Z', 'HI'), 'America/Detroit', '2027-01-01T10'],
  ['Detroit organizer, a Saturday with no time in Hawaii', { ...saturdayOnly, state: 'HI' }, 'America/Detroit', '2027-01-01T10'],
  ['Los Angeles organizer, 12:30 AM Saturday in Michigan', timed('2027-01-02T05:30:00Z', '2027-01-02T20:00:00Z', 'MI'), 'America/Los_Angeles', '2027-01-01T08'],
  ['Detroit organizer, 9 PM Friday in California', timed('2027-01-02T05:00:00Z', '2027-01-02T08:00:00Z', 'CA'), 'America/Detroit', '2027-01-01T08'],
  ['a bad organizer zone falls back to the state', timed('2027-01-02T17:00:00Z', '2027-01-02T23:00:00Z', 'CA'), 'Not/AZone', '2027-01-01T08'],
  ['a Saturday with no time in Michigan', { ...saturdayOnly, state: 'MI' }, null, '2027-01-01T05'],
  ['a Saturday with no time in California', { ...saturdayOnly, state: 'CA' }, null, '2027-01-01T08'],
  ['GarageSaleFinder, midnight at both ends', { ...saturdayOnly, endDate: '2027-01-02T00:00:00Z', sourceName: 'GarageSaleFinder', state: 'MI' }, null, '2027-01-01T05'],
])('opens at midnight on the day before: %s', (_name, sale, zone, expected) => {
  expect(opensAt(sale, zone)).toBe(expected);
});

it.each<[string, GatedSaleDates]>([
  ['endDate', { ...sevenPmDetroit, endDate: undefined }],
  ['endDate (null)', { ...sevenPmDetroit, endDate: null }],
  ['sourceName', { ...sevenPmDetroit, sourceName: undefined }],
])('without %s a midnight start counts as a day, which opens later', (_name, sale) => {
  expect(opensAt(sale)).toBe('2027-01-01T05');
});

it('an organizer zone never opens it earlier than the state alone', () => {
  for (const state of ['MI', 'CA', 'HI', 'GU']) {
    for (const startDate of ['2027-01-02T00:00:00Z', '2027-01-02T05:30:00Z', '2027-01-02T17:00:00Z', '2027-03-15T03:00:00Z']) {
      const sale = timed(startDate, new Date(Date.parse(startDate) + 5 * HOUR).toISOString(), state);
      for (const zone of ['America/Detroit', 'America/Los_Angeles', 'Pacific/Honolulu', 'Pacific/Guam']) {
        expect(opensAt(sale, zone) >= opensAt(sale)).toBe(true);
      }
    }
  }
});

it('without a state or organizer zone it opens no earlier than with them', () => {
  for (const sale of [nineAmDetroit, sevenPmDetroit, timed('2027-01-02T17:00:00Z', '2027-01-02T23:00:00Z', 'CA'), timed('2027-01-02T19:00:00Z', '2027-01-03T02:00:00Z', 'HI')]) {
    expect(opensAt({ ...sale, state: undefined }) >= opensAt(sale)).toBe(true);
  }
});
