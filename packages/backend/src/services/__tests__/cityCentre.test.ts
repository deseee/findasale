const saleFindMany = jest.fn();
const coord = { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() };
jest.mock('../../lib/prisma', () => ({ prisma: { sale: { findMany: (...a: unknown[]) => saleFindMany(...a) }, cityCoordinate: coord } }));
const geocode = jest.fn();
jest.mock('../geocodingService', () => ({
  ...jest.requireActual('../geocodingService'),
  geocodeCityStateWithStatus: (...a: unknown[]) => geocode(...a),
}));

import { pickCityHit, otherWaysToWrite, CHECKED_PLACE_SOURCE, checkedPlaceWhere } from '../geocodingService';
import { recheckSavedCity, resolveCityCentre } from '../cityCentreService';

const hit = (cls: string, name: string, state: string, cc = 'us', extra = {}) => ({
  class: cls, name, lat: '1', lon: '2', display_name: `${name}, ${state}`, address: { state, country_code: cc }, ...extra,
});

describe('pickCityHit', () => {
  // The answers Nominatim gave on 2026-12-27.
  it('refuses a street, waterfall or station that shares the name', () => {
    expect(pickCityHit([hit('highway', 'Zaragoza Way', 'Arkansas')], 'Zaragoza', 'AR', 'us')).toBeNull();
    expect(pickCityHit([hit('waterway', 'Tijuana Donkey Show', 'British Columbia', 'ca')], 'Tijuana', 'BC', 'ca')).toBeNull();
    expect(pickCityHit([hit('railway', 'Miami', 'Florida')], 'Miami', 'FL', 'us')).toBeNull();
  });

  it.each([['Miami Miami', 'Miami', 'FL', 'Florida'], ['Doral Miami', 'Doral', 'FL', 'Florida'], ['Phoenix Phoenix', 'Phoenix', 'AZ', 'Arizona'], ['Zaragoza', 'Arkansas', 'AR', 'Arkansas']])(
    'refuses %s for %s', (asked, name, code, state) => {
      expect(pickCityHit([hit('boundary', name, state)], asked, code, 'us')).toBeNull();
    });

  it.each([['St Louis', 'Saint Louis', 'MO', 'Missouri'], ['Howell', 'Howell Township', 'NJ', 'New Jersey'], ['Howell Township', 'Howell', 'NJ', 'New Jersey'], ['New York City', 'New York', 'NY', 'New York'],
    ['Ofallon', "O'Fallon", 'MO', 'Missouri'], ['Mclean', 'McLean', 'VA', 'Virginia'], ['Coeur Dalene', "Coeur d'Alene", 'ID', 'Idaho'], ['Winston Salem', 'Winston-Salem', 'NC', 'North Carolina'],
    ['Nashville', 'Nashville-Davidson', 'TN', 'Tennessee'], ['Kansas City', 'Kansas City', 'KS', 'Kansas']])(
    'accepts %s for %s', (asked, name, code, state) => {
      expect(pickCityHit([hit('boundary', name, state)], asked, code, 'us')?.name).toBe(name);
    });

  it('reads past a street to the town behind it, prefers the full name, and knows other names on file', () => {
    expect(pickCityHit([hit('highway', 'Burton Road', 'Michigan'), hit('boundary', 'Burton', 'Michigan')], 'Burton', 'MI', 'us')?.name).toBe('Burton');
    expect(pickCityHit([hit('boundary', 'Kansas', 'Kansas'), hit('place', 'Kansas City', 'Kansas')], 'Kansas City', 'KS', 'us')?.name).toBe('Kansas City');
    expect(pickCityHit([hit('boundary', 'San Buenaventura', 'California', 'us', { namedetails: { alt_name: 'Ventura' } })], 'Ventura', 'CA', 'us')).not.toBeNull();
    expect(pickCityHit([hit('boundary', 'Montréal', 'Québec', 'ca')], 'Montreal', 'QC', 'ca')).not.toBeNull();
    expect(pickCityHit([hit('boundary', 'Springfield', 'Illinois')], 'Springfield', 'MO', 'us')).toBeNull();
    expect(pickCityHit(undefined, 'X', 'MI', 'us')).toBeNull();
  });
});

