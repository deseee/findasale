import type { NextApiRequest, NextApiResponse } from 'next';

/**
 * ADR (2026-07-11): Event-driven ISR revalidation entry point.
 *
 * Standard Next.js on-demand revalidation, secret-gated. Called by the backend
 * after real mutation events (scraper ingestion, prune batches, organizer sale
 * publish/update/cancel/delete) so unclaimed listing pages update immediately
 * instead of waiting on the blanket time-based `revalidate` fallback.
 *
 * Scope (strict — see ADR 2): only /sales/[id], /city/[slug], and the pages that print an item which goes on hold,
 * off, or back on: /items/[id], /categories/[category], /tags/[slug] and /inspiration (backend
 * services/itemPageRefreshService.ts) are revalidated through this route today. Do not widen without a follow-up ADR.
 *
 * Auth: `secret` query param (or `x-revalidate-secret` header) must match
 * process.env.REVALIDATE_SECRET.
 *
 * Body: { paths: string[], onlyGenerated?: true } — e.g. ["/sales/abc123", "/city/grand-rapids-mi"].
 * onlyGenerated leaves an /items/ page that was never built alone: a sale can have thousands that nobody opened, and
 * building them would cost a write each. They are built when somebody opens them. Other paths don't change with it.
 * Vercel does not guarantee unlimited on-demand revalidations per deploy, so
 * each path is revalidated independently, a few at the same time, and failures are
 * collected rather than aborting the whole batch.
 */

interface RevalidateResult {
  path: string;
  revalidated: boolean;
  error?: string;
}

interface RevalidateResponseBody {
  ok: boolean;
  results: RevalidateResult[];
}

/** Pages refreshed at the same time. One after another, 25 city pages took 14 s and the backend had given up by then. */
const AT_ONCE = 4;

async function revalidateOne(res: NextApiResponse, rawPath: unknown, onlyGenerated: boolean): Promise<RevalidateResult> {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) {
    return { path: String(rawPath), revalidated: false, error: 'Invalid path. Must be a string starting with "/"' };
  }
  try {
    if (onlyGenerated && rawPath.startsWith('/items/')) await res.revalidate(rawPath, { unstable_onlyGenerated: true });
    else await res.revalidate(rawPath);
    return { path: rawPath, revalidated: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[api/revalidate] Failed to revalidate ${rawPath}:`, message);
    return { path: rawPath, revalidated: false, error: message };
  }
}

/** Runs `work` for every entry, AT_ONCE at a time, and gives the answers in the order of the entries. */
async function inParallel<T, R>(entries: T[], work: (entry: T) => Promise<R>): Promise<R[]> {
  const answers: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const i = next++;
      answers[i] = await work(entries[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, entries.length) }, worker));
  return answers;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<RevalidateResponseBody | { message: string }>
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const expectedSecret = process.env.REVALIDATE_SECRET;
  const providedSecret =
    (req.query.secret as string | undefined) ??
    (req.headers['x-revalidate-secret'] as string | undefined);

  if (!expectedSecret || !providedSecret || providedSecret !== expectedSecret) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  const paths = req.body?.paths;
  if (!Array.isArray(paths) || paths.length === 0) {
    return res.status(400).json({ message: 'Request body must include a non-empty "paths" array' });
  }

  // ADR 2026-08-10 (Vercel Hobby-cap cost pass): this endpoint is the sole
  // on-demand-revalidation chokepoint (see file header) — logging call volume
  // here, cheaply, with no new infra, is what lets a future check answer "how
  // many writes/day come from application-triggered revalidation" with a real
  // grep-able number (via Vercel runtime logs) instead of inferring it from
  // reading backend call sites, which undercounted badly on 2026-08-10 (code
  // paths implied under 250 sales/12h touched; actual ISR Writes were 4,000+
  // unique /sales/[id] paths/12h — the gap is presumed traffic-driven
  // background regeneration, not on-demand calls, but this log line is what
  // will actually confirm or refute that next time, not another guess).
  console.log(`[api/revalidate] batch of ${paths.length} path(s) requested`);

  const onlyGenerated = req.body?.onlyGenerated === true;
  const results = await inParallel(paths, (rawPath) => revalidateOne(res, rawPath, onlyGenerated));

  const anyFailed = results.some((r) => !r.revalidated);
  return res.status(anyFailed ? 207 : 200).json({ ok: !anyFailed, results });
}
