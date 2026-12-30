/**
 * searchEngineAddress.ts: whether an address really belongs to a search engine, the way Google, Bing, Apple, Yandex and
 * Yahoo say to check it: the name registered for the address is in their domain, and that name points back to the address.
 * What a request calls itself proves nothing. Asked only before an address is blocked.
 */
import { resolve4, resolve6, reverse } from 'dns/promises';
import net from 'net';

// googleusercontent.com is left out: rented servers have names there too.
const ENGINE_HOST = /\.(googlebot\.com|google\.com|search\.msn\.com|applebot\.apple\.com|yandex\.(ru|net|com)|crawl\.yahoo\.net|duckduckgo\.com|baidu\.(com|jp))$/i;
const TIMEOUT_MS = 4000;

/** One spelling per address, so ::ffff:192.0.2.1 and 192.0.2.1 compare equal, and so do two ways to write an IPv6 one. */
function plain(ip: string): string {
  const v4 = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  return net.isIPv6(v4) ? new URL(`http://[${v4}]`).hostname : v4;
}

async function check(ip: string): Promise<boolean> {
  const hosts = (await reverse(ip)).filter((host) => ENGINE_HOST.test(host)).slice(0, 3);
  for (const host of hosts) {
    const addresses: string[] = await (net.isIPv6(ip) ? resolve6(host) : resolve4(host));
    if (addresses.some((address) => plain(address) === plain(ip))) return true;
  }
  return false;
}

/** False when it is not one, or when the name service gave no answer in time. Never throws. */
export async function isSearchEngineAddress(rawIp: string): Promise<boolean> {
  const ip = rawIp.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!net.isIP(ip)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), TIMEOUT_MS);
  });
  try {
    return await Promise.race([check(ip).catch(() => false), late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
