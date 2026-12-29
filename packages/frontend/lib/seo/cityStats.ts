/**
 * FindA.Sale - City page live-data helpers
 *
 * Turns the sales array from /sales/by-city and the activeByType breakdown
 * into on-page inventory stats and data-driven FAQ entries. activeByType comes
 * from /sales/by-city on the city+category pages (ADR-091: computed from the same
 * radius set that renders the page) and from /sales/city-slugs on the all-types hub.
 * Used by the canonical city pages:
 *   /city/[slug]                     (all-types hub, currentTypeKey 'ALL')
 *   /city/[slug]/estate-sales, /city/[slug]/yard-sales,
 *   /city/[slug]/auctions, /city/[slug]/flea-markets, /city/[slug]/resale
 *
 * href targets point at /city/[slug]/[category] only. The legacy
 * /estate-sales/[city-slug] family 308-redirects there (next.config.js, 2026-07-21);
 * linking to the legacy form fed Google a redirect hop on every canonical page.
 *
 * Rule: every number shown to shoppers or search engines comes from real
 * listing data fetched at build/revalidate time. Nothing is fabricated.
 * When a count is zero the copy says so plainly instead of inventing one.
 */

import type { FaqItem } from './cityData';
import { saleDayKey, type SaleDates } from '../saleDates';

export interface SaleDateRange extends SaleDates {
  startDate: string;
  endDate: string;
}

export interface CitySaleStats {
  /** Listings returned for this city and sale type (API caps at 50) */
  total: number;
  /** Sales whose date range includes right now (build/revalidate time) */
  liveNow: number;
  /** Sales overlapping the current or upcoming Friday-to-Sunday window */
  thisWeekend: number;
  /** Human label for that weekend window, e.g. "Jul 4 to Jul 6" */
  weekendLabel: string;
}

/** Sale-type enum value to display labels and destination URL per city. */
export const SALE_TYPE_PAGES: Record<
  string,
  { label: string; singular: string; href: (citySlug: string) => string }
> = {
  ESTATE: {
    label: 'Estate Sales',
    singular: 'estate sale',
    href: (citySlug) => `/city/${citySlug}/estate-sales`,
  },
  YARD: {
    label: 'Yard Sales',
    singular: 'yard sale',
    href: (citySlug) => `/city/${citySlug}/yard-sales`,
  },
  AUCTION: {
    label: 'Auctions',
    singular: 'auction',
    href: (citySlug) => `/city/${citySlug}/auctions`,
  },
  FLEA_MARKET: {
    label: 'Flea Markets',
    singular: 'flea market',
    href: (citySlug) => `/city/${citySlug}/flea-markets`,
  },
  RETAIL: {
    label: 'Resale Listings',
    singular: 'resale listing',
    href: (citySlug) => `/city/${citySlug}/resale`,
  },
};

/**
 * Returns the next Friday–Sunday range (handles all day-of-week cases). Worked out once, on the
 * server, and passed down as props. UTC throughout, because the range is formatted in the browser
 * too: local getters there would print Thursday for a Friday 00:00 UTC start.
 */
