// Facebook items removed from the listing queue, and the organizer's way to release them in bulk.
// A plain Facebook removal holds the item out of the auto queue (services/singleUnitRepost.ts, 'removed_hold').
// Releasing writes a new REMOVE row tagged RELIST_ALLOWED; history is kept and nothing is published by this call.
import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { organizerListableScope } from '../services/itemKitListing';
import { listingStateForAutoQueue, RELIST_ALLOWED } from '../services/singleUnitRepost';
import { checkEligibility } from '../services/marketplaceEligibilityRules';

const MAX_RELEASE = 500;

async function heldItems(organizerId: string) {
  const items = await prisma.item.findMany({
    where: { OR: organizerListableScope(organizerId), status: 'AVAILABLE', draftStatus: 'PUBLISHED' },
    select: { id: true, title: true, price: true, category: true, ebayCategoryName: true, ebayCategoryId: true },
  });
  if (!items.length) return [];
  const rows = await prisma.marketplaceListingJob.findMany({
    where: { itemId: { in: items.map((i) => i.id) }, platform: 'FACEBOOK' },
    select: { itemId: true, action: true, status: true, platform: true, createdAt: true, lastErrorMessage: true },
    orderBy: { createdAt: 'desc' },
  });
  return items.flatMap((i) => {
    const mine = rows.filter((r) => r.itemId === i.id);
    if (listingStateForAutoQueue(mine, 'FACEBOOK', 1) !== 'removed_hold') return [];
    const latest = mine.filter((r) => !(r.action === 'REMOVE' && r.status === 'SKIPPED'))[0];
    const restricted = checkEligibility('FACEBOOK', { category: i.ebayCategoryName || i.category, ebayCategoryId: i.ebayCategoryId, title: i.title }).reason;
    const blockedReason = restricted
      || (latest?.lastErrorMessage === 'rejected_by_facebook' ? 'Facebook rejected this listing.' : null);
    return [{ id: i.id, title: i.title, price: i.price, removedAt: latest?.createdAt ?? null, blockedReason }];
  });
}

async function organizerIdFor(req: AuthRequest, res: Response): Promise<string | null> {
  const userId = req.user?.id;
  if (!userId) { res.status(401).json({ message: 'Authentication required' }); return null; }
  const organizer = await prisma.organizer.findUnique({ where: { userId }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return null; }
  return organizer.id;
}

// GET /api/organizers/me/facebook-relist-holds
export const getFacebookRelistHolds = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizerId = await organizerIdFor(req, res);
  if (!organizerId) return;
  res.json({ items: await heldItems(organizerId) });
};

// POST /api/organizers/me/facebook-relist-holds/release  { itemIds: string[] }
export const releaseFacebookRelistHolds = async (req: AuthRequest, res: Response): Promise<void> => {
  const organizerId = await organizerIdFor(req, res);
  if (!organizerId) return;
  const itemIds = Array.isArray(req.body?.itemIds) ? req.body.itemIds.filter((v: unknown) => typeof v === 'string').slice(0, MAX_RELEASE) : [];
  if (!itemIds.length) { res.status(400).json({ message: 'itemIds required' }); return; }
  const wanted = new Set<string>(itemIds);
  // Only this organizer's own held items that may be listed on Facebook; anything else in the request is ignored.
  const release = (await heldItems(organizerId)).filter((i) => wanted.has(i.id) && !i.blockedReason);
  for (const i of release) {
    await prisma.marketplaceListingJob.create({ data: { itemId: i.id, action: 'REMOVE', status: 'REMOVED', platform: 'FACEBOOK', lastErrorMessage: RELIST_ALLOWED } });
  }
  res.json({ released: release.length, skipped: wanted.size - release.length });
};
