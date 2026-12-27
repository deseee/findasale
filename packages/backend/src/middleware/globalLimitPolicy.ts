/**
 * globalLimitPolicy.ts: how many requests per 15 minutes the app-wide limiter in index.ts allows, and per what.
 *
 *   signed in                     3000 per user
 *   known crawler reading (GET)   3000 per address, on a counter of its own
 *   everyone else                  500 per address
 *
 * A crawler is recognised by its user agent (the same list crawler analytics uses), so the name only ever buys a larger
 * allowance, never no limit.
 */
import type { Request } from 'express';
import { detectCrawler } from './crawlerAnalytics';
import { getVerifiedSessionUserId } from './rateLimitShared';

export const SESSION_LIMIT = 3000;
export const CRAWLER_LIMIT = 3000;
export const ANONYMOUS_LIMIT = 500;

function isCrawlerRead(req: Request): boolean {
  return req.method === 'GET' && detectCrawler((req.headers['user-agent'] as string) || '') !== null;
}

export function globalLimitKey(req: Request): string {
  const userId = getVerifiedSessionUserId(req);
  if (userId) return userId;
  const ip = req.ip ?? '0.0.0.0';
  return isCrawlerRead(req) ? `crawler:${ip}` : ip;
}

export function globalLimitMax(req: Request): number {
  if (getVerifiedSessionUserId(req)) return SESSION_LIMIT;
  return isCrawlerRead(req) ? CRAWLER_LIMIT : ANONYMOUS_LIMIT;
}