export function getThisWeekendRange(now: Date = new Date()): { start: Date; end: Date } {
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

/**
 * True when the sale is on for at least one day of that weekend, counted by the day at the sale: a Thursday evening is
 * already Friday in UTC. Shared by the /this-weekend page and the counts on the city pages.
 */
export function isOnWeekend(sale: SaleDates, friday: Date, sunday: Date): boolean {
  const start = saleDayKey(sale, 'startDate');
  const end = saleDayKey(sale, 'endDate');
  return start !== '' && end !== '' && start <= sunday.toISOString().slice(0, 10) && end >= friday.toISOString().slice(0, 10);
}

/** Computes live/weekend/total counts from the fetched sales array. */
export function computeSaleStats(
  sales: SaleDateRange[],
  now: Date = new Date()
): CitySaleStats {
  const { start: weekendStart, end: weekendEnd } = getThisWeekendRange(now);

  let liveNow = 0;
  let thisWeekend = 0;
  for (const sale of sales) {
    const start = new Date(sale.startDate);
    const end = new Date(sale.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
    if (start <= now && now <= end) liveNow += 1;
    if (isOnWeekend(sale, weekendStart, weekendEnd)) thisWeekend += 1;
  }

  const fmt = (d: Date) =>
    d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  return {
    total: sales.length,
    liveNow,
    thisWeekend,
    weekendLabel: `${fmt(weekendStart)} to ${fmt(weekendEnd)}`,
  };
}

function joinWithAnd(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

export interface LiveFaqParams {
  cityName: string;
  stateCode: string;
  /** e.g. "estate sale" */
  typeSingular: string;
  /** e.g. "estate sales" */
  typePlural: string;
  /** Sale-type enum key for this page, e.g. "ESTATE" */
  currentTypeKey: string;
  stats: CitySaleStats;
  /** Active listing counts per sale type from /sales/city-slugs */
  activeByType: Record<string, number>;
}

/**
 * Builds FAQ entries answered from live listing data. These render on the
 * page and feed the FAQPage JSON-LD, so answers must always match what the
 * page actually shows.
 */
export function buildLiveDataFaqs(params: LiveFaqParams): FaqItem[] {
  const {
    cityName,
    stateCode,
    typeSingular,
    typePlural,
    currentTypeKey,
    stats,
    activeByType,
  } = params;
  const faqs: FaqItem[] = [];

  const countAnswer =
    stats.total > 0
      ? `FindA.Sale currently lists ${stats.total} ${
          stats.total === 1 ? typeSingular : typePlural
        } in ${cityName}, ${stateCode}.` +
        (stats.liveNow > 0
          ? ` ${stats.liveNow} ${stats.liveNow === 1 ? 'is' : 'are'} open right now.`
          : '') +
        ' Listings refresh daily as organizers post new sales.'
      : `No ${typePlural} are listed in ${cityName}, ${stateCode} at the moment. New sales are posted daily, so check back soon or browse nearby cities.`;
  faqs.push({
    question: `How many ${typePlural} are in ${cityName}, ${stateCode} this week?`,
    answer: countAnswer,
  });

  const weekendAnswer =
    stats.thisWeekend > 0
      ? `Yes. ${stats.thisWeekend} ${
          stats.thisWeekend === 1 ? `${typeSingular} runs` : `${typePlural} run`
        } during the weekend of ${stats.weekendLabel} in ${cityName}. Open a listing for exact dates, hours, and directions.`
      : `None are scheduled for the weekend of ${stats.weekendLabel} yet. Organizers in ${cityName} often post weekend sales by Thursday evening, so check back later in the week.`;
  faqs.push({
    question: `Are there ${typePlural} in ${cityName} this weekend?`,
    answer: weekendAnswer,
  });

  const others = Object.keys(SALE_TYPE_PAGES)
    .filter((type) => type !== currentTypeKey && (activeByType[type] ?? 0) > 0)
    .map((type) => {
      const count = activeByType[type];
      const meta = SALE_TYPE_PAGES[type];
      return `${count} ${count === 1 ? meta.singular : meta.label.toLowerCase()}`;
    });

  const othersAnswer =
    others.length > 0
      ? `Beyond ${typePlural}, ${cityName} currently has ${joinWithAnd(
          others
        )} listed on FindA.Sale. The ${cityName} city page collects every sale type in one place.`
      : `Estate sales, yard sales, auctions, flea markets, and consignment listings all appear on FindA.Sale as organizers post them. Visit the ${cityName} city page to see everything currently scheduled.`;
  faqs.push({
    question: `What other kinds of sales are happening in ${cityName}?`,
    answer: othersAnswer,
  });

  return faqs;
}
