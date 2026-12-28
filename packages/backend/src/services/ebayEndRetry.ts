/**
 * Second tries at ending the eBay listing of an item that sold here, when eBay refused the first one.
 *
 * endEbayListingIfExists notes the refusal on the item (ebaySyncFailureReason, with the listing it was about, and
 * ebaySyncAttempts as the counter) and the 15 minute sold sync calls retryFailedListingEnds for each connected seller.
 * Only an item that is still SOLD, has no stock left, is not a bulk lot and is still linked to that same listing is
 * touched. After MAX_ATTEMPTS the nightly reconciliation still reports the listing.
 */
import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { isEbayRateLimited } from '../lib/ebayRateLimiter';
import { inStockOf } from './inventoryStockMath';

const END_FAILED_PREFIX = 'eBay listing not ended: ';
const MAX_ITEMS_PER_RUN = 10;
const MAX_ATTEMPTS = 12;

/** Note that eBay did not end this item's listing. A listing already noted keeps its count. Never throws. */
export async function noteFailedListingEnd(itemId: string): Promise<void> {
  try {
    const item = await prisma.item.findUnique({ where: { id: itemId }, select: { ebayListingId: true } });
    if (!item?.ebayListingId) return;
    const mark = END_FAILED_PREFIX + item.ebayListingId;
    await prisma.item.updateMany({
      where: { id: itemId, OR: [{ ebaySyncFailureReason: null }, { ebaySyncFailureReason: { not: mark } }] },
      data: { ebaySyncFailureReason: mark, ebaySyncAttempts: 0 },
    });
  } catch (err) {
    console.warn(`[eBay End Retry] could not note the failed end for item ${itemId}:`, (err as Error)?.message);
  }
}

export async function retryFailedListingEnds(
  organizerId: string,
  endListing: (itemId: string) => Promise<boolean | null>
): Promise<{ ended: string[]; stillLive: string[] }> {
  const out = { ended: [] as string[], stillLive: [] as string[] };
  const noted = await prisma.item.findMany({
    where: {
      status: 'SOLD',
      deletedAt: null,
      ebayListingId: { not: null },
      ebaySyncFailureReason: { startsWith: END_FAILED_PREFIX },
      ebaySyncAttempts: { lt: MAX_ATTEMPTS },
      bulkLot: { is: null },
      OR: [{ sale: { organizerId } }, { organizerId, saleId: null }],
    },
    select: { id: true },
    orderBy: { ebaySyncAttempts: 'asc' },
    take: MAX_ITEMS_PER_RUN,
  });

  for (const { id } of noted) {
    if (isEbayRateLimited()) break;
    // Read again right before ending: the item may have been put back on sale or relisted meanwhile.
    const item = await prisma.item.findUnique({
      where: { id },
      select: { title: true, saleId: true, status: true, stockTotal: true, stockSold: true, ebayListingId: true, ebaySyncFailureReason: true, ebaySyncAttempts: true },
    });
    if (!item || item.status !== 'SOLD' || !item.ebaySyncFailureReason?.startsWith(END_FAILED_PREFIX)) continue;
    const mark = item.ebaySyncFailureReason;
    const stockLeft = (item.stockTotal ?? 1) > 1 && inStockOf(item) > 0;
    const clear = () =>
      prisma.item.updateMany({ where: { id, ebaySyncFailureReason: mark }, data: { ebaySyncFailureReason: null, ebaySyncAttempts: 0 } });
    if (stockLeft || mark !== END_FAILED_PREFIX + item.ebayListingId) {
      await clear();
      continue;
    }

    const attempt = item.ebaySyncAttempts + 1;
    await prisma.item.updateMany({ where: { id, ebaySyncFailureReason: mark }, data: { ebaySyncAttempts: attempt } });
    if ((await endListing(id)) !== false) {
      await clear();
      out.ended.push(id);
      console.log(`[eBay End Retry] item ${id}: listing ${item.ebayListingId} ended on try ${attempt}`);
      continue;
    }
    out.stillLive.push(id);
    console.warn(`[eBay End Retry] item ${id}: listing ${item.ebayListingId} still not ended after try ${attempt} of ${MAX_ATTEMPTS}`);
    if (attempt !== 1) continue; // the seller is told once
    const organizer = await prisma.organizer.findUnique({ where: { id: organizerId }, select: { userId: true } });
    if (!organizer) continue;
    await createNotification({
      userId: organizer.userId,
      type: 'SALE_UPDATE',
      title: 'A sold item may still be live on eBay',
      body: `"${item.title}" sold here, but eBay has not ended its listing. We will keep trying for the next few hours. To be safe, end the listing on eBay yourself so nobody else buys it.`,
      link: item.saleId ? `/organizer/sales/${item.saleId}` : '/organizer/inventory',
      sendEmail: true,
    }).catch((err: any) => console.error(`[eBay End Retry] could not notify the seller of item ${id}:`, err?.message));
  }
  return out;
}
