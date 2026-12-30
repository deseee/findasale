import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import type { Prisma } from '@prisma/client';
import { newItemIdsFor, newlyPublicFrom } from '../services/itemSearchService';
import { categoryWhere } from '../utils/categoryFilter';
import { conditionFilterValues } from '../utils/conditionFilter';
import { parseRarityFilter, rarityWhere } from '../utils/rarityFilter';
import { notEmbargoedForAccessWhere, viewerEarlyAccess, type EarlyAccess } from '../lib/saleLocationPrivacy';
import { searchableItemGates } from '../lib/publicSaleGate'; // Feature #595: match same public-item visibility rules as /api/search

export interface SearchFilters {
  q: string;
  category?: string;
  radius?: number;
  lat?: number;
  lng?: number;
  priceMin?: number; // cents, like the /search address
  priceMax?: number; // cents
  condition?: string;
  rarity?: string;
  saleStatus?: string;
  saleType?: string;
  saleSubtype?: string;
  dateFrom?: string;
  dateTo?: string;
}

// Feature #595 follow-up: hard cap on saved searches per user. checkNewMatches loops over every
// notifyOnNew=true search and runs a live Item.findMany for each on every extension poll (every 25
// min per user) — an unbounded count per user is a real cost/abuse vector. 25 is generous for a
// real shopper, bounded for abuse.
const MAX_SAVED_SEARCHES_PER_USER = 25;

/**
 * What this member could see early at the search's last check (or when it was saved), kept next to its filters. A pass or a
 * rank can come or go between two checks, and nothing else says what they had at the time of the last one. Never sent out,
 * and never taken from a request.
 */
const ACCESS_THEN = 'earlyAccessAtCheck';

/** From before it was kept: today's rank, and the pass as it was running then. */
const accessAtLastCheck = (filters: any, member: unknown, since: Date): EarlyAccess => {
  const kept = filters?.[ACCESS_THEN];
  return kept && typeof kept.everything === 'boolean' && Number.isFinite(kept.headStartHours)
    ? { everything: kept.everything, headStartHours: kept.headStartHours }
    : viewerEarlyAccess(member, since);
};

const filtersWithAccess = (filters: any, member: unknown, now: Date): Prisma.InputJsonObject => ({
  ...(filters && typeof filters === 'object' && !Array.isArray(filters) ? filters : {}),
  [ACCESS_THEN]: { ...viewerEarlyAccess(member, now) },
});

// Saved prices are cents, like the /search address. The Items tab used to save the dollars that were typed, while the
// other tabs saved cents in whole hundreds, so in a search from before `pricesIn` was saved, a price that isn't a
// multiple of 100 is dollars. The alert check, the saved list and the link in it all read their prices through here.
const withPricesInCents = <T extends { filters: any }>(search: T): T => {
  const { [ACCESS_THEN]: _ours, ...filters } = search.filters || {};
  for (const key of ['priceMin', 'priceMax']) {
    const price = Number(filters[key]);
    if (filters.pricesIn !== 'cents' && price % 100) filters[key] = Math.round(price * 100);
  }
  return { ...search, filters };
};

// POST /api/saved-searches — create a new saved search
export const createSavedSearch = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { name, filters, notifyOnNew } = req.body;

    if (!name || !filters) {
      return res.status(400).json({ message: 'Name and filters are required' });
    }

    if (typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ message: 'Name must be a non-empty string' });
    }

    const existingCount = await prisma.savedSearch.count({
      where: { userId: req.user.id },
    });

    if (existingCount >= MAX_SAVED_SEARCHES_PER_USER) {
      return res.status(400).json({
        message: `You've reached the maximum of ${MAX_SAVED_SEARCHES_PER_USER} saved searches. Delete one to save a new one.`,
      });
    }

    const savedSearch = await prisma.savedSearch.create({
      data: {
        userId: req.user.id,
        name: name.trim(),
        filters: filtersWithAccess(filters, req.user, new Date()),
        notifyOnNew: typeof notifyOnNew === 'boolean' ? notifyOnNew : false,
      },
    });

    res.status(201).json({ message: 'Search saved successfully', savedSearch: withPricesInCents(savedSearch) });
  } catch (error) {
    console.error('Create saved search error:', error);
    res.status(500).json({ message: 'Server error while creating saved search' });
  }
};

