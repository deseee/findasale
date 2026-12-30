import { prisma } from '../lib/prisma';

/** The row the backfill of Item.legendaryVisibleAt leaves behind (migration z20261229000002). */
const BACKFILL_DONE = '__backfill_done__';

/**
 * Item.legendaryVisibleAt says when an item was first public, but every item from before the column has the time of the
 * backfill in it. Only stamps from after this moment mean anything (newlyPublicFrom in itemSearchService). Null while the
 * backfill has not run: the table comes with a migration that runs just after the deploy.
 */
export async function publicStampsSince(): Promise<Date | null> {
  try {
    const row = await prisma.itemLegendaryHold.findUnique({ where: { itemId: BACKFILL_DONE }, select: { heldAt: true } });
    return row?.heldAt ?? null;
  } catch {
    return null;
  }
}
