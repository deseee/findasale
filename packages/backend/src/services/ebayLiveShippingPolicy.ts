/**
 * Confirms which shipping (fulfillment) policy a LIVE eBay listing is really using.
 *
 * The Inventory API offer is not proof: when eBay rejects a revision of a published offer (HTTP 400), the offer can
 * still hold the new fulfillmentPolicyId while the live listing keeps the old one. Only the listing itself
 * (Trading API GetItem, a read) says what a buyer is charged.
 */
import { ebayProxyHeaders, ebayProxyUrl } from './ebayHttp';
import { isEbayRateLimited, trackEbayCall } from '../lib/ebayRateLimiter';
import { SHIPPING_NOT_LIVE_MESSAGE, SHIPPING_UNCONFIRMED_MESSAGE } from '../lib/ebayLiveShippingMessages';

export type LivePolicyCheck =
  | { state: 'match' }
  | { state: 'mismatch'; liveProfileId: string }
  | { state: 'unverified'; reason: string };

async function readOnce(accessToken: string, listingId: string, policyId: string): Promise<LivePolicyCheck> {
  if (isEbayRateLimited()) return { state: 'unverified', reason: 'rate-limited' };
  try {
    const res = await fetch(ebayProxyUrl('/ws/api.dll'), {
      method: 'POST',
      headers: {
        'X-EBAY-API-CALL-NAME': 'GetItem',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID || '',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml',
        ...ebayProxyHeaders(),
      },
      body: `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${listingId}</ItemID>
  <DetailLevel>ReturnAll</DetailLevel>
</GetItemRequest>`,
    });
    trackEbayCall();
    if (!res.ok) return { state: 'unverified', reason: `HTTP ${res.status}` };
    const xml = await res.text();
    const ack = xml.match(/<Ack>([^<]*)<\/Ack>/)?.[1];
    if (ack !== 'Success' && ack !== 'Warning') return { state: 'unverified', reason: `Ack ${ack ?? 'missing'}` };
    const liveProfileId = xml.match(/<SellerShippingProfile>[\s\S]*?<ShippingProfileID>\s*(\d+)\s*<\/ShippingProfileID>/)?.[1];
    if (!liveProfileId) return { state: 'unverified', reason: 'no shipping policy on the listing' };
    return liveProfileId === policyId ? { state: 'match' } : { state: 'mismatch', liveProfileId };
  } catch (err) {
    return { state: 'unverified', reason: (err as Error).message };
  }
}

/** Reads the live listing and compares its shipping policy. One short retry covers eBay's propagation delay. */
export async function checkLiveShippingPolicy(
  accessToken: string,
  listingId: string,
  policyId: string,
  opts: { attempts?: number; delayMs?: number } = {}
): Promise<LivePolicyCheck> {
  const attempts = opts.attempts ?? 2;
  const delayMs = opts.delayMs ?? 1500;
  let result = await readOnce(accessToken, listingId, policyId);
  for (let i = 1; i < attempts && result.state !== 'match'; i++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await readOnce(accessToken, listingId, policyId);
  }
  return result;
}

/** null when eBay shows the requested policy, otherwise the code and plain message to report. */
export function liveShippingProblem(check: LivePolicyCheck): { code: string; message: string } | null {
  if (check.state === 'match') return null;
  return check.state === 'mismatch'
    ? { code: 'SHIPPING_NOT_LIVE', message: SHIPPING_NOT_LIVE_MESSAGE }
    : { code: 'SHIPPING_UNCONFIRMED', message: SHIPPING_UNCONFIRMED_MESSAGE };
}
