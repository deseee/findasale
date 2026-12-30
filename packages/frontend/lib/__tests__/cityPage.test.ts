/**
 * cityPage: which city pages exist (404 or not), and which answers are only an outage.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cityFromSlug, cityLookup, isCityPageSlug, missingCity } from '../seo/cityPage';

test('a slug gives the city and its region', () => {
  assert.deepEqual(cityFromSlug('grand-rapids-mi'), { cityName: 'Grand Rapids', cityState: 'MI' });
  assert.deepEqual(cityFromSlug('toronto-on'), { cityName: 'Toronto', cityState: 'ON' });
});

test('a slug that cannot be a place is a 404 and never in the sitemap', () => {
  for (const slug of ['zaragoza-zz', 'nowhere', 'mi', '-mi', '--mi', '---bc', '[city-slug]', 'st.-louis-mo', 'Detroit-MI', '', undefined, null, ['a-mi']]) {
    assert.equal(cityFromSlug(slug), null, String(slug));
    assert.equal(isCityPageSlug(slug), false, String(slug));
  }
});

test('a page never has an empty city or region', () => {
  for (const slug of ['tijuana-bc', 'a--b-mi', '29-palms-ca']) {
    const place = cityFromSlug(slug);
    assert.ok(place && place.cityName.trim() && place.cityState.length === 2, slug);
  }
});

test('a valid region code does not make a city real: the backend decides', () => {
  // Tijuana is in Baja California. "BC" passes the slug check as British Columbia, where there is no Tijuana.
  assert.equal(cityLookup({ geocoderStatus: 'not_found', sales: [] }), 'not-found');
});

test('a real city with no sales keeps its page', () => {
  assert.equal(cityLookup({ geocoderStatus: 'ok', sales: [], totalCount: 0 }), 'found');
});

test('an outage is never a 404', () => {
  for (const body of [null, undefined, 'Bad gateway', {}, { error: 'Failed' }, { geocoderStatus: 'error', sales: [] }, { geocoderStatus: 'ok' }]) {
    assert.equal(cityLookup(body), 'unavailable', JSON.stringify(body));
  }
});

test('the address of an import\'s wrong town name forwards to the town, for good', () => {
  const body = { geocoderStatus: 'not_found', sales: [], movedTo: 'carlsbad-ca' };
  assert.equal(cityLookup(body), 'not-found');
  assert.deepEqual(missingCity(body, (slug) => `/city/${slug}/yard-sales`), { redirect: { destination: '/city/carlsbad-ca/yard-sales', permanent: true } });
});

test('any other missing town is a 404', () => {
  for (const movedTo of [undefined, null, '', 'nowhere', '//evil.example', 'https://evil.example/a-mi', ['a-mi']]) {
    assert.deepEqual(missingCity({ geocoderStatus: 'not_found', movedTo }, (slug) => `/city/${slug}`), { notFound: true }, String(movedTo));
  }
});
