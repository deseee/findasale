/**
 * GET /sales/city-slugs: the city pages the sitemap, getStaticPaths and the nearby links are built from.
 *
 * Every (city, state) spelling is counted under its one slug (utils/citySlug), and before the cut to the 200 biggest: cutting
 * first left out the sales of a city's rarer spelling. "Active" is what /sales/by-city counts (utils/cityPageSales), so a page
 * listed here for its active sales is never empty or noindex.
 */
import { prisma } from '../lib/prisma';
import { canonicalCitySlug } from '../utils/citySlug';
import { activeSaleWhere, isShownOnCityPage } from '../utils/cityPageSales';

const MAX_CITIES = 200;
/** This many sales other than RETAIL settle it: a hidden one among them is rare (an unconfirmed Facebook event). */
const SURELY_SHOWN = 5;

export interface CitySlugRow {
  slug: string;
  /** The spelling most sales use. */
  city: string;
  state: string;
  /** Published and ended sales. */
  count: number;
  activeCount: number;
  activeByType: Record<string, number>;
  /** At least one active sale is one the page shows. The sitemap leaves the city out otherwise. */
  hasShownSale: boolean;
}

export async function listCitySlugs(now: Date = new Date()): Promise<CitySlugRow[]> {
  // Removed sales don't count: /by-city ignores them too (cityCentreService hasOwnListing), so a city known only from a
  // removed listing would be in the sitemap while its page answers 404.
  const rows = await prisma.$queryRaw<Array<{ city: string; state: string; count: bigint }>>`
    SELECT city, state, COUNT(*) AS count
    FROM "Sale"
    WHERE status IN ('PUBLISHED', 'ENDED')
      AND "deletedAt" IS NULL
      AND city IS NOT NULL
      AND state IS NOT NULL
    GROUP BY city, state
    ORDER BY count DESC, city, state
  `;

  // canonicalCitySlug() is null for names that can't be a URL ("里士满"): those have no page.
  const bySlug = new Map<string, CitySlugRow & { cities: string[] }>();
  for (const r of rows) {
    const slug = canonicalCitySlug(r.city, r.state);
    if (!slug) continue;
    const row = bySlug.get(slug);
    if (row) {
      row.count += Number(r.count);
      row.cities.push(r.city);
    } else {
      bySlug.set(slug, {
        slug, city: r.city, state: r.state, count: Number(r.count), activeCount: 0, activeByType: {}, hasShownSale: false, cities: [r.city],
      });
    }
  }
  const biggest = Array.from(bySlug.values()).sort((a, b) => b.count - a.count).slice(0, MAX_CITIES);

  // S1071 crawl budget: active counts per type, so the sitemap lists city and type pages only where there is real inventory.
  // The page is a radius search, so a sale without coordinates isn't on it. saleType: ESTATE | YARD | AUCTION | FLEA_MARKET | RETAIL.
  const activeWhere = { ...activeSaleWhere(now), lat: { not: null }, lng: { not: null } };
  const activeRows = await prisma.sale.groupBy({
    by: ['city', 'state', 'saleType'],
    where: { ...activeWhere, city: { in: biggest.flatMap((r) => r.cities) } },
    _count: { _all: true },
  });
  const listed = new Map(biggest.map((r) => [r.slug, r]));
  for (const r of activeRows) {
    const row = listed.get(canonicalCitySlug(r.city, r.state) ?? '');
    if (!row) continue;
    row.activeCount += r._count._all;
    row.activeByType[r.saleType] = (row.activeByType[r.saleType] ?? 0) + r._count._all;
  }

  // Only a city with next to nothing but RETAIL can have all of its sales hidden, so only those are read one by one.
  const unsure = new Set<string>();
  for (const row of biggest) {
    if (row.activeCount - (row.activeByType.RETAIL ?? 0) >= SURELY_SHOWN) row.hasShownSale = true;
    else if (row.activeCount > 0) unsure.add(row.slug);
  }
  if (unsure.size > 0) {
    const sales = await prisma.sale.findMany({
      where: { ...activeWhere, city: { in: biggest.filter((r) => unsure.has(r.slug)).flatMap((r) => r.cities) } },
      select: { city: true, state: true, title: true, saleType: true, scrapedMetadata: true },
    });
    for (const s of sales) {
      const slug = canonicalCitySlug(s.city, s.state) ?? '';
      if (unsure.has(slug) && isShownOnCityPage(s)) listed.get(slug)!.hasShownSale = true;
    }
  }
  return biggest.map(({ cities: _cities, ...row }) => row);
}
