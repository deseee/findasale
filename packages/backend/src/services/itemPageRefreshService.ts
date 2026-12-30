/**
 * Saved copies of the item page and the sale page (Next.js ISR) keep an item's title, price and photo in the page source
 * and the link preview for up to 7 days. When a change takes an item away from the public (held for early access, hidden,
 * unpublished, moved to another sale, deleted) or gives it back, both pages are made again right away.
 *
 * Callers pass the rows they already have: as they were before the write and as they are after it. A row that is in
 * `before` and not in `after` was deleted, one only in `after` is new. Nothing happens for a change shoppers cannot tell
 * from outside. A first publish has no old copy to correct; only when the new item may be held is the sale page made
 * again (within a minute, once per sale), so that it knows to come back when the hold ends. Runs in the background and
 * never throws.
 */
import { isPublicItem } from '../helpers/itemQueries';
import { isItemEmbargoedForViewer, isLegendaryItem } from '../lib/saleLocationPrivacy';
import { debouncedTriggerSaleAndCityRevalidation, triggerRevalidation } from './revalidationService';

export interface PageItem {
  id: string;
  saleId?: string | null;
  isActive?: boolean | null;
  status?: string | null;
  draftStatus?: string | null;
  listingType?: string | null;
  rarity?: string | null;
  createdAt?: Date | string | null;
  earlyAccessUntil?: Date | string | null;
  isLegendary?: boolean | null;
  legendaryVisibleAt?: Date | string | null;
}

/** The columns refreshItemPages reads, for callers that select what they load. */
export const PAGE_ITEM_SELECT = {
  id: true,
  saleId: true,
  isActive: true,
  status: true,
  draftStatus: true,
  listingType: true,
  rarity: true,
  createdAt: true,
  earlyAccessUntil: true,
  isLegendary: true,
  legendaryVisibleAt: true,
} as const;

/** The frontend makes the pages of one request one after the other, inside a 10 second limit. */
const PATHS_PER_REQUEST = 20;

const isOnPublicPages = (item: PageItem, now: Date): boolean => isPublicItem(item) && !isItemEmbargoedForViewer(item, null, now);

/** The pages whose saved copy is wrong after this change. */
export function pagesToRefresh(before: PageItem[], after: PageItem[], now: Date = new Date()): string[] {
  const afterById = new Map(after.map((item) => [item.id, item]));
  const paths = new Set<string>();
  for (const old of before) {
    const current = afterById.get(old.id);
    const was = isOnPublicPages(old, now);
    const is = current ? isOnPublicPages(current, now) : false;
    const moved = Boolean(current) && (current?.saleId ?? null) !== (old.saleId ?? null);
    // Every item that was ever public carries legendaryVisibleAt (database trigger), so without it there is no old copy.
    const cameBack = is && !was && Boolean(old.legendaryVisibleAt);
    if (!(was && (!is || moved)) && !cameBack) continue;
    paths.add(`/items/${old.id}`);
    for (const saleId of [old.saleId, current?.saleId]) if (saleId) paths.add(`/sales/${saleId}`);
  }
  return [...paths];
}

/** Sales that a possibly held item was just published to. Whether it is held is for the page itself to ask. */
export function salesWithNewHeldItem(before: PageItem[], after: PageItem[]): string[] {
  const oldById = new Map(before.map((item) => [item.id, item]));
  const joined = after.filter((item) => {
    const old = oldById.get(item.id);
    return isPublicItem(item) && !(old && isPublicItem(old)) && (isLegendaryItem(item) || item.rarity === 'RARE');
  });
  return [...new Set(joined.map((item) => item.saleId).filter((id): id is string => !!id))];
}

export async function refreshItemPages(before: PageItem[], after: PageItem[]): Promise<void> {
  try {
    for (const saleId of salesWithNewHeldItem(before, after)) debouncedTriggerSaleAndCityRevalidation(saleId, null);
    const paths = pagesToRefresh(before, after);
    for (let i = 0; i < paths.length; i += PATHS_PER_REQUEST) {
      await triggerRevalidation(paths.slice(i, i + PATHS_PER_REQUEST));
    }
  } catch (err) {
    console.error('[itemPageRefresh] could not refresh the public pages:', err);
  }
}
