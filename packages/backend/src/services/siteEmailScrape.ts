/**
 * Reads the email addresses a business shows on its own website, for services/emailDiscoveryService.ts.
 *
 * It asks as itself (no browser name), keeps to the site's robots.txt, waits between two pages of one site, and stops at
 * the first sign that the site doesn't want it or can't be reached. Until 2026-12-30 it said it was Chrome on Windows,
 * never read robots.txt, and asked a site that had just hung up for four more pages in the same second: about 460 sites a
 * night, five log lines each.
 */
import * as cheerio from 'cheerio';
import robotsParser from 'robots-parser';
import {
  padHtmlForTextExtraction,
  sanitizeEmailCandidate,
  isMalformedCandidate,
  extractEmailCandidatesFromText,
} from './emailProvenance';
import { fetchPublicUrl, PublicFetchResult } from './scraper/publicPageFetch';

export const EMAIL_SCRAPE_USER_AGENT = 'FindA.Sale/1.0 (+https://finda.sale; support@finda.sale)';

const PAGES = ['/contact', '/contact-us', '/about', '/team', '/'];
const PAGE_TIMEOUT_MS = 5000;
const PAUSE_MS = 1000; // between two pages of one site; its Crawl-delay counts when that is longer
const LONGEST_PAUSE_MS = 30_000;

/**
 * read: at least one page came back. refused: the site hung up on us or said no. unreachable: no such name, no answer in
 * time, a server error or a broken certificate. robots: its robots.txt keeps us off every page we wanted.
 */
export type SiteOutcome = 'read' | 'refused' | 'unreachable' | 'robots';

export interface SiteEmails {
  outcome: SiteOutcome;
  /** As found: not yet filtered for generic or junk addresses. */
  emails: string[];
}

const REFUSING_STATUS = new Set([401, 403, 429, 451]);
const HUNG_UP = /ECONNRESET|ECONNREFUSED|EPIPE|EPROTO|socket hang up|socket disconnected|SSL routines|\balert\b/i;
const PAGE_ONLY = /Too many redirects|maxContentLength|incorrect header check/i;

/** What a failed request says about the whole site, or null when it is only about that page. */
function siteFailure(err: unknown): 'refused' | 'unreachable' | null {
  const message = err instanceof Error ? err.message : String(err);
  if (HUNG_UP.test(message)) return 'refused';
  return PAGE_ONLY.test(message) ? null : 'unreachable';
}

const ask = (url: string): Promise<PublicFetchResult> =>
  fetchPublicUrl(url, { timeoutMs: PAGE_TIMEOUT_MS, headers: { 'User-Agent': EMAIL_SCRAPE_USER_AGENT } });

