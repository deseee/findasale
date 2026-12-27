/**
 * A re-push reports success only when the LIVE eBay listing shows the requested shipping policy. A rejected or
 * ineffective offer update is a failure, even though the offer itself can already hold the new policy id.
 *
 * Everything external is a jest mock. No network, no database, no eBay call.
 */

const mockPrisma: any = {
  item: { findUnique: jest.fn(), update: jest.fn() },
  organizer: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  sale: { findUnique: jest.fn() },
};
const mockRefresh = jest.fn();
const mockCheckFee = jest.fn();
const mockResolveIsbn = jest.fn();
const mockCoin = jest.fn();
const mockNeverShippable = jest.fn();
const mockEnsureCalculated = jest.fn();
const mockEnsureFlat = jest.fn();
const mockClassify = jest.fn();
const mockFetch = jest.fn();

jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/ebayHttp', () => ({
  ebayProxyUrl: (p: string) => p,
  ebayProxyHeaders: () => ({}),
  ebayUserHeaders: () => ({}),
  getEbayAccessToken: async () => 'app-token',
  refreshEbayAccessToken: (...a: any[]) => mockRefresh(...a),
  getEbayNotificationPublicKey: jest.fn(),
}));
jest.mock('../lib/ebayListingFeeCheck', () => ({ checkEbayListingFee: (...a: any[]) => mockCheckFee(...a) }));
jest.mock('../services/ebayLiveListingsService', () => ({
  fetchLiveEbayListings: jest.fn(),
  itemIdFromFasSku: jest.fn(),
  lookupOfferIdForSku: jest.fn(),
}));
jest.mock('../lib/ebayInsertionsQuotaTracker', () => ({ recordFreeEbayInsertion: jest.fn() }));
jest.mock('../services/ebayPublishService', () => ({
  getAcceptedConditionsForCategory: jest.fn(),
  ensureConditionValidForCategory: jest.fn(),
  getRequiredAspectsForCategory: jest.fn(),
  resolveCoinConditionOverride: (...a: any[]) => mockCoin(...a),
  ebayPublishWithSelfHeal: jest.fn(),
  toConditionDescriptorPayload: jest.fn(),
}));
jest.mock('../services/productEnrichment', () => ({ resolveBookIsbn: (...a: any[]) => mockResolveIsbn(...a) }));
jest.mock('../utils/cloudinaryWatermark', () => ({
  getWatermarkedUrl: (u: string) => u,
  getWatermarkedUrlWithQR: (u: string) => u,
  ensureQrCodeAsset: jest.fn(),
}));
jest.mock('../utils/watermarkPolicy', () => ({ canRemoveWatermark: () => false }));
jest.mock('../utils/ebayShippingClassifier', () => ({ classifyEbayShipping: (...a: any[]) => mockClassify(...a) }));
jest.mock('../lib/socket', () => ({ getIO: jest.fn() }));
jest.mock('../lib/ebayRateLimiter', () => ({
  isEbayRateLimited: () => false,
  trackEbayCall: jest.fn(),
  getEbayRateLimitStatus: () => ({ callCount: 0, limit: 5000 }),
}));
jest.mock('../lib/aiCostTracker', () => ({
  canCallEbayPriceComps: async () => true,
  trackEbayPriceComps: async () => undefined,
}));
jest.mock('../utils/ebayPolicyParser', () => ({ parseWeightTiers: jest.fn(), classifyPolicy: jest.fn() }));
jest.mock('../config/ebayCategories', () => ({ domainToL1: jest.fn() }));
jest.mock('../services/ebayCalculatedPolicyService', () => ({
  ensureCalculatedFulfillmentPolicy: (...a: any[]) => mockEnsureCalculated(...a),
  ensureCalculatedPolicyWithHandling: (...a: any[]) => mockEnsureCalculated(...a),
}));
jest.mock('../services/ebayFlatRatePolicyService', () => ({ ensureFvfFlatRatePolicy: (...a: any[]) => mockEnsureFlat(...a) }));
jest.mock('../services/ebayRateEstimateService', () => ({
  computeCheapestForOrigin: jest.fn(),
  classifyPackageSurchargeTrigger: jest.fn(),
  USPS_RATE_EFFECTIVE_DATE: 'x',
  UPS_RATE_EFFECTIVE_DATE: 'x',
  FEDEX_RATE_EFFECTIVE_DATE: 'x',
  ShippingHardBlockError: class ShippingHardBlockError extends Error {},
  EBAY_STANDARD_ENVELOPE_MAX_WEIGHT_OZ: 3,
  EBAY_STANDARD_ENVELOPE_MAX_PRICE_USD: 20,
}));
jest.mock('../services/ebayShippingResolver', () => ({ resolveItemShipping: jest.fn() }));
jest.mock('../services/ebayNetProceedsService', () => ({ computeNetProceeds: jest.fn(), suggestPriceForMargin: jest.fn() }));
jest.mock('../services/ebayPackageEstimateService', () => ({
  estimatePackageProfile: jest.fn(),
  isNeverShippableItem: (...a: any[]) => mockNeverShippable(...a),
}));
jest.mock('../services/ebayCatalogLookup', () => ({ modelTokenFrom: () => null }));
jest.mock('../services/ebayStoreSubscriptionService', () => ({ fetchAndCacheEbayStoreSubscription: jest.fn() }));
jest.mock('../utils/csvSafe', () => ({ csvCell: (v: unknown) => String(v) }));

