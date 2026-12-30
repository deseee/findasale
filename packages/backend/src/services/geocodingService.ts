/**
 * Geocoding Service — reusable pure function for address → lat/lng resolution.
 * Extracted from geocodeController.ts to be callable outside of HTTP request context.
 *
 * Strategies (in order):
 *   1. Structured Nominatim query (street + city + state + postalcode)
 *   2. Free-text Nominatim query (full address string)
 *   3. US Census Geocoder (authoritative for US addresses)
 *
 * Rate limiting: every Nominatim call goes through nominatimClient.ts, one queue for the whole process. Pass priority
 * 'job' from crons and background work so that people waiting for a page or a form go first.
 */

import axios from 'axios';
import { NominatimUnavailableError, pagePatienceMs, searchNominatim, type NominatimPriority } from './nominatimClient';

/** CityCoordinate.source of a centre whose match was checked to be a town of the name asked for (pickCityHit). */
export const CHECKED_PLACE_SOURCE = 'nominatim-place';
/**
 * Before this moment nothing was looked up as a checked place. A row that says so but is older was only marked: it has a listing
 * with that name, which can be "Suite 101 Carlsbad". Since 2026-12-30 those are marked KEPT_FOR_LISTING_SOURCE.
 */
const CHECKED_SINCE = new Date('2026-12-28T01:00:00Z');
export const KEPT_FOR_LISTING_SOURCE = 'own-listing';
/** CityCoordinate rows that are certainly a town of that name in that state. */
export const checkedPlaceWhere = { source: CHECKED_PLACE_SOURCE, geocodedAt: { gte: CHECKED_SINCE } };
export const isCheckedPlace = (row: { source: string; geocodedAt: Date }): boolean => row.source === CHECKED_PLACE_SOURCE && !(row.geocodedAt < CHECKED_SINCE);

export interface GeocodedResult {
  lat: number;
  lng: number;
  displayName: string;
  source: 'nominatim-structured' | 'nominatim-freetext' | 'census' | typeof CHECKED_PLACE_SOURCE;
}

// In-memory cache, shared with the address form endpoint (geocodeController) and the backlog job
const geocodeCache = new Map<string, GeocodedResult & { cachedAt: number }>();
const CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

// Someone waiting for an address gets an answer within 10 s. Nominatim has the first 6, so the Census always gets its turn.
const ADDRESS_LIMIT_MS = 10_000;
const ADDRESS_NOMINATIM_LIMIT_MS = 6000;
const CENSUS_TIMEOUT_MS = 8000;

// Canadian (and other non-US) province/territory codes. US Census 400s on these,
// so Strategy 3 is skipped and Nominatim (which covers Canada) is relied upon.
const NON_US_STATE_CODES = new Set([
  'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT',
]);

function isNonUsState(state: string): boolean {
  return NON_US_STATE_CODES.has((state || '').trim().toUpperCase());
}

export interface GeocodeOutcome {
  result: GeocodedResult | null;
  /**
   * - 'ok'        — a match was found and accepted.
   * - 'not_found' — the geocoder looked, without an error, and there is no match.
   * - 'error'     — no match, and at least one lookup failed or was turned away (outage, refusal, queue too long): we
   *                 don't know whether the place exists.
   */
  status: 'ok' | 'not_found' | 'error';
}

/** A paused or busy Nominatim is logged once, by nominatimClient; anything else is worth a line of its own. */
function logLookupError(what: string, err: unknown): void {
  if (err instanceof NominatimUnavailableError) return;
  console.error(`[geocodingService] ${what} error:`, err instanceof Error ? err.message : err);
}

/**
 * Geocode an address to lat/lng: Nominatim structured, Nominatim free text, then the US Census. An empty address gives the
 * middle of the city. While Nominatim can't be asked, the Census is still tried. With priority 'page' all of it together
 * takes at most ADDRESS_LIMIT_MS.
 *
 * @param state  Two-letter state or province code
 * @param zip    ZIP code (optional but improves accuracy)
 */