/** `origin` is the site as stored, "http://shop.com" or "https://www.shop.com". Never throws. */
export async function scrapeSiteEmails(
  origin: string,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<SiteEmails> {
  const stop = (outcome: SiteOutcome, why: string): SiteEmails => {
    console.warn(`[emailDiscovery] ${outcome === 'read' ? 'stopped reading' : outcome} ${origin}: ${why}`);
    return { outcome, emails: [] };
  };

  // A site without a robots.txt (4xx) allows everything. One that can't give it (5xx, no answer) is left alone, RFC 9309.
  const robotsUrl = `${origin}/robots.txt`;
  let robots: ReturnType<typeof robotsParser>;
  try {
    const res = await ask(robotsUrl);
    if (res.status === 429 || res.status >= 500) return stop(res.status === 429 ? 'refused' : 'unreachable', `robots.txt ${res.status}`);
    robots = robotsParser(robotsUrl, res.ok ? res.body.toString('utf8', 0, 500_000) : '');
  } catch (err) {
    const failure = siteFailure(err);
    if (failure) return stop(failure, (err as Error).message);
    robots = robotsParser(robotsUrl, '');
  }
  const allowed = PAGES.filter((path) => robots.isAllowed(`${origin}${path}`, EMAIL_SCRAPE_USER_AGENT) !== false);
  if (allowed.length === 0) return stop('robots', 'robots.txt keeps us out');
  const crawlDelay = Number(robots.getCrawlDelay(EMAIL_SCRAPE_USER_AGENT) ?? 0) * 1000;
  const pause = Math.min(Math.max(PAUSE_MS, crawlDelay || 0), LONGEST_PAUSE_MS);

  let outcome: SiteOutcome = 'unreachable';
  for (const path of allowed) {
    await wait(pause);
    try {
      const res = await ask(`${origin}${path}`);
      if (REFUSING_STATUS.has(res.status) || res.status === 503) {
        return outcome === 'read' ? { outcome, emails: [] } : stop('refused', `${path} ${res.status}`);
      }
      if (!res.ok) continue;
      outcome = 'read';
      const emails = emailsInPage(res.body.toString('utf8'));
      if (emails.length > 0) return { outcome, emails };
    } catch (err) {
      const failure = siteFailure(err);
      if (failure) return stop(outcome === 'read' ? 'read' : failure, (err as Error).message);
    }
  }
  return { outcome, emails: [] };
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------
/** Above this a page isn't parsed whole: cheerio takes over a second for 5 MB, and nothing else runs meanwhile. */
const MAX_PARSED_CHARS = 400_000;
const AROUND = 200;
const ADDRESS_SIGN = /@|mailto:|%40|&#0*64;|&#x0*40;|&commat;/gi;

/** A very long page cut down to the text around each at sign, which is all an address can be in. */
export function aroundAtSigns(html: string): string {
  if (html.length <= MAX_PARSED_CHARS) return html;
  const pieces: string[] = [];
  let size = 0;
  let from = -1;
  let to = -1;
  const keep = () => {
    if (from < 0) return;
    pieces.push(html.slice(from, to));
    size += to - from;
  };
  for (const { index } of html.matchAll(ADDRESS_SIGN)) {
    if (index <= to) {
      to = index + AROUND;
      continue;
    }
    keep();
    if (size > MAX_PARSED_CHARS) return pieces.join('\n').slice(0, MAX_PARSED_CHARS);
    from = Math.max(0, index - AROUND);
    to = index + AROUND;
  }
  keep();
  return pieces.join('\n').slice(0, MAX_PARSED_CHARS);
}

/** Deeper than this, building the page's tree takes minutes or runs out of stack, and nothing else runs meanwhile. */
const MAX_DEPTH = 500;
const TAG = /<(\/?)([a-zA-Z][\w:-]*)[^<>]*>/g;
const NEVER_NESTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/** Whether the tags of a page open further into one another than a real page does. A count of the tags, not a parse. */
function tooDeep(html: string): boolean {
  let depth = 0;
  for (const [tag, closing, name] of html.matchAll(TAG)) {
    if (closing) depth = Math.max(0, depth - 1);
    else if (!tag.endsWith('/>') && !NEVER_NESTS.has(name.toLowerCase()) && ++depth > MAX_DEPTH) return true;
  }
  return false;
}

/** The addresses of a page too deep to parse: those in mailto links, then those in what is left without the tags. */
function emailsWithoutParsing(html: string): string[] {
  const decoded = html.replace(/&#0*64;|&#x0*40;|&commat;/gi, '@');
  const emails: string[] = [];
  for (const [, address] of decoded.matchAll(/href\s*=\s*["']?mailto:([^?#"'\s<>]*)/gi)) {
    const candidate = address && sanitizeEmailCandidate(address);
    if (candidate && !isMalformedCandidate(candidate)) emails.push(candidate);
  }
  const text = decoded.replace(/<(script|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ').replace(/<[^<>]*>/g, ' ');
  emails.push(...extractEmailCandidatesFromText(text));
  return emails;
}

/** Every address in a page, those in mailto links first. */
export function emailsInPage(page: string): string[] {
  const cut = aroundAtSigns(page);
  if (tooDeep(cut)) return emailsWithoutParsing(cut);
  // Spaces around the tags, so the text of two elements can't run together (padHtmlForTextExtraction).
  const $ = cheerio.load(padHtmlForTextExtraction(cut));
  const emails: string[] = [];

  $('a[href^="mailto:"]').each((_, el) => {
    const address = $(el).attr('href')?.match(/mailto:([^?#\s]*)/)?.[1];
    // Decoded before it is checked: "%20info@shop.com" was stored as it stands (2026-08-12).
    const candidate = address && sanitizeEmailCandidate(address);
    if (candidate && !isMalformedCandidate(candidate)) emails.push(candidate);
  });

  emails.push(...extractEmailCandidatesFromText($('body').text()));

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const schema = JSON.parse($(el).html() || '{}');
      // schema.org allows a list or an object here; only a string is an address (2026-11-23).
      for (const email of [schema?.email, schema?.founder?.email]) if (typeof email === 'string') emails.push(email);
    } catch {
      // not valid JSON
    }
  });
  return emails;
}