import { applyFulfillmentPolicyToOffer } from '../controllers/ebayController';
import { checkLiveShippingPolicy, liveShippingProblem } from '../services/ebayLiveShippingPolicy';
import { classifyShippingResync } from '../services/ebayItemPushService';

const getItemXml = (profileId: string) =>
  `<GetItemResponse><Ack>Success</Ack><Item><SellerProfiles><SellerShippingProfile><ShippingProfileID>${profileId}</ShippingProfileID></SellerShippingProfile></SellerProfiles></Item></GetItemResponse>`;

const response = (status: number, body: string) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
  json: async () => JSON.parse(body),
});

const offer = (policyId: string) => ({
  offerId: 'offer_1',
  status: 'PUBLISHED',
  listing: { listingId: '111', listingStatus: 'ACTIVE' },
  listingPolicies: { fulfillmentPolicyId: policyId },
});

/** Offer GET and PUT plus the listing read, with the live listing on `liveProfile`. */
function arrange(opts: { offerPolicy: string; liveProfile: string; putStatus?: number; putBody?: string }): string[] {
  const calls: string[] = [];
  mockFetch.mockImplementation(async (url: string, init: any = {}) => {
    const method = init.method || 'GET';
    if (String(url).includes('api.dll')) {
      calls.push('GETITEM');
      return response(200, getItemXml(opts.liveProfile));
    }
    calls.push(method);
    if (method === 'PUT') return response(opts.putStatus ?? 204, opts.putBody ?? '');
    return response(200, JSON.stringify(offer(opts.offerPolicy)));
  });
  return calls;
}

const realFetch = global.fetch;
beforeAll(() => {
  (global as any).fetch = mockFetch;
});
afterAll(() => {
  (global as any).fetch = realFetch;
});
beforeEach(() => {
  mockFetch.mockReset();
});

describe('applyFulfillmentPolicyToOffer on a published offer', () => {
  it('reports the eBay error when the offer update is rejected', async () => {
    arrange({
      offerPolicy: '200',
      liveProfile: '200',
      putStatus: 400,
      putBody: JSON.stringify({ errors: [{ errorId: 25002, message: 'Please provide a valid Shipping Package type.' }] }),
    });
    const out = await applyFulfillmentPolicyToOffer('offer_1', '100', 'tok');
    expect(out).toMatchObject({ success: false, error: 'OFFER_PUT_FAILED', detail: 'Please provide a valid Shipping Package type.' });
    expect(classifyShippingResync({ changed: false, reason: out.error, detail: out.detail })).toMatchObject({
      kind: 'fail',
      code: 'OFFER_PUT_FAILED',
      message: expect.stringContaining('Please provide a valid Shipping Package type.'),
    });
  });

  it('succeeds once the live listing shows the new policy', async () => {
    const calls = arrange({ offerPolicy: '200', liveProfile: '100' });
    const out = await applyFulfillmentPolicyToOffer('offer_1', '100', 'tok');
    expect(out.success).toBe(true);
    expect(calls).toEqual(['GET', 'PUT', 'GETITEM']);
  });

  it('sends the update again, and fails, when the offer holds the policy but the listing does not', async () => {
    const calls = arrange({ offerPolicy: '100', liveProfile: '200' });
    const out = await applyFulfillmentPolicyToOffer('offer_1', '100', 'tok');
    expect(out).toMatchObject({ success: false, error: 'SHIPPING_NOT_LIVE' });
    expect(calls).toContain('PUT');
  }, 15000);

  it('makes no update when offer and listing already agree', async () => {
    const calls = arrange({ offerPolicy: '100', liveProfile: '100' });
    const out = await applyFulfillmentPolicyToOffer('offer_1', '100', 'tok');
    expect(out.success).toBe(true);
    expect(calls).toEqual(['GET', 'GETITEM']);
  });
});

describe('checkLiveShippingPolicy', () => {
  it('retries once, so a delayed change still counts', async () => {
    mockFetch.mockResolvedValueOnce(response(200, getItemXml('200'))).mockResolvedValueOnce(response(200, getItemXml('100')));
    expect(await checkLiveShippingPolicy('tok', '111', '100', { delayMs: 0 })).toEqual({ state: 'match' });
  });

  it('is unverified, not a success, when the listing cannot be read', async () => {
    mockFetch.mockResolvedValue(response(500, ''));
    const check = await checkLiveShippingPolicy('tok', '111', '100', { delayMs: 0 });
    expect(check.state).toBe('unverified');
    expect(liveShippingProblem(check)).toMatchObject({ code: 'SHIPPING_UNCONFIRMED' });
  });
});
