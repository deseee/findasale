/**
 * ADR-081: Facebook Events direct page-fetch enrichment
 *
 * Fetches the REAL facebook.com/events/<id> page (no login, no cookies, no
 * session) to replace SERP-snippet-guessed date/address/host data with real
 * values. Feature-flagged via FB_EVENTS_DIRECT_FETCH_ENABLED — if unset/false,
 * callers should skip this entirely and keep today's SERP-only behavior.
 *
 * Fetch routing (in priority order):
 *   1. Cloudflare Worker proxy (FB_EVENTS_PROXY_URL + FB_EVENTS_PROXY_TOKEN set) —
 *      routes through AS13335, bypassing Facebook's datacenter-IP block that causes
 *      100% HTTP 400/403 from Railway and GitHub Actions egress IPs (confirmed live
 *      test 2026-07-12, run #46). Same worker as fb-marketplace-proxy.
 *   2. Direct fetch fallback — used when proxy env vars are absent. Works from
 *      developer machines / Cowork sandbox (not blocked), broken from GH Actions.
 *
 * Graceful degradation is mandatory: any failure (non-200, timeout, no
 * parseable date) must return null so the caller falls back to the existing
 * SERP-derived guess. Never throw out of this module.
 */

import * as cheerio from 'cheerio';
import { getRandomUserAgent, getRandomReferer } from '../userAgents';
import { extractEventObjectsForId, extractFbEventIdFromUrl } from './facebook-json';
import {
  looksLikeStreetAddress,
  extractPlaceFromEventObject,
} from './facebook-address';

export interface FbEventPageData {
  startDate?: Date;
  endDate?: Date;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  organizerName?: string;
  description?: string;
  // Country resolved from a parsed US/CA street address (embedded Event JSON).
  // There is no country column on Sale; the caller uses this only to reject QC.
  country?: 'US' | 'CA';
  // FreeformPlace text that FAILED looksLikeStreetAddress (bare ZIP, city
  // fragment, placeholder). Preserved so the caller can keep it in
  // scrapedMetadata rather than writing junk into address.
  rawPlaceText?: string;
  // true when startDate came from a date-only og:description ("on Saturday,
  // October 24 2026") or a plain JSON-LD day ("2026-10-24") with no time of day.
  // Such dates, and the endDate beside them, are anchored at 12:00 UTC (see
  // parseDateFromOgDescription) so they fall on the same calendar day in every
  // US timezone. Ingest (../index.ts) stores them as days.
  dateOnly?: boolean;
}

export interface FetchFacebookEventPageOptions {
  /**
   * Default true (original contract): return null when no start date could be
   * parsed. Pass false to still get the page's location data (city/state/
   * street) for an event whose date is already known -- used by the discovery
   * location-recovery pass so an event is never stamped with the query metro.
   */
  requireDate?: boolean;
}

const FETCH_TIMEOUT_MS = 15_000;

/**
 * Best-effort extraction of a JSON-LD Event block, if Facebook includes one.
 * Confirmed present-or-absent varies by page — treat as optional, not required.
 */
function extractJsonLdEvent(html: string): Record<string, any> | null {
  const $ = cheerio.load(html);
  const scripts = $('script[type="application/ld+json"]');
  for (let i = 0; i < scripts.length; i++) {
    const raw = $(scripts[i]).contents().text();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const candidates = Array.isArray(parsed) ? parsed : [parsed];
      for (const c of candidates) {
        if (c && (c['@type'] === 'Event' || c['@type']?.includes?.('Event'))) {
          return c;
        }
      }
    } catch {
      // Malformed JSON-LD — skip, not fatal
      continue;
    }
  }
  return null;
}

/**
 * Fallback extraction from OG meta tags — always present on a valid FB event
 * page even when no JSON-LD block exists. Weaker signal (og:description is
 * free text, not structured), used only to fill gaps JSON-LD didn't cover.
 */
function extractOgTags(html: string): { title?: string; description?: string; updatedTime?: string } {
  const $ = cheerio.load(html);
  return {
    title: $('meta[property="og:title"]').attr('content'),
    description: $('meta[property="og:description"]').attr('content'),
    updatedTime: $('meta[property="og:updated_time"]').attr('content'),
  };
}

/** 12:00 UTC on the day an ISO 8601 string names, whatever time follows it. */
const noonUtcOfDay = (iso: string): Date => new Date(`${iso.trim().slice(0, 10)}T12:00:00.000Z`);

