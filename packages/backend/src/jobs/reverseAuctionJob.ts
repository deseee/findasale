import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { prisma } from '../lib/prisma';
import {
  classifyPropagationFailure,
  formatPropagationFailureReason,
  propagateMarkdownPriceToMarketplaces,
  resolveSyncStateAfterFailure,
} from '../services/markdownPricePropagationService';

/**
 * CD2 Phase 4: Reverse Auction Cron Job
 * Runs daily at 6:00 AM UTC
 * Processes all active reverse auction items:
 * - Lowers Item.price, which is the price shown and the price charged
 * - Sends the new price to eBay, Discogs and Reverb where the item is listed
 * Amounts on the item are cents. Items whose reverseAuction flag is off are never touched.
 */

/** Sends a lowered price to the marketplaces, the way markdownCycleCron does. A failure never stops the job. */
async function sendPriceToMarketplaces(
  item: {
    id: string;
    organizerId: string | null;
    ebayOfferId: string | null;
    ebayListingId: string | null;
    discogsListingId: string | null;
    reverbListingId: string | null;
    sale: { organizerId: string } | null;
  },
  price: number,
): Promise<void> {
  const organizerId = item.organizerId ?? item.sale?.organizerId;
  if (!organizerId) return;
  try {
    const results = await propagateMarkdownPriceToMarketplaces({
      id: item.id,
      organizerId,
      price,
      ebayOfferId: item.ebayOfferId,
      ebayListingId: item.ebayListingId,
      discogsListingId: item.discogsListingId,
      reverbListingId: item.reverbListingId,
    });
    const ebay = results.find((r) => r.platform === 'EBAY');
    if (!ebay) return;
    if (ebay.ok) {
      await prisma.item.update({
        where: { id: item.id },
        data: { ebayPriceSyncedAt: new Date(), ebayLivePrice: price, ebaySyncState: 'SYNCED', ebaySyncFailureReason: null, ebaySyncAttempts: 0 },
      });
    } else {
      await prisma.item.update({
        where: { id: item.id },
        data: {
          ebaySyncState: resolveSyncStateAfterFailure(classifyPropagationFailure(ebay.reason, ebay.detail), 1, ebay.reason),
          ebaySyncFailureReason: formatPropagationFailureReason(ebay.reason, ebay.detail),
          ebaySyncAttempts: { increment: 1 },
        },
      });
    }
  } catch (err) {
    console.error(`[reverseAuctionJob] Item ${item.id}: sending the new price to the marketplaces failed:`, err);
  }
}

const job = cron.schedule('6 6 * * *', cronGuard({ jobName: 'reverseAuctionJob' }, async () => { // staggered off GarageSaleFinder's 0 6 * * * 2026-08-04 cost-optimization batch
  try {
    console.log('[reverseAuctionJob] Starting daily price drop processing...');

    // The days start counting once shoppers can see the item: a draft item, or one in a draft sale, keeps its full price.
    await prisma.item.updateMany({
      where: {
        reverseAuction: true,
        status: 'AVAILABLE',
        reverseStartDate: { lte: new Date() },
        OR: [{ draftStatus: { not: 'PUBLISHED' } }, { sale: { status: 'DRAFT' } }],
      },
      data: { reverseStartDate: new Date() },
    });

    // Fetch all items with reverse auction enabled and AVAILABLE status
    const reverseItems = await prisma.item.findMany({
      where: {
        reverseAuction: true,
        status: 'AVAILABLE',
        deletedAt: null,
        draftStatus: 'PUBLISHED',
        reverseStartDate: {
          lte: new Date(), // Only process if start date has passed
        },
      },
      include: { sale: { select: { organizerId: true, status: true } } },
    });

    console.log(`[reverseAuctionJob] Found ${reverseItems.length} active reverse auction items`);

    for (const item of reverseItems) {
      try {
        if (item.sale?.status === 'DRAFT') continue;
        if (
          !item.reverseStartDate ||
          !item.reverseDailyDrop ||
          item.reverseFloorPrice == null
        ) {
          console.warn(
            `[reverseAuctionJob] Item ${item.id} missing required fields, skipping`
          );
          continue;
        }

        // Calculate days elapsed since reverse auction start
        const now = new Date();
        const startDate = new Date(item.reverseStartDate);
        const daysElapsed = Math.floor(
          (now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)
        );

        // item.price already holds the drops of earlier runs, so only the days since the last recorded drop are taken off.
        if (!item.price) {
          console.warn(
            `[reverseAuctionJob] Item ${item.id} has no original price, skipping`
          );
          continue;
        }

        const lastDrop = await prisma.itemPriceHistory.findFirst({
          where: { itemId: item.id, changedBy: 'reverseAuction', createdAt: { gte: startDate } },
          orderBy: { createdAt: 'desc' },
          select: { note: true },
        });
        const daysTaken = Number(lastDrop?.note?.match(/\(day (\d+)\)/)?.[1] ?? 0);
        const daysDue = Math.max(0, daysElapsed - daysTaken);

        const dailyDropDollars = item.reverseDailyDrop / 100; // convert cents to dollars
        const floorPriceDollars = item.reverseFloorPrice! / 100; // convert cents to dollars
        let newPrice = Math.round((item.price - daysDue * dailyDropDollars) * 100) / 100;

        // Enforce floor price
        if (newPrice < floorPriceDollars) {
          newPrice = floorPriceDollars;
        }

        // Only ever lower the price, and only if the item is still for sale at the price read above
        if (newPrice < item.price) {
          const onEbay = !!(item.ebayOfferId || item.ebayListingId);
          // The price and the record of which day was taken off are saved together, so a second run of the job or a
          // retry never takes the same day off twice.
          const lowered = await prisma.$transaction(async (tx) => {
            const updated = await tx.item.updateMany({
              where: { id: item.id, status: 'AVAILABLE', reverseAuction: true, price: item.price },
              data: {
                price: newPrice,
                priceUpdatedAt: new Date(), // eBay's pull sync leaves a price alone that has not reached eBay yet
                ...(onEbay ? { ebaySyncState: 'PENDING' as const, ebaySyncAttempts: 0 } : {}),
              },
            });
            if (updated.count === 0) return false;
            await tx.itemPriceHistory.create({
              data: { itemId: item.id, price: newPrice, changedBy: 'reverseAuction', note: `Reverse auction daily drop (day ${daysElapsed})` },
            });
            return true;
          });
          if (!lowered) continue;

          console.log(
            `[reverseAuctionJob] Item ${item.id} (${item.title}): ${item.price} → ${newPrice}`
          );
          await sendPriceToMarketplaces(item, newPrice);
        } else if (daysDue > 0) {
          // At the lowest price no days pile up: after a higher price or a lower lowest price the drops go on one day at a time.
          await prisma.item.updateMany({
            where: { id: item.id, status: 'AVAILABLE', reverseAuction: true, price: item.price },
            data: { reverseStartDate: now },
          });
        }

        // Optionally notify organizer when item reaches floor price
        if (newPrice === floorPriceDollars) {
          console.log(
            `[reverseAuctionJob] Item ${item.id} has reached floor price ($${floorPriceDollars})`
          );
          // Could queue a notification or email to organizer here
        }
      } catch (itemError) {
        console.error(`[reverseAuctionJob] Item ${item.id} failed, continuing with the next one:`, itemError);
      }
    }

    console.log('[reverseAuctionJob] Completed daily price drop processing');
  } catch (error) {
    console.error('[reverseAuctionJob] Error:', error);
  }
}));

export default job;