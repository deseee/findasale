/**
 * Facebook Events scraper quality gate (2026-10-25 retest findings):
 *   - past-dated events ingested (2-day START grace; no check on the
 *     date-recovery path),
 *   - query-metro city/state stamped on events from elsewhere,
 *   - cross-metro duplicates,
 *   - date-only page dates anchored at UTC midnight.
 * All functions under test are pure (no network / DB).
 */

import {
  checkEventWindow,
  startOfTodayCutoff,
  isLocationConfirmed,
  rescueLocationFromTitle,
  filterFbEventItems,
  fbEventKey,
  FB_EVENT_MAX_FUTURE_DAYS,
} from '../sources/facebook-events-quality';
import {
  deriveCityStateFromDisplay,
  normalizeRegionCode,
  cleanCityToken,
} from '../sources/facebook-address';
import { applyPageLocation } from '../sources/facebook-events-discovery';
import {
  extractStatesFromTitle,
  deriveCityStateFromTitle,
  isProxyGeo,
  pageLocationRejection,
} from '../sources/facebook-address';
import { extractEventObjectsForId } from '../sources/facebook-json';
import { fetchFacebookEventPage } from '../sources/facebook-events-page-fetch';
import type { ScrapedItem } from '../index';

// Run time of the real retest: 2026-10-25 17:15 UTC.
const NOW = new Date('2026-10-25T17:15:00Z');
const DAY = 86_400_000;

function item(overrides: Partial<ScrapedItem> & { md?: Record<string, any> } = {}): ScrapedItem {
  const { md, ...rest } = overrides;
  return {
    title: 'Garage Sale',
    address: '',
    city: 'Effingham',
    state: 'IL',
    zip: '',
    startDate: new Date('2026-10-31T14:00:00Z'),
    endDate: new Date('2026-11-01T14:00:00Z'),
    sourceUrl: 'https://www.facebook.com/events/1234567890123/',
    sourceName: 'Facebook Events',
    sourceItemId: 'fb:events:1234567890123',
    scrapedMetadata: {
      cityStateSource: 'derived-address',
      geoConfidence: 'high',
      endSource: 'derived',
      ...(md ?? {}),
    },
    ...rest,
  };
}

describe('startOfTodayCutoff', () => {
  test('is 00:00 Hawaii time (10:00 UTC) of the current US day', () => {
    expect(startOfTodayCutoff(NOW).toISOString()).toBe('2026-10-25T10:00:00.000Z');
  });
  test('at 03:00 UTC (scheduled run) "today" is still the previous US day', () => {
    expect(startOfTodayCutoff(new Date('2026-10-26T03:00:00Z')).toISOString()).toBe(
      '2026-10-25T10:00:00.000Z'
    );
  });
});

describe('checkEventWindow', () => {
  test('rejects a start-only event from yesterday (retest rows 10-20..10-24)', () => {
    expect(checkEventWindow(new Date('2026-10-23T18:00:00Z'), null, NOW)).toBe('ended-before-today');
    expect(checkEventWindow(new Date('2026-10-24T12:00:00Z'), null, NOW)).toBe('ended-before-today');
  });
  test('keeps a start-only event that started earlier today', () => {
    expect(checkEventWindow(new Date('2026-10-25T14:00:00Z'), null, NOW)).toBeNull();
  });
  test('keeps a date-only page date for today (anchored 12:00 UTC)', () => {
    expect(checkEventWindow(new Date('2026-10-25T12:00:00Z'), null, NOW)).toBeNull();
  });
  test('keeps a multi-day sale that started earlier but has a real end in the future', () => {
    expect(
      checkEventWindow(new Date('2026-10-23T14:00:00Z'), new Date('2026-10-26T22:00:00Z'), NOW)
    ).toBeNull();
  });
  test('rejects a real end before today', () => {
    expect(
      checkEventWindow(new Date('2026-10-22T14:00:00Z'), new Date('2026-10-24T22:00:00Z'), NOW)
    ).toBe('ended-before-today');
  });
  test('rejects end before start and unparseable / epoch dates', () => {
    expect(
      checkEventWindow(new Date('2026-10-30T14:00:00Z'), new Date('2026-10-29T14:00:00Z'), NOW)
    ).toBe('end-before-start');
    expect(checkEventWindow('not a date', null, NOW)).toBe('invalid-date');
    expect(checkEventWindow(new Date(0), null, NOW)).toBe('invalid-date');
  });
  test(`rejects a start more than ${FB_EVENT_MAX_FUTURE_DAYS} days out (e.g. 2027-05-08)`, () => {
    expect(checkEventWindow(new Date('2027-05-08T12:00:00Z'), null, NOW)).toBe('too-far-future');
    expect(checkEventWindow(new Date('2027-01-19T13:00:00Z'), null, NOW)).toBeNull();
  });
  test('accepts ISO strings (items arrive JSON-serialised)', () => {
    expect(checkEventWindow('2026-10-31T14:00:00.000Z', null, NOW)).toBeNull();
  });
});

