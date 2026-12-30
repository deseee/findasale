/**
 * Where the page of a town that isn't one leads now. "suite-101-carlsbad-ca" was the address of a page while an import called
 * its town "Suite 101 Carlsbad": it forwards to Carlsbad. Asked only for an address the map service has no town for.
 */
import { prisma } from '../lib/prisma';
import { canonicalCitySlug } from '../utils/citySlug';
import { tidyCity } from '../utils/tidyCity';
import { correctedCitySlugs } from '../jobs/importedPlaceRepairJob';

const REREAD_MS = 10 * 60_000; // made-up addresses are asked for in bulk by crawlers
let moved: { at: number; slugs: Promise<Map<string, string>> } | null = null;

/** The slug to forward to, or null: a plain 404. Never throws. */
export async function movedCitySlug(slug: string, cityName: string, stateCode: string): Promise<string | null> {
  try {
    if (!moved || Date.now() - moved.at > REREAD_MS) moved = { at: Date.now(), slugs: correctedCitySlugs() };
    const tidied = tidyCity(cityName.replace(new RegExp(`\\b${stateCode}\\b`, 'gi'), stateCode), stateCode); // "Seattle Wa Seattle"
    for (const to of [(await moved.slugs).get(slug), ...[tidied.city, tidied.maybe].map((city) => city && canonicalCitySlug(city, stateCode))]) {
      if (to && to !== slug && (await prisma.cityCoordinate.findUnique({ where: { slug: to }, select: { slug: true } }))) return to;
    }
    return null;
  } catch (err) {
    moved = null;
    console.error(`[movedCity] ${slug}:`, err instanceof Error ? err.message : err);
    return null;
  }
}