// GET /api/saved-searches — list all saved searches for the user
export const getUserSavedSearches = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const savedSearches = await prisma.savedSearch.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
    });

    res.json({
      savedSearches: savedSearches.map(withPricesInCents),
      total: savedSearches.length,
    });
  } catch (error) {
    console.error('Get saved searches error:', error);
    res.status(500).json({ message: 'Server error while fetching saved searches' });
  }
};

// DELETE /api/saved-searches/:id — delete a saved search
export const deleteSavedSearch = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id } = req.params;

    // Verify ownership
    const savedSearch = await prisma.savedSearch.findUnique({
      where: { id },
    });

    if (!savedSearch) {
      return res.status(404).json({ message: 'Saved search not found' });
    }

    if (savedSearch.userId !== req.user.id) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    await prisma.savedSearch.delete({
      where: { id },
    });

    res.json({ message: 'Saved search deleted successfully' });
  } catch (error) {
    console.error('Delete saved search error:', error);
    res.status(500).json({ message: 'Server error while deleting saved search' });
  }
};

// PATCH /api/saved-searches/:id — update notifyOnNew toggle
export const updateSavedSearch = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id } = req.params;
    const { notifyOnNew, name } = req.body;

    // Verify ownership
    const savedSearch = await prisma.savedSearch.findUnique({
      where: { id },
    });

    if (!savedSearch) {
      return res.status(404).json({ message: 'Saved search not found' });
    }

    if (savedSearch.userId !== req.user.id) {
      return res.status(403).json({ message: 'Unauthorized' });
    }

    const updated = await prisma.savedSearch.update({
      where: { id },
      data: {
        ...(typeof notifyOnNew === 'boolean' && { notifyOnNew }),
        ...(name && typeof name === 'string' && { name: name.trim() }),
      },
    });

    res.json({ message: 'Saved search updated successfully', savedSearch: withPricesInCents(updated) });
  } catch (error) {
    console.error('Update saved search error:', error);
    res.status(500).json({ message: 'Server error while updating saved search' });
  }
};

// Early access (2026-12-30): an item is announced only once this member can see it, by their own pass or rank. An item
// that was still held for them at the last check and is open now counts as new too. Its createdAt lies before the cursor
// by then, so without that rule no Rare or Legendary item would ever be announced to a member who waits for them. What was
// held for them then goes by the pass and rank they had then (accessThen), so someone who has just got a pass or a better
// rank hears of the held items it opened, and someone who had one hears of nothing twice. An item drafted before the last
// check and published after it is new as well, by itself or together with its sale (newlyPublic). itemSearchService's
// newItemIdsFor holds a search text to the same rule.
const newForMemberWhere = (accessThen: EarlyAccess, since: Date, now: Date, stampedSince: Date | null): Prisma.ItemWhereInput => {
  const { everything } = accessThen;
  const legendary: Prisma.ItemWhereInput[] = [{ isLegendary: true }, { rarity: 'LEGENDARY' }];
  const from = newlyPublicFrom(since, stampedSince);
  return {
    OR: [
      { createdAt: { gt: since } },
      ...(everything ? [] : [{ NOT: notEmbargoedForAccessWhere(accessThen, since) }]),
      ...(from ? [{ legendaryVisibleAt: { gt: from.plain, lte: now }, NOT: { OR: legendary } }] : []),
      // Everyone else hears of a Legendary item through its hold
      ...(from && everything ? [{ legendaryVisibleAt: { gt: from.legendary }, OR: legendary }] : []),
    ],
  };
};

/** The row the backfill of Item.legendaryVisibleAt leaves behind (migration z20261229000002). */
const BACKFILL_DONE = '__backfill_done__';

// An alert names this many items. `count` says how many there really are, and `searchPath` opens the search they are in.
const ITEMS_IN_ALERT = 5;
/** Postgres allows 32767 bound values in a statement. */
const IDS_PER_QUERY = 5000;

const ALERT_ITEM_SELECT = {
  id: true,
  title: true,
  price: true,
  saleId: true,
  sale: { select: { title: true, city: true, state: true } },
} as const;
type AlertItem = Prisma.ItemGetPayload<{ select: typeof ALERT_ITEM_SELECT }>;
type AlertWhere = Prisma.ItemWhereInput & { AND: Prisma.ItemWhereInput[] };

