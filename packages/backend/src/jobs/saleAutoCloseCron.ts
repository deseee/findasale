import cron from 'node-cron';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { cronGuard } from '../utils/cronGuard';
import { triggerSaleAndCityRevalidation } from '../services/revalidationService';
import { repairedSaleEnd } from '../utils/saleDays';
import { ALTERED_DATE_SOURCES } from '../utils/saleTimeZone';

/**
 * Auto-close expired PUBLISHED sales.
 * Runs every hour to transition PUBLISHED sales with endDate in the past to ENDED status.
 * Restricts to scraped sales (sourceUrl IS NOT NULL) to avoid closing organizer-owned sales
 * where the date may have been entered incorrectly but the sale is still active.
 */
// Capped batch size for post-autoclose ISR revalidation -- mirrors
// MAX_SCRAPER_REVALIDATION_CITY_PATHS (scraper/index.ts) and
// PRUNE_MAX_REVALIDATION_CITY_PATHS (pruneScrapedSales.ts) so a large
// autoclose batch can never become an unbounded ISR-write source itself.
// Added 2026-07-29 -- Patrick-approved via findasale-architect ADR.
// LOWERED 100 -> 25 (2026-08-22, S-REVALIDATION-TIMEOUT-INVESTIGATION):
// unlike the other two jobs, each path here is a distinct /sales/[id] page
// regeneration (not deduped like city touches), and /api/revalidate on the
// frontend processes paths SEQUENTIALLY via `await res.revalidate(path)` in
// a for loop (packages/frontend/pages/api/revalidate.ts). At 100 paths this
// batch could easily exceed revalidationService.ts's REVALIDATE_TIMEOUT_MS
// (10000ms), causing the client AbortController to fire mid-batch -- the
// prime suspect for the recurring hourly "[revalidationService] Revalidation
// request errored for" log seen right after this cron's :00 hourly tick.
// Realigned to the same 25-path cap already proven safe by the scraper and
// prune jobs. See revalidationService.ts for the matching diagnostic-logging
// fix (root cause not yet confirmed against live Railway logs -- see
// dispatch notes).
const MAX_AUTOCLOSE_REVALIDATION_PATHS = 25;

/** Sales repaired per run. There were 5 when this was written, so this is only a ceiling. */
const REPAIR_BATCH = 200;

/**
 * Imported sales stored with an end before their start get the end of their first day, and
 * the ones this job already closed because of it are published again while that day isn't over. New ones are stopped at
 * the import (ingestScrapedListing). Only listings nobody has claimed: an organizer's dates are the organizer's. Sales of
 * ALTERED_DATE_SOURCES stay as they are, closed or not: the end of a wrong day would only look right.
 */
export async function repairReversedSaleDates(now = new Date()): Promise<string[]> {
  const unclaimedImport: Prisma.SaleWhereInput = {
    sourceUrl: { not: null },
    isOngoing: false,
    organizer: { is: { isClaimed: false } },
    OR: [{ sourceName: null }, { sourceName: { notIn: [...ALTERED_DATE_SOURCES] } }],
  };
  const reversed = await prisma.sale.findMany({
    where: { ...unclaimedImport, deletedAt: null, status: { in: ['PUBLISHED', 'ENDED'] }, endDate: { lt: prisma.sale.fields.startDate } },
    orderBy: [{ startDate: 'desc' }, { id: 'asc' }],
    take: REPAIR_BATCH,
    select: {
      id: true, status: true, startDate: true, endDate: true, state: true, sourceName: true,
      organizer: { select: { timezone: true } },
    },
  });
  const repaired: string[] = [];
  let reopened = 0;
  for (const sale of reversed) {
    const endDate = repairedSaleEnd(sale);
    if (!endDate) continue;
    const reopen = sale.status === 'ENDED' && endDate > now;
    // Asks again, so a sale that is claimed or changed in the meantime stays as it is.
    const { count } = await prisma.sale.updateMany({
      where: { ...unclaimedImport, deletedAt: null, id: sale.id, status: sale.status, startDate: sale.startDate, endDate: sale.endDate },
      data: { endDate, status: reopen ? 'PUBLISHED' : sale.status },
    });
    if (count === 0) continue;
    repaired.push(sale.id);
    if (reopen) reopened += 1;
  }
  if (repaired.length > 0) {
    console.log(`[sale-auto-close] Repaired ${repaired.length} imported sales that ended before they started, ${reopened} of them published again`);
  }
  return repaired;
}

