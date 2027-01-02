/**
 * ADR (2026-07-11): On-demand ISR revalidation trigger.
 *
 * Shared helper that POSTs a batch of paths to the frontend's
 * /api/revalidate endpoint whenever a real backend event changes data shown
 * on /sales/[id] or /city/[slug] — scraper ingestion, prune batches, and
 * organizer sale publish/update/cancel/delete (see ADR 2 in
 * claude_docs/feature-notes/stripe-migration-reconciliation-and-isr-revalidation-adr-2026-07-11.md).
 *
 * Fire-and-forget by design: revalidation failing must never break the
 * caller's main flow (a scrape run, a prune run, or an organizer's sale
 * save). Failures are logged, never thrown.
 */

import { canonicalCitySlug } from '../utils/citySlug';

const REVALIDATE_TIMEOUT_MS = 15000;

/**
 * How many pages one request asks for. The importer's 25 city pages used to go in one request, and at about 0.55 s a page
 * (over a second for a town the map service has to look up) that took 14 s, so we gave up at 10 s while the pages were still
 * being refreshed: 1 to 4 "aborted" errors a day (2026-12-30). Eight pages, four at a time in pages/api/revalidate.ts, take 2 to 3 s.
 */
const PATHS_PER_REQUEST = 8;
const RETRY_DELAY_MS = 3000;

/**
 * Build a city page slug from a Sale's city + state.
 *
 * 2026-07-28: this used to re-implement the formula (space -> hyphen, lowercase)
 * and, critically, did NOT strip dots or apostrophes — so every publish/update/
 * cancel/prune/scrape of a sale in "St. Louis" fired ISR revalidation against
 * /city/st.-louis-mo, a path the by-city API rejects with a 400. It now delegates
 * to the single canonical generator (utils/citySlug.ts) shared with
 * /sales/city-slugs and the metro index. Thin re-export wrapper kept because this
 * name is imported by saleController, pruneScrapedSales and the scraper.
 */
export function citySlugFromCityState(city: string | null | undefined, state: string | null | undefined): string | null {
  return canonicalCitySlug(city, state);
}

/**
 * Fire on-demand revalidation requests for a batch of paths, a few per request, and once more for the ones that fail.
 * Never throws — logs and returns on any failure so callers can call this without wrapping
 * every call site in its own try/catch. Can take a minute when the site is slow: don't make a visitor wait for it.
 * Returns the paths that were not made again, for a caller that wants to ask once more. With onlyGenerated, an item
 * page that nobody has opened yet is left alone instead of being built: it will be fresh when somebody does.
 */
export async function triggerRevalidation(paths: string[], { onlyGenerated = false, retry = true }: { onlyGenerated?: boolean; retry?: boolean } = {}): Promise<string[]> {
  const uniquePaths = Array.from(new Set(paths.filter((p) => typeof p === 'string' && p.startsWith('/'))));
  if (uniquePaths.length === 0) return [];

  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) {
    console.warn('[revalidationService] REVALIDATE_SECRET not set — skipping on-demand revalidation for', uniquePaths);
    return []; // asking again would not help
  }

  // Matches the FRONTEND_URL fallback pattern already used in stripeConnectController.ts.
  const frontendBaseUrl = process.env.FRONTEND_URL || 'https://finda.sale';
  const url = `${frontendBaseUrl}/api/revalidate?secret=${encodeURIComponent(secret)}`;

  let failed = await requestInPieces(url, uniquePaths, onlyGenerated);
  if (retry && failed.retry.length > 0) {
    // Once more, only for what wasn't refreshed. Refreshing a page twice does no harm.
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    const again = await requestInPieces(url, failed.retry, onlyGenerated);
    failed = { retry: again.retry, refused: [...failed.refused, ...again.refused] };
  }

  const missing = [...failed.retry, ...failed.refused];
  const done = uniquePaths.filter((p) => !missing.includes(p));
  if (done.length > 0) console.log(`[revalidationService] Revalidated ${done.length} path(s):`, done);
  if (missing.length > 0) {
    console.error(`[revalidationService] ${missing.length} of ${uniquePaths.length} path(s) not refreshed:`, missing.slice(0, 5));
  }
  return missing;
}

/** The paths that weren't refreshed: those worth another try, and those the site refused (a wrong secret stays wrong). */
interface NotRefreshed {
  retry: string[];
  refused: string[];
}

