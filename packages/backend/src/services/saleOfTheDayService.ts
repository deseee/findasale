/**
 * saleOfTheDayService.ts — Feature #401: Sale of the Day
 *
 * Selects the highest-quality PUBLISHED sale starting within the next 7 days.
 * Quality score: (itemCount * 0.4) + (photoCount * 0.3) + (hasDescription ? 0.3 : 0)
 * Ties broken by earliest startDate.
 *
 * No Redis — re-runs the query each time. The GET endpoint sets Cache-Control: max-age=300
 * (shortened 2026-08-29, was 3600 -- see routes/saleOfTheDay.ts comment) so this query runs
 * at most once per 5 minutes per CDN region in practice.
 */

import { prisma } from '../lib/prisma';
import { notEmbargoedForPublicWhere } from '../lib/saleLocationPrivacy';
import { saleDateFields } from '../utils/saleTimeZone';
import { markDateUnconfirmed } from '../lib/dateUnconfirmed';

export interface SaleOfTheDayResult {
  saleId: string;
  title: string;
  organizerName: string;
  startDate: string;
  endDate: string;
  saleTimeZone: string; // the zone the card shows startDate in
  datesAreDayOnly?: boolean;
  dateUnconfirmed?: boolean;
  city: string;
  state: string;
  itemCount: number;
  photoUrl: string | null;
  saleType: string;
}

/**
 * Queries PUBLISHED sales starting within the next 7 days and picks the best one
 * by quality score. Returns null if no qualifying sale exists.
 */
export async function selectSaleOfTheDay(): Promise<SaleOfTheDayResult | null> {
  const now = new Date();
  const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const sales = await prisma.sale.findMany({
    where: {
      status: 'PUBLISHED',
      deletedAt: null,
      startDate: {
        gte: now,
        lte: sevenDaysFromNow,
      },
      items: {
        some: { listingType: { not: 'CONSIGNOR_TAG' } },
      },
    },
    select: {
      id: true,
      title: true,
      description: true,
      startDate: true,
      endDate: true,
      city: true,
      state: true,
      saleType: true,
      saleSubtype: true,
      isCharitySale: true,
      photoUrls: true,
      sourceName: true,
      organizer: {
        select: {
          businessName: true,
          timezone: true,
        },
      },
      _count: {
        // Public count (2026-10-13): early-access / embargoed items are not counted.
        select: { items: { where: { listingType: { not: 'CONSIGNOR_TAG' }, ...notEmbargoedForPublicWhere(now) } } },
      },
    },
    orderBy: {
      startDate: 'asc', // tie-breaker: earliest start wins
    },
  });

  if (sales.length === 0) return null;

  // Score each sale
  const scored = sales.map((sale) => {
    const itemCount = sale._count.items;
    const photoCount = sale.photoUrls.length;
    const hasDescription = Boolean(sale.description && sale.description.trim().length > 0);
    const score = itemCount * 0.4 + photoCount * 0.3 + (hasDescription ? 0.3 : 0);
    return { sale, score, itemCount, photoCount };
  });

  // Sort descending by score; startDate asc is already the primary sort from DB (tie-breaker)
  scored.sort((a, b) => b.score - a.score);

  const best = scored[0];
  const { sale, itemCount } = best;

  const [marked] = await markDateUnconfirmed([{ id: sale.id }]);

  return {
    ...(marked.dateUnconfirmed ? { dateUnconfirmed: true } : {}),
    saleId: sale.id,
    title: sale.title,
    organizerName: sale.organizer.businessName,
    startDate: sale.startDate.toISOString(),
    endDate: sale.endDate.toISOString(),
    ...saleDateFields(sale),
    city: sale.city,
    state: sale.state,
    itemCount,
    photoUrl: sale.photoUrls.length > 0 ? sale.photoUrls[0] : null,
    saleType: sale.saleType,
  };
}

/**
 * Public-facing wrapper — re-runs the selection query.
 * Returns the winning sale or null.
 */
export async function getSaleOfTheDay(): Promise<SaleOfTheDayResult | null> {
  return selectSaleOfTheDay();
}
