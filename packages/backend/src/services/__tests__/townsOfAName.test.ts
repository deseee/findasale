/** The two questions the repair of imported sales asks the map service (jobs/importedPlaceRepairJob.ts). */
const search = jest.fn();
class NominatimUnavailableError extends Error {}
jest.mock('../nominatimClient', () => ({ ...jest.requireActual('../nominatimClient'), searchNominatim: (...a: unknown[]) => search(...a), NominatimUnavailableError }));

import { townAbroad, townsNamed } from '../geocodingService';

const hit = (name: string, address: Record<string, string>, over = {}) => ({ class: 'boundary', type: 'administrative', name, lat: '1.5', lon: '2.5', display_name: `${name}, somewhere`, address, ...over });
beforeEach(() => {
  search.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

it('gives every town of exactly that name, with its state and whether it is a city', async () => {
  search.mockResolvedValue([
    hit('Fredericksburg', { city: 'Fredericksburg', state: 'Virginia', country_code: 'us' }),
    hit('Fredericksburg', { hamlet: 'Fredericksburg', county: 'Lebanon County', state: 'Pennsylvania', country_code: 'us' }, { class: 'place', type: 'hamlet' }),
    hit('Fredericksburg Road', { road: 'Fredericksburg Road', state: 'Texas', country_code: 'us' }, { class: 'highway' }),
    hit('North Fredericksburg', { city: 'North Fredericksburg', state: 'Texas', country_code: 'us' }),
  ]);
  expect(await townsNamed('Fredericksburg')).toEqual([{ state: 'VA', lat: 1.5, lng: 2.5, isCity: true }, { state: 'PA', lat: 1.5, lng: 2.5, isCity: false }]);
  expect(search.mock.calls[0]).toEqual([expect.objectContaining({ city: 'Fredericksburg', countrycodes: 'us,ca' }), 'job']);
});

it('finds the town abroad with the same state code, by its ISO code or its name', async () => {
  const perth = { city: 'Perth', state: 'Western Australia', country: 'Australia', country_code: 'au' };
  search.mockResolvedValue([
    hit('Perth', { city: 'Perth', state: 'Scotland', country_code: 'gb', 'ISO3166-2-lvl4': 'GB-SCT' }),
    hit('Perth', { town: 'Perth', state: 'Ontario', country_code: 'ca', 'ISO3166-2-lvl4': 'CA-ON' }),
    hit('Perth', { ...perth, 'ISO3166-2-lvl4': 'AU-WA' }),
  ]);
  expect(await townAbroad('Perth', 'WA')).toEqual({ country: 'AU', displayName: 'Perth, somewhere' });
  expect(await townAbroad('Perth', 'ON')).toBeUndefined(); // that one is in Canada
  expect(await townAbroad('Perth', 'MI')).toBeUndefined();
  search.mockResolvedValue([hit('Perth', perth)]);
  expect(await townAbroad('Perth', 'WA')).toMatchObject({ country: 'AU' });
});

it('says so when it could not ask', async () => {
  search.mockRejectedValue(new NominatimUnavailableError('busy'));
  expect(await townsNamed('Perth')).toBeNull();
  expect(await townAbroad('Perth', 'WA')).toBeNull();
});
