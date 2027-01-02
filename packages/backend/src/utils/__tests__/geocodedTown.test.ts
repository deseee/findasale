/** Which town an OpenStreetMap answer gives: "Paw Paw Township" became the city, address and city page of a sale in Paw Paw. */
import { geocodedTown, openQuestion, townshipName, type GeocodedAddress } from '../geocodedTown';

const PAW_PAW: GeocodedAddress = { road: 'East Michigan Avenue', town: 'Paw Paw Township', state: 'Michigan', postcode: '49079' };
const CLINTON: GeocodedAddress = { road: 'Clinton River Road', town: 'Clinton Township', state: 'Michigan', postcode: '48035' };

it.each([
  ['Paw Paw Township', 'Paw Paw'], ['Township of Paw Paw', 'Paw Paw'], ['Charter Township of Clinton', 'Clinton'],
  ['Clinton Charter Township', 'Clinton'], ['Ada Twp.', 'Ada'], ['Township', null], ['Paw Paw', null], ['Townshend', null], [undefined, null],
])('townshipName(%s) is %s', (place, name) => expect(townshipName(place)).toBe(name));

it('a city, town or village goes before a township, whatever was typed', () => {
  expect(geocodedTown({ town: 'Paw Paw Township', village: 'Paw Paw' })).toBe('Paw Paw');
  expect(geocodedTown({ city: 'Ada Township', town: 'Grand Rapids' }, '5 Main St, Ada, MI')).toBe('Grand Rapids');
  expect(geocodedTown({ municipality: 'Paw Paw Township', city: 'Kalamazoo' })).toBe('Kalamazoo');
});

it.each([
  '219 E Michigan Ave, Paw Paw, MI', '219 E Michigan Ave, paw paw', '219 E Michigan Ave, Paw Paw, Michigan 49079, USA', '219 E Michigan Ave, Paw Paw, Mich.',
  '219 e michigan ave paw paw mi', '219 East Michigan Avenue Paw Paw MI 49079-1234', 'Paw Paw, MI',
])('typed "%s" is Paw Paw', (typed) => {
  for (const name of ['Paw Paw Township', 'Charter Township of Paw Paw']) {
    expect(geocodedTown({ ...PAW_PAW, town: name }, typed)).toBe('Paw Paw');
    expect(geocodedTown({ ...PAW_PAW, town: undefined, municipality: name }, typed)).toBe('Paw Paw');
  }
});

it('a township that was typed, or that nothing speaks against, keeps its name', () => {
  for (const typed of ['1 Clinton River Rd, Clinton Township, MI', '1 Clinton River Rd, Clinton Twp, MI 48035', '1 clinton river rd clinton twp mi', '1 Clinton River Rd', '']) {
    expect(geocodedTown(CLINTON, typed)).toBe('Clinton Township');
  }
  expect(geocodedTown(CLINTON, '1 Clinton River Rd, Clinton, MI')).toBe('Clinton');
});

it('a street called like the township is not the town', () => {
  expect(geocodedTown(CLINTON, '100 Clinton')).toBe('Clinton Township');
  expect(geocodedTown({ ...CLINTON, road: 'North Clinton Street' }, '100 north clinton')).toBe('Clinton Township');
  expect(geocodedTown({ ...CLINTON, road: 'Big Clinton Road' }, '100 big clinton rd')).toBe('Clinton Township');
});

it('the postal name decides what the typed text leaves open, and only that', () => {
  expect(geocodedTown(PAW_PAW, '219 E Michigan Ave', 'Paw Paw')).toBe('Paw Paw');
  expect(geocodedTown(PAW_PAW, '219 E Michigan Ave, Paw Paw Township, MI', 'Paw Paw')).toBe('Paw Paw Township');
  expect(openQuestion(PAW_PAW, '219 E Michigan Ave, Paw Paw, MI')).toBeNull();
  expect(openQuestion({ town: 'Troy' }, '')).toBeNull();
  expect(openQuestion({ town: 'Antwerp Township', state: 'Michigan' }, '5 Main St, Mattawan, MI 49071')).toEqual({ township: 'Antwerp Township', name: 'Antwerp', typedTown: 'mattawan' });
});

it('places without any of these', () => {
  expect(geocodedTown({ hamlet: 'Glendale' })).toBe('Glendale');
  expect(geocodedTown({ town: 'Waverly Township', hamlet: 'Glendale' }, '5 Main St, Glendale, MI')).toBe('Glendale');
  expect(geocodedTown({})).toBe('');
});
