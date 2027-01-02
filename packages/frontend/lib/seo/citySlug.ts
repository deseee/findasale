/**
 * Canonical city-slug generation — FRONTEND COPY.
 *
 * This is a deliberate local copy of packages/backend/src/utils/citySlug.ts.
 * packages/frontend must never import from `@findasale/shared` (breaks the
 * Vercel build — CLAUDE.md §8), and it cannot import from the backend package
 * either, so the logic is duplicated here rather than shared. If you change
 * one, change the other; the two must stay byte-for-byte equivalent in
 * behavior or the duplicate-URL bug this fixes will come straight back.
 *
 * See the backend file for the full root-cause writeup (2026-07-28).
 *
 * Edge-runtime safe: used by middleware.ts. No Node-only APIs.
 */

/** The contract every emitted city slug must satisfy (mirrors the backend validator). */
export const CITY_SLUG_PATTERN = /^[a-z0-9-]+-[a-z]{2}$/;

/**
 * Cheap pre-filter: true when a slug is already made only of slug-safe
 * characters and holds no word with a second spelling, so callers on a hot path (middleware runs on every /city/,
 * /sales/, /this-weekend/, /companies/ and /organizers/ request) can skip the
 * full normalization for the overwhelming majority of URLs that need nothing.
 */
export function isCitySlugSafe(slug: string): boolean {
  return /^[a-z0-9-]+$/.test(slug) && !/(^|-)(saint|sainte|ft|mt|mc)-/.test(slug);
}

function normalizeSlugPart(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')          // strip combining marks (accents)
    .replace(/['\u2018\u2019\u02bc\u0060.]/g, '') // DELETE dots + apostrophes (no hyphen)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** "Mt View" and "Mt Home" are short for Mountain, not Mount, so they are left as written. */
const MOUNTAIN_NAMES = 'view|home|lakes?|brook|grove|iron|city|park|green|top|pine|ranch|village|center';
const MT_AS_MOUNT = new RegExp(`^mt(?=-(?!(?:${MOUNTAIN_NAMES})(?:-|$)))`);

/**
 * One spelling per city (2026-12-29): "Saint Louis" and "St. Louis" were two pages, /city/saint-louis-mo and
 * /city/st-louis-mo. St, Ste, Fort and Mount are the spellings the curated pages and their rankings already use.
 * Only a word with more of the name behind it changes, so a town called just "Fort" or "Saint" keeps its name, and
 * "Saint" and "Sainte" (different towns in Quebec) stay apart. "Mc Donald" is McDonald: no town has a Mc of its own. Input is the slug's city part, without the state.
 */
function oneSpelling(cityPart: string): string {
  return cityPart
    .replace(/(^|-)saint(?=-)/g, '$1st')
    .replace(/(^|-)sainte(?=-)/g, '$1ste')
    .replace(/^ft(?=-)/, 'fort')
    .replace(MT_AS_MOUNT, 'mount')
    .replace(/(^|-)mc-(?=[a-z]{2})/g, '$1mc');
}

/** Build the canonical slug for a city + state pair. Null when impossible. */
export function canonicalCitySlug(
  city: string | null | undefined,
  state: string | null | undefined
): string | null {
  if (!city || !state) return null;

  const citySlug = oneSpelling(normalizeSlugPart(city));
  const stateSlug = normalizeSlugPart(state);

  if (!citySlug) return null;
  if (!/^[a-z]{2}$/.test(stateSlug)) return null;

  const slug = `${citySlug}-${stateSlug}`;
  return CITY_SLUG_PATTERN.test(slug) ? slug : null;
}

/**
 * Normalize an already-formed slug string from a URL to its canonical form.
 * Idempotent, so input !== output is a safe redirect trigger with no loop risk.
 * Returns null if no valid slug can be produced.
 */
export function normalizeCitySlug(slug: string | null | undefined): string | null {
  if (!slug) return null;
  const normalized = normalizeSlugPart(slug);
  if (!CITY_SLUG_PATTERN.test(normalized)) return null;
  return `${oneSpelling(normalized.slice(0, -3))}${normalized.slice(-3)}`;
}
