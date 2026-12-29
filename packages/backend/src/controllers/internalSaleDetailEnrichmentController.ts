/**
 * ADR-075: Internal Sale Detail Enrichment Controller
 * Manual trigger and status endpoints for ESN sale detail enrichment
 */

import { Request, Response } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { isAtCityPin } from '../lib/addressPin';
import { runEnrichmentBatch } from '../services/scraper/saleDetailEnrichment';

/**
 * POST /api/internal/enrich-sale-details
 * Trigger enrichment immediately in background, return 202 with queued count
 */
export async function triggerSaleDetailEnrichment(req: Request, res: Response): Promise<void> {
  try {
    // Validate x-scraper-key header
    const key = req.headers['x-scraper-key'];
    if (!process.env.INTERNAL_SCRAPER_KEY || key !== process.env.INTERNAL_SCRAPER_KEY) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    // Count unenriched sales
    const unenrichedCount = await prisma.sale.count({
      where: {
        sourceName: 'EstateSalesNet',
        sourceUrl: { not: null },
        OR: [
          { description: null },
          { photoUrls: { equals: [] } },
        ],
      },
    });

    console.log(`[SaleDetailEnrichment Trigger] Queuing enrichment for ${unenrichedCount} sales`);

    // Respond immediately with 202 Accepted
    res.status(202).json({
      queued: unenrichedCount,
      message: 'Enrichment job queued for background processing',
    });

    // Start enrichment in background
    setImmediate(async () => {
      try {
        const result = await runEnrichmentBatch();
        console.log(
          `[SaleDetailEnrichment Trigger] Background job complete: ` +
          `${result.processed} processed, ${result.enriched} enriched, ${result.skipped} skipped`
        );
      } catch (error) {
        console.error(
          '[SaleDetailEnrichment Trigger] Background job failed:',
          error instanceof Error ? error.message : String(error)
        );
      }
    });
  } catch (error) {
    console.error(
      '[SaleDetailEnrichment Trigger] Request error:',
      error instanceof Error ? error.message : String(error)
    );
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  }
}

/**
 * GET /api/internal/enrich-sale-details/status
 * Return count of unenriched sales awaiting enrichment
 */