export async function geocodeAddressWithStatus(
  address: string,
  city: string,
  state: string,
  zip?: string | null,
  priority: NominatimPriority = 'page'
): Promise<GeocodeOutcome> {
  if (!city || !state) return { result: null, status: 'not_found' };

  const fullAddress = [address, city, zip ? `${state} ${zip}` : state].filter(Boolean).join(', ');
  const cacheKey = fullAddress.toLowerCase().trim();
  const cached = geocodeCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    const { cachedAt: _cachedAt, ...result } = cached;
    return { result, status: 'ok' };
  }
  const found = (result: GeocodedResult): GeocodeOutcome => {
    geocodeCache.set(cacheKey, { ...result, cachedAt: Date.now() });
    return { result, status: 'ok' };
  };

  // Canadian addresses used to be searched in the US only: no match, or a US place of the same name.
  const countryCode: 'us' | 'ca' = isNonUsState(state) ? 'ca' : 'us';
  const lookups: Array<[GeocodedResult['source'], Record<string, unknown>]> = [
    ['nominatim-structured', { street: address || undefined, city, state, postalcode: zip || undefined, country: countryCode }],
    ['nominatim-freetext', { q: fullAddress, countrycodes: countryCode }],
  ];
  let sawError = false;
  const startedAt = performance.now();
  const leftOf = (limitMs: number) => limitMs - (performance.now() - startedAt);
  for (const [source, params] of lookups) {
    try {
      const patience = Math.min(leftOf(ADDRESS_NOMINATIM_LIMIT_MS), pagePatienceMs());
      const [hit] = await searchNominatim({ ...params, addressdetails: 1, limit: 1 }, priority, patience);
      if (hit && (countryCode === 'us' || cityResultMatchesRegion(hit, state, countryCode))) {
        return found({ lat: parseFloat(hit.lat), lng: parseFloat(hit.lon), displayName: hit.display_name, source });
      }
    } catch (err) {
      sawError = true;
      logLookupError(source, err);
      if (err instanceof NominatimUnavailableError) break;
    }
  }
  const nothing: GeocodeOutcome = { result: null, status: sawError ? 'error' : 'not_found' };

  // Strategy 3: US Census Geocoder (US-only — skip for Canadian/non-US states,
  // and skip when there's no street — the Census structured /address endpoint
  // requires `street` and 400s outright without it, rather than returning an
  // empty match list. Confirmed via live Railway logs 2026-07-20.
  if (countryCode !== 'us' || !(address || '').trim()) return nothing;
  const censusTimeout = priority === 'page' ? Math.max(1, Math.min(CENSUS_TIMEOUT_MS, Math.floor(leftOf(ADDRESS_LIMIT_MS)))) : CENSUS_TIMEOUT_MS;
  try {
    const censusResponse = await axios.get('https://geocoding.geo.census.gov/geocoder/locations/address', {
      params: {
        street: address,
        city,
        state,
        zip: zip || undefined,
        benchmark: 'Public_AR_Current',
        format: 'json',
      },
      timeout: censusTimeout,
      signal: AbortSignal.timeout(censusTimeout), // `timeout` alone can miss a stuck connect
    });

    const match = censusResponse.data?.result?.addressMatches?.[0];
    if (match) {
      return found({ lat: match.coordinates.y, lng: match.coordinates.x, displayName: match.matchedAddress, source: 'census' });
    }
  } catch (err) {
    logLookupError('census', err);
  }
  return nothing;
}

/** The address's position, or null when it wasn't found or couldn't be looked up. */
export async function geocodeAddress(
  address: string,
  city: string,
  state: string,
  zip?: string | null
): Promise<GeocodedResult | null> {
  if (!address) return null;
  return (await geocodeAddressWithStatus(address, city, state, zip)).result;
}

