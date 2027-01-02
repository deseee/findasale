/**
 * City slug -> centre point, behind /sales/by-city: the saved CityCoordinate row, else the geocoder (saved for next time).
 *
 * geocoderStatus lets /by-city tell a confirmed nonexistent place (not_found) apart from a geocoder outage (error). Both
 * used to collapse into the same `null` centre, which is how a fake slug like "zzqqxx-mi" rendered a 200.
 *
 * Rows saved before 2026-12-28 were never checked for BEING the place asked for: "Zaragoza, AR" was saved as a street
 * called Zaragoza Way, and "Miami, Miami" as Miami. Those pages then listed the sales around the wrong point. Such a row is
 * looked up again once, in the background, unless the site has a listing of its own under that name.
 */
import { prisma } from '../lib/prisma';
import { canonicalCitySlug, otherSlugSpellings } from '../utils/citySlug';
import { storedStates } from './storedCityNames';
import { geocodeCityStateWithStatus, checkedPlaceWhere, isCheckedPlace, KEPT_FOR_LISTING_SOURCE, type GeocodeCityStateResult } from './geocodingService';

export interface CityCentre {
  centroid: { lat: number; lng: number } | null;
  geocoderStatus: GeocodeCityStateResult['status'];
}

/** Background lookups get 4 a minute, all jobs together, so a crawl of old pages must not build up a long queue. */
const MAX_RECHECKS_AT_ONCE = 5;
const rechecking = new Set<string>();

const KEPT_DAYS = 7;

/** Whether the site has, or had, a listing under this city's own name. Compared as slugs, so "O'Fallon" is found for "ofallon-mo". */
export async function hasOwnListing(slug: string, stateCode: string): Promise<boolean> {
  const rows = await prisma.sale.findMany({
    where: { status: { in: ['PUBLISHED', 'ENDED'] }, deletedAt: null, state: { in: storedStates(stateCode), mode: 'insensitive' } },
    select: { city: true },
    distinct: ['city'],
  });
  return rows.some((r) => canonicalCitySlug(r.city, stateCode) === slug);
}

async function save(slug: string, city: string, state: string, hit: NonNullable<GeocodeCityStateResult['result']>): Promise<void> {
  const place = { lat: hit.lat, lng: hit.lng, source: hit.source };
  await prisma.cityCoordinate.upsert({
    where: { slug },
    create: { slug, city, state, ...place },
    update: { ...place, geocodedAt: new Date() },
  });
}

/** Look an unchecked row up again: keep it, correct it, or drop it when there is no such place. Never throws. */
export async function recheckSavedCity(slug: string, city: string, state: string): Promise<'kept' | 'corrected' | 'dropped' | 'skipped'> {
  if (rechecking.has(slug) || rechecking.size >= MAX_RECHECKS_AT_ONCE) return 'skipped';
  rechecking.add(slug);
  try {
    if (await hasOwnListing(slug, state)) {
      // A real listing carries this name, so its page stays whatever the geocoder thinks of the spelling.
      await prisma.cityCoordinate.updateMany({ where: { slug }, data: { source: KEPT_FOR_LISTING_SOURCE, geocodedAt: new Date() } });
      return 'kept';
    }
    const { result, status } = await geocodeCityStateWithStatus(city, state, 'job');
    if (result) {
      await save(slug, city, state, result);
      return 'corrected';
    }
    if (status !== 'not_found') return 'skipped'; // the geocoder is having a bad day: ask again next time
    await prisma.cityCoordinate.deleteMany({ where: { slug, NOT: checkedPlaceWhere } });
    console.warn(`[cityCentre] dropped ${slug}: no such place, and no listing of its own`);
    return 'dropped';
  } catch (err) {
    console.error(`[cityCentre] recheck of ${slug} failed (non-fatal):`, err instanceof Error ? err.message : err);
    return 'skipped';
  } finally {
    rechecking.delete(slug);
  }
}

/** A centre saved under the city's other spelling ("saint-louis-mo", before 2026-12-29), copied to this one. */
async function takeOverOtherSpelling(slug: string, city: string, state: string) {
  const others = otherSlugSpellings(slug);
  if (others.length === 0) return null;
  const row = await prisma.cityCoordinate.findFirst({ where: { slug: { in: others } } });
  if (!row) return null;
  const place = { lat: row.lat, lng: row.lng, source: row.source };
  await prisma.cityCoordinate
    .upsert({ where: { slug }, create: { slug, city, state, ...place }, update: {} })
    .catch((err) => console.error('[sales/by-city] CityCoordinate persist error (non-fatal):', err));
  return row;
}

export async function resolveCityCentre(slug: string, cityName: string, stateCode: string): Promise<CityCentre> {
  const saved = (await prisma.cityCoordinate.findUnique({ where: { slug } })) ?? (await takeOverOtherSpelling(slug, cityName, stateCode));
  if (saved) {
    // A name kept only for its listing is looked at again after a week: the listing may have ended or moved.
    const kept = saved.source === KEPT_FOR_LISTING_SOURCE && saved.geocodedAt.getTime() > Date.now() - KEPT_DAYS * 86_400_000;
    if (!kept && !isCheckedPlace(saved)) void recheckSavedCity(slug, cityName, stateCode);
    return { centroid: { lat: saved.lat, lng: saved.lng }, geocoderStatus: 'ok' };
  }

  const { result, status } = await geocodeCityStateWithStatus(cityName, stateCode);
  if (!result) {
    // A place the geocoder doesn't know but that has a listing here is served by its exact name, never as "not found".
    if (status === 'not_found' && (await hasOwnListing(slug, stateCode))) return { centroid: null, geocoderStatus: 'ok' };
    return { centroid: null, geocoderStatus: status };
  }

  try {
    await save(slug, cityName, stateCode, result);
  } catch (err) {
    // Non-fatal: worst case we look it up again on the next request.
    console.error('[sales/by-city] CityCoordinate persist error (non-fatal):', err);
  }
  return { centroid: { lat: result.lat, lng: result.lng }, geocoderStatus: 'ok' };
}
