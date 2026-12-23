/**
 * Edge-safe sender for AI crawler visit logging (used by middleware.ts).
 *
 * Authenticates with a purpose-bound token, hex HMAC-SHA256(REVALIDATE_SECRET, "crawler-log-v1"),
 * verified by packages/backend/src/utils/crawlerLogAuth.ts. REVALIDATE_SECRET itself is never sent.
 * Uses Web Crypto only, with no imports, so it runs on the Edge runtime.
 * Never throws; every failure is logged as a warning so it cannot fail silently.
 */
export const CRAWLER_LOG_TOKEN_HEADER = 'x-crawler-log-token';
export const CRAWLER_LOG_TOKEN_PURPOSE = 'crawler-log-v1';

export async function crawlerLogToken(secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(CRAWLER_LOG_TOKEN_PURPOSE));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sendCrawlerLog(
  backendUrl: string,
  visit: { userAgent: string; path: string; ip: string }
): Promise<void> {
  try {
    const secret = process.env.REVALIDATE_SECRET;
    if (!secret) {
      console.warn('[crawler-log] REVALIDATE_SECRET is not set; crawler visit not logged');
      return;
    }
    const res = await fetch(`${backendUrl}/api/crawler-log`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CRAWLER_LOG_TOKEN_HEADER]: await crawlerLogToken(secret),
      },
      body: JSON.stringify(visit),
    });
    if (!res.ok) {
      console.warn(`[crawler-log] backend returned ${res.status} for ${visit.path}`);
    }
  } catch (error) {
    // Crawler analytics must never affect page delivery.
    console.warn('[crawler-log] request failed', error instanceof Error ? error.message : error);
  }
}
