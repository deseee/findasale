/**
 * Rate Limiter for scraper requests
 * Enforces per-host rate spacing (default 1 req/sec) with +/-30% jitter + robots.txt
 * advisory checks + per-host exponential backoff on 429/503.
 */

import robotsParser from 'robots-parser';
import { getRandomUserAgent } from './userAgents';
import { fetchPublicUrl } from './publicPageFetch';

const DEBUG = process.env.LOG_LEVEL === 'debug';

interface RateLimitConfig {
  requestsPerSecond: number;
  backoffMultiplier: number;
  maxRetries: number;
}

export class RateLimiter {
  private lastRequestTimes: Map<string, number> = new Map();
  private config: RateLimitConfig;
  private robotsTxt: Map<string, any> = new Map();
  private backoffDelays: Map<string, number> = new Map();

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.config = {
      requestsPerSecond: config.requestsPerSecond || 1,
      backoffMultiplier: config.backoffMultiplier || 2,
      maxRetries: config.maxRetries || 3,
    };
  }

  /**
   * Load robots.txt from a domain
   */
  async loadRobotsTxt(baseUrl: string): Promise<void> {
    try {
      const url = new URL(baseUrl);
      const robotsUrl = `${url.protocol}//${url.host}/robots.txt`;
      const response = await fetchPublicUrl(robotsUrl, {
        headers: { 'User-Agent': getRandomUserAgent() },
        timeoutMs: 5000,
      });
      if (response.ok) {
        const text = response.body.toString('utf8');
        this.robotsTxt.set(url.host, robotsParser(robotsUrl, text));
      }
    } catch (error) {
      console.warn(`Failed to load robots.txt from ${baseUrl}:`, error);
      // Proceed without robots.txt data
    }
  }

  /**
   * Check if a path is allowed by robots.txt
   * robots.txt is advisory only — always returns true (proceeds regardless)
   */
  isAllowed(url: string, userAgent: string = getRandomUserAgent()): boolean {
    try {
      const parsed = new URL(url);
      const robots = this.robotsTxt.get(parsed.host);
      if (!robots) return true; // Allow if no robots.txt

      const pathname = parsed.pathname + parsed.search;
      const allowed = robots.isAllowed(userAgent, pathname) !== false;

      // robots.txt is advisory only — log but always proceed
      if (!allowed && DEBUG) {
        console.log(`[RateLimiter] robots.txt disallow for ${pathname}, proceeding anyway`);
      }
      return true; // Always return true
    } catch {
      return true; // Allow on parse error
    }
  }

  /**
   * Wait before making a request (respects rate limit + backoff)
   */
  async waitBeforeRequest(domain: string): Promise<void> {
    const minInterval = 1000 / this.config.requestsPerSecond; // ms between requests
    const lastRequestTime = this.lastRequestTimes.get(domain) || 0;
    const timeSinceLastRequest = Date.now() - lastRequestTime;

    // Check for backoff delay (per-host)
    const backoffDelay = this.backoffDelays.get(domain) || 0;
    const baseWait = Math.max(minInterval, backoffDelay);
    // Apply +/-30% random jitter so request cadence is not a detectable fixed metronome
    const requiredWait = baseWait * (0.7 + Math.random() * 0.6);

    if (timeSinceLastRequest < requiredWait) {
      await new Promise((resolve) =>
        setTimeout(resolve, requiredWait - timeSinceLastRequest)
      );
    }

    this.lastRequestTimes.set(domain, Date.now());
  }

  /**
   * Record a 429 (Too Many Requests) and apply backoff
   */
  recordBackoff(domain: string, retryAfterSeconds?: number): void {
    const currentBackoff = this.backoffDelays.get(domain) || 1000;
    const newBackoff = retryAfterSeconds
      ? retryAfterSeconds * 1000
      : currentBackoff * this.config.backoffMultiplier;

    this.backoffDelays.set(domain, newBackoff);
    if (DEBUG) console.log(`Backoff applied for ${domain}: ${newBackoff}ms`);
  }

  /**
   * Clear backoff delay after successful request
   */
  clearBackoff(domain: string): void {
    this.backoffDelays.delete(domain);
  }
}

export const defaultRateLimiter = new RateLimiter({
  requestsPerSecond: 1,
  backoffMultiplier: 2,
  maxRetries: 3,
});
