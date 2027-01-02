/** Where an imported listing really is: the names and states that had wrong city pages on 2026-12-30. */
jest.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { milesBetween, onlyStateWith, placeOfListing, stateOfZip, type Towns } from '../importedPlace';
import { deriveCityStateFromDisplay, deriveCityStateFromTitle } from '../sources/facebook-address';

const TOWNS: Record<string, [string, number, number][]> = {
  'Fort Myers': [['FL', 26.64, -81.87]],
  'Upper Marlboro': [['MD', 38.82, -76.75]],
  Fredericksburg: [['VA', 38.3, -77.46], ['TX', 30.28, -98.87], ['PA', 40.44, -76.43]],
  Springfield: [['IL', 39.8, -89.65], ['MO', 37.21, -93.29], ['MA', 42.1, -72.59]],
  Klondike: [['WI', 44.6, -88.2]],
  Texarkana: [['TX', 33.43, -94.05], ['AR', 33.44, -94.04]],
  Carlsbad: [['CA', 33.16, -117.35], ['NM', 32.42, -104.23]],
  'West Palm Beach': [['FL', 26.71, -80.06]],
};
const towns = (complete: boolean, known = TOWNS): Towns => {
  const named = async (city: string) => (known[city] ?? []).map(([state, lat, lng]) => ({ state, lat, lng, isCity: city !== 'Klondike' }));
  return { complete, named, find: async (city, state) => (await named(city)).find((t) => t.state === state) ?? null };
};
const place = async (listing: any, complete = true, known = TOWNS) => {
  const p = await placeOfListing({ zip: null, address: '', title: '', lat: null, lng: null, ...listing }, towns(complete, known));
  return `${p.city}, ${p.state}${p.known ? '' : ' ?'}${p.dropPin ? ' (pin dropped)' : ''}`;
};

it('reads the state of a ZIP code', () => {
  expect(['49079', '33901-1234', '20774', '10027', '99501', '96910', '09012', 'K1A 0B1', '6082', '', null].map((z) => stateOfZip(z)))
    .toEqual(['MI', 'FL', 'MD', 'NY', 'AK', 'GU', null, null, null, null, null]);
});

it('takes the pieces of an address off a town', async () => {
  expect(await place({ city: 'Suite 101 Carlsbad', state: 'CA' }, false)).toBe('Carlsbad, CA');
  expect(await place({ city: 'Boulevard West Palm Beach', state: 'FL' })).toBe('West Palm Beach, FL');
});

it('takes the state from the ZIP code, the address or the coordinates, not from the city the importer searched around', async () => {
  expect(await place({ city: 'Fort Myers', state: 'TX', zip: '33901' })).toBe('Fort Myers, FL');
  expect(await place({ city: 'Fort Myers', state: 'TX', zip: '33901' }, false)).toBe('Fort Myers, FL');
  expect(await place({ city: 'Fort Myers', state: 'TX', address: '12 Palm Ave, Fort Myers, FL 33901' })).toBe('Fort Myers, FL');
  expect(await place({ city: 'Upper Marlboro', state: 'DC', lat: 38.8, lng: -76.7 })).toBe('Upper Marlboro, MD');
  expect(await place({ city: 'Springfield', state: 'MO', address: '1 Main St, Springfield, IL 62701', zip: '62701' })).toBe('Springfield, IL');
});

it('moves nothing without evidence, or to a state that has no such town', async () => {
  expect(await place({ city: 'Fort Myers', state: 'TX' })).toBe('Fort Myers, TX ?');
  expect(await place({ city: 'Fort Myers', state: 'TX', zip: '49079' })).toBe('Fort Myers, TX ?');
  expect(await place({ city: 'Springfield', state: 'MO', zip: '62701' })).toBe('Springfield, MO'); // a ZIP code alone may be the seller's
  expect(await place({ city: 'Springfield', state: 'MO', lat: 37.2, lng: -93.3, zip: '65801' })).toBe('Springfield, MO');
});

it('leaves a town we only have not met yet where it is: Texarkana is in Texas and in Arkansas', async () => {
  const arkansasOnly = { Texarkana: [TOWNS.Texarkana[1]] };
  expect(await place({ city: 'Texarkana', state: 'TX', lat: 33.42, lng: -94.06 }, false, arkansasOnly)).toBe('Texarkana, TX ?');
  expect(await place({ city: 'Texarkana', state: 'TX', lat: 33.42, lng: -94.06 })).toBe('Texarkana, TX');
});

it('drops coordinates that contradict the ZIP code', async () => {
  expect(await place({ city: 'Fort Myers', state: 'TX', zip: '33901', lat: 32.78, lng: -96.8 })).toBe('Fort Myers, FL (pin dropped)');
});

it('goes by the name alone only when one state, or one across the line, has it', async () => {
  const only = async (city: string, state: string) => (await onlyStateWith(city, state, towns(true)))?.state ?? null;
  expect(await only('Fort Myers', 'TX')).toBe('FL');
  expect(await only('Upper Marlboro', 'DC')).toBe('MD');
  expect(await only('Fredericksburg', 'DC')).toBe('VA');
  expect(await only('Springfield', 'OH')).toBeNull();
  expect(await only('Nowhere', 'OH')).toBeNull();
  expect(await only('Klondike', 'TX')).toBeNull(); // a hamlet in Wisconsin; the one in Texas may not be on the map
  expect(await only('Klondike', 'MN')).toBe('WI');
});

it('measures miles', () => {
  expect(Math.round(milesBetween({ lat: 41.88, lng: -87.63 }, { lat: 42.33, lng: -83.05 }))).toBeGreaterThan(230);
});

describe('Facebook', () => {
  it('knows Perth, WA, Australia is not in Washington', () => {
    expect(deriveCityStateFromDisplay('Perth, WA, Australia')).toBeNull();
    expect(deriveCityStateFromDisplay('Mount Helena WA 6082')).toBeNull();
    expect(deriveCityStateFromDisplay('Seattle, WA')).toMatchObject({ city: 'Seattle', state: 'WA' });
    expect(deriveCityStateFromDisplay('6100 6th Ave, Tacoma, WA 98406')).toMatchObject({ city: 'Tacoma', state: 'WA' });
  });
  it('finds the town behind a suite', () => {
    expect(deriveCityStateFromDisplay('2011 Palomar Airport Rd, Suite 101 Carlsbad, CA')).toMatchObject({ city: 'Carlsbad', state: 'CA' });
  });
  it('does not take a street for the town in a title', () => {
    expect(deriveCityStateFromTitle('Yard sale 5th Avenue Philadelphia, PA')).toMatchObject({ city: 'Philadelphia', state: 'PA' });
    expect(deriveCityStateFromTitle('Estate Sale Grand Rapids, MI')).toMatchObject({ city: 'Grand Rapids', state: 'MI' });
  });
});