async function requestInPieces(url: string, paths: string[], onlyGenerated: boolean): Promise<NotRefreshed> {
  const all: NotRefreshed = { retry: [], refused: [] };
  for (let i = 0; i < paths.length; i += PATHS_PER_REQUEST) {
    const { retry, refused } = await requestRevalidation(url, paths.slice(i, i + PATHS_PER_REQUEST), onlyGenerated);
    all.retry.push(...retry);
    all.refused.push(...refused);
  }
  return all;
}

async function requestRevalidation(url: string, paths: string[], onlyGenerated: boolean): Promise<NotRefreshed> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, ...(onlyGenerated ? { onlyGenerated } : {}) }),
      signal: AbortSignal.timeout(REVALIDATE_TIMEOUT_MS),
    });
    const body = await response.text().catch(() => '');
    if (response.status === 200) return { retry: [], refused: [] };

    // Status and body first: log viewers cut a long line off, and the paths matter least (2026-08-22).
    console.warn(
      `[revalidationService] Revalidation request failed (status=${response.status}, body=${body.slice(0, 500) || '<empty>'}) for ${paths.length} path(s):`,
      paths.slice(0, 5)
    );
    if (response.status === 207) {
      const refreshed = refreshedPaths(body);
      return { retry: paths.filter((p) => !refreshed.has(p)), refused: [] };
    }
    const worthRetrying = response.status >= 500 || response.status === 408 || response.status === 429;
    return worthRetrying ? { retry: paths, refused: [] } : { retry: [], refused: paths };
  } catch (err) {
    // The name tells a timeout of ours (TimeoutError) from a DNS or connection failure.
    const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.warn(`[revalidationService] Revalidation request errored (${reason}) for ${paths.length} path(s):`, paths.slice(0, 5));
    return { retry: paths, refused: [] };
  }
}

/** The pages a 207 says were refreshed. */
function refreshedPaths(body: string): Set<string> {
  try {
    const { results } = JSON.parse(body) as { results?: { path: string; revalidated: boolean }[] };
    return new Set((results ?? []).filter((r) => r.revalidated).map((r) => r.path));
  } catch {
    return new Set();
  }
}

/**
 * Convenience wrapper: revalidate a set of sale detail pages plus the set of
 * city pages they belong to, deduped. Callers pass whatever they have —
 * either or both arrays may be empty.
 */
export async function triggerSaleAndCityRevalidation(
  saleIds: string[],
  citySlugs: string[]
): Promise<void> {
  const paths = [
    ...saleIds.filter(Boolean).map((id) => `/sales/${id}`),
    ...Array.from(new Set(citySlugs.filter(Boolean))).map((slug) => `/city/${slug}`),
  ];
  await triggerRevalidation(paths);
}

/**
 * Upper bound on item detail paths revalidated right away when a sale is taken
 * down (deleted, cancelled, archived). Each path is one ISR write, so a very
 * large sale isn't fired off all at once; the rest follow through revalidateLater.
 */
export const MAX_TAKEDOWN_ITEM_PATHS = 100;

export const LATER_BATCH_PATHS = 100;
export const LATER_BATCH_WAIT_MS = 30000;
/** The page server makes the pages of one request one after the other, inside REVALIDATE_TIMEOUT_MS. */
const LATER_PATHS_PER_REQUEST = 5;
const LATER_MAX_TRIES = 3;
/** Far more than one change ever holds. Only there so that the list cannot grow without end. */
export const MAX_LATER_PATHS = 50000;

/** Paths still to be made again, each once, with how often that has failed so far. */
const laterPaths = new Map<string, number>();
let laterPlanned = false; // a batch is waiting or running: there is never a second one beside it

/**
 * Makes the pages again in the background: a batch every half minute, one small request at a time, until none is left.
 * In memory only, like the debounce below: what is left at a restart waits for its own timer.
 */
export function revalidateLater(paths: string[]): void {
  let noRoom = 0;
  for (const path of paths) {
    if (laterPaths.has(path) || laterPaths.size < MAX_LATER_PATHS) laterPaths.set(path, 0);
    else noRoom += 1;
  }
  if (noRoom > 0) console.error(`[revalidationService] ${noRoom} page(s) found no room in the list and wait for their own timer`);
  planLaterBatch();
}

function planLaterBatch(): void {
  if (laterPlanned || laterPaths.size === 0) return;
  laterPlanned = true;
  setTimeout(() => {
    void runLaterBatch()
      .catch((err) => console.error('[revalidationService] later batch failed:', err))
      .finally(() => {
        laterPlanned = false;
        planLaterBatch();
      });
  }, LATER_BATCH_WAIT_MS).unref?.();
}

