import { Request, Response } from 'express';
import { CITY_SLUG_PATTERN, normalizeCitySlug } from '../utils/citySlug';
import { MIN_COMPANIES_FOR_PAGE, cityFromSlug, companySalesInCity, listCompanyCities } from '../services/companyDirectory';

// ---------------------------------------------------------------------------
// #567 Hire-intent company directory
// Powers /companies/[city-slug] pages targeting "estate sale companies [city]"
// and "estate liquidation companies [city]" GSC queries.
//
// Which organizers count as a company, and which cities have a page, is decided
// in services/companyDirectory for both endpoints here.
// Public data only: name, city, sale activity, website. No emails or phones.
// ---------------------------------------------------------------------------

const MAX_COMPANIES = 50;

function normalizeWebsite(website: string | null): string | null {
  if (!website) return null;
  const trimmed = website.trim();
  if (trimmed.length < 4 || !trimmed.includes('.')) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

interface CompanyAccumulator {
  id: string;
  businessName: string;
  website: string | null;
  avgRating: number | null;
  totalReviews: number;
  saleTypes: Set<string>;
  totalSaleCount: number;
  activeSaleCount: number;
}

// GET /companies/by-city/:citySlug
// Returns qualifying companies for a city slug like "denver-co".
export async function getCompaniesByCity(req: Request, res: Response) {
  try {
    if (!CITY_SLUG_PATTERN.test(req.params.citySlug)) {
      return res.status(400).json({ error: 'Invalid city slug format' });
    }
    // "saint-louis-mo" is answered as "st-louis-mo": one city, one page.
    const citySlug = normalizeCitySlug(req.params.citySlug) ?? req.params.citySlug;
    const { cityName, stateCode } = cityFromSlug(citySlug);
    const sales = await companySalesInCity(citySlug);

    const now = new Date();
    const byOrganizer = new Map<string, CompanyAccumulator>();

    for (const sale of sales) {
      const org = sale.organizer;

      let acc = byOrganizer.get(org.id);
      if (!acc) {
        acc = {
          id: org.id,
          businessName: org.businessName.trim(),
          website: normalizeWebsite(org.website),
          avgRating: org.avgRating ?? null,
          totalReviews: org.totalReviews ?? 0,
          saleTypes: new Set<string>(),
          totalSaleCount: 0,
          activeSaleCount: 0,
        };
        byOrganizer.set(org.id, acc);
      }
      acc.saleTypes.add(sale.saleType);
      acc.totalSaleCount += 1;
      if (sale.endDate >= now) acc.activeSaleCount += 1;
    }

    const companies = Array.from(byOrganizer.values())
      .sort(
        (a, b) =>
          b.activeSaleCount - a.activeSaleCount ||
          b.totalSaleCount - a.totalSaleCount ||
          a.businessName.localeCompare(b.businessName)
      )
      .slice(0, MAX_COMPANIES)
      .map((c) => ({
        id: c.id,
        businessName: c.businessName,
        website: c.website,
        avgRating: c.avgRating,
        totalReviews: c.totalReviews,
        saleTypes: Array.from(c.saleTypes),
        totalSaleCount: c.totalSaleCount,
        activeSaleCount: c.activeSaleCount,
      }));

    return res.json({
      city: cityName,
      state: stateCode,
      slug: citySlug,
      companies,
      totalCount: companies.length,
      minCompaniesForPage: MIN_COMPANIES_FOR_PAGE,
    });
  } catch (err) {
    console.error('[companies/by-city] error:', err);
    return res.status(500).json({ error: 'Failed to fetch companies' });
  }
}

// GET /companies/city-slugs
// The cities whose company page exists, for sitemaps and getStaticPaths.
export async function getCompanyCitySlugs(_req: Request, res: Response) {
  try {
    const slugs = await listCompanyCities();
    return res.json({ slugs, total: slugs.length });
  } catch (err) {
    console.error('[companies/city-slugs] error:', err);
    return res.status(500).json({ error: 'Failed to fetch company city slugs' });
  }
}
