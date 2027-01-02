/** A listing's own ZIP code outweighs a pin, a name or a postcode read out of its text. */
import { nonUsCaReason } from '../services/scraper/countryGuard';
import { placeOfListing, type Towns } from '../services/scraper/importedPlace';

const TEXAS = { state: 'TX', lat: 32.78, lng: -96.8 };
const OHIO = { state: 'OH', lat: 39.96, lng: -82.99 };
/** "Westfield" exists in Ohio only, as far as the map knows. */
const towns: Towns = {
  complete: true,
  find: async (_city, state) => (state === 'OH' ? OHIO : null),
  named: async () => [OHIO],
};

describe('a ZIP code in the sale’s own state', () => {
  const inOhio = { lat: OHIO.lat, lng: OHIO.lng };

  it('keeps it there when the pin points at another state', async () => {
    const got = await placeOfListing({ city: 'Westfield', state: 'TX', zip: '75001', ...inOhio }, towns);
    expect(got).toMatchObject({ state: 'TX', dropPin: false });
  });

  it('without one the pin still moves it', async () => {
    const got = await placeOfListing({ city: 'Westfield', state: 'TX', ...inOhio }, towns);
    expect(got).toMatchObject({ state: 'OH' });
  });

  it('keeps a far pin from moving a known town', async () => {
    const both: Towns = { ...towns, find: async (_c, state) => (state === 'TX' ? TEXAS : OHIO) };
    const got = await placeOfListing({ city: 'Westfield', state: 'TX', address: '1 Main St, Westfield, TX 75001', ...inOhio }, both);
    expect(got).toMatchObject({ state: 'TX' });
  });
});

describe('Australia in the text', () => {
  const us = { city: 'San Antonio', state: 'TX' };

  it.each([
    'SA 2027 SPRING SALE',
    'Estate sale: everything from the sa 1950s',
    'Moving sale, act 2027 prices',
    'Vic 1920 radio collection',
  ])('does not turn away a US sale called "%s"', (title) => {
    expect(nonUsCaReason({ ...us, title })).toBeNull();
  });

  it('does not turn away a sale with a US ZIP code over letters that look like a postcode', () => {
    expect(nonUsCaReason({ ...us, zip: '78205', address: '12 Alamo Plaza, SA 2000' })).toBeNull();
  });

  it.each([
    { city: 'Perth', state: 'WA', title: 'Yard sale Perth, WA 6000' },
    { city: 'Perth', state: 'WA', address: '3 Hay St, Perth WA 6000' },
    { city: 'Perth', state: 'WA', placeText: 'Perth, Western Australia' },
    { city: 'Adelaide', state: 'WA', address: '3 King William St, Adelaide SA 5000' },
  ])('still turns an Australian one away: %j', (listing) => {
    expect(nonUsCaReason(listing)).toContain('Australia');
  });
});
