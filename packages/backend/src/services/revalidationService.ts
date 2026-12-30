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

const REVALIDATE_TIMEOUT_MS = 10000;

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
 * Fire an on-demand revalidation request for a batch of paths. Never throws —
 * logs and returns on any failure so callers can call this without wrapping
 * every call site in its own try/catch. Returns the paths that were not made
 * again (all of them when the request itself failed), for a caller that wants
 * to ask once more.
 */
export async function triggerRevalidation(paths: string[]): Promise<string[]> {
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

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REVALIDATE_TIMEOUT_MS);

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: uniquePaths }),
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout));

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      // Diagnostic-message-first (2026-08-22, S-REVALIDATION-TIMEOUT-INVESTIGATION):
      // uniquePaths can be dozens of entries long (see MAX_AUTOCLOSE_REVALIDATION_PATHS
      // in saleAutoCloseCron.ts), and log viewers with a per-line truncation limit were
      // cutting this line off right after the array opened -- burying the actual status
      // code and response body (the only genuinely diagnostic content) at the end where
      // it never got seen. Status/body now come first; the path list is summarized
      // (count + first 5) instead of dumped in full.
      console.error(
        `[revalidationService] Revalidation request failed (status=${response.status}, body=${body || '<empty>'}) for ${uniquePaths.length} path(s):`,
        uniquePaths.slice(0, 5)
      );
      return uniquePaths;
    }

    // One page can fail while the rest are done: the page server then answers 207 and names it.
    const answer = (await response.json().catch(() => null)) as { results?: { path: string; revalidated: boolean }[] } | null;
    const failed = (answer?.results ?? []).filter((result) => !result.revalidated).map((result) => result.path);
    if (failed.length > 0) {
      console.error(`[revalidationService] ${failed.length} of ${uniquePaths.length} path(s) were not made again:`, failed.slice(0, 5));
      return failed;
    }

    console.log(`[revalidationService] Revalidated ${uniquePaths.length} path(s):`, uniquePaths);
    return [];
  } catch (err) {
    // Same diagnostic-message-first fix as the !response.ok branch above, plus
    // err.name so an AbortError (client-side REVALIDATE_TIMEOUT_MS fired) is
    // distinguishable at a glance from a DNS/connection-level failure.
    const errName = err instanceof Error ? err.name : typeof err;
    const errMessage = err instanceof Error ? err.message : String(err);
    console.error(
      `[revalidationService] Revalidation request errored (${errName}: ${errMessage}) for ${uniquePaths.length} path(s):`,
      uniquePaths.slice(0, 5)
    );
    return uniquePaths;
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
 * Upper bound on item detail paths revalidated when a sale is taken down
 * (deleted, cancelled, archived). Item pages are only ISR-cached once visited,
 * and each revalidated path is one ISR write, so a very large sale is capped
 * rather than firing hundreds of writes; the rest age out on their own timer.
 */
export const MAX_TAKEDOWN_ITEM_PATHS = 100;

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
  const itemPaths = Array.from(new Set(itemIds.filter(Boolean)))
    .slice(0, MAX_TAKEDOWN_ITEM_PATHS)
    .map((id) => `/items/${id}`);
  const paths = [`/sales/${saleId}`, ...(citySlug ? [`/city/${citySlug}`] : []), ...itemPaths];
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
