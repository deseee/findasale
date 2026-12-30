/**
 * Pure guards for pages/sales/[id].tsx getStaticProps (2026-11-19, GSC 404 cleanup).
 * Kept free of Next/React imports so lib/__tests__/salePage.test.ts can run them under node:test.
 */
import { CITY_SLUG_PATTERN, normalizeCitySlug } from './citySlug';
import { SHORT_DAY_AND_YEAR, formatSaleDateRange, type SaleDates } from '../saleDates';

/**
 * Sale.id is Prisma `@default(cuid())` (schema.prisma `model Sale`): 25 lowercase alphanumerics
 * starting with "c". The check mirrors pages/organizers/[id].tsx (/^[a-z0-9]{20,30}$/) so it can
 * never reject a real id, while still turning away truncated ids (/sales/c, /sales/cm), route
 * placeholders, percent-encoded junk and lone surrogates (which made encodeURIComponent throw).
 */
const SALE_ID_PATTERN = /^[a-z0-9]{20,30}$/;

export function isValidSaleId(id: unknown): id is string {
  try {
    return typeof id === 'string' && SALE_ID_PATTERN.test(id);
  } catch {
    return false;
  }
}

/**
 * Body of the backend's 410 for a removed sale (packages/backend/src/utils/saleGone.ts).
 * Returns the /city/<slug> path to 301 to, or null when there is no usable slug.
 */
export function goneSaleRedirectPath(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const { code, citySlug } = body as { code?: unknown; citySlug?: unknown };
  if (code !== 'SALE_GONE') return null;
  if (typeof citySlug !== 'string' || !CITY_SLUG_PATTERN.test(citySlug)) return null;
  return `/city/${normalizeCitySlug(citySlug) ?? citySlug}`; // straight to the city's one page, not through a second redirect
}

/**
 * Thin sale page: nothing on it but a title, date and place. No public items, no photos and
 * (almost) no description. These are what GSC files under "Discovered/Crawled - currently not
 * indexed" and "Duplicate, Google chose different canonical", so the page is noindex. KEEP IN SYNC
 * with packages/backend/src/utils/thinSale.ts (GET /sales/sitemap leaves the same sales out).
 */
export const THIN_SALE_MIN_DESCRIPTION_CHARS = 50;

export function isThinSale(sale: {
  items?: unknown[] | null;
  photoUrls?: unknown[] | null;
  description?: string | null;
}): boolean {
  const itemCount = Array.isArray(sale.items) ? sale.items.length : 0;
  const photoCount = Array.isArray(sale.photoUrls) ? sale.photoUrls.length : 0;
  const descriptionChars = typeof sale.description === 'string' ? sale.description.trim().length : 0;
  return itemCount === 0 && photoCount === 0 && descriptionChars < THIN_SALE_MIN_DESCRIPTION_CHARS;
}

type SaleHead = SaleDates & {
  title: string;
  city?: string | null;
  state?: string | null;
  typeLabel?: string | null;
  description?: string | null;
  isOngoing?: boolean;
  saleType?: string;
  organizer?: { businessName?: string | null };
};

const saleDatesText = (sale: SaleHead): string =>
  sale.isOngoing || sale.saleType === 'RETAIL' || !sale.startDate ? '' : formatSaleDateRange(sale, { end: SHORT_DAY_AND_YEAR });

/**
 * The page title. Hundreds of imported sales are called just "Estate Sale" or repeat every week under one name, so the city and
 * the dates go in, which is also what someone searching wants to see. A city the title already names is not repeated.
 */
export function saleHeadTitle(sale: SaleHead): string {
  const named = !sale.city || sale.title.toLowerCase().includes(sale.city.toLowerCase());
  const place = named ? '' : ` in ${[sale.city, sale.state].filter(Boolean).join(', ')}`;
  const dates = saleDatesText(sale);
  return `${sale.title}${place}${dates ? ` (${dates})` : ''}. FindA.Sale`;
}

const MAX_META_DESCRIPTION = 300;

/** The description search engines and link previews get: the seller's own words, else what is known about this one sale. */
export function saleMetaDescription(sale: SaleHead): string {
  const own = (sale.description ?? '').replace(/\s+/g, ' ').trim();
  if (own.length > MAX_META_DESCRIPTION) return `${own.slice(0, MAX_META_DESCRIPTION).replace(/\s+\S*$/, '')}…`;
  if (own) return own;
  const dates = saleDatesText(sale);
  const place = [sale.city, sale.state].filter(Boolean).join(', ');
  const by = sale.organizer?.businessName?.trim();
  return `${sale.typeLabel || 'Sale'}${place ? ` in ${place}` : ''}${dates ? `, ${dates}` : ''}${by ? `, by ${by}` : ''}. See photos, dates and directions on FindA.Sale.`;
}

/**
 * How long a freshly rendered sale page may stay (seconds). An early-access sale is rendered without its description, dates and
 * items, so that copy goes as soon as the sale opens up to everyone, not after the usual week.
 */
export function saleRevalidateSeconds(sale: { status?: string | null; locked?: boolean; minutesUntilUnlock?: number | null }): number {
  if (sale.status === 'ENDED') return 2592000;
  if (sale.locked) return Math.min(604800, Math.max(60, Math.ceil(Number(sale.minutesUntilUnlock) || 0) * 60 + 60));
  return 604800;
}
