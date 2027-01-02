// ---------------------------------------------------------------------------------------------
// Thin wrappers around lib/saleLocationPrivacy for public / discovery / shopper-facing surfaces
// (2026-10-13). Street address only for signed-in viewers from the day before the sale starts (sale
// local time); owner organizer and admin always. In list contexts only owner/admin are privileged.
// Select GATE_ORGANIZER_SELECT on the sale's organizer so the owner check and the sale time zone
// work; gateSalesForViewer strips those helper keys again unless the endpoint already returned them.
// The start day is read from startDate, endDate, state and sourceName (hideSourceName takes the last one out again).
// ---------------------------------------------------------------------------------------------
import type { Prisma } from '@prisma/client';
import { redactSalesForViewer, notEmbargoedForPublicWhere, notEmbargoedForViewerWhere } from './saleLocationPrivacy';
import { PUBLIC_ITEM_FILTER } from '../helpers/itemQueries';
import { saleDateFields } from '../utils/saleTimeZone';

/** Organizer fields the gate needs (owner check + sale local time zone). */
export const GATE_ORGANIZER_SELECT = { userId: true, timezone: true } as const;

type Viewer = { id?: string; role?: string } | null | undefined;

/**
 * The sale with what a page needs to show its dates: the time zone, and whether they are days with no time. The
 * organizer's own zone is stripped from public answers, so the page could not tell a Friday 7 PM start (Saturday in UTC)
 * from a Saturday one. The query has to select sourceName for the second one. Rows without sale dates are left alone.
 */
export function addSaleDateFields<T extends Record<string, any>>(sale: T): T {
  if (!sale || !('startDate' in sale) || !('endDate' in sale)) return sale;
  return { ...sale, ...saleDateFields(sale as any) };
}

/** Gates every sale in a list for the viewer, adds saleTimeZone and datesAreDayOnly, and removes gate-only organizer keys. */
export function gateSalesForViewer<T extends Record<string, any>>(
  sales: T[],
  viewer: Viewer,
  keepOrganizerKeys: string[] = [],
  now: Date = new Date()
): T[] {
  return redactSalesForViewer(sales, viewer, now).map(addSaleDateFields).map((s: any) => {
    if (!s || !s.organizer || typeof s.organizer !== 'object') return s;
    const organizer = { ...s.organizer };
    for (const k of ['userId', 'timezone']) if (!keepOrganizerKeys.includes(k)) delete organizer[k];
    return { ...s, organizer };
  });
}

/** Single-sale variant of gateSalesForViewer. */
export function gateSaleForViewer<T extends Record<string, any>>(
  sale: T,
  viewer: Viewer,
  keepOrganizerKeys: string[] = [],
  now: Date = new Date()
): T {
  if (!sale) return sale;
  return gateSalesForViewer([sale], viewer, keepOrganizerKeys, now)[0];
}

/**
 * Gates a nested `sale` on each row (items, favorites, trail stops, ...). Rows without a sale object are
 * returned unchanged.
 */
export function gateNestedSales<T extends Record<string, any>>(
  rows: T[],
  viewer: Viewer,
  key: string = 'sale',
  keepOrganizerKeys: string[] = [],
  now: Date = new Date()
): T[] {
  return rows.map((r: any) => {
    if (!r || !r[key] || typeof r[key] !== 'object') return r;
    return { ...r, [key]: gateSaleForViewer(r[key], viewer, keepOrganizerKeys, now) };
  });
}

/** Item where for anything listed or counted publicly: public status AND not inside an early-access window. */
export function publicItemWhere(now: Date = new Date()) {
  return { AND: [PUBLIC_ITEM_FILTER, notEmbargoedForPublicWhere(now)] };
}

/**
 * Every item text search shows this viewer (publicItemsSql in services/itemSearchService), as Prisma conditions to put
 * into an AND beside the sale's own `status: 'PUBLISHED'`. An item kept in the inventory is in no public list.
 */
export function searchableItemGates(viewer?: unknown, now: Date = new Date()): Prisma.ItemWhereInput[] {
  return [
    PUBLIC_ITEM_FILTER,
    { status: 'AVAILABLE' },
    notEmbargoedForViewerWhere(viewer, now),
    { inInventory: false, deletedAt: null, sale: { deletedAt: null } },
  ];
}

/** Organizer fields that must never be sent on a public surface. */
export function stripOrganizerPrivateFields<T extends Record<string, any>>(organizer: T): T {
  if (!organizer || typeof organizer !== 'object') return organizer;
  const out: any = { ...organizer };
  if ('address' in out) out.address = '';
  if ('phone' in out) delete out.phone;
  return out;
}

/**
 * Sale columns only the owner organizer and admins may see: money settings, holds, billing state, scraper bookkeeping
 * and mail-job stamps. Everyone else gets the sale without them. publicSaleFields.test.ts fails when a Sale column is
 * in neither this list nor its public list, so a new one has to be decided on.
 */
export const INTERNAL_SALE_FIELDS = [
  'cashFloat', 'settlementNotes', 'commissionRate', 'highValueThresholdUSD', 'autoFlagHighValue', 'lifecycleStage',
  'paymentsHeldAt', 'paymentsHeldReason', 'cancellationReason',
  'markdownFloor', 'alaCarteFeePaid', 'retailAutoRenewDays', 'estatePrivacyMode', 'stripeTerminalLocationId',
  'sourceUrlFetchFailedAt', 'sourceUrlFetchAttempts', 'lastScrapedAt', 'scrapeVersion', 'scrapedMetadataR2Key',
  'endingSoonNotified', 'sneakPeekSentAt', 'recapSentAt', 'testimonialAskSentAt', 'qrScanCount',
] as const;

/** Copy of a sale without INTERNAL_SALE_FIELDS. */
export function stripInternalSaleFields<T extends Record<string, any>>(sale: T): Omit<T, (typeof INTERNAL_SALE_FIELDS)[number]> {
  const out: any = { ...sale };
  for (const field of INTERNAL_SALE_FIELDS) delete out[field];
  return out;
}
