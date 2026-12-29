/**
 * Geocode Backlog Cron — Automatically geocode published sales with missing lat/lng
 *
 * Runs every 2 hours. Looks up to 200 PUBLISHED sales with lat IS NULL, never-tried ones
 * first, via geocodingService (Nominatim, then US Census). An address that isn't found is
 * tried again a day later, and after three misses once a week, for as long as it is published.
 * A lookup that couldn't be made (outage, refusal) is no miss: that sale is due again next run.
 *
 * Google Maps API is intentionally NOT used (billing lockdown — see project docs).
 *
 * Wired in: packages/backend/src/index.ts alongside scheduleGeocodingAuditCron
 */

import cron from 'node-cron';
import { createHash } from 'crypto';
import { getCronCursor, saveCronCursor } from '../lib/cronCursor';
import { prisma } from '../lib/prisma';
import { geocodeAddressWithStatus } from '../services/geocodingService';
import { cronGuard } from '../utils/cronGuard';

const BATCH_SIZE = 200;
/** How much of the backlog is read to pick a batch from; about 100 sales in December 2026. */
const MAX_WAITING = 5000;

const CENSUS_GAP_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_MISSES = 3;
const delayAfter = (misses: number) => (misses <= DAILY_MISSES ? DAY_MS : 7 * DAY_MS);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Misses so far and the time of the next try, per sale and address: a corrected address has another key, so it is tried at
 * once. Kept as JSON in this job's CronCursor row, so it outlives a restart. If the row can't be read, every sale is due.
 */
const JOB_NAME = 'geocodeBacklog';
type Misses = Map<string, [misses: number, nextTryAt: number]>;

async function loadMisses(): Promise<Misses> {
  try {
    return new Map(Object.entries(JSON.parse((await getCronCursor(JOB_NAME)) ?? '{}')));
  } catch {
    return new Map();
  }
}

const saveMisses = (misses: Misses, processed: number) =>
  saveCronCursor(JOB_NAME, JSON.stringify(Object.fromEntries(misses)), processed);

function missKey(sale: { id: string; address: string | null; city: string | null; state: string | null; zip: string | null }): string {
  return createHash('sha1').update([sale.id, sale.address, sale.city, sale.state, sale.zip].join('|')).digest('hex').slice(0, 16);
}

/**
 * Detect addresses too fragmentary to geocode so they don't burn all 3 strategies.
 * Conservative: only flags a non-empty street fragment that has NO house number
 * (no digit) AND is a partial single token. A valid "City, ST" (empty address)
 * still passes through — Nominatim can resolve it to a city centroid.
 */
function isUngeocodeable(address: string, city: string, state: string): boolean {
  const hasCity = (city || '').trim().length > 0;
  const hasState = (state || '').trim().length > 0;
  // "City, ST" with no street is fine — let it geocode to a centroid.
  if (!hasCity || !hasState) return true;
  const street = (address || '').trim();
  if (!street) return false; // empty street + valid city/state = geocodeable centroid
  const hasDigit = /\d/.test(street);
  const wordCount = street.split(/\s+/).filter(Boolean).length;
  // A street fragment with no house number AND only one token (e.g. "Maple")
  // is hopeless. Multi-word streets ("Maple Ave") can still resolve.
  return !hasDigit && wordCount < 2;
}

/**
 * Main backlog geocoding function.
 * Geocodes up to BATCH_SIZE PUBLISHED sales with null lat that are due,
 * and writes lat/lng back via Prisma.
 */
