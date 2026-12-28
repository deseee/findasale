/**
 * Links found on a state licensing page (a list or file to download). The page decides what the
 * link says, so only links on the page's own registrable domain, or on a government host the
 * scraper names itself, are followed, and always through the guarded public fetch.
 */

import { registrableDomain } from '../emailProvenance';
import { fetchPublicUrl, isFetchablePublicUrl, PublicFetchResult } from './publicPageFetch';

/** Bulk licence files are bigger than ordinary pages. */
const MAX_LINKED_FILE_BYTES = 50 * 1024 * 1024;

/** True when `url` is a public address on the same registrable domain as `pageUrl`, or on one of `extraDomains`. */
export function isAllowedPageLink(url: string, pageUrl: string, extraDomains: readonly string[] = []): boolean {
  if (!isFetchablePublicUrl(url)) return false;
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  const own = registrableDomain(new URL(pageUrl).hostname);
  return [own, ...extraDomains].some((d) => !!d && (host === d || host.endsWith(`.${d}`)));
}

/** Guarded GET for a link that passed isAllowedPageLink. */
export function fetchPageLink(
  url: string,
  options: { headers?: Record<string, string>; timeoutMs: number }
): Promise<PublicFetchResult> {
  return fetchPublicUrl(url, { ...options, maxBytes: MAX_LINKED_FILE_BYTES });
}

/** Decode a response body the way fetch's text() does (UTF-8, byte order mark dropped). */
export function bodyText(res: PublicFetchResult): string {
  return new TextDecoder().decode(res.body);
}