/** Is this sale inside the saved radius? Haversine, same formula as wishlistAlertService.ts. No filter without one. */
const radiusFilter = (filters: any): ((sale: { lat: number | null; lng: number | null }) => boolean) | null => {
  if (filters.lat == null || filters.lng == null || filters.radius == null) return null;
  const lat1 = Number(filters.lat);
  const lng1 = Number(filters.lng);
  const radiusMiles = Number(filters.radius);
  const R = 3959;
  return (s) => {
    if (s.lat == null || s.lng == null) return false;
    const dLat = ((s.lat - lat1) * Math.PI) / 180;
    const dLng = ((s.lng - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) * Math.cos((s.lat * Math.PI) / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c <= radiusMiles;
  };
};

/**
 * Every new match counted, and the newest few to name. ids is what the search text finds, newest first (null: no text).
 * The radius is worked out per sale, before anything is counted or cut off, so a match nearby never hides behind newer
 * ones far away.
 */
async function findNewMatches(
  where: AlertWhere,
  ids: string[] | null,
  isNear: ReturnType<typeof radiusFilter>
): Promise<{ count: number; items: AlertItem[] }> {
  let count = 0;
  const items: AlertItem[] = [];
  for (let start = 0; ids === null ? start === 0 : start < ids.length; start += IDS_PER_QUERY) {
    const gates = ids === null ? where.AND : [...where.AND, { id: { in: ids.slice(start, start + IDS_PER_QUERY) } }];
    let part: AlertWhere = { ...where, AND: gates };
    if (isNear) {
      const sales = await prisma.sale.findMany({ where: { items: { some: part } }, select: { id: true, lat: true, lng: true } });
      part = { ...where, AND: [...gates, { saleId: { in: sales.filter(isNear).map((sale) => sale.id) } }] };
    }
    const wanted = ITEMS_IN_ALERT - items.length;
    const newest = wanted > 0
      ? await prisma.item.findMany({ where: part, select: ALERT_ITEM_SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: wanted })
      : [];
    items.push(...newest);
    count += newest.length < wanted ? newest.length : await prisma.item.count({ where: part });
  }
  return { count, items };
}

/**
 * The Items tab of /search with a saved search's filters (prices in cents), newest first. Mirrors buildSearchHref in the
 * frontend. That page has no filter for a place and a distance, so it shows the matches farther away too: checkNewMatches
 * says so in its answer (searchPathIgnoresDistance).
 */
function savedSearchPath(filters: any): string {
  const params = new URLSearchParams();
  for (const key of ['q', 'category', 'condition', 'rarity', 'saleStatus', 'saleType', 'saleSubtype', 'priceMin', 'priceMax']) {
    const value = String(filters[key] ?? '').trim();
    if (value && !(key === 'saleStatus' && value === 'all')) params.set(key, value);
  }
  params.set('tab', 'items');
  params.set('sort', 'newest');
  return `/search?${params.toString()}`;
}

// GET /api/saved-searches/check-new — poll for items matching notify-enabled saved searches
// Feature #595: Saved-Search Desktop Deal Alerts. Called periodically by the browser extension's
// background alarm (extension/background.js) so it can fire a chrome.notifications desktop alert.
// Only searches with notifyOnNew=true are checked. "New" means new to this member (newForMemberWhere) since the
// search's lastNotifiedAt cursor — or the search's own createdAt on the very first check, so a
// freshly-saved search doesn't immediately dump its entire historical backlog as "new". The cursor
// advances to now() on every check regardless of whether a match was found, so re-polling never
// re-scans the same window twice. That is only right because every match up to now is counted in the
// answer: a search whose check fails keeps its cursor, and its matches come with the next check.
// The search text is looked for by itemSearchService and the filters below mean the same as there, so
// an alert only ever matches what that saved search would actually return if re-run.
export const checkNewMatches = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const searches = await prisma.savedSearch.findMany({
      where: { userId: req.user.id, notifyOnNew: true },
    });

    const now = new Date();
    // The table comes with a migration that runs just after the deploy: without it the alerts work as before
    const backfill = searches.length > 0
      ? await prisma.itemLegendaryHold.findUnique({ where: { itemId: BACKFILL_DONE }, select: { heldAt: true } }).catch(() => null)
      : null;
    const stampedSince = backfill?.heldAt ?? null;
    const results: Array<{
      savedSearchId: string;
      name: string;
      count: number;
      searchPath: string;
      /** The search has a distance, and the page behind searchPath shows items of every distance. */
      searchPathIgnoresDistance: boolean;
      items: Array<{ id: string; title: string; price: number | null; saleId: string | null; saleTitle: string | null; city: string | null; state: string | null }>;
    }> = [];

    for (const search of searches) try {
      const filters: any = withPricesInCents(search).filters;
      const since = search.lastNotifiedAt || search.createdAt;
      const accessThen = accessAtLastCheck(search.filters, req.user, since);
      const rarity = parseRarityFilter(filters.rarity);

      // Mirror /api/search's saleStatus mapping (active|upcoming|all) so an alert only fires for
      // sales the saved search would actually surface if re-run on the /search page. A permanent shop's dates are
      // frozen, so it is always active and never upcoming.
      let saleStatusWhere: any = {};
      if (filters.saleStatus === 'active') {
        saleStatusWhere = { OR: [{ isOngoing: true }, { startDate: { lte: now }, endDate: { gte: now } }] };
      } else if (filters.saleStatus === 'upcoming') {
        saleStatusWhere = { isOngoing: false, startDate: { gt: now } };
      }

      // 2026-10-13 (security): PUBLIC_ITEM_FILTER carries its own `status` key, so spreading it after
      // `status: 'AVAILABLE'` silently replaced that condition and SOLD / RESERVED items could be
      // announced as new matches. Every condition is AND-ed instead so none can overwrite another.
      const itemWhere: any = {
        sale: {
          status: 'PUBLISHED',
          deletedAt: null,
          ...(filters.saleType ? { saleType: String(filters.saleType) } : {}),
          ...(filters.saleSubtype ? { saleSubtype: String(filters.saleSubtype) } : {}),
          ...saleStatusWhere,
        },
        AND: [
          // early-access / embargoed items are not announced before they open for this member
          ...searchableItemGates(req.user, now),
          newForMemberWhere(accessThen, since, now, stampedSince),
          ...(rarity ? [rarityWhere(rarity)] : []),
        ],
      };

      const q = typeof filters.q === 'string' ? filters.q.trim() : '';
      const ids = q ? await newItemIdsFor(q, since, req.user, stampedSince, accessThen) : null;
      const category = String(filters.category ?? '');
      if (category.trim()) itemWhere.AND.push(categoryWhere(category));
      const conditionValues = conditionFilterValues(filters.condition == null ? undefined : String(filters.condition));
      if (conditionValues) {
        itemWhere.condition = { in: conditionValues, mode: 'insensitive' };
      }
      // Saved prices are cents, like the /search address they come from; Item.price is dollars.
      if (filters.priceMin != null && filters.priceMin !== '') {
        itemWhere.price = { ...(itemWhere.price || {}), gte: Number(filters.priceMin) / 100 };
      }
      if (filters.priceMax != null && filters.priceMax !== '') {
        itemWhere.price = { ...(itemWhere.price || {}), lte: Number(filters.priceMax) / 100 };
      }

      const isNear = radiusFilter(filters);
      const { count, items } = await findNewMatches(itemWhere, ids, isNear);

      if (count > 0) {
        results.push({
          savedSearchId: search.id,
          name: search.name,
          count,
          searchPath: savedSearchPath(filters),
          searchPathIgnoresDistance: isNear !== null,
          items: items.map((item) => ({
            id: item.id,
            title: item.title,
            price: item.price != null ? Number(item.price) : null,
            saleId: item.saleId,
            saleTitle: item.sale?.title || null,
            city: item.sale?.city || null,
            state: item.sale?.state || null,
          })),
        });
      }

      // Advance the cursor regardless of match outcome — see comment above.
      await prisma.savedSearch.update({
        where: { id: search.id },
        data: { lastNotifiedAt: now, filters: filtersWithAccess(search.filters, req.user, now) },
      }).catch(() => {});
    } catch (error) {
      // One search that can't be checked never costs the others their alert: their cursors have moved already
      console.error(`Check new matches error for saved search ${search.id}:`, error);
    }

    res.json({ matches: results });
  } catch (error) {
    console.error('Check new matches error:', error);
    res.status(500).json({ message: 'Server error while checking for new matches' });
  }
};