export async function runGeocodeBacklog(): Promise<void> {
  // Fetch sales missing coordinates — same filter as internalGeocodingController
  const ungeocoded = await prisma.sale.findMany({
    where: {
      lat: null,
      status: 'PUBLISHED',
      city: { not: '' },
      state: { not: '' },
    },
    select: {
      id: true,
      address: true,
      city: true,
      state: true,
      zip: true,
      sourceName: true,
    },
    orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
    take: MAX_WAITING,
  });

  if (ungeocoded.length === 0) {
    console.log('[geocodeBacklog] No ungeocoded PUBLISHED sales found — backlog clear.');
    return;
  }

  const saved = await loadMisses();
  const misses: Misses = new Map(); // only sales still waiting, so the row can't grow forever
  const untried: Array<[string, (typeof ungeocoded)[number]]> = [];
  const retries: typeof untried = [];
  const now = Date.now();
  for (const sale of ungeocoded) {
    const key = missKey(sale);
    const before = saved.get(key);
    if (before) misses.set(key, before);
    if (!before) untried.push([key, sale]);
    else if (before[1] <= now) retries.push([key, sale]);
  }
  retries.sort(([a], [b]) => misses.get(a)![1] - misses.get(b)![1]); // the longest overdue first
  const sales = [...untried, ...retries].slice(0, BATCH_SIZE);

  console.log(
    `[geocodeBacklog] Processing ${sales.length} of ${ungeocoded.length} ungeocoded sales ` +
      `(${untried.length} new, ${retries.length} due again).`
  );

  let succeeded = 0;
  let failed = 0;
  let unavailable = 0;
  let skipped = 0;

  for (const [key, sale] of sales) {
    try {
      // Skip clearly-hopeless fragments before burning all 3 strategies on them.
      if (isUngeocodeable(sale.address ?? '', sale.city ?? '', sale.state ?? '')) {
        skipped++;
        console.log(
          `[geocodeBacklog] Skipping un-geocodeable sale ${sale.id} ` +
            `(addr="${sale.address ?? ''}", ${sale.city}, ${sale.state})`
        );
        continue;
      }

      const { result, status } = await geocodeAddressWithStatus(
        sale.address ?? '',
        sale.city ?? '',
        sale.state ?? '',
        sale.zip ?? '',
        'job'
      );

      if (result) {
        // Only write if still null (guard against concurrent updates)
        const updated = await prisma.sale.updateMany({
          where: { id: sale.id, lat: null },
          data: { lat: result.lat, lng: result.lng },
        });

        misses.delete(key);
        if (updated.count > 0) {
          succeeded++;
        } else {
          // Race condition: another process already geocoded this sale — skip silently
          console.log(`[geocodeBacklog] Sale ${sale.id} already geocoded by another process — skipping.`);
        }
      } else if (status === 'error') {
        unavailable++;
      } else {
        failed++;
        const count = (misses.get(key)?.[0] ?? 0) + 1;
        misses.set(key, [count, now + delayAfter(count)]);
        if (failed % 10 === 0) await saveMisses(misses, sales.length); // a restart mid-run loses little
        console.log(
          `[geocodeBacklog] No match for sale ${sale.id} (${sale.city}, ${sale.state}) ` +
            `source=${sale.sourceName ?? 'unknown'}, miss ${count}, next try in ${delayAfter(count) / DAY_MS}d`
        );
      }
    } catch (err) {
      // Per-sale errors must not stop the batch
      failed++;
      console.error(
        `[geocodeBacklog] Unexpected error for sale ${sale.id}:`,
        err instanceof Error ? err.message : String(err)
      );
    }

    // Nominatim has its own queue. This is for the Census service, the only one asked while Nominatim refuses.
    await sleep(CENSUS_GAP_MS);
  }

  await saveMisses(misses, sales.length);
  console.log(
    `[geocodeBacklog] Run complete — geocoded: ${succeeded}, failed: ${failed}, lookup unavailable: ${unavailable}, ` +
      `skipped: ${skipped}, total processed: ${sales.length}`
  );
}

/**
 * Schedule the geocode backlog cron — every 2 hours.
 * Called during app startup (index.ts) alongside scheduleGeocodingAuditCron.
 */
export function scheduleGeocodeBacklogCron(): void {
  cron.schedule('0 */2 * * *', cronGuard({ jobName: JOB_NAME }, runGeocodeBacklog));
  console.log('[geocodeBacklog] Scheduled — runs every 2 hours');
}