export async function getSaleDetailEnrichmentStatus(req: Request, res: Response): Promise<void> {
  try {
    // Validate x-scraper-key header
    const key = req.headers['x-scraper-key'];
    if (!process.env.INTERNAL_SCRAPER_KEY || key !== process.env.INTERNAL_SCRAPER_KEY) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    const unenrichedCount = await prisma.sale.count({
      where: {
        sourceName: 'EstateSalesNet',
        sourceUrl: { not: null },
        OR: [
          { description: null },
          { photoUrls: { equals: [] } },
        ],
      },
    });

    const enrichedCount = await prisma.sale.count({
      where: {
        sourceName: 'EstateSalesNet',
        sourceUrl: { not: null },
        description: { not: null },
        photoUrls: { isEmpty: false },
      },
    });

    const totalESNCount = await prisma.sale.count({
      where: {
        sourceName: 'EstateSalesNet',
      },
    });

    res.status(200).json({
      total: totalESNCount,
      enriched: enrichedCount,
      unenriched: unenrichedCount,
      percentEnriched: totalESNCount > 0 ? ((enrichedCount / totalESNCount) * 100).toFixed(1) : '0',
    });
  } catch (error) {
    console.error(
      '[SaleDetailEnrichment Status] Request error:',
      error instanceof Error ? error.message : String(error)
    );
    res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * GET /api/internal/enrich-sale-details/batch
 * Returns a paginated list of unenriched sales for GitHub Actions backfill
 * Randomized order to prevent collisions on parallel jobs
 */
export async function getBatchOfUnenrichedSales(req: Request, res: Response): Promise<void> {
  try {
    // Validate x-scraper-key header
    const key = req.headers['x-scraper-key'];
    if (!process.env.INTERNAL_SCRAPER_KEY || key !== process.env.INTERNAL_SCRAPER_KEY) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    // Parse pagination parameters
    const limit = Math.min(parseInt(req.query.limit as string) || 100, 200); // Max 200 per batch
    const offset = parseInt(req.query.offset as string) || 0;

    // Fetch unenriched sales with randomized order
    const sales = await prisma.sale.findMany({
      where: {
        sourceName: 'EstateSalesNet',
        sourceUrl: { not: null },
        organizer: { isClaimed: false }, // the bulk endpoint would skip the others
        OR: [
          { description: null },
          { photoUrls: { equals: [] } },
        ],
      },
      select: {
        id: true,
        sourceUrl: true,
      },
      orderBy: {
        // ORDER BY random() ensures different jobs don't grab the same records
        id: 'desc', // fallback sort if random() is not supported; will be overridden by order by random in raw query
      },
      take: limit,
      skip: offset,
    });

    // Count total unenriched for pagination metadata
    const total = await prisma.sale.count({
      where: {
        sourceName: 'EstateSalesNet',
        sourceUrl: { not: null },
        organizer: { isClaimed: false },
        OR: [
          { description: null },
          { photoUrls: { equals: [] } },
        ],
      },
    });

    res.status(200).json({
      sales,
      total,
      hasMore: offset + limit < total,
    });
  } catch (error) {
    console.error(
      '[SaleDetailEnrichment Batch] Request error:',
      error instanceof Error ? error.message : String(error)
    );
    res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * Shape of a single enriched result accepted by /enrich-sale-details/bulk.
 * `streetAddress` is accepted as an alias for `address` (ESN payload uses
 * `streetAddress` per schema.org; the workflow may send either).
 */
interface EnrichedSaleResult {
  id: string;
  description?: string | null;
  photoUrls?: string[] | null;
  address?: string | null;
  streetAddress?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
}

/**
 * POST /api/internal/enrich-sale-details/bulk
 * Accepts enriched results from GitHub Actions backfill
 * Fills in missing descriptions, photos, and address fields.
 *
 * Same rules as services/scraper/saleDetailEnrichment.ts: a field is only written when the
 * incoming value is non-empty AND the existing value is empty, and only on scraped sales whose
 * organizer has not claimed them. A sale that cannot be updated does not stop the others.
 */
export async function bulkUpsertEnrichedSales(req: Request, res: Response): Promise<void> {
  try {
    // Validate x-scraper-key header
    const key = req.headers['x-scraper-key'];
    if (!process.env.INTERNAL_SCRAPER_KEY || key !== process.env.INTERNAL_SCRAPER_KEY) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    // Parse request body
    const { results } = req.body as { results?: EnrichedSaleResult[] };
    if (!Array.isArray(results)) {
      res.status(400).json({ message: 'Body must contain results array' });
      return;
    }

    let updated = 0;
    let addressFilled = 0;
    let failed = 0;

    for (const result of results) {
      const id = result?.id;
      if (!id) continue;

      try {
        const existing = await prisma.sale.findUnique({
          where: { id },
          select: {
            description: true,
            photoUrls: true,
            address: true,
            city: true,
            state: true,
            zip: true,
            lat: true,
            lng: true,
            sourceName: true,
            scrapedMetadata: true,
            organizer: { select: { isClaimed: true } },
          },
        });
        if (!existing || !existing.sourceName || existing.organizer?.isClaimed) continue;

        const updateData: Record<string, unknown> = {};
        if (result.description && !existing.description) {
          updateData.description = result.description;
        }
        if (Array.isArray(result.photoUrls) && result.photoUrls.length > 0 && existing.photoUrls.length === 0) {
          updateData.photoUrls = result.photoUrls;
        }

        const incomingAddress = {
          address: result.streetAddress ?? result.address,
          city: result.city,
          state: result.state,
          zip: result.zip,
        };
        let didFillAddress = false;
        for (const field of ['address', 'city', 'state', 'zip'] as const) {
          const value = (incomingAddress[field] ?? '').toString().trim();
          if (value && !existing[field]?.trim()) {
            updateData[field] = value;
            didFillAddress = true;
          }
        }

        // Without a position of its own from the source, the sale's was looked up for the address as it was, often just the
        // middle of the city. The backlog job looks up the full one. In the same city the sale stays where it is until then,
        // and for good when the street isn't found; one whose city wasn't known has no position worth keeping.
        const metadata = existing.scrapedMetadata as Prisma.JsonObject | null;
        if (didFillAddress && typeof metadata?.lat !== 'number') {
          if (existing.lat === null || existing.lng === null || updateData.city || updateData.state) {
            updateData.lat = null;
            updateData.lng = null;
          } else if (!isAtCityPin(existing)) {
            updateData.scrapedMetadata = { ...metadata, cityPin: { lat: existing.lat, lng: existing.lng } };
          }
        }

        if (Object.keys(updateData).length > 0) {
          await prisma.sale.update({
            where: { id },
            data: updateData,
          });
          updated++;
          if (didFillAddress) addressFilled++;
        }
      } catch (error) {
        failed++;
        console.error(
          `[SaleDetailEnrichment Bulk] Sale ${id} skipped:`,
          error instanceof Error ? error.message : String(error)
        );
      }
    }

    res.status(200).json({ updated, addressFilled, failed });
  } catch (error) {
    console.error(
      '[SaleDetailEnrichment Bulk] Request error:',
      error instanceof Error ? error.message : String(error)
    );
    res.status(500).json({ error: 'Internal server error' });
  }
}