async function runLaterBatch(): Promise<void> {
  const batch = [...laterPaths].slice(0, LATER_BATCH_PATHS);
  const tries = new Map(batch);
  for (const [path] of batch) laterPaths.delete(path);
  const givenUp: string[] = [];
  for (let i = 0; i < batch.length; i += LATER_PATHS_PER_REQUEST) {
    const failed = await triggerRevalidation(batch.slice(i, i + LATER_PATHS_PER_REQUEST).map(([path]) => path), { onlyGenerated: true, retry: false }); // the list itself tries again
    for (const path of failed) {
      const failures = (tries.get(path) ?? 0) + 1;
      if (failures >= LATER_MAX_TRIES) givenUp.push(path);
      else if (!laterPaths.has(path)) laterPaths.set(path, failures); // to the back of the list
    }
  }
  if (givenUp.length > 0) {
    console.error(`[revalidationService] ${givenUp.length} page(s) failed ${LATER_MAX_TRIES} times and wait for their own timer:`, givenUp.slice(0, 5));
  }
}

/**
 * 2026-10-23 (first-sale QA): a sale that stops being public (soft-deleted,
 * cancelled, archived, admin/scraper takedown) must purge its OWN cached
 * /sales/[id] page and its item pages, not only the city listing. The delete
 * path previously revalidated only /city/<slug>, so the deleted sale's page kept
 * serving from the ISR cache (s-maxage 7 days) with the organizer's name on it.
 * Never throws (same contract as triggerRevalidation).
 */
export async function triggerSaleTakedownRevalidation(
  saleId: string,
  itemIds: string[],
  citySlug: string | null
): Promise<void> {
  const itemPaths = Array.from(new Set(itemIds.filter(Boolean))).map((id) => `/items/${id}`);
  const paths = [`/sales/${saleId}`, ...(citySlug ? [`/city/${citySlug}`] : []), ...itemPaths.slice(0, MAX_TAKEDOWN_ITEM_PATHS)];
  revalidateLater(itemPaths.slice(MAX_TAKEDOWN_ITEM_PATHS));
  await triggerRevalidation(paths);
}

/**
 * ADR (2026-07-23): Debounced ISR revalidation for per-field organizer
 * autosave. Vercel's ISR Writes billing metric was running 2-4x over the
 * sustainable free-tier budget; the dominant remaining cause was updateSale
 * firing an immediate, unconditional ISR write on every successful save —
 * so an autosave-per-blur UI pattern could trigger N writes for N rapid
 * consecutive edits to the same sale within a few seconds, when 1 write
 * would suffice. This coalesces rapid consecutive saves to the SAME saleId
 * into a single eventual triggerSaleAndCityRevalidation call, debounced by
 * DEBOUNCE_MS: each call for a saleId resets the timer (true debounce, not
 * throttle), so continuous edits keep deferring until the sale goes quiet.
 *
 * In-memory only — safe because the backend runs as a single persistent
 * Node.js process on Railway (not serverless), so this Map survives across
 * requests within that process for the life of the debounce window.
 *
 * Fire-and-forget / never throws, matching the rest of this file's style.
 */

// ADR 2026-08-10 (Vercel Hobby-cap cost pass): widened from 8000ms. Longer
// window means an active editing session (several saves within a minute or two)
// still coalesces to a single ISR write, at the cost of the public page staying
// slightly staler mid-edit — acceptable tradeoff, zero infra cost either way.
const DEBOUNCE_MS = 60000;

type PendingRevalidation = {
  timer: ReturnType<typeof setTimeout>;
  citySlugs: Set<string>;
};

const pendingRevalidations = new Map<string, PendingRevalidation>();

export function debouncedTriggerSaleAndCityRevalidation(saleId: string, citySlug: string | null): void {
  const existing = pendingRevalidations.get(saleId);

  if (existing) {
    if (citySlug) existing.citySlugs.add(citySlug);
    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => flushPendingRevalidation(saleId), DEBOUNCE_MS);
    existing.timer.unref?.();
    return;
  }

  const citySlugs = new Set<string>();
  if (citySlug) citySlugs.add(citySlug);

  const timer = setTimeout(() => flushPendingRevalidation(saleId), DEBOUNCE_MS);
  timer.unref?.();
  pendingRevalidations.set(saleId, { timer, citySlugs });
}

function flushPendingRevalidation(saleId: string): void {
  const pending = pendingRevalidations.get(saleId);
  if (!pending) return;
  pendingRevalidations.delete(saleId);
  triggerSaleAndCityRevalidation([saleId], Array.from(pending.citySlugs)).catch(() => {});
}