/**
 * Parse a JSON-LD Event's startDate/endDate/location into our shape.
 * JSON-LD dates are ISO 8601 — Date constructor handles them directly, except a
 * plain day ("2026-10-24"), which it reads as midnight UTC: 7 PM the evening before.
 */
function mapJsonLdToPageData(event: Record<string, any>): FbEventPageData {
  const result: FbEventPageData = {};

  if (event.startDate) {
    const plainDay = /^\s*\d{4}-\d{2}-\d{2}\s*$/.test(event.startDate);
    const d = plainDay ? noonUtcOfDay(event.startDate) : new Date(event.startDate);
    if (!isNaN(d.getTime())) {
      result.startDate = d;
      if (plainDay) result.dateOnly = true;
    }
  }
  if (event.endDate) {
    const d = new Date(event.endDate);
    if (!isNaN(d.getTime())) result.endDate = d;
  }

  const location = event.location;
  if (location) {
    const addr = location.address;
    if (typeof addr === 'string') {
      result.address = addr;
    } else if (addr && typeof addr === 'object') {
      result.address = addr.streetAddress ?? undefined;
      result.city = addr.addressLocality ?? undefined;
      result.state = addr.addressRegion ?? undefined;
      result.zip = addr.postalCode ?? undefined;
    }
  }

  const organizer = event.organizer;
  if (organizer) {
    result.organizerName = typeof organizer === 'string' ? organizer : organizer.name;
  }

  if (event.description) {
    result.description = event.description;
  }

  return result;
}

/**
 * Attempt to extract a Date from a Facebook event og:description string.
 * Facebook event pages include the event date/time in og:description as
 * human-readable text even when no JSON-LD block is present. Handles three
 * common formats — long weekday, short weekday, and month-day-year with no
 * weekday. Returns null if no recognisable format is found or Date is invalid.
 */
