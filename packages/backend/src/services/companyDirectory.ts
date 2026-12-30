/**
 * Which companies a /companies/[city-slug] page lists, and which cities have such a page (#567).
 *
 * One rule for both (2026-12-29). The list for the sitemap used to count companies with a looser filter of its own, and it
 * listed /companies/oklahoma-city-ok and /companies/temple-tx (3 companies) while the page counted 2 and answered 404.
 */
import { prisma } from '../lib/prisma';
import { canonicalCitySlug } from '../utils/citySlug';
import { RETAIL_JUNK_KEYWORDS } from '../utils/cityPageSales';
import { citySlugsServing, storedCityWhere } from './storedCityNames';

/** A sale of one of these types makes its organizer a company you can hire. */
export const HIRE_SALE_TYPES = ['ESTATE', 'AUCTION'];
/** Shown on the company cards. RETAIL is left out: about 55% of the scraped rows are junk (S934 audit). */
const DISPLAY_SALE_TYPES = [...HIRE_SALE_TYPES, 'YARD', 'FLEA_MARKET'];
export const MIN_COMPANIES_FOR_PAGE = 3;
const MAX_LISTED_CITIES = 200;

const companySaleWhere = (saleTypes: string[]) => ({ status: 'PUBLISHED', deletedAt: null, saleType: { in: saleTypes } });

/** A real business name, and not a restaurant, church or law firm. */
export function isCompanyName(businessName: string | null | undefined): boolean {
  const name = (businessName ?? '').trim().toLowerCase();
  return name.length > 2 && !RETAIL_JUNK_KEYWORDS.some((kw) => name.includes(kw));
}

/** The published sales of every company on this city's page, companies with a hireable sale here only. */
export async function companySalesInCity(citySlug: string) {
  const where = companySaleWhere(DISPLAY_SALE_TYPES);
  const sales = await prisma.sale.findMany({
    where: { ...where, ...(await storedCityWhere(citySlug, where)) },
    select: {
      saleType: true,
      endDate: true,
      organizer: { select: { id: true, businessName: true, website: true, avgRating: true, totalReviews: true } },
    },
  });
  const listed = sales.filter((s) => s.organizer && isCompanyName(s.organizer.businessName));
  const hireable = new Set(listed.filter((s) => HIRE_SALE_TYPES.includes(s.saleType)).map((s) => s.organizer.id));
  return listed.filter((s) => hireable.has(s.organizer.id));
}

export interface CompanyCity {
  slug: string;
  city: string;
  state: string;
  companyCount: number;
}

/** The cities whose page has enough companies to exist, most companies first. */
export async function listCompanyCities(): Promise<CompanyCity[]> {
  const where = companySaleWhere(HIRE_SALE_TYPES);
  const [groups, organizers] = await Promise.all([
    prisma.sale.groupBy({ by: ['city', 'state', 'organizerId'], where, _count: { _all: true } }),
    prisma.organizer.findMany({ where: { sales: { some: where } }, select: { id: true, businessName: true } }),
  ]);
  const companies = new Set(organizers.filter((o) => isCompanyName(o.businessName)).map((o) => o.id));

  const bySlug = new Map<string, { ids: Set<string>; names: Map<string, { city: string; state: string; sales: number }> }>();
  for (const g of groups) {
    if (!companies.has(g.organizerId)) continue;
    for (const slug of citySlugsServing(g.city, g.state)) {
      const entry = bySlug.get(slug) ?? { ids: new Set<string>(), names: new Map() };
      bySlug.set(slug, entry);
      entry.ids.add(g.organizerId);
      if (canonicalCitySlug(g.city, g.state) !== slug) continue; // a borough counts, but doesn't name the city
      const name = entry.names.get(`${g.city}|${g.state}`) ?? { city: g.city, state: g.state, sales: 0 };
      name.sales += g._count._all;
      entry.names.set(`${g.city}|${g.state}`, name);
    }
  }

  return Array.from(bySlug, ([slug, { ids, names }]) => {
    const [name] = Array.from(names.values()).sort((a, b) => b.sales - a.sales || a.city.localeCompare(b.city));
    const { cityName, stateCode } = cityFromSlug(slug);
    return { slug, city: name?.city ?? cityName, state: name?.state ?? stateCode, companyCount: ids.size };
  })
    .filter((c) => c.companyCount >= MIN_COMPANIES_FOR_PAGE)
    .sort((a, b) => b.companyCount - a.companyCount || a.slug.localeCompare(b.slug))
    .slice(0, MAX_LISTED_CITIES);
}

/** "st-louis-mo" -> St Louis, MO. */
export function cityFromSlug(slug: string): { cityName: string; stateCode: string } {
  const parts = slug.split('-');
  return {
    stateCode: parts[parts.length - 1].toUpperCase(),
    cityName: parts.slice(0, -1).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
  };
}
