/**
 * This Weekend Sales — ISR City Page
 * Route: /this-weekend/grand-rapids-mi
 *
 * Shows sales overlapping the coming Friday–Sunday for a given city.
 * Revalidates every 4 hours so the weekend window stays current.
 */

import { GetStaticProps, GetStaticPaths } from 'next';
import { jsonLdSafe } from '@/lib/jsonLdSafe';
import { buildListingEvent, JsonLdNode } from '@/lib/seo/eventJsonLd';
import { toPublicSaleList } from '@/lib/seo/publicSaleLocation';
import { CITY_SLUG_PATTERN } from '@/lib/seo/citySlug';
import { hasKnownCityRegion } from '@/lib/seo/cityRegion';
import Head from 'next/head';
import Link from 'next/link';
import { useClientNow } from '@/hooks/useClientNow';
import WeekendEmailSignup from '../../components/WeekendEmailSignup';

interface SaleListing {
  id: string;
  title: string;
  saleType: string;
  startDate: string;
  endDate: string;
  city: string;
  state: string;
  address: string;
  photoUrl: string | null;
  status: string;
  organizer: { id: string; businessName: string } | null;
}

interface ThisWeekendPageProps {
  citySlug: string;
  cityName: string;
  cityState: string;
  sales: SaleListing[];
  totalCount: number;
  weekendStart: string;  // ISO string. Friday 00:00
  weekendEnd: string;    // ISO string. Sunday 23:59
  activeCount: number;   // city-wide ACTIVE (any type) sale count -- drives the noindex gate below, mirrors the sitemap's own thisWeekendUrls >=3 threshold (server-sitemap.xml.tsx)
}

/**
 * Returns the next Friday–Sunday range (handles all day-of-week cases). Worked out once, on the
 * server, and passed down as props. UTC throughout, because the range is formatted in the browser
 * too: local getters there would print Thursday for a Friday 00:00 UTC start.
 */
function getThisWeekendRange(): { start: Date; end: Date } {
  const now = new Date();
  const day = now.getUTCDay(); // 0=Sun, 1=Mon…6=Sat
  // Fri/Sat/Sun: use the weekend currently in progress (offset back to this Friday).
  // Mon-Thu: use the upcoming weekend (offset forward to the next Friday).
  // Fixed 2026-08-28 (seo-geo-monitor S dispatch) — the old `|| 7` fallback always
  // jumped to NEXT Friday even when today WAS Friday/Sat/Sun, so the page showed next
  // weekend instead of the one that's happening right now on 3 of every 7 days.
  const fridayOffset = day === 5 ? 0 : day === 6 ? -1 : day === 0 ? -2 : 5 - day;
  const friday = new Date(now);
  friday.setUTCDate(now.getUTCDate() + fridayOffset);
  friday.setUTCHours(0, 0, 0, 0);
  const sunday = new Date(friday);
  sunday.setUTCDate(friday.getUTCDate() + 2);
  sunday.setUTCHours(23, 59, 59, 999);
  return { start: friday, end: sunday };
}

/** Format a date range as "May 23–25, 2026" or "May 30 – Jun 1, 2026" */
function formatWeekendRange(start: Date, end: Date): string {
  const startMonth = start.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const endMonth = end.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const year = end.getUTCFullYear();
  if (startMonth === endMonth) {
    return `${startMonth} ${start.getUTCDate()}–${end.getUTCDate()}, ${year}`;
  }
  return `${startMonth} ${start.getUTCDate()} – ${endMonth} ${end.getUTCDate()}, ${year}`;
}