export async function runSaleAutoClose(): Promise<void> {
  const now = new Date();

  // First, or the wrong end would close them.
  const repairedIds = await repairReversedSaleDates(now);

  console.log(`[sale-auto-close] Starting auto-close of expired PUBLISHED sales`);

  // Find sales to close (collect IDs first for post-close liquidation logging)
  const salesToClose = await prisma.sale.findMany({
    where: {
      status: 'PUBLISHED',
      endDate: { lt: now },
      startDate: { lte: now }, // a sale that hasn't started isn't over, whatever its end says
      deletedAt: null,
      sourceUrl: { not: null }, // Only close scraped sales to protect organizer-owned sales
    },
    select: { id: true },
  });

  // Find and close all PUBLISHED scraped sales where endDate has passed
  const closedSales = await prisma.sale.updateMany({
    where: {
      status: 'PUBLISHED',
      endDate: { lt: now },
      startDate: { lte: now }, // a sale that hasn't started isn't over, whatever its end says
      deletedAt: null,
      sourceUrl: { not: null }, // Only close scraped sales to protect organizer-owned sales
    },
    data: { status: 'ENDED' }
  });

  console.log(`[sale-auto-close] Closed ${closedSales.count} expired sales`);

  let revalidationIds = repairedIds;

  // Roadmap #460: End-of-Sale Auto-Liquidation — log available items per closed sale
  if (salesToClose.length > 0) {
    const saleIds = salesToClose.map((s) => s.id);
    const liquidationCount = await prisma.item.count({
      where: {
        saleId: { in: saleIds },
        status: 'AVAILABLE',
        isActive: true,
      },
    });
    console.log(`[liquidation] Auto-close batch: ${saleIds.length} sales ended, ${liquidationCount} items queued for liquidation`);
    // Phase 2: clearance UI queries items WHERE status='AVAILABLE' AND isActive=true AND sale.status='ENDED'

    // ISR revalidation: transitioning to ENDED changes SEO metadata/JSON-LD on
    // /sales/[id] (staged-deindex policy) but this cron previously triggered no
    // revalidation at all, leaving those pages to catch up on their existing ISR
    // timer alone. Fire a capped, fire-and-forget batch -- never throws, never
    // blocks the cron -- mirroring the capped-batch pattern in
    // flushScraperRevalidation() (MAX_SCRAPER_REVALIDATION_CITY_PATHS) and
    // pruneScrapedSales.ts (PRUNE_MAX_REVALIDATION_CITY_PATHS). Added 2026-07-29 --
    // Patrick-approved via findasale-architect ADR.
    revalidationIds.push(...saleIds);
  }

  if (revalidationIds.length > 0) {
    if (revalidationIds.length > MAX_AUTOCLOSE_REVALIDATION_PATHS) {
      console.log(`[sale-auto-close] revalidation batch capped: ${revalidationIds.length} changed sales this run, revalidating first ${MAX_AUTOCLOSE_REVALIDATION_PATHS}`);
      revalidationIds = revalidationIds.slice(0, MAX_AUTOCLOSE_REVALIDATION_PATHS);
    }
    triggerSaleAndCityRevalidation(revalidationIds, []).catch((err) => {
      console.error('[sale-auto-close] revalidation trigger failed:', err);
    });
  }
}

export function scheduleSaleAutoCloseCron(): void {
  const run = cronGuard({ jobName: 'saleAutoCloseCron' }, runSaleAutoClose);
  // Every hour at minute 0
  cron.schedule('0 * * * *', run);
  // And once shortly after a deploy, like inventoryReconcileCron.
  setTimeout(() => void run(), 2 * 60 * 1000);

  console.log('[sale-auto-close] Registered hourly auto-close cron for expired PUBLISHED sales (plus one run ~2 minutes after boot)');
}