describe('isLocationConfirmed', () => {
  test('metro-fallback, unresolved, or missing provenance is NOT confirmed', () => {
    expect(isLocationConfirmed(item({ md: { cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' } }))).toBe(false);
    expect(isLocationConfirmed(item({ md: { cityStateSource: 'metro-fallback', geoConfidence: 'unresolved' } }))).toBe(false);
    expect(isLocationConfirmed({ city: 'Elgin', state: 'IL', scrapedMetadata: {} })).toBe(false);
  });
  test('event-derived provenance is confirmed', () => {
    for (const src of ['structured', 'derived-address', 'derived-address-CA', 'page-fetch-address', 'page-fetch-place', 'slug']) {
      expect(isLocationConfirmed(item({ md: { cityStateSource: src } }))).toBe(true);
    }
  });
});

describe('filterFbEventItems', () => {
  test('drops past, far-future and unconfirmed-location items with reasons', () => {
    const past = item({ sourceItemId: 'fb:events:1000000001', sourceUrl: 'https://www.facebook.com/events/1000000001/', startDate: new Date('2026-10-23T18:00:00Z'), endDate: new Date('2026-10-24T18:00:00Z') });
    const far = item({ sourceItemId: 'fb:events:1000000002', sourceUrl: 'https://www.facebook.com/events/1000000002/', startDate: new Date('2027-05-08T12:00:00Z'), endDate: new Date('2027-05-09T12:00:00Z') });
    const metro = item({ sourceItemId: 'fb:events:1000000003', sourceUrl: 'https://www.facebook.com/events/1000000003/', city: 'Elgin', md: { cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' } });
    const good = item({ sourceItemId: 'fb:events:1000000004', sourceUrl: 'https://www.facebook.com/events/1000000004/' });
    const { kept, dropped } = filterFbEventItems([past, far, metro, good], { now: NOW });
    expect(kept.map((k) => k.sourceItemId)).toEqual(['fb:events:1000000004']);
    expect(dropped).toEqual({ 'ended-before-today': 1, 'too-far-future': 1, 'location-unconfirmed': 1 });
  });

  test('uses the real end (endSource=event) for multi-day sales', () => {
    const multi = item({ startDate: new Date('2026-10-23T14:00:00Z'), endDate: new Date('2026-10-26T22:00:00Z'), md: { endSource: 'event' } });
    expect(filterFbEventItems([multi], { now: NOW }).kept).toHaveLength(1);
    const derived = item({ startDate: new Date('2026-10-23T14:00:00Z'), endDate: new Date('2026-10-26T22:00:00Z'), md: { endSource: 'derived' } });
    expect(filterFbEventItems([derived], { now: NOW }).kept).toHaveLength(0);
  });

  test('dedupes the same event id across metros, preferring the confirmed copy', () => {
    const fromElgin = item({ city: 'Elgin', md: { metro: 'Elgin, IL', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' } });
    const fromPeoria = item({ city: 'Effingham', md: { metro: 'Peoria, IL', cityStateSource: 'page-fetch-place' } });
    const { kept, dropped } = filterFbEventItems([fromElgin, fromPeoria], { now: NOW });
    expect(kept).toHaveLength(1);
    expect(kept[0].city).toBe('Effingham');
    expect(dropped['duplicate-event-id']).toBe(1);
  });

  test('dedupes by URL id when sourceItemId is absent (share-link vs canonical)', () => {
    const a = item({ sourceItemId: undefined, sourceUrl: 'https://www.facebook.com/events/s/garage-sale/1234567890123/' });
    const b = item({ sourceItemId: undefined, sourceUrl: 'https://www.facebook.com/events/1234567890123/' });
    expect(fbEventKey(a)).toBe(fbEventKey(b));
    expect(filterFbEventItems([a, b], { now: NOW }).kept).toHaveLength(1);
  });

  test('passes already-stored sourceUrls through untouched (ingest dedupes them)', () => {
    const stored = item({ startDate: new Date('2026-10-20T14:00:00Z'), endDate: new Date('2026-10-21T14:00:00Z') });
    const { kept } = filterFbEventItems([stored], {
      now: NOW,
      existingSourceUrls: new Set([stored.sourceUrl]),
    });
    expect(kept).toHaveLength(1);
  });
});

describe('deriveCityStateFromDisplay / normalizeRegionCode', () => {
  test('existing 2-letter-code behaviour is unchanged', () => {
    expect(deriveCityStateFromDisplay('Renton, WA')).toEqual({ city: 'Renton', state: 'WA', country: 'US' });
    expect(deriveCityStateFromDisplay('36 Linden St, Pittsfield, MA 01201-3212, United States')).toEqual({ city: 'Pittsfield', state: 'MA', country: 'US' });
  });
  test('spelled-out state names (seen on the retest) resolve', () => {
    expect(deriveCityStateFromDisplay('Millersville, Maryland')).toEqual({ city: 'Millersville', state: 'MD', country: 'US' });
    expect(deriveCityStateFromDisplay('303 Lazy Springs Drive, Red Oak, Texas 75154')).toEqual({ city: 'Red Oak', state: 'TX', country: 'US' });
    expect(deriveCityStateFromDisplay('South Boston, Virginia')).toEqual({ city: 'South Boston', state: 'VA', country: 'US' });
  });
  test('a street glued to the city (no comma) is split off, never stored as the city', () => {
    expect(deriveCityStateFromDisplay('3303 Sturbridge Ln Sugar Land, TX 77479')).toEqual({ city: 'Sugar Land', state: 'TX', country: 'US' });
    expect(deriveCityStateFromDisplay('815 SW 40th Street San Antonio, TX')).toEqual({ city: 'San Antonio', state: 'TX', country: 'US' });
    expect(deriveCityStateFromDisplay('420 Franklin Ave. Grand Forks, ND')).toEqual({ city: 'Grand Forks', state: 'ND', country: 'US' });
    expect(deriveCityStateFromDisplay('5132 McCandless Road Butler, PA 16001')).toEqual({ city: 'Butler', state: 'PA', country: 'US' });
    expect(cleanCityToken('2215 Arizona')).toBeNull();
    expect(cleanCityToken('Grand Rapids')).toBe('Grand Rapids');
  });
  test('non-US/CA places and street-only lines stay unresolved', () => {
    expect(deriveCityStateFromDisplay("The Halls, St Andrew's Plain, Norwich NR")).toBeNull();
    expect(deriveCityStateFromDisplay('Sturgis Michigan')).toBeNull();
    expect(deriveCityStateFromDisplay('1270 E Frederick St, Texas')).toBeNull();
  });
  test('normalizeRegionCode', () => {
    expect(normalizeRegionCode('tx')).toEqual({ code: 'TX', country: 'US' });
    expect(normalizeRegionCode('Illinois')).toEqual({ code: 'IL', country: 'US' });
    expect(normalizeRegionCode('British Columbia')).toEqual({ code: 'BC', country: 'CA' });
    expect(normalizeRegionCode('Norfolk')).toBeNull();
    expect(normalizeRegionCode(undefined)).toBeNull();
  });
});

describe('applyPageLocation', () => {
  const metroItem = (): ScrapedItem =>
    item({ city: 'Elgin', state: 'IL', md: { metro: 'Elgin, IL', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' } });

  test('replaces the metro with the event page city/state', () => {
    const it = metroItem();
    expect(applyPageLocation(it, { city: 'Effingham', state: 'IL' })).toBe('city');
    expect(it.city).toBe('Effingham');
    expect(it.scrapedMetadata!.cityStateSource).toBe('page-fetch-place');
    expect(isLocationConfirmed(it)).toBe(true);
  });

  test('applies a street address together with its own city/state', () => {
    const it = metroItem();
    expect(applyPageLocation(it, { address: '2909 Park St', city: 'Effingham', state: 'Illinois' })).toBe('street');
    expect([it.address, it.city, it.state]).toEqual(['2909 Park St', 'Effingham', 'IL']);
    expect(isLocationConfirmed(it)).toBe(true);
  });

  test('never glues a street address onto the metro when the page has no city', () => {
    const it = metroItem();
    expect(applyPageLocation(it, { address: '2909 Park St' })).toBe('none');
    expect(it.address).toBe('');
    expect(isLocationConfirmed(it)).toBe(false);
  });

  test('adds a street address to an already-confirmed city', () => {
    const it = item();
    expect(applyPageLocation(it, { address: '2909 Park St' })).toBe('street');
    expect(it.address).toBe('2909 Park St');
    expect(it.city).toBe('Effingham');
  });

  test('does not overwrite a confirmed city with a page city', () => {
    const it = item();
    expect(applyPageLocation(it, { city: 'Somewhere', state: 'IL' })).toBe('none');
    expect(it.city).toBe('Effingham');
  });

  test('non-US/CA page region leaves the item unconfirmed; Quebec is flagged', () => {
    const uk = metroItem();
    expect(applyPageLocation(uk, { city: 'Norwich', state: 'Norfolk' })).toBe('none');
    expect(isLocationConfirmed(uk)).toBe(false);
    expect(applyPageLocation(metroItem(), { city: 'Montreal', state: 'QC' })).toBe('quebec');
    expect(applyPageLocation(metroItem(), null)).toBe('none');
  });
});


// ---------------------------------------------------------------------------
// 2026-10-25 run 40232424379: 7 rows stored as Roseville / Saint Paul MN with
// cityStateSource 'page-fetch-address'. The event-page fetch took the place of
// a "suggested / nearby" event (picked by FB from the proxy's IP geolocation)
// whenever the target event had no event_place of its own.
// ---------------------------------------------------------------------------

const REAL_TITLES = [
  'Estate Sale 407 NE 6th Street Hubbard, Texas 76648',
  'Estate Sale | October 29–31 | Orange, TX',
  'Estate Sale! Rochester, Tx',
];
const ROSEVILLE_PAGE = { address: '1145 Woodhill Dr, Roseville, MN', city: 'Roseville', state: 'MN' };
const SAINT_PAUL_PAGE = {
  address: '345 W. Kellogg Blvd., Saint Paul, MN, United States, Minnesota 55102',
  city: 'Saint Paul',
  state: 'MN',
};

describe('extractStatesFromTitle', () => {
  test.each(REAL_TITLES)('finds TX in %s', (t) => {
    expect(extractStatesFromTitle(t)).toEqual(['TX']);
  });

  test('ignores titles with no place and ordinary words', () => {
    expect(extractStatesFromTitle('Yard Sale')).toEqual([]);
    expect(extractStatesFromTitle('Garage Sale Trail')).toEqual([]);
    expect(extractStatesFromTitle('MOVING SALE IN TOWN, OK?')).toEqual([]);
    expect(extractStatesFromTitle('Garage Sale, Washington Ave')).toEqual([]);
    expect(extractStatesFromTitle('Sale 6929 George Brown Dr TX 75043')).toEqual(['TX']);
  });
});

describe('isProxyGeo', () => {
  test('matches the observed proxy egress cities', () => {
    expect(isProxyGeo('Roseville', 'MN')).toBe(true);
    expect(isProxyGeo('Saint Paul', 'MN')).toBe(true);
    expect(isProxyGeo('St. Paul', 'Minnesota')).toBe(true);
    expect(isProxyGeo('Roseville', 'CA')).toBe(false);
    expect(isProxyGeo('Houston', 'TX')).toBe(false);
  });
});

describe('page location sanity guards (run 40232424379)', () => {
  const houstonItem = (title: string): ScrapedItem =>
    item({
      title,
      city: 'Houston',
      state: 'TX',
      md: { metro: 'Houston, TX', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' },
    });

  test.each(REAL_TITLES)('rejects Roseville MN for "%s"', (title) => {
    const it = houstonItem(title);
    expect(pageLocationRejection(it, ROSEVILLE_PAGE)).toBe('title-state-conflict');
    expect(applyPageLocation(it, ROSEVILLE_PAGE)).toBe('rejected');
    expect([it.address, it.city, it.state]).toEqual(['', 'Houston', 'TX']);
    expect(it.scrapedMetadata!.pageLocationRejected).toBe('title-state-conflict');
    expect(isLocationConfirmed(it)).toBe(false);
  });

  test('rejects the proxy geo for a placeless title found in another state', () => {
    const it = item({
      title: 'Yard Sale',
      city: 'McAllen',
      state: 'TX',
      md: { metro: 'McAllen, TX', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' },
    });
    expect(applyPageLocation(it, SAINT_PAUL_PAGE)).toBe('rejected');
    expect(it.scrapedMetadata!.pageLocationRejected).toBe('proxy-geo');
    expect(it.city).toBe('McAllen');
    expect(isLocationConfirmed(it)).toBe(false);
  });

  test('keeps a real Roseville MN event discovered for a Minnesota metro', () => {
    const it = item({
      title: 'Yard Sale',
      city: 'Minneapolis',
      state: 'MN',
      md: { metro: 'Minneapolis, MN', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' },
    });
    expect(applyPageLocation(it, ROSEVILLE_PAGE)).toBe('street');
    expect([it.city, it.state]).toEqual(['Roseville', 'MN']);
  });

  test('accepts a page location that agrees with the title', () => {
    const it = houstonItem('Estate Sale | October 29–31 | Orange, TX');
    expect(applyPageLocation(it, { address: '123 Main St', city: 'Orange', state: 'TX' })).toBe('street');
    expect([it.address, it.city, it.state]).toEqual(['123 Main St', 'Orange', 'TX']);
  });

  test('never puts another state street on an already-confirmed city', () => {
    const it = item({ title: 'Garage sale' }); // Effingham, IL confirmed
    expect(applyPageLocation(it, { address: '1145 Woodhill Dr, Roseville, MN' })).toBe('rejected');
    expect(it.address).toBe('');
  });
});

describe('event-page place is scoped to the target event id', () => {
  const TARGET = '1418365513787056';
  const SUGGESTED = '999000111222333';
  const pageHtml = (targetPlace: string | null): string =>
    '<html><head><meta property="og:description" content="Event by Someone on Sunday, October 25 2026"></head><body>' +
    '<script type="application/json">' +
    JSON.stringify({
      require: [
        { __typename: 'Event', id: TARGET, name: REAL_TITLES[0] },
        { __typename: 'Event', id: SUGGESTED, name: 'Garage sale', event_place: { __typename: 'FreeformPlace', contextual_name: '1145 Woodhill Dr, Roseville, MN' } },
        ...(targetPlace
          ? [{ __typename: 'Event', id: TARGET, name: REAL_TITLES[0], event_place: { __typename: 'FreeformPlace', contextual_name: targetPlace } }]
          : []),
      ],
    }) +
    '</script></body></html>';

  const realFetch = global.fetch;
  const savedProxy = [process.env.FB_EVENTS_PROXY_URL, process.env.FB_EVENTS_PROXY_TOKEN];
  beforeAll(() => {
    delete process.env.FB_EVENTS_PROXY_URL;
    delete process.env.FB_EVENTS_PROXY_TOKEN;
  });
  afterAll(() => {
    global.fetch = realFetch;
    if (savedProxy[0] !== undefined) process.env.FB_EVENTS_PROXY_URL = savedProxy[0];
    if (savedProxy[1] !== undefined) process.env.FB_EVENTS_PROXY_TOKEN = savedProxy[1];
  });
  const mockPage = (html: string): void => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => html }) as any;
  };

  test('extractEventObjectsForId returns every object for the id, and only that id', () => {
    const objs = extractEventObjectsForId(pageHtml('407 NE 6th Street, Hubbard, TX 76648'), TARGET);
    expect(objs.length).toBeGreaterThanOrEqual(2);
    expect(objs.every((o) => String(o.id) === TARGET)).toBe(true);
  });

  test('target event without a place -> no location (suggested event ignored)', async () => {
    mockPage(pageHtml(null));
    const page = await fetchFacebookEventPage(`https://www.facebook.com/events/${TARGET}/`, 5000, { requireDate: false });
    expect(page).not.toBeNull();
    expect(page!.address).toBeUndefined();
    expect(page!.city).toBeUndefined();
    expect(page!.state).toBeUndefined();
  });

  test('richer same-id object after a lean one supplies the real place', async () => {
    mockPage(pageHtml('407 NE 6th Street, Hubbard, TX 76648'));
    const page = await fetchFacebookEventPage(`https://www.facebook.com/events/${TARGET}/`, 5000, { requireDate: false });
    expect(page!.address).toBe('407 NE 6th Street, Hubbard, TX 76648');
    expect([page!.city, page!.state]).toEqual(['Hubbard', 'TX']);
  });

  const datesOf = async (ld: Record<string, string>, og = '') => {
    mockPage(`<meta property="og:description" content="${og}"><script type="application/ld+json">${JSON.stringify({ '@type': 'Event', ...ld })}</script>`);
    const page = await fetchFacebookEventPage(`https://www.facebook.com/events/${TARGET}/`, 5000, { requireDate: false });
    return [page!.startDate?.toISOString(), page!.endDate?.toISOString(), page!.dateOnly === true];
  };
  test('plain days in the structured data are days at noon UTC, not midnight', async () => {
    expect(await datesOf({ startDate: '2027-01-09' })).toEqual(['2027-01-09T12:00:00.000Z', undefined, true]);
    expect(await datesOf({ startDate: '2027-01-09', endDate: '2027-01-10' })).toEqual(['2027-01-09T12:00:00.000Z', '2027-01-10T12:00:00.000Z', true]);
    // The end's own day, though it is already the 11th in UTC
    expect(await datesOf({ startDate: '2027-01-09', endDate: '2027-01-10T20:00:00-05:00' })).toEqual(['2027-01-09T12:00:00.000Z', '2027-01-10T12:00:00.000Z', true]);
    expect(await datesOf({ endDate: '2027-01-10' }, 'Event by Someone on Saturday, January 9 2027')).toEqual(['2027-01-09T12:00:00.000Z', '2027-01-10T12:00:00.000Z', true]);
  });
  test('real times in the structured data are kept', async () => {
    expect(await datesOf({ startDate: '2027-01-09T09:00:00-05:00', endDate: '2027-01-10T15:00:00-05:00' })).toEqual(['2027-01-09T14:00:00.000Z', '2027-01-10T20:00:00.000Z', false]);
  });
});


describe('deriveCityStateFromTitle', () => {
  test.each([
    ['Garage Sale Dallas Texas 75227', 'Dallas', 'TX', '75227'],
    ['Estate Sale Marshall, MI', 'Marshall', 'MI', undefined],
    ['Moving Sale - Sugar Land TX 77479', 'Sugar Land', 'TX', '77479'],
    ['Huge Estate Sale New Braunfels, TX', 'New Braunfels', 'TX', undefined],
    ['Yard Sale, Kansas City, MO', 'Kansas City', 'MO', undefined],
    ['Estate Sale Kansas City, MO', 'Kansas City', 'MO', undefined],
    ['Friday Garage Sale Fort Worth, Texas', 'Fort Worth', 'TX', undefined],
  ])('%s -> %s, %s', (title, city, state, zip) => {
    const d = deriveCityStateFromTitle(title);
    expect(d).not.toBeNull();
    expect(d!.city).toBe(city);
    expect(d!.state).toBe(state);
    expect(d!.zip).toBe(zip);
  });

  test.each([
    'Garage Sale',
    'Estate Sale IN progress',
    'Moving Sale OR best offer',
    'Yard Sale this weekend',
    'Estate Sale 75227',
    'Garage Sale Texas',
    '',
  ])('returns null when the title names no city+state: %s', (title) => {
    expect(deriveCityStateFromTitle(title)).toBeNull();
  });
});

describe('metro-fallback location is never kept as the metro city (run 40252537776)', () => {
  const plano = (over: Partial<ScrapedItem> & { md?: Record<string, any> } = {}) =>
    item({
      title: 'Garage Sale Dallas Texas 75227',
      city: 'Plano',
      state: 'TX',
      sourceItemId: 'fb:events:1626642612248999',
      sourceUrl: 'https://www.facebook.com/events/1626642612248999/',
      md: { metro: 'Plano, TX', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' },
      ...over,
    });

  test('Dallas title on a Plano metro-fallback is stored as Dallas, TX (title source)', () => {
    const r = rescueLocationFromTitle(plano())!;
    expect(r.city).toBe('Dallas');
    expect(r.state).toBe('TX');
    expect(r.zip).toBe('75227');
    expect(r.scrapedMetadata!.cityStateSource).toBe('title');
    expect(r.scrapedMetadata!.metroFallbackCity).toBe('Plano');
    expect(isLocationConfirmed(r)).toBe(true);
  });

  test('"Estate Sale Marshall, MI" found via Worcester, MA becomes Marshall, MI', () => {
    const w = item({
      title: 'Estate Sale Marshall, MI',
      city: 'Worcester',
      state: 'MA',
      sourceItemId: 'fb:events:1988999475115600',
      sourceUrl: 'https://www.facebook.com/events/1988999475115600/',
      md: { metro: 'Worcester, MA', cityStateSource: 'metro-fallback', geoConfidence: 'metro-fallback' },
    });
    const { kept, dropped } = filterFbEventItems([w], { now: NOW });
    expect(kept).toHaveLength(1);
    expect(kept[0].city).toBe('Marshall');
    expect(kept[0].state).toBe('MI');
    expect(dropped['location-from-title']).toBe(1);
    // the input object is not mutated
    expect(w.city).toBe('Worcester');
  });

  test('metro-fallback with a title that names no place is still dropped', () => {
    const { kept, dropped } = filterFbEventItems([plano({ title: 'Garage Sale' })], { now: NOW });
    expect(kept).toHaveLength(0);
    expect(dropped['location-unconfirmed']).toBe(1);
  });

  test('a metro-fallback item with a street address is not rescued from the title', () => {
    const { kept } = filterFbEventItems(
      [plano({ address: '12 Main St', md: { cityStateSource: 'metro-fallback', geoConfidence: 'unresolved' } })],
      { now: NOW }
    );
    expect(kept).toHaveLength(0);
  });

  test('already-stored sourceUrl does NOT bypass the location rule', () => {
    const noPlace = plano({ title: 'Garage Sale' });
    const r1 = filterFbEventItems([noPlace], { now: NOW, existingSourceUrls: new Set([noPlace.sourceUrl]) });
    expect(r1.kept).toHaveLength(0);
    expect(r1.dropped['location-unconfirmed-existing']).toBe(1);
    const withPlace = plano();
    const r2 = filterFbEventItems([withPlace], { now: NOW, existingSourceUrls: new Set([withPlace.sourceUrl]) });
    expect(r2.kept[0].city).toBe('Dallas');
  });
});
