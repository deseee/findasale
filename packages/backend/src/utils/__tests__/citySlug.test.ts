import fs from 'fs';
import path from 'path';
import { canonicalCitySlug, citySpellings, normalizeCitySlug, otherSlugSpellings } from '../citySlug';

const cases: Array<[string, string, string]> = [
  ['Saint Louis', 'MO', 'st-louis-mo'], ['St. Louis', 'mo', 'st-louis-mo'], ['ST LOUIS', 'MO', 'st-louis-mo'], ['East Saint Louis', 'IL', 'east-st-louis-il'],
  ['Port Saint Lucie', 'FL', 'port-st-lucie-fl'], ['Sault Sainte Marie', 'MI', 'sault-ste-marie-mi'], ['Sault Ste. Marie', 'MI', 'sault-ste-marie-mi'],
  ['Ft. Worth', 'TX', 'fort-worth-tx'], ['Fort Worth', 'TX', 'fort-worth-tx'], ['Mt. Vernon', 'NY', 'mount-vernon-ny'], ['Mount Vernon', 'NY', 'mount-vernon-ny'],
];
it.each(cases)('%s, %s is %s', (city, state, slug) => {
  expect(canonicalCitySlug(city, state)).toBe(slug);
  expect(normalizeCitySlug(slug)).toBe(slug); // redirects end there
});

it('keeps different towns apart', () => {
  expect(canonicalCitySlug('Sainte-Anne', 'QC')).not.toBe(canonicalCitySlug('Saint-Anne', 'QC'));
  expect(canonicalCitySlug('Saint Louis', 'MI')).toBe('st-louis-mi');
  // Mountain View and Mountain Home, not "Mount View".
  expect(canonicalCitySlug('Mt. View', 'CA')).toBe('mt-view-ca');
  expect(canonicalCitySlug('Mt Home', 'ID')).toBe('mt-home-id');
  // Not a prefix, or nothing behind it.
  for (const [city, slug] of [['Spanish Fort', 'spanish-fort-al'], ['Saint', 'saint-al'], ['Rocky Mount', 'rocky-mount-al'], ['Saintsbury', 'saintsbury-al'], ['Mt', 'mt-al'], ['Santa Fe', 'santa-fe-al']]) {
    expect(canonicalCitySlug(city, 'AL')).toBe(slug);
  }
});

it('turns the other spelling of a slug around, and only that', () => {
  expect(normalizeCitySlug('saint-louis-mo')).toBe('st-louis-mo');
  expect(normalizeCitySlug('st.-louis-mo')).toBe('st-louis-mo');
  expect(normalizeCitySlug('ft-worth-tx')).toBe('fort-worth-tx');
  expect(normalizeCitySlug('grand-rapids-mi')).toBe('grand-rapids-mi');
  expect(normalizeCitySlug('--mi')).toBeNull();
});

it('writes Mc and the name behind it as one word', () => {
  for (const [city, slug] of [['Mc Donald', 'mcdonald-tn'], ['McDonald', 'mcdonald-tn'], ['Mc Kees Rocks', 'mckees-rocks-tn'], ['Port Mc Nicoll', 'port-mcnicoll-tn'], ['Mc', 'mc-tn'], ['Macon', 'macon-tn']]) {
    expect(canonicalCitySlug(city, 'TN')).toBe(slug);
  }
  expect(normalizeCitySlug('mc-leansville-nc')).toBe('mcleansville-nc');
  expect(otherSlugSpellings('mcdonald-tn')).toEqual(['mc-donald-tn']);
  expect(citySpellings('Mc Kees Rocks')).toEqual(['Mckees Rocks', 'Mc Kees Rocks']);
  expect(citySpellings('McDonald')).toEqual(['Mcdonald', 'Mc Donald']);
});

it('knows the other ways to write a city', () => {
  expect(otherSlugSpellings('st-louis-mo')).toEqual(['saint-louis-mo']);
  expect(otherSlugSpellings('mount-vernon-ny')).toEqual(['mt-vernon-ny']);
  expect(otherSlugSpellings('spanish-fort-al')).toEqual([]);
  expect(otherSlugSpellings('detroit-mi')).toEqual([]);
  expect(citySpellings('St Louis')).toEqual(['St Louis', 'St. Louis', 'Saint Louis']);
  expect(citySpellings('saint louis')).toEqual(citySpellings('St Louis'));
  expect(citySpellings('Fort Worth')).toEqual(['Fort Worth', 'Ft Worth', 'Ft. Worth']);
  expect(citySpellings('Grand Rapids')).toEqual(['Grand Rapids']);
});

it('the frontend copy has the same rules', () => {
  const rules = (file: string) => {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const from = src.indexOf('function normalizeSlugPart');
    const end = src.indexOf('/**', src.indexOf('function oneSpelling'));
    return src.slice(from, end) + src.slice(src.indexOf('export function normalizeCitySlug')).split('\n}\n')[0];
  };
  expect(rules('../../../../frontend/lib/seo/citySlug.ts')).toBe(rules('../citySlug.ts'));
});
