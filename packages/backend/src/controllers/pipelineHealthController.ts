/**
 * Pipeline Health Controller
 *
 * GET /api/internal/pipeline-health
 *
 * Reports per-pipeline data-freshness counts so a daily monitor can catch
 * "green-but-empty" runs — workflows that exit 0 but wrote 0 rows. Each metric
 * is a cheap Prisma `count` (no rows loaded) on the relevant timestamp column.
 *
 * Auth: reuses the existing `requireSecret` guard on the internal router
 * (x-internal-secret header validated against OUTREACH_SECRET). The route is
 * registered behind that middleware in routes/internal.ts, so this controller
 * assumes the request is already authorized.
 *
 * Response is intentionally compact (a few KB at most).
 *
 * 2026-12-29: most jobs behind the `_24h` values run once a day and the monitor reads this just before they start, so a
 * strict 24h window reported 0 for a healthy EstateSalesNet or enrichment run. Those values now cover WINDOW_HOURS (the
 * keys keep their names because the monitor reads them), and `last_seen` says when each pipeline last wrote anything.
 */

import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';

const MS_HOUR = 60 * 60 * 1000;
const MS_24H = 24 * MS_HOUR;
const MS_7D = 7 * MS_24H;
const MS_8D = 8 * MS_24H;

/** One daily run plus slack for a late start. */
export const WINDOW_HOURS = 30;
/** last_seen by source only looks this far back, so it reads the recent end of the lastScrapedAt index, not every sale. */
export const LAST_SEEN_DAYS = 30;

export interface LastSeen {
  last_seen: string | null;
  hours_since: number | null;
}

export function toLastSeen(at: Date | null | undefined, nowMs: number): LastSeen {
  if (!at) return { last_seen: null, hours_since: null };
  return { last_seen: at.toISOString(), hours_since: Math.round(((nowMs - at.getTime()) / MS_HOUR) * 10) / 10 };
}

