import { getServerSideSitemapLegacy as getServerSideSitemap } from 'next-sitemap';
import api from '../lib/api';
import { publishedPosts } from '../data/blog/index';
import { isCityPageSlug } from '../lib/seo/cityPage';

export async function getServerSideProps(ctx: any) {
  try {
    const baseUrl = process.env.SITE_URL || 'https://finda.sale';

    // STATIC_LASTMOD: stable date for pages whose content doesn't change every request.
    // Google June 2024 policy: always-"now" lastmod is treated as inaccurate and ignored sitewide.
    // Bump this string only when the template/structure of static/city/category pages meaningfully changes.
    // 2026-07-28: bumped from '2026-06-22'. The 2026-07-21 canonical consolidation
    // (next.config.js redirects /estate-sales/:citySlug -> /city/:citySlug/estate-sales, 308)
    // left this constant dated BEFORE the redirect shipped, so the surviving canonical
    // /city/* URLs carried no freshness signal and Google never recrawled them --
    // GSC still reported the old URLs as indexed with the OLD googleCanonical.
    // 2026-09-29: bumped from '2026-07-28'. City hub and city+category templates changed materially
    // (curated per-city FAQ and About content, nearby-city links, fresh finds, directory) so crawlers
    // get a real freshness signal for those templates.
    const STATIC_LASTMOD = '2026-09-29';

    // Fetch all sales and tags to generate URLs
    const salesResponse = await api.get('/sales/sitemap', { headers: process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : undefined });
    const sales = salesResponse.data.sales || salesResponse.data;

    const tagsResponse = await api.get('/tags/popular', { headers: process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : undefined });
    const tags = tagsResponse.data.tags || [];

    // Note: /sales/sitemap returns only id+updatedAt for performance.
    // City slugs come from the dedicated /sales/city-slugs endpoint below.
    // Zip and neighborhood URLs derived from sales are intentionally empty here
    // (those were never the canonical source anyway).
    const cities: string[] = [];
    const zips: string[] = [];
    const neighborhoods: string[] = [];

    // Generate priority discovery pages
    const discoveryPages = [
      { path: '/', priority: 1.0, changefreq: 'daily' },
      { path: '/map', priority: 0.9, changefreq: 'daily' },
      { path: '/trending', priority: 0.8, changefreq: 'daily' },
      { path: '/search', priority: 0.8, changefreq: 'daily' },
      { path: '/cities', priority: 0.8, changefreq: 'weekly' },
      { path: '/categories', priority: 0.8, changefreq: 'weekly' },
      { path: '/encyclopedia', priority: 0.7, changefreq: 'weekly' },
      { path: '/about', priority: 0.6, changefreq: 'monthly' },
      { path: '/contact', priority: 0.5, changefreq: 'monthly' },
      { path: '/faq', priority: 0.5, changefreq: 'monthly' },
      { path: '/leaderboard', priority: 0.6, changefreq: 'weekly' },
      { path: '/blog', priority: 0.7, changefreq: 'daily' },
      { path: '/pricing', priority: 0.7, changefreq: 'monthly' },
      { path: '/terms', priority: 0.4, changefreq: 'monthly' },
      { path: '/privacy', priority: 0.4, changefreq: 'monthly' },
      { path: '/support', priority: 0.5, changefreq: 'monthly' },
    ];

    const staticUrls = discoveryPages.map((page) => ({
      loc: `${baseUrl}${page.path}`,
      lastmod: STATIC_LASTMOD,
      changefreq: page.changefreq,
      priority: page.priority,
    }));

    // Generate sale URLs (only published sales for SEO)
    // /sales/sitemap pre-filters to PUBLISHED in SQL and returns only { id, updatedAt }.
    // There is NO `status` field on the response — filtering on it here silently excluded
    // all 5,000 published sales (root cause: 0 sale URLs in sitemap). Do not re-add the filter.
    const saleUrls = Array.isArray(sales)
      ? sales.map((sale: any) => ({
          loc: `${baseUrl}/sales/${sale.id}`,
          lastmod: sale.updatedAt
            ? new Date(sale.updatedAt).toISOString()
            : new Date().toISOString(),
          changefreq: 'daily',
          priority: 0.8,
        }))
      : [];

    // S1071 policy: /organizers/[id] profile stubs REMOVED from the sitemap.
    // They were the single largest GSC crawled-not-indexed class (~60 of 226) —
    // thin leaderboard-derived pages. Do not re-add without board sign-off.

    // Fetch canonical city slugs (e.g. "grand-rapids-mi") + per-type ACTIVE sale counts.
    // S1071 crawl-budget policy: bare /city/[slug] hubs are included when the city has any active sale, but
    // every city×type variant (/city/[slug]/[category], /this-weekend/) is emitted ONLY
    // when that city has >= 3 ACTIVE sales of the relevant type (this-weekend gate:
    // >= 3 active of ANY type).
    // Rationale: 200 cities × 11 variants = 2,200 mostly-empty URLs were the dominant
    // GSC discovered-never-crawled class. Do not re-emit ungated variants.
    type CityRow = { slug: string; activeCount: number; activeByType: Record<string, number>; hasShownSale: boolean };
    let cityRows: CityRow[] = [];
    try {
      const citySlugsResponse = await api.get('/sales/city-slugs', { headers: process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : undefined });
      const raw = citySlugsResponse.data.slugs || citySlugsResponse.data || [];
      cityRows = raw
        .map((item: any) =>
          typeof item === 'string'
            ? { slug: item, activeCount: 0, activeByType: {}, hasShownSale: false }
            : {
                slug: item.slug,
                activeCount: Number(item.activeCount) || 0,
                activeByType: item.activeByType || {},
                hasShownSale: item.hasShownSale !== false, // absent from an older backend
              }
        )
        // Never list a slug whose page answers 404 (no city part, or a region that is not in the US or Canada).
        .filter((row: CityRow) => isCityPageSlug(row.slug));
    } catch {
      // Endpoint may not exist yet — skip city URLs gracefully
    }

    const MIN_ACTIVE_SALES_FOR_TYPE_PAGE = 3;
    // Category slug → Sale.saleType enum (must match backend /sales/by-city categoryMap)
    const SALE_CATEGORY_TYPE_MAP: Record<string, string> = {
      'estate-sales': 'ESTATE',
      'yard-sales': 'YARD',
      'auctions': 'AUCTION',
      'flea-markets': 'FLEA_MARKET',
      'resale': 'RETAIL',
    };
    const hasActiveOfType = (row: CityRow, saleType: string): boolean =>
      (Number(row.activeByType?.[saleType]) || 0) >= MIN_ACTIVE_SALES_FOR_TYPE_PAGE;

    // Bare city hubs + gated city+category URLs.
    // 2026-11-19 (GSC thin-page cleanup): a bare hub is listed only when the city has >= 1 ACTIVE sale.
    // /city/[slug] renders noindex when it shows no live sales (hasShownSale: a hidden junk listing doesn't count), and a sitemap must not list noindex pages.
    // (activeCount is an exact-city count; the page also shows sales within 35 mi, so a listed hub is never empty.)
    const cityCategoryUrls: any[] = [];
    for (const row of cityRows) {
      if (row.activeCount >= 1 && row.hasShownSale) {
        cityCategoryUrls.push({
          loc: `${baseUrl}/city/${row.slug}`,
          lastmod: STATIC_LASTMOD,
          changefreq: 'daily',
          priority: 0.75, // lowered from 0.8. Preserve crawl budget for core nav pages
        });
      }
      for (const [category, saleType] of Object.entries(SALE_CATEGORY_TYPE_MAP)) {
        if (!hasActiveOfType(row, saleType)) continue;
        cityCategoryUrls.push({
          loc: `${baseUrl}/city/${row.slug}/${category}`,
          lastmod: STATIC_LASTMOD,
          changefreq: 'daily',
          // 0.70 -> 0.75 (2026-07-28): matches what the now-removed /estate-sales/{city}
          // entries carried. These are the ONLY surviving form of the city+type page,
          // so they inherit the crawl priority the deprecated duplicates used to hold.
          priority: 0.75,
        });
      }
    }

    // /this-weekend/{city-slug} — gated on >= 3 active sales of ANY type
    const thisWeekendUrls = cityRows
      .filter((row) => row.activeCount >= MIN_ACTIVE_SALES_FOR_TYPE_PAGE)
      .map((row) => ({
        loc: `${baseUrl}/this-weekend/${row.slug}`,
        lastmod: STATIC_LASTMOD,
        changefreq: 'daily',
        priority: 0.7, // lowered from 0.8. Reduce crawl budget drain on GEO variants
      }));

    // DEPRECATED URL FAMILIES REMOVED (2026-07-28) -- do not re-add.
    // /estate-sales/{city}, /yard-sales/{city}, /auctions/{city} and /flea-markets/{city}
    // were 308-redirected to /city/{city}/{category} by the 2026-07-21 canonical
    // consolidation (next.config.js redirects()). This sitemap kept emitting them at
    // priority 0.75 -- HIGHER than the canonical /city/*/{category} entries at 0.70 --
    // which told Google the redirecting form was the current, preferred URL. Result:
    // GSC showed the old URLs still "Submitted and indexed" with googleCanonical set to
    // the OLD url and lastCrawlTime predating the redirect; the canonical /city/*
    // form stayed flat at ~20 URLs for nine weeks. A sitemap must never advertise a
    // URL that immediately redirects. The canonical entries are emitted above.

    // /companies/{city-slug} -- hire-intent company directory (#567).
    // Gated server-side: /companies/city-slugs only returns cities with >= 3
    // qualifying companies, counted by the page's own rule (backend
    // services/companyDirectory). Re-gated here on companyCount >= 3 for safety. Follows
    // the S1071 policy: no ungated GEO variants, STATIC_LASTMOD for template pages.
    let companiesUrls: any[] = [];
    try {
      const companySlugsResponse = await api.get('/companies/city-slugs', { headers: process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : undefined });
      const rawCompanySlugs = companySlugsResponse.data.slugs || [];
      companiesUrls = rawCompanySlugs
        .filter((row: any) => Boolean(row.slug) && (Number(row.companyCount) || 0) >= 3)
        .map((row: any) => ({
          loc: `${baseUrl}/companies/${row.slug}`,
          lastmod: STATIC_LASTMOD,
          changefreq: 'weekly',
          priority: 0.7,
        }));
    } catch {
      // Endpoint may not be deployed yet -- skip company URLs gracefully
    }

    // Generate neighborhood URLs
    const neighborhoodUrls = neighborhoods.map((neighborhood: string) => ({
      loc: `${baseUrl}/neighborhoods/${neighborhood}`,
      lastmod: STATIC_LASTMOD,
      changefreq: 'daily',
      priority: 0.7,
    }));

    // Generate zip URLs
    const zipUrls = zips.map((zip: string) => ({
      loc: `${baseUrl}/sales/zip/${zip}`,
      lastmod: STATIC_LASTMOD,
      changefreq: 'daily',
      priority: 0.6,
    }));

    // Generate tag/category URLs
    const tagUrls = tags.map((tag: any) => ({
      loc: `${baseUrl}/tags/${tag.slug}`,
      lastmod: STATIC_LASTMOD,
      changefreq: 'weekly',
      priority: 0.7,
    }));

    // Generate guide URLs (ADR-075 SEO Content Moat)
    // S1071 quality gate: include only (a) all 50 pricing-guides (median 422 words) and
    // (b) how-to guides with >= 350 words of real content. The other ~350 how-to entries
    // are ~160-word city-template stubs — the GSC crawled-rejected /guide/ class.
    // Word count is computed deterministically from data/seo-pages/index.json at
    // request time (module require is cached), so regenerating guides updates the gate.
    let guideUrls: any[] = [];
    try {
      const guideIndex = require('../data/seo-pages/index.json') as Array<{
        slug: string;
        type?: string;
        content?: unknown;
      }>;
      const countWords = (node: unknown): number => {
        if (typeof node === 'string') return node.split(/\s+/).filter(Boolean).length;
        if (Array.isArray(node)) return node.reduce((sum: number, child) => sum + countWords(child), 0);
        if (node && typeof node === 'object') {
          return Object.values(node as Record<string, unknown>).reduce(
            (sum: number, child) => sum + countWords(child),
            0
          );
        }
        return 0;
      };
      const MIN_HOWTO_WORDS = 350;
      guideUrls = guideIndex
        .filter(
          (guide) =>
            guide.type === 'pricing-guide' ||
            (guide.type === 'how-to' && countWords(guide.content) >= MIN_HOWTO_WORDS)
        )
        .map((guide) => ({
          loc: `${baseUrl}/guide/${guide.slug}`,
          lastmod: '2026-05-01',
          changefreq: 'weekly',
          priority: 0.7,
        }));
    } catch (err) {
      console.error('[sitemap] Could not load guide index:', err);
    }

    // Category pages (hardcoded item categories)
    const ITEM_CATEGORIES = [
      'furniture', 'clothing', 'electronics', 'books', 'antiques',
      'tools', 'kitchen', 'art', 'jewelry', 'other',
    ];
    const categoryUrls = ITEM_CATEGORIES.map((cat) => ({
      loc: `${baseUrl}/categories/${cat}`,
      lastmod: STATIC_LASTMOD,
      changefreq: 'daily',
      priority: 0.8,
    }));

    // Encyclopedia entries
    let encyclopediaUrls: any[] = [];
    try {
      const encyclopediaResponse = await api.get('/encyclopedia/entries', { headers: process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : undefined });
      const entries = encyclopediaResponse.data.entries || encyclopediaResponse.data || [];
      encyclopediaUrls = entries
        .filter((entry: any) => entry.slug)
        .map((entry: any) => ({
          loc: `${baseUrl}/encyclopedia/${entry.slug}`,
          lastmod: STATIC_LASTMOD,
          changefreq: 'weekly',
          priority: 0.7,
        }));
    } catch {
      // Graceful fallback — encyclopedia URLs are optional
    }

    // Blog post URLs (data/blog/index.ts is a local static module — no API call needed)
    const blogUrls = publishedPosts().map((post) => ({
      loc: `${baseUrl}/blog/${post.slug}`,
      lastmod: post.updatedDate ?? post.publishDate,
      changefreq: 'weekly',
      priority: 0.6,
    }));

    // Combine all URL sets
    // Note: /items/{id} URLs intentionally excluded — ~10k SSR leaf pages
    // exhaust crawl budget, crowding out city/sale/guide pages. ISR conversion pending.
    const fields = [
      ...staticUrls,
      ...saleUrls,
      ...cityCategoryUrls,
      ...thisWeekendUrls,
      ...companiesUrls,
      ...neighborhoodUrls,
      ...zipUrls,
      ...tagUrls,
      ...guideUrls,
      ...categoryUrls,
      ...encyclopediaUrls,
      ...blogUrls,
    ];

    return getServerSideSitemap(ctx, fields);
  } catch (error) {
    console.error('Error generating sitemap:', error);
    // Return empty sitemap if there's an error
    return getServerSideSitemap(ctx, []);
  }
}

// Default export to prevent next.js errors
export default function Sitemap() {}
