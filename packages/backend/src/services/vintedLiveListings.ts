/**
 * What Vinted really has live, from a complete read of the organizer's own wardrobe (fas-vinted.js), put on record.
 *
 * Vinted takes listings down or hides them by itself (duplicates, photo rules) and a listing can be posted there by hand.
 * FindA.Sale learned about neither: the item kept saying "on Vinted" with nothing for sale there, or was offered for posting
 * while already live. Per report:
 *  - a live record whose own listing id is not for sale in the wardrobe any more is closed;
 *  - a listing for sale that no record holds is put on record, when exactly one available item has its title;
 *  - a hidden listing keeps its record and the organizer is told once.
 * A record without a saved listing id is never closed: only an id proves which listing is gone.
 */
import { prisma } from '../lib/prisma';
import { liveListingFromRows, type LiveListingRow } from './liveListingState';
import { createNotification } from '../lib/notificationService';
import { normalizeListingTitle, VINTED_SOLD_MIN_TITLE_LEN } from './vintedSoldDetectionService';

export const NOT_ON_VINTED_MARKER = 'not_on_vinted';
export const SEEN_LIVE_ON_VINTED_MARKER = 'seen_live_on_vinted';
export const VINTED_LIVE_MAX_ENTRIES = 3000;
/** A record this new may be ahead of the wardrobe, and a removal this new may be ahead of it too. */
const SETTLE_MS = 6 * 60 * 60 * 1000;
/** One report never closes more than this many records, or a quarter of them when that is more. */
const MAX_CLOSED = 10;

/** unsettled = sold there, but FindA.Sale has not matched the sale yet: its record stays for the sale to find. */
export type VintedListingState = 'live' | 'hidden' | 'sold' | 'unsettled';
const STATES: readonly unknown[] = ['live', 'hidden', 'sold', 'unsettled'];
export interface VintedListing { vintedId: string; title: string; state: VintedListingState }
export interface VintedLiveItem {
  id: string;
  title: string;
  status: string;
  /** VINTED job rows only. */
  rows: LiveListingRow[];
}
export interface VintedLivePlan {
  close: Array<{ itemId: string; title: string; vintedId: string }>;
  add: Array<{ itemId: string; title: string; vintedId: string }>;
  hidden: Array<{ itemId: string; title: string; vintedId: string }>;
  refused?: 'nothing_live' | 'too_many';
}

