/**
 * City names as they stand on our sales, matched to a city page's slug.
 *
 * Comparing a name read off the slug ("St Louis", "Winston Salem") with Sale.city missed "St. Louis", "Saint Louis" and
 * "Winston-Salem", while the lists behind the sitemap did count them. Both sides now go through citySlugsServing().
 */
import { prisma } from '../lib/prisma';
import { canonicalCitySlug, normalizeCitySlug } from '../utils/citySlug';

/** Boroughs and nicknames that belong on a big city's page as well as on their own. */
const ALSO_LISTED_UNDER: Record<string, string[]> = {
  'new-york-ny': ['New York City', 'NYC', 'Brooklyn', 'Queens', 'Bronx', 'Staten Island', 'Manhattan'],
  'los-angeles-ca': ['LA', 'Los Angeles City'],
  'chicago-il': ['Chicago City'],
};
const PARENT_SLUG = new Map(
  Object.entries(ALSO_LISTED_UNDER).flatMap(([parent, names]) =>
    names.map((name) => [canonicalCitySlug(name, parent.slice(-2)) as string, parent] as const)
  )
);

/** "DC" is also stored as "D.C.". */
export function storedStates(stateCode: string): string[] {
  const [a, b] = stateCode.toUpperCase();
  return [`${a}${b}`, `${a}.${b}.`, `${a}.${b}`];
}

/** Every city page a sale with this city and state belongs on: its own, and the big city's for a borough. */
export function citySlugsServing(city: string | null | undefined, state: string | null | undefined): string[] {
  const slug = canonicalCitySlug(city, state);
  if (!slug || !state || !storedStates(slug.slice(-2)).includes(state.toUpperCase())) return [];
  const parent = PARENT_SLUG.get(slug);
  return parent ? [slug, parent] : [slug];
}

/** Prisma filter for the sales on this city's page. `among` narrows the look-up of names to the sales that matter. */
export async function storedCityWhere(slug: string, among: Record<string, unknown> = {}) {
  const canonical = normalizeCitySlug(slug) ?? slug;
  const state = { in: storedStates(canonical.slice(-2)), mode: 'insensitive' as const };
  const rows = await prisma.sale.groupBy({ by: ['city', 'state'], where: { ...among, state } });
  const cities = rows.filter((r) => citySlugsServing(r.city, r.state).includes(canonical)).map((r) => r.city);
  return { state, city: { in: Array.from(new Set(cities)) } };
}