it.each([
  ['Ofallon', ["O'Fallon"]],
  ['Coeur Dalene', ["Coeur D'Alene", 'Coeurdalene']],
  ['Mc Leansville', ['McLeansville']],
  ['Mc Calla', ['McCalla']],
  ['Beaver Creek', ['Beavercreek']],
  ['Desplaines', ["D'Esplaines", 'Des Plaines']],
  ['South Brunswick Township', ['South Brunswick']],
  ['Township Of Edison', ['Edison']],
  ['Charter Township Of Kalamazoo', ['Kalamazoo']], // what counts as a township is the rule of utils/geocodedTown.ts
  ['Troy', []],
])('asks for %s as %p when the geocoder does not know it', (city, spellings) => {
  expect(otherWaysToWrite(city)).toEqual(spellings);
});

it.each([
  ['Mc Donald', 'McDonald', 'TN', 'Tennessee'], ['Beaver Creek', 'Beavercreek', 'OH', 'Ohio'], ['Desplaines', 'Des Plaines', 'IL', 'Illinois'],
  ['South Brunswick Township', 'South Brunswick', 'NJ', 'New Jersey'],
])('takes %s for %s, and no other town', (asked, name, code, state) => {
  expect(pickCityHit([hit('boundary', name, state)], asked, code, 'us')?.name).toBe(name);
  for (const other of ['Beaver', 'Creek', 'Brunswick', 'North Brunswick', 'Plaines', 'Donald', 'Mc']) {
    expect(pickCityHit([hit('boundary', other, state)], asked, code, 'us')).toBeNull();
  }
});

describe('cityCentreService', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    saleFindMany.mockResolvedValue([]);
  });
  const place = { lat: 1, lng: 2, displayName: 'x', source: CHECKED_PLACE_SOURCE };

  it('drops an unchecked row for a place that does not exist and has no listing', async () => {
    geocode.mockResolvedValue({ result: null, status: 'not_found' });
    expect(await recheckSavedCity('zaragoza-ar', 'Zaragoza', 'AR')).toBe('dropped');
    expect(coord.deleteMany).toHaveBeenCalledWith({ where: { slug: 'zaragoza-ar', NOT: checkedPlaceWhere } });
  });

  it('keeps a row whose name has a listing of its own, without asking the geocoder', async () => {
    saleFindMany.mockResolvedValue([{ city: 'Troy' }, { city: "O'Fallon" }]);
    expect(await recheckSavedCity('ofallon-mo', 'Ofallon', 'MO')).toBe('kept');
    expect(geocode).not.toHaveBeenCalled();
    expect(coord.deleteMany).not.toHaveBeenCalled();
    expect(saleFindMany.mock.calls[0][0].where).toMatchObject({ deletedAt: null });
  });

  it('keeps the row when the geocoder is down', async () => {
    geocode.mockResolvedValue({ result: null, status: 'error' });
    expect(await recheckSavedCity('troy-mi', 'Troy', 'MI')).toBe('skipped');
    expect(coord.deleteMany).not.toHaveBeenCalled();
  });

  it('serves an unchecked row at once and checks it behind the scenes, and leaves a checked one alone', async () => {
    coord.findUnique.mockResolvedValue({ lat: 5, lng: 6, source: 'nominatim-structured' });
    geocode.mockResolvedValue({ result: place, status: 'ok' });
    expect(await resolveCityCentre('troy-mi', 'Troy', 'MI')).toEqual({ centroid: { lat: 5, lng: 6 }, geocoderStatus: 'ok' });
    await new Promise((r) => setTimeout(r, 10));
    expect(coord.upsert).toHaveBeenCalledTimes(1);

    geocode.mockClear();
    coord.findUnique.mockResolvedValue({ lat: 1, lng: 2, source: CHECKED_PLACE_SOURCE });
    await resolveCityCentre('troy-mi', 'Troy', 'MI');
    await new Promise((r) => setTimeout(r, 10));
    expect(geocode).not.toHaveBeenCalled();
  });

  it('says not found for a made-up city, but never for one with a listing', async () => {
    coord.findUnique.mockResolvedValue(null);
    geocode.mockResolvedValue({ result: null, status: 'not_found' });
    expect((await resolveCityCentre('miami-miami-fl', 'Miami Miami', 'FL')).geocoderStatus).toBe('not_found');
    saleFindMany.mockResolvedValue([{ city: 'Burnabt' }]);
    expect(await resolveCityCentre('burnabt-bc', 'Burnabt', 'BC')).toEqual({ centroid: null, geocoderStatus: 'ok' });
  });
});
