/**
 * Internal Geocoding Controller
 * Provides batch-fetch and bulk-update endpoints for the GitHub Actions
 * geocode-ungeocoded-sales workflow.
 *
 * Endpoints:
 *   GET  /api/internal/geocode-ungeocoded-sales/batch  — fetch ungeocoded sale address data
 *   POST /api/internal/geocode-ungeocoded-sales/bulk   — accept geocoded lat/lng results
 */

import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { MAX_WAITING, missKey, recordMisses, salesDue } from '../jobs/geocodeBacklogJob';
import { isAtCityPin } from '../lib/addressPin';
import { placeSale, salesToPlace } from '../services/pinLookupService';

interface GeocodedResult {
  id: string;
  lat: number;
  lng: number;
  /** As given by the batch endpoint. Saved only while the sale still has the address that was looked up. */
  key?: string;
}

/**
 * GET /api/internal/geocode-ungeocoded-sales/batch
 * Returns a paginated list of sales missing lat/lng, or placed at the middle of their city only, with their address fields.
 * Leaves out the sales whose next try isn't due yet (geocodeBacklogJob's schedule); `total` counts the due ones.
 * Protected by x-scraper-key header.
 */
export async function getBatchOfUngeocodedSales(req: Request, res: Response): Promise<void> {
  try {
    const key = req.headers['x-scraper-key'];
    if (!process.env.INTERNAL_SCRAPER_KEY || key !== process.env.INTERNAL_SCRAPER_KEY) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    const limit = Math.min(parseInt(req.query.limit as string) || 200, 500);
    const offset = parseInt(req.query.offset as string) || 0;
    const sourceName = req.query.source as string | undefined;

    // Two categories of ungeocoded sales:
    // 1. Sales with a full street address (GarageSaleFinder, platform sales, FB Events w/ slug)
    // 2. City-only records (address='', city+state present) — use city/ZIP-center fallback.
    //    Both GarageSaleFinder and Facebook Events frequently hide the street address;
    //    these rows still carry city+state (+zip) and geocode fine to a city center.
    // Only geocode PUBLISHED (live/future) sales — ENDED/DRAFT sales never appear
    // on the map, so geocoding them wastes the batch budget. This filter drops the
    // working set from ~15.8k to ~1.2k and lets the real active backlog drain.
    //
    // The previous version restricted the city-only fallback to sourceName='Facebook Events',
    // which silently excluded ~310 GarageSaleFinder rows that have address='' but valid
    // city/state/zip — they were never fetched into any batch and could never drain.
    // Requiring only city<>'' AND state<>'' (already enforced above) covers every
    // ungeocoded PUBLISHED row regardless of whether it has a street address.
    const waiting = await prisma.sale.findMany({
      where: await salesToPlace(sourceName ? { sourceName } : {}),
      select: {
        id: true,
        address: true,
        city: true,
        state: true,
        zip: true,
        sourceName: true,
      },
      orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_WAITING,
    });
    const due = await salesDue(waiting);
    const total = due.length;
    const sales = due.slice(offset, offset + limit);

    res.status(200).json({
      sales,
      total,
      hasMore: offset + limit < total,
      limit,
      offset,
    });
  } catch (error) {
    console.error('[GeocodingBatch] Request error:', error instanceof Error ? error.message : String(error));
    res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * POST /api/internal/geocode-ungeocoded-sales/bulk
 * Accepts { results: [{ id, lat, lng, key }], notFound: [key] } from the GitHub Actions workflow.
 * Only writes lat/lng if the sale still has null lat or its city's position (prevents overwriting real data) and the address
 * that was looked up.
 * notFound are the addresses that were looked for without an error and don't exist: they are tried again ever less often.
 * Protected by x-scraper-key header.
 */
export async function bulkUpdateGeocodedSales(req: Request, res: Response): Promise<void> {
  try {
    const key = req.headers['x-scraper-key'];
    if (!process.env.INTERNAL_SCRAPER_KEY || key !== process.env.INTERNAL_SCRAPER_KEY) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    const results: GeocodedResult[] = req.body?.results;
    const notFound = (Array.isArray(req.body?.notFound) ? req.body.notFound : []).filter((k: unknown) => typeof k === 'string');

    if (!Array.isArray(results) || results.length + notFound.length === 0) {
      res.status(400).json({ error: 'results array is required and must be non-empty' });
      return;
    }

    // Validate each result has required fields
    const valid = results.filter(
      (r) =>
        typeof r.id === 'string' &&
        typeof r.lat === 'number' &&
        typeof r.lng === 'number' &&
        !isNaN(r.lat) &&
        !isNaN(r.lng)
    );

    if (valid.length + notFound.length === 0) {
      res.status(400).json({ error: 'No valid results in payload (each must have id, lat, lng as number)' });
      return;
    }

    // Respond immediately — Railway has a 30s request timeout; the DB loop below
    // may exceed that for large batches. Fire-and-forget prevents double-response errors.
    res.status(202).json({ message: 'Geocoding batch started', received: results.length, valid: valid.length });

    // Run the update loop in the background after the response is sent
    (async () => {
      let updated = 0;
      let skipped = 0;

      if (notFound.length > 0) await recordMisses(notFound);

      for (const result of valid) {
        const sale = await prisma.sale.findUnique({
          where: { id: result.id },
          select: { id: true, address: true, city: true, state: true, zip: true, lat: true, lng: true, scrapedMetadata: true },
        });
        // A sale with a position of its own keeps it — prevents overwriting real data
        if (!sale || (result.key && result.key !== missKey(sale)) || (sale.lat !== null && !isAtCityPin(sale))) {
          skipped++;
          continue;
        }
        if (result.lat === sale.lat && result.lng === sale.lng) {
          await recordMisses([missKey(sale)]); // the middle of the city again: nothing better for now
          skipped++;
          continue;
        }

        if (await placeSale(sale, result)) {
          updated++;
        } else {
          skipped++;
        }
      }

      console.log(`[GeocodingBulk] Updated ${updated} sales, skipped ${skipped} (already had lat/lng, not found or address changed)`);
    })().catch((err) => console.error('[GeocodingBulk] background error:', err));
  } catch (error) {
    console.error('[GeocodingBulk] Request error:', error instanceof Error ? error.message : String(error));
    res.status(500).json({ error: 'Internal server error' });
  }
}
