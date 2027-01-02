/**
 * What a city page (/city/:slug, /city/:slug/:category, /this-weekend/:city) answers with, decided in one place for the
 * curated pages and their internal-ssr siblings. Pure, tested in lib/__tests__/cityPage.test.ts.
 */
import { CITY_SLUG_PATTERN } from './citySlug';
import { hasKnownCityRegion } from './cityRegion';

export interface CityPlace {
  cityName: string;
  cityState: string;
}

/**
 * "grand-rapids-mi" -> Grand Rapids, MI. Null when the slug cannot be a place: malformed, no city part, or a region that
 * is not a US state or territory or a Canadian province. Static, so an outage can never turn a real page into a 404.
 */
export function cityFromSlug(slug: unknown): CityPlace | null {
  if (typeof slug !== 'string' || !CITY_SLUG_PATTERN.test(slug) || !hasKnownCityRegion(slug)) return null;
  const parts = slug.split('-').filter(Boolean);
  const cityState = (parts.pop() ?? '').toUpperCase();
  const cityName = parts.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return cityName && cityState ? { cityName, cityState } : null;
}

export type CityLookup = 'found' | 'not-found' | 'unavailable';

/**
 * Reads the body of GET /sales/by-city/:slug (null when the request failed or was not a 2xx).
 *  - not-found: the backend looked and there is no such place ("tijuana-bc": BC is a province, but Tijuana is not in it).
 *    A 404 that may be cached.
 *  - unavailable: the backend or its geocoder could not answer, so nobody knows. Never a 404 and never cached.
 *  - found: a real place, even with no sales today.
 */
export function cityLookup(body: unknown): CityLookup {
  if (!body || typeof body !== 'object') return 'unavailable';
  const { geocoderStatus, sales } = body as { geocoderStatus?: unknown; sales?: unknown };
  if (geocoderStatus === 'not_found') return 'not-found';
  if (geocoderStatus === 'error' || !Array.isArray(sales)) return 'unavailable';
  return 'found';
}

/** True for a slug whose page can exist: what a sitemap may list. */
export const isCityPageSlug = (slug: unknown): boolean => cityFromSlug(slug) !== null;

/**
 * What a 'not-found' page answers with: a permanent forward when the address was an import's wrong name for a town
 * ("suite-101-carlsbad-ca" is Carlsbad), else a 404. `path` makes the page's address from a city slug.
 */
export function missingCity(body: unknown, path: (slug: string) => string): { redirect: { destination: string; permanent: true } } | { notFound: true } {
  const movedTo = (body as { movedTo?: unknown } | null)?.movedTo;
  // The build can't store a forward (Next.js refuses it). The page is made again on its first visit after a day.
  const building = process.env.NEXT_PHASE === 'phase-production-build';
  if (building || !isCityPageSlug(movedTo)) return { notFound: true };
  return { redirect: { destination: path(movedTo as string), permanent: true } };
}