/**
 * ADR-091: Geocode a city+state CENTROID -- distinct from geocodeAddress() above,
 * which requires a street and returns null immediately without one (Strategy 3/Census
 * 400s on address-less structured queries). Used to resolve a page's city-slug
 * (e.g. "foley-al" -> "Foley", "AL") to a lat/lng so /sales/by-city can run a radius
 * query. Callers are expected to persist the result (CityCoordinate table) since this
 * function does not use the module's in-memory geocodeCache -- a city centroid should be
 * looked up once, ever, not re-fetched every 7 days. Only a clean "not found" is
 * remembered here (noSuchCity below).
 *
 * 2026-07-28 -- COUNTRY ROUTING + RESULT VALIDATION (this was silently poisoning the
 * CityCoordinate cache, not merely failing):
 * Both queries below used to hard-code the United States (`country: 'us'` /
 * `countrycodes: 'us'`). Sale.city/state legitimately contains Canadian rows
 * (Ontario and British Columbia -- "mississauga-on" alone had 152 active sales), and
 * Nominatim does not return "no match" for those. It returns the nearest US string
 * match instead, which the caller then persisted as an authoritative centroid.
 * Measured against production on 2026-07-28, ALL NINE non-US CityCoordinate rows held
 * US coordinates:
 *     toronto-on   -> 39.906,-86.224  (Toronto, INDIANA)
 *     vancouver-bc -> 45.631,-122.674 (Vancouver, WASHINGTON)
 *     victoria-bc  -> 28.800,-97.006  (Victoria, TEXAS)
 *     richmond-bc  -> 37.539,-77.434  (Richmond, VIRGINIA)
 * The by-city radius query then searched 35 miles around Indiana and reported
 * `matchMode: 'radius'`, so the page looked healthy while returning nothing.
 * The same failure mode is reachable for US slugs via the free-text fallback, which
 * matched STREETS in the wrong state ("Nanaimo, BC" -> "Nanaimo Crescent, Florida";
 * "Markham, ON" -> "Markham Street, Shreveport, Louisiana").
 *
 * Two fixes, both here:
 *   1. Route the country filter off the state code (the NON_US_STATE_CODES set this
 *      module already declares) instead of assuming US.
 *   2. Request `addressdetails=1` and REJECT any result whose country -- or whose
 *      state/province, when both sides are known -- disagrees with what was asked for.
 * Rejecting yields null, which the caller already handles (it falls back to exact
 * city-string matching). A null is recoverable; a confidently-wrong centroid is not.
 */

// Full names as Nominatim reports them in `address.state`, keyed by the two-letter
// code that appears in a city slug. Used to reject mismatched results. An unknown
// code is treated as not_found up front by geocodeCityStateWithStatus (see below) --
// it no longer reaches cityResultMatchesRegion at all, closing the gap where an
// unrecognized code used to skip the state check entirely.
export const US_STATE_NAMES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia',
  FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
  ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon',
  PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
  TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia',
  WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  PR: 'Puerto Rico', VI: 'United States Virgin Islands', GU: 'Guam',
};

const CA_PROVINCE_NAMES: Record<string, string> = {
  AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories',
  NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec',
  SK: 'Saskatchewan', YT: 'Yukon',
};

/** Accent- and case-insensitive compare ("Quebec" vs Nominatim's "Quebec"/"Quebec"). */
function normalizeRegionName(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z]+/g, ' ')
    .trim();
}

/** Expected full region name for a two-letter code, or null if the code is unknown. */
function expectedRegionName(state: string): string | null {
  const code = (state || '').trim().toUpperCase();
  return CA_PROVINCE_NAMES[code] ?? US_STATE_NAMES[code] ?? null;
}

/**
 * Reject a Nominatim hit that resolved to a different country or a different
 * state/province than the one asked for. Both checks are skipped when the data
 * needed to make them isn't present, so this can only reject on positive evidence
 * of a mismatch -- it never turns a good result into a null on a technicality.
 */
function cityResultMatchesRegion(
  result: any,
  state: string,
  expectedCountryCode: 'us' | 'ca'
): boolean {
  const address = result?.address;
  const countryCode = String(address?.country_code ?? '').toLowerCase();
  if (countryCode && countryCode !== expectedCountryCode) return false;

  const expected = expectedRegionName(state);
  const actual = address?.state ?? address?.province ?? address?.territory ?? address?.region;
  if (expected && typeof actual === 'string' && actual.trim()) {
    if (normalizeRegionName(actual) !== normalizeRegionName(expected)) return false;
  }
  return true;
}

