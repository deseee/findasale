/**
 * Geocode Backlog Cron — Automatically geocode published sales with missing lat/lng
 *
 * Runs every 2 hours, for at most MAX_RUN_MS. Looks up PUBLISHED sales with lat IS NULL, or whose position is
 * still only that of the city (pinLookupService.salesToPlace), never-tried
 * ones first, via geocodingService (Nominatim, then US Census). A sale takes up to two Nominatim
 * lookups, 15 s apart (nominatimClient), so a run gets through 110 to 200, fewer while other jobs
 * ask too. The rest is for the next run.
 * An address that isn't found is tried again a day later, and after three misses once a week, for as
 * long as it is published.
 * A lookup that couldn't be made (outage, refusal) is no miss: that sale is due again next run.
 * The GitHub workflow geocode-ungeocoded-sales.yml keeps to the same schedule (internalGeocodingController).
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
import { placeSale, salesToPlace } from '../services/pinLookupService';
import { cronGuard } from '../utils/cronGuard';

const BATCH_SIZE = 200;
/** So that the 02:00 run is done when the GitHub workflow starts, at 03:00, and they don't look up the same sales. */
const MAX_RUN_MS = 55 * 60 * 1000;
/** How much of the backlog is read to pick a batch from; about 100 sales in December 2026. */
export const MAX_WAITING = 5000;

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

interface SaleAddress {
  id: string;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export function missKey(sale: SaleAddress): string {
  return createHash('sha1').update([sale.id, sale.address, sale.city, sale.state, sale.zip].join('|')).digest('hex').slice(0, 16);
}

/** The sales whose turn it is, never-tried ones first and then the longest overdue; and what is on record for the rest. */
async function onSchedule<T extends SaleAddress>(sales: T[], now: number) {
  const saved = await loadMisses();
  const misses: Misses = new Map(); // only sales still waiting, so the row can't grow forever
  const untried: Array<[string, T]> = [];
  const retries: typeof untried = [];
  for (const sale of sales) {
    const key = missKey(sale);
    const before = saved.get(key);
    if (before) misses.set(key, before);
    if (!before) untried.push([key, sale]);
    else if (before[1] <= now) retries.push([key, sale]);
  }
  retries.sort(([a], [b]) => misses.get(a)![1] - misses.get(b)![1]);
  return { misses, untried, retries };
}

/** The sales to look up now, for the GitHub workflow. Each has the key that names it and the address that is looked up. */
export async function salesDue<T extends SaleAddress>(sales: T[]): Promise<Array<T & { key: string }>> {
  const { untried, retries } = await onSchedule(sales, Date.now());
  return [...untried, ...retries].map(([key, sale]) => ({ ...sale, key }));
}

function addMiss(misses: Misses, key: string, now: number): number {
  const count = (misses.get(key)?.[0] ?? 0) + 1;
  misses.set(key, [count, now + delayAfter(count)]);
  return count;
}

/** At once, because a restart is likely in a run this long. The workflow may have put misses on record meanwhile. */
async function saveWithOthers(misses: Misses, processed: number): Promise<void> {
  for (const [k, miss] of await loadMisses()) if (miss[1] > (misses.get(k)?.[1] ?? 0)) misses.set(k, miss);
  await saveMisses(misses, processed);
}

/** Count misses found elsewhere, except for a sale that this job has just put off itself. */
export async function recordMisses(keys: string[]): Promise<void> {
  const misses = await loadMisses();
  const now = Date.now();
  for (const key of keys) if ((misses.get(key)?.[1] ?? 0) <= now) addMiss(misses, key, now);
  await saveMisses(misses, keys.length);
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

let running = false;

/**
 * Main backlog geocoding function.
 * Geocodes up to BATCH_SIZE of the sales waiting for a position that are due,
 * and writes lat/lng back via Prisma. Does nothing while an earlier run is still going.
 */
export async function runGeocodeBacklog(): Promise<void> {
  if (running) {
    console.warn('[geocodeBacklog] The previous run is still going — skipping this one.');
    return;
  }
  running = true;
  try {
    await geocodeDueSales();
  } finally {
    running = false;
  }
}

async function geocodeDueSales(): Promise<void> {
  // Fetch sales missing coordinates — same filter as internalGeocodingController. Records of any other sale are dropped.
  const ungeocoded = await prisma.sale.findMany({
    where: await salesToPlace(),
    select: {
      id: true,
      address: true,
      city: true,
      state: true,
      zip: true,
      lat: true,
      lng: true,
      sourceName: true,
    },
    orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
    take: MAX_WAITING,
  });

  if (ungeocoded.length === 0) {
    console.log('[geocodeBacklog] No ungeocoded PUBLISHED sales found — backlog clear.');
    await saveMisses(new Map(), 0);
    return;
  }

  const now = Date.now();
  const { misses, untried, retries } = await onSchedule(ungeocoded, now);
  const sales = [...untried, ...retries].slice(0, BATCH_SIZE);

  console.log(
    `[geocodeBacklog] Processing ${sales.length} of ${ungeocoded.length} ungeocoded sales ` +
      `(${untried.length} new, ${retries.length} due again).`
  );

  await saveMisses(misses, sales.length); // forgets the sales that no longer wait

  let succeeded = 0;
  let failed = 0;
  let unavailable = 0;
  let skipped = 0;
  let processed = 0;

  for (const [key, sale] of sales) {
    if (Date.now() - now >= MAX_RUN_MS) break;
    processed++;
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

      if (result && result.lat === sale.lat && result.lng === sale.lng) {
        // The middle of the city again: nothing better for now.
        failed++;
        addMiss(misses, key, now);
        await saveWithOthers(misses, processed);
      } else if (result) {
        if (await placeSale(sale, result)) {
          succeeded++;
        } else {
          // A corrected address has another key, so the next run looks it up.
          console.log(`[geocodeBacklog] Sale ${sale.id} was geocoded or had its address changed meanwhile — skipping.`);
        }
      } else if (status === 'error') {
        unavailable++;
      } else {
        failed++;
        const count = addMiss(misses, key, now);
        await saveWithOthers(misses, processed);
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

    // Nominatim has its own, slower queue. This is for the Census service, the only one asked while Nominatim refuses.
    await sleep(CENSUS_GAP_MS);
  }

  console.log(
    `[geocodeBacklog] Run complete — geocoded: ${succeeded}, failed: ${failed}, lookup unavailable: ${unavailable}, ` +
      `skipped: ${skipped}, total processed: ${processed}, left for the next run: ${untried.length + retries.length - processed}`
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