export default function ThisWeekendPage({
  citySlug,
  cityName,
  cityState,
  sales,
  totalCount,
  weekendStart,
  weekendEnd,
  activeCount,
}: ThisWeekendPageProps) {
  // Null on the server and on the first client render (this page is cached for a day), so the
  // Live and Ended badges only appear after mount. See hooks/useClientNow.ts.
  const clientNow = useClientNow();

  const title = `Sales This Weekend in ${cityName}, ${cityState} | FindA.Sale`;
  const description = `Browse ${totalCount > 0 ? totalCount : ''} sales happening this weekend in ${cityName}, ${cityState}. Estate sales, yard sales, auctions, flea markets, and consignment events.`.trim();
  const canonicalUrl = `https://finda.sale/this-weekend/${citySlug}`;

  const fridayDate = new Date(weekendStart);
  const sundayDate = new Date(weekendEnd);
  const weekendLabel = formatWeekendRange(fridayDate, sundayDate);

  const itemListJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: `Sales This Weekend in ${cityName}, ${cityState}`,
    description,
    numberOfItems: sales.length,
    // Event nodes come from the shared builder so every Event carries a valid Place
    // location and organizer (GSC Events report 2026-09-22). Listings with no usable
    // location are skipped rather than emitted as invalid Events.
    itemListElement: sales
      .slice(0, 20)
      .map((sale) => buildListingEvent(sale))
      .filter((ev): ev is JsonLdNode => ev !== null)
      .map((ev, idx) => ({
        '@type': 'ListItem',
        position: idx + 1,
        item: ev,
      })),
  };

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home',   item: 'https://finda.sale' },
      { '@type': 'ListItem', position: 2, name: 'Cities', item: 'https://finda.sale/cities' },
      { '@type': 'ListItem', position: 3, name: `${cityName}, ${cityState}`, item: `https://finda.sale/city/${citySlug}` },
      { '@type': 'ListItem', position: 4, name: 'This Weekend', item: canonicalUrl },
    ],
  };

  // This page is only emitted in the sitemap when the city has >= 3 ACTIVE
  // (any-type) sales (see server-sitemap.xml.tsx thisWeekendUrls filter). Below
  // that threshold this page was still unconditionally emitting "index, follow"
  // regardless of the sitemap gate -- same class of bug already found + fixed in
  // city/[slug]/[category].tsx (S1087) -- so a thin/gated city stayed indexable
  // via internal links or direct nav even though the sitemap excluded it. Gate
  // on activeCount (city-wide active sales), not the weekend-window totalCount,
  // so this can never disagree with the sitemap's own gate.
  const isGatedThin = activeCount < 3;

  return (
    <>
      <Head>
        <title>{title}</title>
        <meta name="description" content={description} />
        <link rel="canonical" href={canonicalUrl} key="canonical" />
        <meta name="robots" content={isGatedThin ? 'noindex, follow' : 'index, follow'} />
        <meta property="og:title" content={title} />
        <meta property="og:description" content={description} />
        <meta property="og:url" content={canonicalUrl} />
        <meta property="og:type" content="website" key="og:type" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content={title} />
        <meta name="twitter:description" content={description} />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLdSafe(itemListJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLdSafe(breadcrumbJsonLd) }}
        />
      </Head>

      <main className="min-h-screen bg-white dark:bg-slate-900">
        {/* Breadcrumb */}
        <nav className="max-w-5xl mx-auto px-4 pt-4 pb-2 text-sm text-warm-500 dark:text-warm-400">
          <ol className="flex flex-wrap items-center gap-1">
            <li><Link href="/" className="hover:text-amber-600">Home</Link></li>
            <li aria-hidden="true">/</li>
            <li><Link href="/cities" className="hover:text-amber-600">Cities</Link></li>
            <li aria-hidden="true">/</li>
            <li>
              <Link href={`/city/${citySlug}`} className="hover:text-amber-600">
                {cityName}, {cityState}
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li className="text-warm-800 dark:text-warm-200 font-medium">This Weekend</li>
          </ol>
        </nav>

        {/* Hero */}
        <div className="max-w-5xl mx-auto px-4 pt-6 pb-4">
          <h1 className="text-3xl md:text-4xl font-bold text-warm-900 dark:text-warm-100">
            Sales This Weekend in {cityName}, {cityState}
          </h1>
          <p className="mt-2 text-warm-600 dark:text-warm-400 text-lg">
            {weekendLabel}
          </p>
          {totalCount > 0 && (
            <p className="mt-1 text-warm-500 dark:text-warm-400 text-sm">
              {totalCount} sale{totalCount !== 1 ? 's' : ''} listed
            </p>
          )}
        </div>

        {/* Sale grid */}
        <div className="max-w-5xl mx-auto px-4 pb-16">
          {sales.length === 0 ? (
            <div className="py-16 text-center">
              <p className="text-warm-500 dark:text-warm-400 text-lg mb-3">
                No sales listed for this weekend in {cityName}.
              </p>
              <p className="text-warm-400 dark:text-gray-500 text-sm mb-6">
                Check back Thursday. We update weekly.
              </p>
              <Link
                href={`/city/${citySlug}`}
                className="text-amber-600 hover:text-amber-700 font-medium"
              >
                Browse all {cityName} sales →
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-4">
              {sales.map((sale) => {
                const start = new Date(sale.startDate);
                const end = new Date(sale.endDate);
                const isActive = clientNow !== null && start <= clientNow && clientNow <= end;
                const isEnded = clientNow !== null && clientNow > end;

                return (
                  <Link
                    key={sale.id}
                    href={`/sales/${sale.id}`}
                    className="card overflow-hidden hover:shadow-lg transition-shadow"
                  >
                    {/* Photo */}
                    {sale.photoUrl ? (
                      <div className="aspect-video w-full overflow-hidden bg-warm-100 dark:bg-gray-800">
                        <img
                          src={sale.photoUrl}
                          alt={sale.title}
                          className="w-full h-full object-cover"
                          loading="lazy"
                        />
                      </div>
                    ) : (
                      <div className="aspect-video w-full bg-warm-100 dark:bg-gray-800 flex items-center justify-center">
                        <span className="text-warm-400 dark:text-gray-500 text-sm">No photo</span>
                      </div>
                    )}

                    {/* Content */}
                    <div className="p-4">
                      <div className="flex items-start justify-between gap-2 mb-1">
                        <h2 className="font-semibold text-warm-900 dark:text-warm-100 text-sm leading-tight line-clamp-2">
                          {sale.title}
                        </h2>
                        {isActive && (
                          <span className="flex-shrink-0 text-xs bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300 px-2 py-0.5 rounded-full font-medium">
                            Live
                          </span>
                        )}
                        {isEnded && (
                          <span className="flex-shrink-0 text-xs bg-warm-100 text-warm-500 dark:bg-gray-700 dark:text-gray-400 px-2 py-0.5 rounded-full">
                            Ended
                          </span>
                        )}
                      </div>

                      {sale.organizer && (
                        <p className="text-xs text-warm-500 dark:text-warm-400 mb-2">
                          {sale.organizer.businessName}
                        </p>
                      )}

                      <p className="text-xs text-warm-600 dark:text-warm-400">
                        {start.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}
                        {' – '}
                        {end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}
                      </p>

                      {sale.address && (
                        <p className="text-xs text-warm-500 dark:text-warm-400 mt-1 truncate">
                          {sale.address}
                        </p>
                      )}
                    </div>
                  </Link>
                );
              })}
            </div>
          )}

          {/* Weekend sales email signup (2026-11-26): next weekend's sales by email */}
          <WeekendEmailSignup source="this-weekend" placeName={cityName} className="mt-8" />

          {/* Link back to full city page */}
          {sales.length > 0 && (
            <div className="mt-8 text-center">
              <Link
                href={`/city/${citySlug}`}
                className="text-amber-600 hover:text-amber-700 font-medium text-sm"
              >
                ← See all sales in {cityName}
              </Link>
            </div>
          )}

          {/* Claim CTA */}
          <div className="mt-12 p-6 bg-amber-50 dark:bg-amber-900/20 rounded-xl text-center border border-amber-200 dark:border-amber-800">
            <h2 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-2">
              Are you an organizer in {cityName}?
            </h2>
            <p className="text-warm-600 dark:text-warm-400 text-sm mb-4">
              List your sales on FindA.Sale and reach local shoppers every weekend.
            </p>
            <Link
              href="/register"
              className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold px-6 py-2.5 rounded-lg transition-colors text-sm"
            >
              List your sales free
            </Link>
          </div>
        </div>
      </main>
    </>
  );
}

