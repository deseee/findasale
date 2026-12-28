/**
 * GET for an address that came out of scraped data or a profile field (an organizer website, a
 * listing photo). Such an address is not one of our known source hosts, so every hop must be a
 * public DNS host on the default port, the connection is pinned to a public IP
 * (utils/safeFetchPublicUrl.ts), and size, time and redirect count are bounded.
 *
 * Unlike the brand-logo guard this also allows plain http and follows a few redirects, because many
 * small business sites still need both. Each redirect target gets the same checks as the first URL.
 */

import axios from 'axios';
import { isSafePublicUrlSyntax, SAFE_PUBLIC_AXIOS_OPTIONS } from '../../utils/safeFetchPublicUrl';

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export interface PublicFetchResult {
  status: number;
  ok: boolean;
  contentType: string;
  body: Buffer;
}

/** http or https, public-looking DNS host, no credentials, default port. Never throws. */
export function isFetchablePublicUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:') {
      if (u.port) return false;
      return isSafePublicUrlSyntax(u.href.replace(/^http:/i, 'https:'));
    }
  } catch {
    return false;
  }
  return isSafePublicUrlSyntax(raw);
}

/**
 * Fetch `url`. Throws when an address is refused, the response is too large, the deadline for the
 * whole request passes, or the redirect limit is hit. HTTP error statuses are returned, not thrown.
 */
export async function fetchPublicUrl(
  url: string,
  options: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {}
): Promise<PublicFetchResult> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isFetchablePublicUrl(current)) throw new Error('Address is not a public web address');
    const res = await axios.get(current, {
      ...SAFE_PUBLIC_AXIOS_OPTIONS,
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      signal,
      headers: options.headers,
      responseType: 'arraybuffer',
      validateStatus: () => true,
    });
    const location = res.headers?.['location'];
    if ([301, 302, 303, 307, 308].includes(res.status) && location) {
      current = new URL(String(location), current).href;
      continue;
    }
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      contentType: String(res.headers?.['content-type'] ?? ''),
      body: Buffer.from(res.data ?? ''),
    };
  }
  throw new Error('Too many redirects');
}
