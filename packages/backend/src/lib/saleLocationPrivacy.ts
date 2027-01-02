// ---------------------------------------------------------------------------------------------
// Public sale privacy gates (2026-10-13, Patrick-approved). Shared by every public surface.
//  1) Embargoed items: early-access / Legendary items stay hidden from viewers without early access
//     (rarity delay, Legendary legendaryVisibleAt, item-level earlyAccessUntil). isItemEmbargoedForViewer is
//     the one rule for viewers; notEmbargoedForPublicWhere is its anonymous-level query form.
//  2) Street address: shown only to signed-in shoppers, and only from the day before the sale starts
//     (sale local time). Everyone else gets city / state / postal-level location, lat/lng rounded to
//     2 decimals (~1 km) and no entrance pin. Owning organizer, its staff and admin always see everything.
// Responses from cached/ISR/anonymous endpoints are public: gating must happen here, server-side.
// ---------------------------------------------------------------------------------------------
import type { Prisma } from '@prisma/client';
import { datesAreDayOnly, knownSaleTimeZone } from '../utils/saleTimeZone';
import { getRankBenefits } from '../utils/rankUtils';
import { hasHuntPass } from './huntPass';
import { effectiveRank } from './explorerRank';
import { stripImportBoilerplate, stripSummaryReferenceCode } from './importBoilerplate';

/** How long after publish a shopper with no early access (anonymous / Initiate, no Hunt Pass) waits. */
export const RARE_EARLY_ACCESS_HOURS = 6;
export const LEGENDARY_EARLY_ACCESS_HOURS = 12;