function parseDateFromOgDescription(text: string, url?: string): Date | null {
  const MONTHS_LONG: Record<string, number> = {
    January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
    July: 7, August: 8, September: 9, October: 10, November: 11, December: 12,
  };
  const MONTHS_SHORT: Record<string, number> = {
    Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
    Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
  };

  function buildDate(month: number, day: number, year: number, timeStr: string, ampm: string): Date | null {
    const parts = timeStr.split(':');
    let hours = parseInt(parts[0], 10);
    const minutes = parts.length > 1 ? parseInt(parts[1], 10) : 0;
    if (ampm.toUpperCase() === 'AM') {
      if (hours === 12) hours = 0;
    } else {
      if (hours !== 12) hours += 12;
    }
    const d = new Date(year, month - 1, day, hours, minutes, 0, 0);
    return isNaN(d.getTime()) ? null : d;
  }

  const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  const LONG_MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
  const SHORT_MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
  const TIME_PAT = '(\\d{1,2}(?::\\d{2})?)\\s*(AM|PM)';

  // Pattern 0: Facebook og:description native format — "on Saturday, June 10 2017"
  // (no time component, day before year with space not comma)
  // e.g. "Event in Anchorage, AK by Southport Master Association on Saturday, June 10 2017 with 262 people interested"
  // e.g. "Shopping event by Fairlamb Lavender Farm on Friday, July 30 2021"
  // e.g. "Event by Jeremy Johnson on Sunday, September 29 201312 posts in the discussion."
  const p0 = /on\s+(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s+(\d{4})/i;
  const m0 = text.match(p0);
  if (m0) {
    const [, month, day, year] = m0;
    // Date-only (no time of day): anchor at 12:00 UTC, NOT local midnight. The
    // old `new Date("October 24, 2026")` parsed as 00:00 in the runner's zone
    // (UTC on GitHub Actions), which renders as the PREVIOUS evening in every US
    // timezone and made a same-day sale look already over. 12:00 UTC is the same
    // calendar day from Hawaii (02:00) to the East Coast (08:00).
    const monthNum = MONTHS_LONG[cap(month)];
    const d = monthNum
      ? new Date(Date.UTC(parseInt(year, 10), monthNum - 1, parseInt(day, 10), 12, 0, 0))
      : new Date(NaN);
    if (!isNaN(d.getTime())) {
      console.log(`[FB-Events-PageFetch] Pattern0 date extracted: ${d.toISOString()} from ${url || 'unknown'}`);
      return d;
    }
  }

  // Pattern 1 — full long-form weekday
  // e.g. "Saturday, July 19, 2025 at 9:00 AM UTC+01 · Jake's Ranch"
  const p1 = new RegExp(
    `(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\\s+(${LONG_MONTHS})\\s+(\\d{1,2}),\\s+(\\d{4})\\s+at\\s+${TIME_PAT}`,
    'i'
  );
  let m = text.match(p1);
  if (m) {
    const monthNum = MONTHS_LONG[cap(m[1])];
    if (monthNum) {
      const d1 = buildDate(monthNum, parseInt(m[2], 10), parseInt(m[3], 10), m[4], m[5]);
      if (d1) console.log(`[FB-Events-PageFetch] Pattern1 date extracted: ${d1.toISOString()} from ${url || 'unknown'}`);
      return d1;
    }
  }

  // Pattern 2 — short-form weekday
  // e.g. "Sat, Jul 19, 2025 at 9:00 AM – 2:00 PM CDT · Jake's Ranch"
  const p2 = new RegExp(
    `(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\\s+(${SHORT_MONTHS})\\s+(\\d{1,2}),\\s+(\\d{4})\\s+at\\s+${TIME_PAT}`,
    'i'
  );
  m = text.match(p2);
  if (m) {
    const monthNum = MONTHS_SHORT[cap(m[1])];
    if (monthNum) {
      const d2 = buildDate(monthNum, parseInt(m[2], 10), parseInt(m[3], 10), m[4], m[5]);
      if (d2) console.log(`[FB-Events-PageFetch] Pattern2 date extracted: ${d2.toISOString()} from ${url || 'unknown'}`);
      return d2;
    }
  }

  // Pattern 3 — month-day-year, no weekday
  // e.g. "July 19, 2025 at 9 AM · Jake's Ranch, Gilbert, Arizona"
  const p3 = new RegExp(
    `(${LONG_MONTHS})\\s+(\\d{1,2}),?\\s+(\\d{4})\\s+at\\s+${TIME_PAT}`,
    'i'
  );
  m = text.match(p3);
  if (m) {
    const monthNum = MONTHS_LONG[cap(m[1])];
    if (monthNum) {
      const d3 = buildDate(monthNum, parseInt(m[2], 10), parseInt(m[3], 10), m[4], m[5]);
      if (d3) console.log(`[FB-Events-PageFetch] Pattern3 date extracted: ${d3.toISOString()} from ${url || 'unknown'}`);
      return d3;
    }
  }

  return null;
}

/**
 * Fetch and parse a single Facebook event page. Returns null on any failure
 * or if no usable date could be extracted — caller must fall back to the
 * existing SERP-derived guess in that case.
 */
export async function fetchFacebookEventPage(
  url: string,
  timeoutMs: number = FETCH_TIMEOUT_MS,
  options: FetchFacebookEventPageOptions = {}
): Promise<FbEventPageData | null> {
  const requireDate = options.requireDate !== false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  // Proxy path: route through Cloudflare Worker (AS13335) when configured.
  // Set FB_EVENTS_PROXY_URL to the same worker URL as FB_MARKETPLACE_PROXY_URL,
  // and FB_EVENTS_PROXY_TOKEN to the same PROXY_TOKEN secret. The worker's
  // /fb-event-page endpoint accepts GET ?url=<encoded> with Bearer auth.
  const proxyBase  = process.env.FB_EVENTS_PROXY_URL;
  const proxyToken = process.env.FB_EVENTS_PROXY_TOKEN;
  const useProxy   = Boolean(proxyBase && proxyToken);

  try {
    let fetchUrl: string;
    let fetchInit: RequestInit;

    if (useProxy) {
      fetchUrl = `${proxyBase}/fb-event-page?url=${encodeURIComponent(url)}`;
      fetchInit = {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${proxyToken}`,
        },
      };
      console.log(`[FB-Events-PageFetch] Using Cloudflare proxy for ${url}`);
    } else {
      fetchUrl = url;
      fetchInit = {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'User-Agent': getRandomUserAgent(),
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Referer': getRandomReferer() || 'https://www.google.com/',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'cross-site',
          'Sec-Fetch-Dest': 'document',
        },
      };
    }

    const response = await fetch(fetchUrl, fetchInit);

    if (!response.ok) {
      console.warn(`[FB-Events-PageFetch] HTTP ${response.status} for ${url} (proxy=${useProxy})`);
      return null;
    }

    const html = await response.text();

    const wantId = extractFbEventIdFromUrl(url);
    let jsonLdEvent = extractJsonLdEvent(html);
    // A JSON-LD Event that names a DIFFERENT event id (e.g. a suggested event)
    // must not supply this event's date/location.
    if (jsonLdEvent && wantId) {
      const ldRef = String(jsonLdEvent.url ?? jsonLdEvent['@id'] ?? '');
      const ldId = ldRef ? extractFbEventIdFromUrl(ldRef) : null;
      if (ldId && ldId !== wantId) jsonLdEvent = null;
    }
    let result: FbEventPageData = jsonLdEvent ? mapJsonLdToPageData(jsonLdEvent) : {};

    // Always extract OG tags — needed for both description fill and date parsing fallback
    const og = extractOgTags(html);

    // Fill gaps from OG tags if JSON-LD was absent or incomplete
    if (!result.description && og.description) {
      result.description = og.description;
    }

    // If JSON-LD didn't give us a date, try parsing it from og:description
    if (!result.startDate && og.description) {
      const ogDate = parseDateFromOgDescription(og.description, url);
      if (ogDate) {
        result.startDate = ogDate;
        // Pattern 0 (date-only) anchors at exactly 12:00:00.000 UTC.
        if (
          ogDate.getUTCHours() === 12 &&
          ogDate.getUTCMinutes() === 0 &&
          ogDate.getUTCSeconds() === 0 &&
          !/\d{1,2}(?::\d{2})?\s*(AM|PM)/i.test(og.description)
        ) {
          result.dateOnly = true;
        }
      }
    }

    // The start is a day with no time, so the end is read as a day too.
    if (result.dateOnly && result.endDate) {
      result.endDate = noonUtcOfDay(String(jsonLdEvent?.endDate));
    }

    // ADR-081 address upgrade: the individual event PAGE embeds the same FB
    // Event JSON as the search surface, and its FreeformPlace.contextual_name
    // frequently carries the FULL street address even when the lean search
    // result only had a city-level Page label. Reuse the discovery guard +
    // geo-derivation (facebook-address.ts) so behaviour is identical. Pure,
    // best-effort: any failure leaves the JSON-LD/OG result untouched.
    //
    // SCOPED TO THE TARGET EVENT ID ONLY (2026-10-25, run 40232424379). The
    // page also embeds unrelated "suggested / nearby" Event objects picked from
    // the VIEWER's IP geolocation -- through the Cloudflare proxy that is
    // Roseville / Saint Paul MN. The old fallback `events.find(e =>
    // e.event_place) || events[0]` took one of THOSE whenever the target event
    // had no event_place, storing 7 Texas events as "1145 Woodhill Dr,
    // Roseville, MN" / "345 W. Kellogg Blvd., Saint Paul, MN". No id (or no
    // place on the target event) now means NO page location at all.
    try {
      const own = wantId ? extractEventObjectsForId(html, wantId) : [];
      const chosen = own.find((e) => e?.event_place && typeof e.event_place === 'object');
      if (!chosen && wantId) {
        console.log(
          `[FB-Events-PageFetch] event ${wantId} has no event_place of its own (${own.length} own object(s)) -- ` +
            `page location left empty; other Event objects on the page are ignored`
        );
      }
      if (chosen) {
        const place = extractPlaceFromEventObject(chosen);
        if (place.address) {
          // Guard-passed real street address -- strictly better than JSON-LD/OG.
          result.address = place.address;
          if (place.city) result.city = place.city;
          if (place.state) result.state = place.state;
          if (place.country) result.country = place.country;
        } else {
          // No real street address on the page; still surface any city/state
          // and preserve the rejected raw text for the caller.
          if (!result.city && place.city) result.city = place.city;
          if (!result.state && place.state) result.state = place.state;
          if (place.rawPlaceText && !result.rawPlaceText) {
            result.rawPlaceText = place.rawPlaceText;
          }
        }
      }
    } catch {
      // Page may not embed parseable Event JSON -- keep JSON-LD/OG result.
    }

    // Final address guard: never emit a non-street-address string. If the only
    // address we have (e.g. from JSON-LD/OG free text) is not a real street
    // address, demote it to rawPlaceText so the caller keeps a city-level
    // (empty-address) listing instead of publishing junk.
    if (result.address && !looksLikeStreetAddress(result.address)) {
      if (!result.rawPlaceText) result.rawPlaceText = result.address;
      result.address = undefined;
    }

    // No usable date extracted — treat as a failed enrichment, not a partial
    // success, since date accuracy is the primary reason this module exists.
    if (!result.startDate) {
      if (!requireDate) return result;
      console.warn(
        `[FB-Events-PageFetch] No parseable date found for ${url} — falling back to SERP guess | og.title=${og.title} | og.description=${og.description?.substring(0, 300)}`
      );
      return null;
    }

    return result;
  } catch (err) {
    console.warn(
      `[FB-Events-PageFetch] Fetch failed for ${url}:`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