export function vintedIdOf(ref: string | null | undefined): string {
  const s = String(ref ?? '').trim().replace(/#title=[^#]*$/, '');
  if (/^\d{6,20}$/.test(s)) return s;
  const m = /\/items\/(\d{6,20})(?:[-/?#]|$)/.exec(s);
  return m ? m[1] : '';
}

export function sanitizeVintedListings(raw: unknown): VintedListing[] {
  const out = new Map<string, VintedListing>();
  for (const e of (Array.isArray(raw) ? raw : []).slice(0, VINTED_LIVE_MAX_ENTRIES)) {
    if (!e || typeof e !== 'object') continue;
    const { vintedId, title, state } = e as Record<string, unknown>;
    const id = vintedIdOf(String(vintedId ?? ''));
    if (!id || typeof title !== 'string' || !STATES.includes(state)) continue;
    out.set(id, { vintedId: id, title: title.slice(0, 500), state: state as VintedListingState });
  }
  return [...out.values()];
}

export function planVintedLive(listings: readonly VintedListing[], items: readonly VintedLiveItem[], now: Date = new Date()): VintedLivePlan {
  const plan: VintedLivePlan = { close: [], add: [], hidden: [] };
  if (!listings.some((l) => l.state === 'live')) return { ...plan, refused: 'nothing_live' };
  const byId = new Map(listings.map((l) => [l.vintedId, l]));
  const settled = (d: Date | string) => now.getTime() - new Date(d).getTime() >= SETTLE_MS;

  const recordedIds = new Set<string>(); // ids held by a live record
  let recorded = 0;
  const open: VintedLiveItem[] = []; // available items without a live record
  for (const item of items) {
    const live = liveListingFromRows(item.rows, 'VINTED');
    if (!live) { if (item.status === 'AVAILABLE') open.push(item); continue; }
    recorded++;
    const id = vintedIdOf(live.remoteListingId);
    if (!id) continue;
    recordedIds.add(id);
    const listing = byId.get(id);
    if (listing?.state === 'live') continue;
    if (listing?.state === 'unsettled') {
      // An item with copies left that is up again under its own title: the new listing is the one to follow. The old record
      // stays, so its sale can still be found by its listing id.
      if (item.status === 'AVAILABLE' && settled(live.postRow.createdAt)) open.push(item);
      continue;
    }
    if (listing?.state === 'hidden') { plan.hidden.push({ itemId: item.id, title: item.title, vintedId: id }); continue; }
    if (!settled(live.postRow.createdAt)) continue;
    plan.close.push({ itemId: item.id, title: item.title, vintedId: id });
    if (item.status === 'AVAILABLE') open.push(item);
  }
  if (plan.close.length > Math.max(MAX_CLOSED, Math.floor(recorded / 4))) return { close: [], add: [], hidden: [], refused: 'too_many' };

  // A title has to belong to one item, whatever that item's state, or the listing could be another item's.
  const byTitle = new Map<string, VintedLiveItem[]>();
  for (const item of items) {
    const t = normalizeListingTitle(item.title);
    if (t.length >= VINTED_SOLD_MIN_TITLE_LEN) byTitle.set(t, [...(byTitle.get(t) ?? []), item]);
  }
  const canAdd = new Set(open.map((i) => i.id));
  for (const l of listings) {
    if (l.state !== 'live' || recordedIds.has(l.vintedId)) continue;
    const owners = byTitle.get(normalizeListingTitle(l.title)) ?? [];
    if (owners.length !== 1 || !canAdd.has(owners[0].id)) continue;
    const item = owners[0];
    // A listing the extension just took down can still show for a while.
    if (item.rows.some((r) => r.action === 'REMOVE' && !settled(r.createdAt))) continue;
    canAdd.delete(item.id);
    plan.add.push({ itemId: item.id, title: item.title, vintedId: l.vintedId });
  }
  return plan;
}

export async function recordVintedLive(organizerId: string, userId: string, listings: readonly VintedListing[]): Promise<VintedLivePlan> {
  const items = await prisma.item.findMany({
    where: {
      deletedAt: null,
      listingType: { not: 'CONSIGNOR_TAG' },
      OR: [{ sale: { organizerId, deletedAt: null } }, { saleId: null, organizerId }],
    },
    select: {
      id: true, title: true, status: true,
      marketplaceJobs: {
        where: { platform: 'VINTED' },
        select: { id: true, action: true, status: true, createdAt: true, lastErrorMessage: true, syncedQuantity: true, remoteListingId: true },
      },
    },
  });
  const plan = planVintedLive(listings, items.map((i) => ({ id: i.id, title: i.title, status: i.status, rows: i.marketplaceJobs })));

  for (const c of plan.close) {
    await prisma.marketplaceListingJob.create({
      // No listing id on this row: a closing row that carries one means a counted sale of that listing.
      data: { itemId: c.itemId, action: 'REMOVE', status: 'REMOVED', platform: 'VINTED', lastAttemptAt: new Date(), lastErrorMessage: NOT_ON_VINTED_MARKER },
    });
  }
  for (const a of plan.add) {
    await prisma.marketplaceListingJob.create({
      data: { itemId: a.itemId, action: 'POST', status: 'POSTED', platform: 'VINTED', remoteListingId: a.vintedId, lastErrorMessage: SEEN_LIVE_ON_VINTED_MARKER },
    });
  }
  for (const h of plan.hidden) await tellHiddenOnce(organizerId, userId, h);
  return plan;
}

async function tellHiddenOnce(organizerId: string, userId: string, h: { title: string; vintedId: string }): Promise<void> {
  try {
    // Until 2026-12-30 the marker did not say which shop was told.
    if (await prisma.processedWebhookEvent.findUnique({ where: { eventId: `vinted-hidden:${h.vintedId}` }, select: { eventId: true } })) return;
    await prisma.processedWebhookEvent.create({ data: { eventId: `vinted-hidden:${organizerId}:${h.vintedId}`, status: 'COMPLETED' } });
  } catch (err: any) {
    if (err?.code !== 'P2002') console.warn('[VintedLive] could not mark a hidden listing as told:', err?.message || err);
    return;
  }
  await createNotification({
    userId,
    type: 'SALE_UPDATE',
    title: 'Vinted is hiding a listing',
    body: `Buyers can't see "${h.title}" on Vinted. Vinted's message in your inbox there says why. If it's the photo, add one you took yourself and the listing shows again.`,
    link: `https://www.vinted.com/items/${h.vintedId}`,
  });
}

/**
 * Items that would be a second listing of something already on Vinted: a part of a kit that is live there, or a kit with a
 * part that is live there. Vinted removes those as duplicates. itemId -> the title that is live.
 */
export async function vintedKitOverlaps(itemIds: readonly string[], liveItemIds: ReadonlySet<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!itemIds.length || !liveItemIds.size) return out;
  const live = [...liveItemIds];
  const links = await prisma.itemKitComponent.findMany({
    where: { OR: [{ kitItemId: { in: live } }, { componentItemId: { in: live } }] },
    select: { kitItemId: true, componentItemId: true, kitItem: { select: { title: true } }, componentItem: { select: { title: true } } },
  });
  const wanted = new Set(itemIds);
  for (const l of links) {
    if (liveItemIds.has(l.kitItemId) && wanted.has(l.componentItemId) && !liveItemIds.has(l.componentItemId)) out.set(l.componentItemId, l.kitItem.title);
    if (liveItemIds.has(l.componentItemId) && wanted.has(l.kitItemId) && !liveItemIds.has(l.kitItemId) && !out.has(l.kitItemId)) out.set(l.kitItemId, l.componentItem.title);
  }
  return out;
}