export async function getPipelineHealth(req: Request, res: Response): Promise<void> {
  try {
    const now = Date.now();
    const sinceWindow = new Date(now - WINDOW_HOURS * MS_HOUR);
    const since7d = new Date(now - MS_7D);
    const since8d = new Date(now - MS_8D);
    const sinceLastSeen = new Date(now - LAST_SEEN_DAYS * MS_24H);

    // ESN sales that carry their detail-page data (description + photos).
    const enrichedSaleWhere = {
      sourceName: 'EstateSalesNet',
      sourceUrl: { not: null },
      description: { not: null },
      NOT: { photoUrls: { equals: [] as string[] } },
    };

    const notes: string[] = [];

    // --- Sales by source (single groupBy each window; sourceName is the real
    // per-pipeline discriminator written by every scraper). groupBy returns
    // exactly the sources that produced rows, so a missing/zero source is the
    // "green-but-empty" signal the monitor watches for. ---
    const [salesBySource24hRaw, salesBySource7dRaw, lastSeenBySourceRaw] = await Promise.all([
      prisma.sale.groupBy({
        by: ['sourceName'],
        where: { createdAt: { gte: sinceWindow }, sourceName: { not: null } },
        _count: { _all: true },
      }),
      prisma.sale.groupBy({
        by: ['sourceName'],
        where: { createdAt: { gte: since7d }, sourceName: { not: null } },
        _count: { _all: true },
      }),
      prisma.sale.groupBy({
        by: ['sourceName'],
        where: { lastScrapedAt: { gte: sinceLastSeen }, sourceName: { not: null } },
        _max: { lastScrapedAt: true },
      }),
    ]);

    const lastSeenBySource: Record<string, LastSeen> = {};
    for (const row of lastSeenBySourceRaw) {
      if (row.sourceName) lastSeenBySource[row.sourceName] = toLastSeen(row._max.lastScrapedAt, now);
    }

    const toSourceMap = (
      rows: Array<{ sourceName: string | null; _count: { _all: number } }>
    ): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const row of rows) {
        if (row.sourceName) out[row.sourceName] = row._count._all;
      }
      return out;
    };

    // --- Remaining metrics: independent count queries on the relevant
    // timestamp column. Run in parallel. ---
    const [
      geocoded24h,
      ungeocodedBacklog,
      outreachSent24h,
      outreachSent7d,
      emailsDiscovered24h,
      enriched24h,
      suppressionsAdded24h,
      contactFilled24h,
      leadScores8d,
      lastEnriched,
      lastOutreach,
      lastScored,
    ] = await Promise.all([
      // Geocoding: sales whose lat/lng was populated recently. There is no
      // dedicated geocodedAt column, so updatedAt is used as the freshness
      // proxy on rows that now carry coordinates (see notes).
      prisma.sale.count({
        where: { lat: { not: null }, lng: { not: null }, updatedAt: { gte: sinceWindow } },
      }),
      // Ungeocoded backlog: mirrors the geocoding pipeline's own working-set
      // definition (PUBLISHED, has city+state, lat still null).
      prisma.sale.count({
        where: { lat: null, status: 'PUBLISHED', deletedAt: null, city: { not: '' }, state: { not: '' } },
      }),
      // Outreach sent: OutreachAuditLog SENT events are the canonical send signal.
      prisma.outreachAuditLog.count({
        where: { event: 'SENT', createdAt: { gte: sinceWindow } },
      }),
      prisma.outreachAuditLog.count({
        where: { event: 'SENT', createdAt: { gte: since7d } },
      }),
      // Email discovery: organizers whose contact email was discovered recently.
      prisma.organizer.count({
        where: { emailDiscoveredAt: { gte: sinceWindow } },
      }),
      // Enrichment: ESN sales that are now fully enriched (description + photos)
      // and were touched by the scraper within the window. No enrichedAt column exists,
      // so lastScrapedAt is the freshness proxy (see notes).
      prisma.sale.count({
        where: { ...enrichedSaleWhere, lastScrapedAt: { gte: sinceWindow } },
      }),
      // Suppression: rows added to the suppression list in the window.
      prisma.emailSuppression.count({
        where: { createdAt: { gte: sinceWindow } },
      }),
      // Organizer backfill: organizers whose contactEmail-bearing record was
      // updated in the window (backfill writes contactEmail + bumps updatedAt).
      prisma.organizer.count({
        where: { contactEmail: { not: null }, updatedAt: { gte: sinceWindow } },
      }),
      // Lead scoring: organizers re-scored in the last 8 days. The cron runs
      // weekly and filters on lastScoredAt >= 7d, so an 8-day window confirms
      // the most recent run actually wrote scores.
      prisma.organizer.count({
        where: { lastScoredAt: { gte: since8d } },
      }),
      // Newest row of each remaining pipeline: one row off the end of an indexed timestamp, not a MAX over the table.
      prisma.sale.findFirst({
        where: { ...enrichedSaleWhere, lastScrapedAt: { gte: sinceLastSeen } },
        orderBy: { lastScrapedAt: 'desc' },
        select: { lastScrapedAt: true },
      }),
      prisma.outreachAuditLog.findFirst({
        where: { event: 'SENT', createdAt: { gte: sinceLastSeen } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      prisma.organizer.findFirst({
        where: { lastScoredAt: { not: null } },
        orderBy: { lastScoredAt: 'desc' },
        select: { lastScoredAt: true },
      }),
    ]);

    notes.push(
      `Every *_24h value covers the last ${WINDOW_HOURS} hours (window_hours), not 24: most of these jobs run once a day, and a check made just before the next run would otherwise read 0. The keys kept their names for existing readers.`
    );
    notes.push(
      `last_seen is the newest write per pipeline (sources: Sale.lastScrapedAt, new or re-seen listings) and hours_since its age. Sources, enrichment and outreach look back ${LAST_SEEN_DAYS} days: a source missing from last_seen_by_source, or a null, means nothing in that time. Some sources run weekly, monthly or quarterly.`
    );

    notes.push(
      'geocoding.geocoded_24h uses Sale.updatedAt as a proxy: no dedicated geocodedAt column exists; count may include sales updated for other reasons.'
    );
    notes.push(
      'enrichment.ai_enriched_24h uses Sale.lastScrapedAt as a proxy for ESN detail-enrichment freshness: no dedicated enrichedAt column exists.'
    );
    notes.push(
      'organizer_backfill.contact_filled_24h uses Organizer.updatedAt as a proxy: no dedicated contactFilledAt column exists; count may include unrelated organizer updates.'
    );

    res.status(200).json({
      generatedAt: new Date(now).toISOString(),
      window_hours: WINDOW_HOURS,
      sales_by_source_24h: toSourceMap(salesBySource24hRaw),
      sales_by_source_7d: toSourceMap(salesBySource7dRaw),
      last_seen_by_source: lastSeenBySource,
      geocoding: {
        geocoded_24h: geocoded24h,
        ungeocoded_backlog: ungeocodedBacklog,
      },
      outreach: {
        outreach_sent_24h: outreachSent24h,
        outreach_sent_7d: outreachSent7d,
        ...toLastSeen(lastOutreach?.createdAt, now),
      },
      email_discovery: {
        emails_discovered_24h: emailsDiscovered24h,
      },
      enrichment: {
        ai_enriched_24h: enriched24h,
        ...toLastSeen(lastEnriched?.lastScrapedAt, now),
      },
      suppression: {
        suppressions_added_24h: suppressionsAdded24h,
      },
      organizer_backfill: {
        contact_filled_24h: contactFilled24h,
      },
      lead_scoring: {
        lead_scores_updated_8d: leadScores8d,
        ...toLastSeen(lastScored?.lastScoredAt, now),
      },
      notes,
    });
  } catch (error) {
    console.error(
      '[pipelineHealthController] Error:',
      error instanceof Error ? error.message : String(error)
    );
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  }
}