export const getStaticPaths: GetStaticPaths = async () => {
  const FALLBACK_SLUGS = [
    'grand-rapids-mi', 'chicago-il', 'detroit-mi', 'phoenix-az', 'dallas-tx',
    'los-angeles-ca', 'new-york-ny', 'houston-tx', 'san-antonio-tx', 'philadelphia-pa',
  ];

  let slugs: string[] = FALLBACK_SLUGS;

  try {
    const apiBaseUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000/api';
    const res = await fetch(`${apiBaseUrl}/sales/city-slugs`, { headers: process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : undefined });
    if (res.ok) {
      const data = await res.json();
      const fetched: Array<{ slug: string; count: number }> =
        Array.isArray(data) ? data : data.slugs ?? [];
      if (fetched.length > 0) {
        // Pre-build top 30 by count
        slugs = fetched.slice(0, 25).map((s) => (typeof s === 'string' ? s : s.slug));
      }
    }
  } catch (err) {
    console.error('[this-weekend/[city]] getStaticPaths fetch error. Using fallback:', err);
  }

  return {
    paths: slugs.map((slug) => ({ params: { city: slug } })),
    fallback: 'blocking',
  };
};

export const getStaticProps: GetStaticProps<ThisWeekendPageProps> = async ({ params }) => {
  const citySlug = params?.city as string;

  // Reject malformed/garbage slugs (e.g. a literal, unsubstituted route
  // placeholder like "[city-slug]" reaching this handler via a redirect,
  // rewrite, or stale backlink that never validated its input) before any
  // parsing or fetch. Without this gate the code below happily parses ANY
  // string into a fake cityName/stateCode and returns 200 with that garbage
  // echoed into the canonical tag, JSON-LD, and visible links -- confirmed
  // live 2026-07-29 (GSC audit 2026-07-28) on the sibling /city/[city-slug]
  // route, same missing-validation pattern.
  // Also reject slugs whose region code is not a real US state/territory or
  // Canadian province (e.g. "nowhere-zz"), which otherwise rendered a 200
  // empty soft-404. Static check, so a real city with no sales stays 200 and
  // a backend outage can never 404 a real page. See lib/seo/cityRegion.ts.
  if (!CITY_SLUG_PATTERN.test(citySlug) || !hasKnownCityRegion(citySlug)) {
    return { notFound: true, revalidate: 86400 };
  }

  // Parse display name + state from slug
  const parts = citySlug.split('-');
  const stateCode = parts[parts.length - 1].toUpperCase();
  const cityName = parts
    .slice(0, -1)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

  // Compute this weekend at build time
  const { start: friday, end: sunday } = getThisWeekendRange();

  let allSales: SaleListing[] = [];
  let activeCount = 0;

  const apiBaseUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000/api';
  // Try date-filtered fetch first; fall back to all sales if endpoint doesn't support it.
  const url = `${apiBaseUrl}/sales/by-city/${encodeURIComponent(citySlug)}?startAfter=${friday.toISOString()}&endBefore=${sunday.toISOString()}`;

  let res: Response;
  try {
    res = await fetch(url, { headers: { 'Content-Type': 'application/json', ...(process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : {}) } });
  } catch (err) {
    // Fake-city soft-404 fix (2026-09-24): the fetch itself failing is a
    // backend outage, not proof the city doesn't exist -- throw so ISR keeps
    // serving the last good page instead of caching an empty page for 24h.
    console.error(`[this-weekend/[city]] fetch threw for ${citySlug}:`, err);
    throw err;
  }

  let data: any;
  if (res.ok) {
    data = await res.json();
  } else {
    // Endpoint may not support date params — fetch all and filter below.
    let fallbackRes: Response;
    try {
      fallbackRes = await fetch(
        `${apiBaseUrl}/sales/by-city/${encodeURIComponent(citySlug)}`,
        { headers: { 'Content-Type': 'application/json', ...(process.env.REVALIDATE_SECRET ? { 'x-ssr-secret': process.env.REVALIDATE_SECRET } : {}) } }
      );
    } catch (err) {
      console.error(`[this-weekend/[city]] fallback fetch threw for ${citySlug}:`, err);
      throw err;
    }
    if (!fallbackRes.ok) {
      throw new Error(`[this-weekend/[city]] by-city returned ${fallbackRes.status} (both attempts) for ${citySlug}`);
    }
    data = await fallbackRes.json();
  }

  // Geocoder confirmed this slug isn't a real place -- a genuine not-found.
  if (data.geocoderStatus === 'not_found') {
    return { notFound: true, revalidate: 86400 };
  }
  // Geocoder call itself failed -- unknown either way, never 404 on this.
  if (data.geocoderStatus === 'error') {
    throw new Error(`[this-weekend/[city]] geocoderStatus=error for ${citySlug}`);
  }

  allSales = toPublicSaleList(data.sales); // location privacy: no street address / exact coords in cached HTML
  // City-wide ACTIVE (any-type) count -- same field the sitemap gate reads
  // via /sales/by-city's activeCount. Used only for isGatedThin above.
  activeCount = Number(data.activeCount) || 0;

  // Filter to sales that overlap the Friday–Sunday window
  const fridayMs = friday.getTime();
  const sundayMs = sunday.getTime();
  const weekendSales = allSales.filter((sale) => {
    const saleStart = new Date(sale.startDate).getTime();
    const saleEnd = new Date(sale.endDate).getTime();
    // Overlap: sale starts before Sunday ends AND sale ends after Friday starts
    return saleStart <= sundayMs && saleEnd >= fridayMs;
  });

  return {
    props: {
      citySlug,
      cityName,
      cityState: stateCode,
      sales: weekendSales,
      totalCount: weekendSales.length,
      weekendStart: friday.toISOString(),
      weekendEnd: sunday.toISOString(),
      activeCount,
    },
    revalidate: 86400, // ISR: 24 hours (matches city/category page pattern; was 4-12h day-of-week logic, disproportionately over ISR-write quota for its traffic)
  };
};
