import crypto from 'crypto';
import type { Request } from 'express';

/**
 * Authentication for POST /api/crawler-log, shared by routes/crawlerLog.ts and the global
 * rate limiter's skip() in index.ts so the two can never disagree.
 *
 * Accepts either:
 *   - x-scraper-key equal to INTERNAL_SCRAPER_KEY (original scheme), or
 *   - x-crawler-log-token equal to hex HMAC-SHA256(REVALIDATE_SECRET, "crawler-log-v1"),
 *     sent by packages/frontend/middleware.ts (see frontend/lib/crawlerLog.ts).
 *
 * The token is purpose-bound: it cannot be turned back into REVALIDATE_SECRET and grants
 * nothing outside this one endpoint. Fails closed when the relevant secret is unset.
 */
export const CRAWLER_LOG_TOKEN_HEADER = 'x-crawler-log-token';
export const CRAWLER_LOG_TOKEN_PURPOSE = 'crawler-log-v1';

const safeEqual = (provided: unknown, expected: string): boolean => {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export const isCrawlerLogAuthorized = (req: Pick<Request, 'headers'>): boolean => {
  const scraperKey = process.env.INTERNAL_SCRAPER_KEY;
  if (scraperKey && safeEqual(req.headers['x-scraper-key'], scraperKey)) return true;

  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(CRAWLER_LOG_TOKEN_PURPOSE).digest('hex');
  return safeEqual(req.headers[CRAWLER_LOG_TOKEN_HEADER], expected);
};
