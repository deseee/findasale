/**
 * The sale page as the server sends it: photo, title, dates, place, description, items and the ways on (2026-12-30).
 *
 * The server used to send a grey placeholder with the same body for every sale, and the page filled in from /api/sales/:id. That
 * path is off limits to search engines (public/robots.txt), so Google's renderer waited, gave up and saw "Sale not found" on every
 * sale: thousands of pages it could not tell apart. Visitors read this copy until the live page is ready, and keep it when the
 * live details can't be loaded. Everything here comes from the cached page data, so no street address and nothing by the clock.
 */
import Link from 'next/link';
import { canonicalCitySlug } from '../lib/seo/citySlug';
import { getSaleImageUrl } from '../lib/imageUtils';
import { SHORT_DAY_AND_YEAR, formatSaleDateRange } from '../lib/saleDates';

export interface SaleServerCopyData {
  id: string;
  title: string;
  typeLabel?: string | null;
  dateUnconfirmed?: boolean;
  description: string;
  city: string;
  state: string;
  startDate: string;
  endDate: string;
  saleTimeZone?: string | null;
  datesAreDayOnly?: boolean | null;
  saleType?: string;
  isOngoing?: boolean;
  status?: string | null;
  photoUrls: string[];
  organizerId: string | null;
  organizer: { businessName: string };
  items: Array<{ title: string; price?: number }>;
}

const SALE_TYPE_LINKS = [
  { label: 'Estate Sales', slug: 'estate-sales' },
  { label: 'Yard Sales', slug: 'yard-sales' },
  { label: 'Auctions', slug: 'auctions' },
  { label: 'Flea Markets', slug: 'flea-markets' },
];

/** City and sale-type links at the foot of a sale page. Nothing when the city can't have a page. */
export function SaleCityLinks({ city, state }: { city?: string | null; state?: string | null }) {
  const citySlug = canonicalCitySlug(city, state);
  if (!citySlug) return null;
  const chip =
    'text-xs px-3 py-1.5 rounded-full bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 text-warm-700 dark:text-gray-300 hover:border-amber-400 hover:text-amber-700 dark:hover:text-amber-400 transition-colors';
  return (
    <div className="border-t border-warm-200 dark:border-gray-700 bg-warm-50 dark:bg-gray-900 py-6 px-4 mt-4">
      <div className="max-w-4xl mx-auto">
        <p className="text-xs font-semibold uppercase tracking-wider text-warm-500 dark:text-gray-500 mb-3">
          More in {city}, {state}
        </p>
        <div className="flex flex-wrap gap-2">
          <Link href={`/city/${citySlug}`} className={chip}>
            All sales in {city}
          </Link>
          {SALE_TYPE_LINKS.map(({ label, slug }) => (
            <Link key={slug} href={`/city/${citySlug}/${slug}`} className={chip}>
              {label} in {city}
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function SaleServerCopy({ sale, liveFailed = false }: { sale: SaleServerCopyData; liveFailed?: boolean }) {
  const permanent = sale.isOngoing || sale.saleType === 'RETAIL';
  const dates = permanent ? 'Permanent storefront' : sale.startDate ? formatSaleDateRange(sale, { end: SHORT_DAY_AND_YEAR }) : '';
  const place = [sale.city, sale.state].filter(Boolean).join(', ');
  const photo = sale.photoUrls[0];
  const card = 'rounded-xl border border-black/10 dark:border-white/8 bg-[#FBF8F2] dark:bg-[#121826] p-5';
  return (
    <main className="min-h-screen bg-[#F4EFE7] dark:bg-[#0B0F17] text-[#1A1814] dark:text-[#F2F0EA]">
      <div className="relative overflow-hidden bg-[#E8E2D6] dark:bg-[#121826]" style={{ height: '460px' }}>
        {photo && <img src={getSaleImageUrl(photo) || photo} alt={sale.title} className="w-full h-full object-cover" />}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{ background: 'linear-gradient(180deg, rgba(20,18,14,0.2) 20%, rgba(20,18,14,0.8) 100%)' }}
        />
        <div className="absolute bottom-7 left-6 right-6 text-[#F2F0EA]">
          <h1 style={{ fontFamily: '"Inter Tight", "Inter", sans-serif', fontSize: 'clamp(28px, 4vw, 44px)', fontWeight: 600, letterSpacing: '-0.025em', lineHeight: 1.05, margin: 0, maxWidth: 820 }}>
            {sale.title}
          </h1>
          <p className="mt-3 text-sm sale-dates">
            {[sale.typeLabel, dates, place, sale.status === 'ENDED' ? 'Ended' : ''].filter(Boolean).join(' · ')}
          </p>
          {sale.dateUnconfirmed && (
            <p role="note" className="mt-1 text-sm text-amber-200">
              Please check the date with the organizer before you go. We could not confirm it, and it may be wrong.
            </p>
          )}
        </div>
      </div>

      <nav className="px-6 py-2.5 text-xs border-b border-black/8 dark:border-white/8 bg-[#FBF8F2] dark:bg-[#121826]" aria-label="Breadcrumb">
        <Link href="/" className="hover:underline">Home</Link>
        <span className="mx-2">/</span>
        <Link href="/trending" className="hover:underline">Sales</Link>
        <span className="mx-2">/</span>
        <span>{sale.title}</span>
      </nav>

      <div className="max-w-7xl mx-auto px-4 lg:px-6 pt-6 pb-8 flex flex-col gap-6">
        {liveFailed && (
          <p role="status" data-nosnippet="" className="rounded-lg border border-amber-200 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-4 text-sm text-amber-900 dark:text-amber-200">
            The live details did not load. Reload the page to buy, hold or bid on items.
          </p>
        )}
        <section className={card}>
          <h2 className="text-2xl font-semibold mb-3">What&apos;s inside</h2>
          {sale.description ? (
            <p className="sale-description text-sm leading-relaxed whitespace-pre-wrap">{sale.description}</p>
          ) : (
            <p className="sale-description text-sm leading-relaxed">
              {[sale.typeLabel ?? 'Sale', place && `in ${place}`, sale.organizer.businessName && `by ${sale.organizer.businessName}`].filter(Boolean).join(' ')}
              {dates ? `, ${dates}.` : '.'}
            </p>
          )}
          {sale.organizer.businessName && (
            <p className="mt-4 text-sm">
              Run by{' '}
              {sale.organizerId ? (
                <Link href={`/organizers/${sale.organizerId}`} className="underline">{sale.organizer.businessName}</Link>
              ) : (
                sale.organizer.businessName
              )}
            </p>
          )}
        </section>
        {sale.items.length > 0 && (
          <section className={card}>
            <h2 className="text-lg font-semibold mb-3">Items in this sale</h2>
            <ul className="grid gap-2 sm:grid-cols-2 text-sm">
              {sale.items.map((item, i) => (
                <li key={i} className="flex justify-between gap-3">
                  <span>{item.title}</span>
                  {Number(item.price) > 0 && <span className="font-medium">${Number(item.price).toFixed(2)}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <SaleCityLinks city={sale.city} state={sale.state} />
    </main>
  );
}
