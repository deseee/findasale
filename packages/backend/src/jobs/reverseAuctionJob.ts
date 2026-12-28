import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { prisma } from '../lib/prisma';
import { recordItemPriceHistory } from '../utils/itemPriceHistory'; // 2026-10-29: every price write is recorded

/**
 * CD2 Phase 4: Reverse Auction Cron Job
 * Runs daily at 6:00 AM UTC
 * Processes all active reverse auction items:
 * - Calculates daily price drop
 * - Sends push notifications to users who favorited the item
 */

const job = cron.schedule('6 6 * * *', cronGuard({ jobName: 'reverseAuctionJob' }, async () => { // staggered off GarageSaleFinder's 0 6 * * * 2026-08-04 cost-optimization batch
  try {
    console.log('[reverseAuctionJob] Starting daily price drop processing...');

    // Fetch all items with reverse auction enabled and AVAILABLE status
    const reverseItems = await prisma.item.findMany({
      where: {
        reverseAuction: true,
        status: 'AVAILABLE',
        reverseStartDate: {
          lte: new Date(), // Only process if start date has passed
        },
      },
      include: {
        favorites: {
          include: {
            user: {
              select: { id: true },
            },
          },
        },
      },
    });

    console.log(`[reverseAuctionJob] Found ${reverseItems.length} active reverse auction items`);

    for (const item of reverseItems) {
      try {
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
          const updated = await prisma.item.updateMany({
            where: { id: item.id, status: 'AVAILABLE', price: item.price },
            data: { price: newPrice },
          });
          if (updated.count === 0) continue;
          await recordItemPriceHistory(prisma, { itemId: item.id, price: newPrice, changedBy: 'reverseAuction', note: `Reverse auction daily drop (day ${daysElapsed})` });

          console.log(
            `[reverseAuctionJob] Item ${item.id} (${item.title}): ${item.price} → ${newPrice}`
          );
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