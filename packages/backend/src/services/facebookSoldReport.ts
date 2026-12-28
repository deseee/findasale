// Is a "sold on Facebook" report a new sale, or an old sold listing of an item that has been listed again since?
//
// The extension matches sold cards by title. After a multi-unit item sells and is relisted, the old sold card stays on the
// organizer's selling page next to nothing that tells it apart by title, so every later read would take one more unit
// (found 2026-12-26 before it happened to a real item). The card's own order id and "Listed on" date settle it.
import { prisma } from '../lib/prisma';
import { isSoldOnPlatformRow } from './singleUnitRepost';
import { cleanSalePrice, parseSaleDay, type SaleFacts } from './saleFacts';
import { normalizeSaleOrderId, parseSaleOrderId } from './facebookNativeSaleService';

const HOUR = 60 * 60 * 1000;
/** A card dated D belongs to a listing posted no later than the end of day D in any US time zone (UTC-12 at most). */
const LISTED_DAY_END_MS = 36 * HOUR;

export interface FacebookSoldDetails {
  orderId: string | null;
  listedOn: Date | null;
  /** More than one sold card has this title; this is the newest. */
  several: boolean;
}

/** What the buyer paid and the day it sold, when the report carries them ("soldPrice" in dollars, "soldOn" YYYY-MM-DD). */
export function parseReportedSaleFacts(body: any): SaleFacts {
  const soldAt = parseSaleDay(body?.soldOn);
  const price = cleanSalePrice(body?.soldPrice);
  return { price, ...(price !== null ? { source: 'ORDER_PAGE' as const } : {}), ...(soldAt ? { soldAt } : {}) };
}

/** The optional details an extension from 1.0.105 on sends. Anything malformed reads as not sent. */
export function parseFacebookSoldDetails(body: any): FacebookSoldDetails {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof body?.listedOn === 'string' ? body.listedOn : '');
  const day = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  return {
    orderId: typeof body?.orderId === 'string' ? normalizeSaleOrderId(body.orderId) : null,
    listedOn: day && day.toISOString().slice(0, 10) === body.listedOn ? day : null,
    several: body?.several === true,
  };
}

export type SoldReportVerdict = 'count' | 'order_already_counted' | 'older_listing' | 'maybe_older_listing';

/**
 * - an order already recorded on this item is the same sale;
 * - an item that sold on Facebook before, or that the extension published afresh, is checked by date: a card listed before
 *   the current listing went up is an older listing;
 * - an item that sold on Facebook before and a report with no date (extension before 1.0.105): cannot be told apart, not counted;
 * - several sold cards with the title of an item that never sold here: not certain enough, not counted;
 * - anything else counts as before. A listing that was only matched to FindA.Sale later is legitimately older than its record.
 */
export async function facebookSoldReportVerdict(itemId: string, d: FacebookSoldDetails): Promise<SoldReportVerdict> {
  const rows = await prisma.marketplaceListingJob.findMany({
    where: { itemId, platform: 'FACEBOOK', NOT: { action: 'REMOVE', status: 'SKIPPED' } },
    select: { action: true, status: true, createdAt: true, lastErrorMessage: true },
    orderBy: { createdAt: 'desc' },
  });
  const sales = rows.filter((r) => isSoldOnPlatformRow(r, 'FACEBOOK'));
  if (d.orderId && sales.some((r) => parseSaleOrderId(r.lastErrorMessage) === d.orderId)) return 'order_already_counted';
  const live = rows[0];
  if (!live || live.action !== 'POST' || live.status !== 'POSTED') return 'count'; // the sale helper decides
  const postedMs = live.createdAt.getTime();
  const soldBefore = sales.length > 0;
  if (d.several && !soldBefore) return 'maybe_older_listing';
  if (!d.listedOn) return soldBefore ? 'maybe_older_listing' : 'count';
  if (d.listedOn.getTime() + LISTED_DAY_END_MS >= postedMs) return 'count';
  if (soldBefore) return 'older_listing';
  const published = await (prisma as any).facebookActionLog.findFirst({
    where: { itemId, action: 'PUBLISH', permitted: true, createdAt: { gte: new Date(postedMs - 24 * HOUR), lte: new Date(postedMs) } },
    select: { id: true },
  });
  return published ? 'older_listing' : 'count';
}