// What Nominatim files a town, suburb, township or named locality under. Streets, stations, waterfalls and shops are not
// places to have a city page: "Zaragoza, AR" matched a street called Zaragoza Way.
const PLACE_CLASSES = new Set(['place', 'boundary', 'military']);

const GENERIC_PLACE_WORDS = new Set(['city', 'town', 'township', 'twp', 'village', 'borough', 'charter', 'county', 'of', 'the']);
const SPELLINGS: Record<string, string> = { saint: 'st', sainte: 'ste', fort: 'ft', mount: 'mt' };

/** "Saint Louis" and "St. Louis" both give ["st", "louis"]. */
function placeWords(name: string): string[] {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f'\u2018\u2019.]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => SPELLINGS[w] ?? w);
}

/** Every word asked for is in the place's name, counting repeats, so "Miami Miami" and "Doral Miami" are not Miami. */
function isNamed(asked: string, candidate: string, strict: boolean): boolean {
  const askedWords = placeWords(asked);
  const found = placeWords(candidate);
  if (askedWords.length === 0 || found.length === 0) return false;
  if (askedWords.join('') === found.join('')) return true; // "Mc Lean" and "McLean", "O Fallon" and "O'Fallon"
  const left = [...found];
  const missing = askedWords.filter((w) => {
    const at = left.indexOf(w);
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
  // "Howell Township" is Howell and "New York City" is New York, but a name made only of such words matches nothing.
  if (missing.length === 0) return true;
  return !strict && missing.length < askedWords.length && missing.every((w) => GENERIC_PLACE_WORDS.has(w));
}

/** The first match that is a place of the name asked for, in the region asked for. Exported for tests. */
export function pickCityHit(hits: unknown, city: string, state: string, countryCode: 'us' | 'ca'): any | null {
  if (!Array.isArray(hits)) return null;
  const places = hits.filter(
    (hit) => hit && PLACE_CLASSES.has(String(hit.class ?? hit.category ?? '')) && cityResultMatchesRegion(hit, state, countryCode)
  );
  const named = (strict: boolean) =>
    places.find((hit) => {
      const names = [hit.name, String(hit.display_name ?? '').split(',')[0], ...Object.values(hit.namedetails ?? {})];
      return names.some((n) => typeof n === 'string' && isNamed(city, n, strict));
    });
  // The full name first, so "Kansas City, KS" is never settled by Kansas.
  return named(true) ?? named(false) ?? null;
}

/**
 * ADR (2026-09-24, fake-city soft-404 fix, `/sales/by-city`): a page may answer 404 on 'not_found' only, never on 'error'.
 * 'not_found' also covers a state/province code we don't recognize at all (see the up-front check below).
 */
export type GeocodeCityStateResult = GeocodeOutcome;

/**
 * Cities the geocoder looked for and doesn't know, with the time we may ask again, so that a made-up slug costs its lookups
 * once and not on every visit. Errors are never put here. Callers with a listing under the city's own name check that
 * themselves (cityCentreService.hasOwnListing), so a new listing works at once. Process memory: a restart forgets it.
 */
const noSuchCity = new Map<string, number>();
const NO_SUCH_CITY_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const NO_SUCH_CITY_MAX = 5000;

// First words that are often written together with the next one, "Desplaines" for Des Plaines. Longest first.
const RUN_ON = /^(santa|north|south|mount|east|west|fort|lake|port|glen|san|des|los|las|new|la|le|el|du)([a-z]{4,})$/i;

/**
 * Other ways to write a city that the geocoder didn't know. The answer still has to carry the name asked for (isNamed), so a
 * spelling that hits another town is turned down:
 *  - a slug has no apostrophes, and O'Fallon isn't found as "Ofallon" nor Coeur d'Alene as "Coeur Dalene";
 *  - "Mc Donald" is McDonald; "Beaver Creek, OH" is Beavercreek and "Desplaines, IL" is Des Plaines;
 *  - "South Brunswick Township" is on the map as South Brunswick.
 */
export function otherWaysToWrite(city: string): string[] {
  const capital = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const township = /^(.+?)\s+(?:charter\s+)?(?:township|twp\.?)$|^township\s+of\s+(.+)$/i.exec(city);
  const twoWords = /^([a-z]{3,})\s+([a-z]{3,})$/i.exec(city);
  const runOn = RUN_ON.exec(city);
  const spellings = [
    /\bMc\s/i.test(city)
      ? city.replace(/\bMc\s+([a-z])/gi, (_m, first: string) => `Mc${first.toUpperCase()}`)
      : city.replace(/\b([ODL])([a-z]{4,})/, (_m, first: string, rest: string) => `${first}'${capital(rest)}`),
    ...(township ? [township[1] ?? township[2]] : []),
    ...(twoWords && !township ? [capital(twoWords[1] + twoWords[2])] : []),
    ...(runOn ? [`${capital(runOn[1])} ${capital(runOn[2])}`] : []),
  ];
  return Array.from(new Set(spellings)).filter((spelling) => spelling !== city).slice(0, 2); // a lookup each, on a page someone waits for
}

/** Lookups going on now. Visitors to the same new city page share one; a page never waits for a background job's. */
const cityLookups = new Map<string, Promise<GeocodeCityStateResult>>();

/** Centre of a city, with the difference between "no such place" and "couldn't find out" (see GeocodeOutcome). */
export function geocodeCityStateWithStatus(
  city: string,
  state: string,
  priority: NominatimPriority = 'page'
): Promise<GeocodeCityStateResult> {
  const key = `${priority}|${city}|${state}`.toLowerCase();
  const underWay = cityLookups.get(key);
  if (underWay) return underWay;
  const lookup = lookUpCity(city, state, priority).finally(() => cityLookups.delete(key));
  cityLookups.set(key, lookup);
  return lookup;
}

async function lookUpCity(city: string, state: string, priority: NominatimPriority): Promise<GeocodeCityStateResult> {
  if (!city || !state) return { result: null, status: 'not_found' };

  // An unrecognized state/province code can never be positively confirmed as
  // a real region, so treat it as not_found up front rather than reaching
  // Nominatim at all. Previously this case fell through to
  // cityResultMatchesRegion(), which SKIPPED the region check entirely for an
  // unknown `expected` name -- meaning a fake state code (e.g. "zz") could
  // still accept a same-named city hit from an unrelated real region and
  // radius-match against it. See cityResultMatchesRegion below.
  if (!expectedRegionName(state)) {
    return { result: null, status: 'not_found' };
  }

  // Route the country filter off the state code rather than assuming US.
  const countryCode: 'us' | 'ca' = isNonUsState(state) ? 'ca' : 'us';
  let sawError = false;

  const memoryKey = `${city}|${state}`.toLowerCase();
  if ((noSuchCity.get(memoryKey) ?? 0) > Date.now()) return { result: null, status: 'not_found' };

  const giveUpAt = performance.now() + pagePatienceMs(); // for all the lookups below together

  try {
    const hits = await searchNominatim(
      { city, state, country: countryCode, addressdetails: 1, namedetails: 1, limit: 5 },
      priority,
      giveUpAt - performance.now()
    );

    const hit = pickCityHit(hits, city, state, countryCode);
    if (hit) {
      return {
        result: {
          lat: parseFloat(hit.lat),
          lng: parseFloat(hit.lon),
          displayName: hit.display_name,
          source: CHECKED_PLACE_SOURCE,
        },
        status: 'ok',
      };
    }
    if (hits[0]) {
      console.warn(
        `[geocodingService] geocodeCityState rejected structured hit for "${city}, ${state}": ${hits[0].display_name}`
      );
    }
  } catch (err) {
    if (err instanceof NominatimUnavailableError) return { result: null, status: 'error' };
    sawError = true;
    logLookupError('geocodeCityState structured', err);
  }

  // Free-text fallback (covers small towns Nominatim's structured city/state
  // params sometimes miss, e.g. unincorporated places). This is the strategy that
  // matched wrong-state STREETS, so the same validation applies.
  for (const spelling of [city, ...otherWaysToWrite(city)]) {
    try {
      const hits = await searchNominatim(
        { q: `${spelling}, ${state}`, addressdetails: 1, namedetails: 1, limit: 5, countrycodes: countryCode },
        priority,
        giveUpAt - performance.now()
      );

      const hit = pickCityHit(hits, city, state, countryCode);
      if (hit) {
        return {
          result: {
            lat: parseFloat(hit.lat),
            lng: parseFloat(hit.lon),
            displayName: hit.display_name,
            source: CHECKED_PLACE_SOURCE,
          },
          status: 'ok',
        };
      }
      if (hits[0]) {
        console.warn(
          `[geocodingService] geocodeCityState rejected free-text hit for "${spelling}, ${state}": ${hits[0].display_name}`
        );
      }
    } catch (err) {
      if (err instanceof NominatimUnavailableError) return { result: null, status: 'error' };
      sawError = true;
      logLookupError('geocodeCityState free-text', err);
    }
  }

  if (sawError) return { result: null, status: 'error' };

  noSuchCity.delete(memoryKey); // so that it goes to the end of the map: the first key is always the oldest
  if (noSuchCity.size >= NO_SUCH_CITY_MAX) noSuchCity.delete(noSuchCity.keys().next().value as string);
  noSuchCity.set(memoryKey, Date.now() + NO_SUCH_CITY_TTL_MS);
  return { result: null, status: 'not_found' };
}

const stateCodeOf = new Map(Object.entries({ ...US_STATE_NAMES, ...CA_PROVINCE_NAMES }).map(([code, name]) => [normalizeRegionName(name), code]));

/** Every town of this name in the US and Canada. Null when the geocoder couldn't be asked. For background jobs. */
export async function townsNamed(city: string): Promise<{ state: string; lat: number; lng: number; isCity: boolean }[] | null> {
  try {
    const hits = await searchNominatim({ city, countrycodes: 'us,ca', addressdetails: 1, namedetails: 1, limit: 40 }, 'job');
    return towns(hits, city).flatMap((hit) => {
      const state = stateCodeOf.get(normalizeRegionName(String(hit.address?.state ?? hit.address?.province ?? hit.address?.territory ?? '')));
      // A hamlet or a part of a city has its own name under another key.
      const isCity = [hit.address?.city, hit.address?.town].some((n) => typeof n === 'string' && isNamed(city, n, true) && isNamed(n, city, true));
      return state ? [{ state, lat: parseFloat(hit.lat), lng: parseFloat(hit.lon), isCity }] : [];
    });
  } catch (err) {
    if (!(err instanceof NominatimUnavailableError)) logLookupError('townsNamed', err);
    return null;
  }
}

/** Regions abroad that importers shorten to one of our codes, for an answer without the ISO code. */
const REGIONS_ABROAD: Record<string, string> = { 'western australia': 'WA', aragon: 'AR', 'baja california': 'BC' };

/**
 * The town abroad that shares this name and this state's code: "Perth, WA" is in Western Australia and "Zaragoza, AR" in
 * Aragon. Undefined when there is none, null when the geocoder couldn't be asked. For background jobs.
 */
export async function townAbroad(city: string, state: string): Promise<{ country: string; displayName: string } | null | undefined> {
  try {
    const hits = await searchNominatim({ q: city, addressdetails: 1, namedetails: 1, limit: 40 }, 'job');
    const hit = towns(hits, city).find((h) => {
      if (['us', 'ca'].includes(String(h.address?.country_code ?? '').toLowerCase())) return false;
      const code = String(h.address?.['ISO3166-2-lvl4'] ?? '').toUpperCase().split('-')[1];
      return (code ?? REGIONS_ABROAD[normalizeRegionName(String(h.address?.state ?? ''))]) === state.toUpperCase();
    });
    return hit && { country: String(hit.address.country_code).toUpperCase(), displayName: String(hit.display_name) };
  } catch (err) {
    if (!(err instanceof NominatimUnavailableError)) logLookupError('townAbroad', err);
    return null;
  }
}

/** The hits that are a town with exactly this name. */
const towns = (hits: unknown, city: string): any[] =>
  (Array.isArray(hits) ? hits : []).filter(
    (hit) => PLACE_CLASSES.has(String(hit?.class ?? hit?.category ?? '')) && [hit.name, ...Object.values(hit.namedetails ?? {})].some((n) => typeof n === 'string' && isNamed(city, n, true) && isNamed(n, city, true))
  );
