/**
 * How long a saved copy (ISR `revalidate`, in seconds) of the item and sale pages may live when something on them opens to
 * the public at a known time: never past that moment, so the page source and link preview catch up right after it. The
 * backend sends the time to our own renderer only. It is never put in the page props: a visitor must not learn from the
 * page that a held item exists.
 */
const AFTER_OPENING_SECONDS = 10;

export function cacheSecondsUntil(
  opensAt: unknown,
  normalSeconds: number,
  shortestSeconds: number,
  now: number = Date.now()
): number {
  const time = typeof opensAt === 'string' ? Date.parse(opensAt) : NaN;
  if (Number.isNaN(time)) return normalSeconds;
  const wait = Math.ceil((time - now) / 1000) + AFTER_OPENING_SECONDS;
  return Math.min(Math.max(wait, shortestSeconds), normalSeconds);
}
