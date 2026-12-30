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
 *
 * Four more pages print items in their saved source: the city page (its "Fresh finds"), the category page, the tag page
 * and /inspiration. The home page and organizer pages print sales only, and the category index prints counts. Those four
 * hold many items each, so they are collected for a short while and each is made again once, whatever number of items
 * changed. Pages beyond the limit wait for their own timer (1 hour for tags, 3 for categories, 24 for cities). A category
 * page also lists the longer stored names it covers (utils/categoryFilter), so every page that covers one is made again.
 */
import { prisma } from '../lib/prisma';
import { CURATED_TAGS } from '../lib/curatedTags';
import { isPublicItem } from '../helpers/itemQueries';
import { isItemEmbargoedForViewer, isLegendaryItem } from '../lib/saleLocationPrivacy';
import { nameCovers, shorterNames } from '../utils/categoryFilter';
import { MAX_TAKEDOWN_ITEM_PATHS, citySlugFromCityState, debouncedTriggerSaleAndCityRevalidation, revalidateLater, triggerRevalidation } from './revalidationService';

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
  category?: string | null;
  tags?: string[] | null;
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
  category: true,
  tags: true,
} as const;

/** The frontend makes the pages of one request one after the other, inside a 10 second limit. */
const PATHS_PER_REQUEST = 5;

/** Asks for the pages in small groups, and once more for those that failed. */
async function makeAgain(paths: string[], perRequest: number): Promise<void> {
  const ask = async (wanted: string[]): Promise<string[]> => {
    const failed: string[] = [];
    for (let i = 0; i < wanted.length; i += perRequest) {
      failed.push(...((await triggerRevalidation(wanted.slice(i, i + perRequest))) ?? []));
    }
    return failed;
  };
  const failed = await ask(paths);
  if (failed.length === 0) return;
  const stillFailed = await ask(failed);
  if (stillFailed.length > 0) {
    console.error(`[itemPageRefresh] ${stillFailed.length} page(s) failed twice and wait for their own timer:`, stillFailed.slice(0, 5));
  }
}

const isOnPublicPages = (item: PageItem, now: Date): boolean => isPublicItem(item) && !isItemEmbargoedForViewer(item, null, now);

/** The changes that make a saved copy wrong: each item as it was and, unless it was deleted, as it is now. */
function publicChanges(before: PageItem[], after: PageItem[], now: Date): PageItem[][] {
  const afterById = new Map(after.map((item) => [item.id, item]));
  return before.flatMap((old) => {
    const current = afterById.get(old.id);
    const was = isOnPublicPages(old, now);
    const is = current ? isOnPublicPages(current, now) : false;
    const moved = Boolean(current) && (current?.saleId ?? null) !== (old.saleId ?? null);
    // Every item that was ever public carries legendaryVisibleAt (database trigger), so without it there is no old copy.
    const cameBack = is && !was && Boolean(old.legendaryVisibleAt);
    if (!(was && (!is || moved)) && !cameBack) return [];
    return [current ? [old, current] : [old]];
  });
}

/**
 * The item and sale pages whose saved copy is wrong after this change, the most pressing first: sale pages, then items
 * the public may no longer see, then items that moved or came back.
 */
export function pagesToRefresh(before: PageItem[], after: PageItem[], now: Date = new Date()): string[] {
  const sales = new Set<string>();
  const gone = new Set<string>();
  const others = new Set<string>();
  for (const versions of publicChanges(before, after, now)) {
    const [old, current] = versions;
    (current && isOnPublicPages(current, now) ? others : gone).add(`/items/${old.id}`);
    for (const { saleId } of versions) if (saleId) sales.add(`/sales/${saleId}`);
  }
  return [...sales, ...gone, ...others];
}

/** Changes that arrive within this time are answered together. */
const LIST_PAGE_WINDOW_MS = 15000;
/** These pages take longer to make than an item page. */
const LIST_PATHS_PER_REQUEST = 4;
export const MAX_LIST_PATHS = 60;

/** /categories/[category] pages linked in lower case (frontend CATEGORIES). Any other is linked by the item's own category. */
const LOWERCASE_CATEGORY_PAGES = ['furniture', 'clothing', 'electronics', 'books', 'antiques', 'tools', 'kitchen', 'art', 'jewelry', 'other'];

let waiting: { saleIds: Set<string>; categories: Set<string>; tags: Set<string> } | null = null;

function refreshListPagesSoon(changes: PageItem[][]): void {
  if (changes.length === 0) return;
  if (!waiting) {
    waiting = { saleIds: new Set(), categories: new Set(), tags: new Set() };
    setTimeout(() => void refreshListPages(), LIST_PAGE_WINDOW_MS).unref?.();
  }
  for (const item of changes.flat()) {
    if (item.saleId) waiting.saleIds.add(item.saleId);
    if (item.category) waiting.categories.add(item.category);
    for (const tag of item.tags ?? []) if ((CURATED_TAGS as readonly string[]).includes(tag)) waiting.tags.add(tag);
  }
}

async function cityPages(saleIds: string[]): Promise<string[]> {
  try {
    const sales = await prisma.sale.findMany({ where: { id: { in: saleIds } }, select: { city: true, state: true } });
    const slugs = sales.map((sale) => citySlugFromCityState(sale.city, sale.state)).filter((slug): slug is string => !!slug);
    return slugs.map((slug) => `/city/${slug}`);
  } catch (err) {
    console.error('[itemPageRefresh] could not look up the city pages:', err);
    return [];
  }
}

/** Makes the collected city, category, tag and inspiration pages again. Never throws. */
export async function refreshListPages(): Promise<void> {
  if (!waiting) return;
  const { saleIds, categories, tags } = waiting;
  waiting = null;
  try {
    const paths = new Set(await cityPages([...saleIds]));
    paths.add('/inspiration');
    // The pages most people open come first, so the limit never leaves them out for one long name among many
    const stored = [...categories];
    const names = [
      ...LOWERCASE_CATEGORY_PAGES.filter((page) => stored.some((category) => nameCovers(page, category))),
      ...stored.flatMap(shorterNames),
      ...stored,
    ];
    for (const name of names) paths.add(`/categories/${encodeURIComponent(name)}`);
    for (const tag of tags) paths.add(`/tags/${tag}`);
    const wanted = [...paths].slice(0, MAX_LIST_PATHS);
    await makeAgain(wanted, LIST_PATHS_PER_REQUEST);
  } catch (err) {
    console.error('[itemPageRefresh] could not refresh the list pages:', err);
  }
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
    const now = new Date();
    refreshListPagesSoon(publicChanges(before, after, now));
    const paths = pagesToRefresh(before, after, now);
    // The first ones right away, the rest of a very large change in the background, like a sale that is taken down
    const itemPaths = paths.filter((path) => path.startsWith('/items/'));
    const leftOut = itemPaths.slice(MAX_TAKEDOWN_ITEM_PATHS);
    if (leftOut.length > 0) {
      console.warn(`[itemPageRefresh] ${leftOut.length} of ${itemPaths.length} item pages follow in later batches:`, leftOut.slice(0, 5));
      revalidateLater(leftOut);
    }
    const skip = new Set(leftOut);
    await makeAgain(paths.filter((path) => !skip.has(path)), PATHS_PER_REQUEST);
  } catch (err) {
    console.error('[itemPageRefresh] could not refresh the public pages:', err);
  }
}