const localDateKey = (d: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** The last zone in the US to reach a new day. */
const LATEST_ZONE = 'Pacific/Pago_Pago';

/** What the gate reads. Select all four: without endDate, state or sourceName the address may open later than it should. */
export interface GatedSaleDates {
  startDate: Date | string | null;
  endDate?: Date | string | null;
  state?: string | null;
  sourceName?: string | null;
}

/** The calendar day the sale starts. A start at midnight UTC that can't be told from a day with no time counts as one. */
function saleStartDay(sale: GatedSaleDates, start: Date, timeZone: string): string {
  const end = new Date(sale.endDate ?? NaN);
  const dayOnly =
    sale.sourceName === undefined || Number.isNaN(end.getTime())
      ? start.getUTCHours() === 0 && start.getUTCMinutes() === 0 && start.getUTCSeconds() === 0
      : datesAreDayOnly({ startDate: start, endDate: end, sourceName: sale.sourceName });
  return localDateKey(start, dayOnly ? 'UTC' : timeZone);
}

export type SaleAddressGate =
  | { visible: true }
  | { visible: false; reason: 'SIGN_IN' | 'NOT_YET'; revealsOn: string };

/**
 * Decides whether the full street address of a sale may be shown to a viewer.
 * Calendar day of the sale start: days with no time are stored as 00:00:00Z (the UTC date IS the intended
 * day); timed starts are real instants, so their day is read in the sale's local time zone.
 * Visible when viewer is signed in AND today (sale local time) >= start day - 1.
 * Local time is the organizer's zone and the state's: when they differ, the later start day counts and today must have
 * reached the day before it in both, so an organizer in Detroit doesn't open a sale in Hawaii hours early. With neither,
 * the start day is read in UTC and today in the last US zone, so the address never opens early.
 */
export function getSaleAddressGate(
  sale: GatedSaleDates,
  organizerTimeZone: string | null | undefined,
  signedIn: boolean,
  now: Date = new Date()
): SaleAddressGate {
  const known = [knownSaleTimeZone(null, organizerTimeZone), knownSaleTimeZone(sale.state)].filter((tz): tz is string => tz !== null);
  const zones = [...new Set(known)];
  const start = sale.startDate ? new Date(sale.startDate) : null;
  let revealsOn = '';
  let reached = true;
  if (start && !Number.isNaN(start.getTime())) {
    const startDays = (zones.length ? zones : ['UTC']).map((tz) => saleStartDay(sale, start, tz)).sort();
    const [y, m, d] = startDays[startDays.length - 1].split('-').map(Number);
    revealsOn = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
    reached = (zones.length ? zones : [LATEST_ZONE]).every((tz) => localDateKey(now, tz) >= revealsOn);
  }
  if (!reached) return { visible: false, reason: 'NOT_YET', revealsOn };
  if (!signedIn) return { visible: false, reason: 'SIGN_IN', revealsOn };
  return { visible: true };
}

/** Organizer-marked (isLegendary) or auto-assigned LEGENDARY rarity. */
export function isLegendaryItem(item: any): boolean {
  return Boolean(item?.isLegendary) || item?.rarity === 'LEGENDARY';
}

/**
 * When a Legendary item opens to everyone (null: no hold). legendaryVisibleAt is stamped when the item first goes
 * public (database trigger, migration z20261229000001_item_legendary_hold): publish + 12h. A row never stamped falls
 * back to the rarity rule (created + 12h). A later earlyAccessUntil wins.
 */
export function legendaryHoldEndsAt(item: any): Date | null {
  const times: number[] = [];
  if (item.legendaryVisibleAt) times.push(new Date(item.legendaryVisibleAt).getTime());
  else if (item.rarity === 'LEGENDARY' && item.createdAt) {
    times.push(new Date(item.createdAt).getTime() + LEGENDARY_EARLY_ACCESS_HOURS * 3600000);
  }
  if (item.earlyAccessUntil) times.push(new Date(item.earlyAccessUntil).getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

/** When the public (no account, no pass) may see this item: the last of its holds to end. Null: it was never held. */
export function publicHoldEndsAt(item: any): Date | null {
  const times: number[] = [];
  if (item.rarity === 'RARE' && item.createdAt) {
    times.push(new Date(item.createdAt).getTime() + RARE_EARLY_ACCESS_HOURS * 3600000);
  }
  const other = isLegendaryItem(item) ? legendaryHoldEndsAt(item) : item.earlyAccessUntil ? new Date(item.earlyAccessUntil) : null;
  if (other) times.push(other.getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

/** When the next item of this list that the public cannot see yet opens. Null when nothing is held. */
export function nextPublicReleaseAt(items: any[], now: Date = new Date()): Date | null {
  const times = items
    .filter((item) => isItemEmbargoedForViewer(item, null, now))
    .map((item) => publicHoldEndsAt(item)?.getTime() ?? NaN)
    .filter((time) => !Number.isNaN(time));
  return times.length ? new Date(Math.min(...times)) : null;
}

/** How many hours before the public this viewer's rank opens Legendary items. */
const legendaryHeadStartHours = (viewer: any): number => (viewer ? getRankBenefits(effectiveRank(viewer)).legendaryEarlyAccessHours : 0);

export interface EarlyAccess {
  everything: boolean;
  headStartHours: number;
}

/** What this viewer sees early: everything with a Hunt Pass, else a head start in hours on Legendary items by rank. */
export function viewerEarlyAccess(viewer: any, now: Date = new Date()): EarlyAccess {
  return hasHuntPass(viewer, now) ? { everything: true, headStartHours: 0 } : { everything: false, headStartHours: legendaryHeadStartHours(viewer) };
}

/**
 * True when the viewer is NOT entitled to see this item yet (embargo / early-access windows).
 *  - Hunt Pass holders (paid, trial or included with Grandmaster, lib/huntPass): nothing is held.
 *  - Legendary items: held until legendaryHoldEndsAt, minus the viewer's rank head start
 *    (utils/rankUtils legendaryEarlyAccessHours: Initiate and anonymous 0, Scout 1, Ranger 2, Sage 4, Grandmaster 6).
 *  - RARE items: 6h from creation. Other items: earlyAccessUntil. Rank gives no head start on these.
 * Owner, staff and admin exemptions are the caller's job.
 */
export function isItemEmbargoedForViewer(item: any, viewer: any, now: Date = new Date()): boolean {
  if (hasHuntPass(viewer, now)) return false;
  const ageHours = item.createdAt ? (now.getTime() - new Date(item.createdAt).getTime()) / 3600000 : Infinity;
  if (item.rarity === 'RARE' && ageHours < RARE_EARLY_ACCESS_HOURS) return true;
  if (isLegendaryItem(item)) {
    const endsAt = legendaryHoldEndsAt(item);
    if (!endsAt) return false;
    return now.getTime() < endsAt.getTime() - legendaryHeadStartHours(viewer) * 3600000;
  }
  return Boolean(item.earlyAccessUntil && new Date(item.earlyAccessUntil) > now);
}

/** ~1 km precision: without the street address the exact pin would give it away. */
export function coarseCoord<T extends number | null | undefined>(n: T): T {
  return (n == null ? n : (Math.round((n as number) * 100) / 100)) as T;
}

/**
 * Gate for a viewer on a sale. Privileged = owning organizer / admin (callers that know about staff
 * pass privileged: true). Online-only sales without a street address have nothing to protect.
 */
/**
 * True only for a sale with nothing to protect: its address column is present and empty AND it carries
 * no coordinates. A scraped sale with no street but an exact pin is NOT online-only (the pin is the house).
 */
export function hasNoLocationToProtect(sale: Record<string, any>): boolean {
  if (!('address' in sale) || sale.address) return false;
  return sale.lat == null && sale.lng == null && sale.latitude == null && sale.longitude == null
    && sale.entranceLat == null && sale.entranceLng == null;
}

export function saleAddressGateForViewer(
  sale: GatedSaleDates & { address?: string | null; [k: string]: any },
  timeZone: string | null | undefined,
  viewer: { id?: string } | null | undefined,
  privileged: boolean,
  now: Date = new Date()
): SaleAddressGate {
  // Only a sale whose address column was selected AND is empty is online-only. A select that omits the
  // address (map pins, lat/lng only) is still gated, or its exact coordinates would leak.
  if (privileged || hasNoLocationToProtect(sale)) return { visible: true };
  return getSaleAddressGate(sale, timeZone, Boolean(viewer?.id), now);
}

/**
 * Scraped sales keep the raw source response in scrapedMetadata (apiResponse, lat/lng), which carries the
 * source site's street address and exact pin. Public responses only need the display keys the frontend
 * reads; everything else is dropped on every public path, whatever the address gate says.
 */
const PUBLIC_SCRAPED_METADATA_KEYS = ['aiEnriched', 'hours_display', 'dateApproximate', 'dateUnconfirmed', 'dateChecked'] as const;
export function publicScrapedMetadata(meta: unknown): Record<string, unknown> | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_SCRAPED_METADATA_KEYS) if ((meta as any)[k] !== undefined) out[k] = (meta as any)[k];
  const enriched = out.aiEnriched as { summary?: unknown } | null | undefined;
  if (typeof enriched?.summary === 'string') out.aiEnriched = { ...enriched, summary: stripSummaryReferenceCode(enriched.summary) };
  return Object.keys(out).length ? out : null;
}

/**
 * Returns a copy of a sale-shaped object with street-level location removed when the gate is closed:
 * address '', lat/lng coarse, entranceLat/entranceLng null (only keys already present are touched,
 * so `select` shapes stay unchanged). Organizer address, when nested, is blanked too.
 */
export function redactSaleLocation<T extends Record<string, any>>(sale: T, gate: SaleAddressGate): T {
  const out: any = { ...sale };
  if (typeof out.description === 'string') out.description = stripImportBoilerplate(out.description);
  if ('scrapedMetadata' in out) out.scrapedMetadata = publicScrapedMetadata(out.scrapedMetadata);
  if (gate.visible) return out;
  if ('address' in out) out.address = '';
  if ('lat' in out) out.lat = coarseCoord(out.lat);
  if ('lng' in out) out.lng = coarseCoord(out.lng);
  if ('latitude' in out) out.latitude = coarseCoord(out.latitude);
  if ('longitude' in out) out.longitude = coarseCoord(out.longitude);
  if ('entranceLat' in out) out.entranceLat = null;
  if ('entranceLng' in out) out.entranceLng = null;
  if ('entranceNote' in out) out.entranceNote = null;
  if (out.organizer && typeof out.organizer === 'object' && 'address' in out.organizer) {
    out.organizer = { ...out.organizer, address: '' };
  }
  return out;
}

/**
 * One-call helper for list/search endpoints: gates every sale for the viewer. Each sale needs
 * startDate, endDate, state, sourceName, address and (for the time zone / ownership check)
 * organizer.{userId, timezone}; without the organizer the zone comes from the state and the viewer is no owner.
 */
export function redactSalesForViewer<T extends Record<string, any>>(
  sales: T[],
  viewer: { id?: string; role?: string } | null | undefined,
  now: Date = new Date()
): T[] {
  const isAdmin = viewer?.role === 'ADMIN';
  return sales.map((s) => {
    const owner = Boolean(viewer?.id && s.organizer?.userId && s.organizer.userId === viewer.id);
    const gate = saleAddressGateForViewer(s as any, s.organizer?.timezone, viewer, isAdmin || owner, now);
    return redactSaleLocation(s, gate);
  });
}

/**
 * Prisma Item where-fragment: items that are NOT embargoed for a viewer without early access
 * (anonymous / no Hunt Pass / Initiate). Mirrors isItemEmbargoedForViewer for that viewer, for use in
 * public lists and _count so counts never reveal a hidden item. Combine with PUBLIC_ITEM_FILTER via AND.
 */
export function notEmbargoedForPublicWhere(now: Date = new Date()): Prisma.ItemWhereInput {
  return notEmbargoedWhere(now, 0);
}

/**
 * The same query form for one signed-in viewer, mirroring isItemEmbargoedForViewer: no hold at all with a Hunt Pass, the
 * rank's head start on Legendary items otherwise. The answer is personal: never let a shared cache keep it.
 */
export function notEmbargoedForViewerWhere(viewer: any, now: Date = new Date()): Prisma.ItemWhereInput {
  return notEmbargoedForAccessWhere(viewerEarlyAccess(viewer, now), now);
}

/** The same for someone who had this early access at that time, whatever they have today. */
export function notEmbargoedForAccessWhere({ everything, headStartHours }: EarlyAccess, at: Date): Prisma.ItemWhereInput {
  return everything ? {} : notEmbargoedWhere(at, headStartHours);
}

function notEmbargoedWhere(now: Date, headStartHours: number): Prisma.ItemWhereInput {
  const legendary: Prisma.ItemWhereInput[] = [{ isLegendary: true }, { rarity: 'LEGENDARY' }];
  const legendaryNow = new Date(now.getTime() + headStartHours * 3600000); // a hold that ends by then is over for them
  const hoursBefore = (from: Date, hours: number) => new Date(from.getTime() - hours * 3600000);
  return {
    AND: [
      {
        OR: [
          { earlyAccessUntil: null },
          { earlyAccessUntil: { lte: now } },
          ...(headStartHours > 0 ? [{ earlyAccessUntil: { lte: legendaryNow }, OR: legendary }] : []),
        ],
      },
      // Never-stamped LEGENDARY rows fall back to 12h from creation; stamped rows follow legendaryVisibleAt below.
      {
        NOT: {
          rarity: 'LEGENDARY',
          legendaryVisibleAt: null,
          createdAt: { gt: hoursBefore(legendaryNow, LEGENDARY_EARLY_ACCESS_HOURS) },
        },
      },
      { NOT: { rarity: 'RARE', createdAt: { gt: hoursBefore(now, RARE_EARLY_ACCESS_HOURS) } } },
      // not: null keeps SQL NULL semantics from hiding Legendary items that have no reveal time
      { NOT: { legendaryVisibleAt: { not: null, gt: legendaryNow }, OR: legendary } },
    ],
  };
}
