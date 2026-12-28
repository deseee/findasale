/**
 * Connecting an eBay account: the browser that comes back from eBay must be the one that started, and connecting a
 * different eBay account drops what was read from the previous one. The tokens are stored in the form the setting asks for
 * and never appear in an answer or a log line. Everything is mocked: no network, no database.
 */
process.env.SOCIAL_TOKEN_ENC_KEY = '11'.repeat(32);

const mockPrisma: any = {
  organizer: { findUnique: jest.fn(), update: jest.fn() },
  ebayConnection: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
  sale: { findFirst: jest.fn(async () => null) },
};
const mockFetch = jest.fn();

jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/ebayHttp', () => ({
  ebayProxyUrl: (p: string) => p,
  ebayProxyHeaders: () => ({}),
  ebayUserHeaders: () => ({}),
  getEbayAccessToken: async () => null,
  refreshEbayAccessToken: jest.fn(),
  getEbayNotificationPublicKey: jest.fn(),
}));
jest.mock('../lib/ebayListingFeeCheck', () => ({ checkEbayListingFee: jest.fn() }));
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
  resolveCoinConditionOverride: jest.fn(),
  ebayPublishWithSelfHeal: jest.fn(),
  toConditionDescriptorPayload: jest.fn(),
}));
jest.mock('../services/productEnrichment', () => ({ resolveBookIsbn: jest.fn() }));
jest.mock('../utils/cloudinaryWatermark', () => ({
  getWatermarkedUrl: (u: string) => u,
  getWatermarkedUrlWithQR: (u: string) => u,
  ensureQrCodeAsset: jest.fn(),
}));
jest.mock('../utils/watermarkPolicy', () => ({ canRemoveWatermark: () => false }));
jest.mock('../utils/ebayShippingClassifier', () => ({ classifyEbayShipping: jest.fn() }));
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
  ensureCalculatedFulfillmentPolicy: jest.fn(),
  ensureCalculatedPolicyWithHandling: jest.fn(),
}));
jest.mock('../services/ebayFlatRatePolicyService', () => ({ ensureFvfFlatRatePolicy: jest.fn() }));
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
  isNeverShippableItem: jest.fn(),
}));
jest.mock('../services/ebayCatalogLookup', () => ({ modelTokenFrom: () => null }));
jest.mock('../services/ebayStoreSubscriptionService', () => ({ fetchAndCacheEbayStoreSubscription: async () => undefined }));
jest.mock('../utils/csvSafe', () => ({ csvCell: (v: unknown) => String(v) }));

import { checkEbayConnection, connectEbayAccount, disconnectEbay, ebayOAuthCallback, EBAY_CONNECT_COOKIE } from '../controllers/ebayController';
import { decryptToken, encryptToken } from '../utils/tokenCrypto';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined, location: undefined, cookies: {} as Record<string, any>, cleared: [] as string[] };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.redirect = (u: string) => { res.location = u; return res; };
  res.cookie = (name: string, value: string, options: unknown) => { res.cookies[name] = { value, options }; return res; };
  res.clearCookie = (name: string) => { res.cleared.push(name); return res; };
  return res;
};

const env = { ...process.env };
const realFetch = (global as any).fetch;
const tokenCalls = () => mockFetch.mock.calls.filter((c: any[]) => String(c[0]).includes('oauth2/token')).length;

async function start() {
  const res = makeRes();
  await connectEbayAccount({ user: { id: 'user_1' } } as any, res);
  return { state: new URL(res.body.redirectUrl).searchParams.get('state') as string, cookie: res.cookies[EBAY_CONNECT_COOKIE] };
}
const comeBack = async (query: Record<string, string>, cookies: Record<string, string> = {}) => {
  const res = makeRes();
  await ebayOAuthCallback({ query, cookies } as any, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  Object.assign(process.env, {
    JWT_SECRET: 'test-secret', EBAY_CLIENT_ID: 'id', EBAY_CLIENT_SECRET: 'secret', EBAY_OAUTH_REDIRECT_URI: 'name', FRONTEND_URL: 'https://site.example.com',
  });
  delete process.env.EBAY_TOKENS_ENCRYPTED;
  mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'org_1' });
  mockPrisma.ebayConnection.findUnique.mockResolvedValue(null);
  mockPrisma.ebayConnection.upsert.mockResolvedValue({});
  mockFetch.mockImplementation(async (url: string) => {
    if (String(url).includes('oauth2/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'a', refresh_token: 'r', expires_in: 7200 }) };
    if (String(url).includes('/identity/v1/user')) return { ok: true, status: 200, json: async () => ({ username: 'seller-b' }) };
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  });
  (global as any).fetch = mockFetch;
});
afterAll(() => {
  (global as any).fetch = realFetch;
  process.env = env;
});

describe('eBay connection: same browser', () => {
  it('starting a connection sets a short-lived cookie scripts cannot read', async () => {
    const { cookie } = await start();
    expect(cookie.value).toMatch(/^[0-9a-f]{32}$/);
    expect(cookie.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', maxAge: 600000 });
  });

  it('completes for the browser that started it', async () => {
    const { state, cookie } = await start();
    const res = await comeBack({ code: 'c', state }, { [EBAY_CONNECT_COOKIE]: cookie.value });
    expect(mockPrisma.ebayConnection.upsert).toHaveBeenCalledTimes(1);
    expect(res.location).toBe('https://site.example.com/organizer/settings?ebay_connected=true');
    expect(res.cleared).toEqual([EBAY_CONNECT_COOKIE]);
  });

  it('without the cookie, hands over to the site address once and uses nothing yet', async () => {
    const { state } = await start();
    const res = await comeBack({ code: 'c+d', state });
    const to = new URL(res.location);
    expect(to.origin + to.pathname).toBe('https://site.example.com/api/ebay/callback');
    expect(Object.fromEntries(to.searchParams)).toEqual({ code: 'c+d', state, handoff: '1' });
    expect(tokenCalls()).toBe(0);
  });

  it('refuses when the cookie is still missing after the handover, or belongs to another start', async () => {
    const { state } = await start();
    const other = await start();
    const missing = await comeBack({ code: 'c', state, handoff: '1' });
    const wrong = await comeBack({ code: 'c', state }, { [EBAY_CONNECT_COOKIE]: other.cookie.value });
    expect([missing.statusCode, wrong.statusCode]).toEqual([400, 400]);
    expect(tokenCalls()).toBe(0);
    expect(mockPrisma.ebayConnection.upsert).not.toHaveBeenCalled();
  });
});

describe('eBay connection: another eBay account', () => {
  const updateFor = async (previousUser: string) => {
    mockPrisma.ebayConnection.findUnique.mockResolvedValue({ ebayUserId: previousUser });
    const { state, cookie } = await start();
    await comeBack({ code: 'c', state }, { [EBAY_CONNECT_COOKIE]: cookie.value });
    return mockPrisma.ebayConnection.upsert.mock.calls[0][0].update;
  };

  it('drops the policies and store level read from the previous account', async () => {
    expect(await updateFor('seller-a')).toMatchObject({
      ebayUserId: 'seller-b', paymentPolicyId: null, fulfillmentPolicyId: null, returnPolicyId: null, calculatedFulfillmentPolicyId: null, freeInsertionsCap: null,
    });
  });

  it('keeps them when the same account reconnects', async () => {
    expect(await updateFor('seller-b')).not.toHaveProperty('paymentPolicyId');
  });
});

describe('eBay connection: the stored tokens', () => {
  const ACCESS = 'v^1.1#access-for-tests';
  const REFRESH = 'v^1.1#refresh-for-tests';
  let logged: string;

  beforeEach(() => {
    logged = '';
    for (const m of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, m).mockImplementation((...a: unknown[]) => { logged += `${require('util').inspect(a, { depth: 8 })}\n`; });
    }
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('oauth2/token')) return { ok: true, status: 200, json: async () => ({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 7200 }) };
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    });
  });
  const connect = async () => {
    const { state, cookie } = await start();
    return comeBack({ code: 'c', state }, { [EBAY_CONNECT_COOKIE]: cookie.value });
  };
  const row = (accessToken: string) => ({ accessToken, refreshToken: accessToken, ebayUserId: 'seller-b', lastErrorMessage: null });
  const connected = (accessToken: string) =>
    mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'org_1', ebaySubscriptionId: 'sub_1', ebayConnection: row(accessToken) });
  const call = async (handler: any) => {
    const res = makeRes();
    await handler({ user: { id: 'user_1' } } as any, res);
    return res;
  };
  const subscriptionDeletes = () => mockFetch.mock.calls.filter((c: any[]) => c[1]?.method === 'DELETE');

  it('are stored as they are while the setting is off', async () => {
    await connect();
    const { create, update } = mockPrisma.ebayConnection.upsert.mock.calls[0][0];
    for (const data of [create, update]) expect(data).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH });
  });

  it('are stored encrypted with the setting on', async () => {
    process.env.EBAY_TOKENS_ENCRYPTED = 'true';
    await connect();
    const { create, update } = mockPrisma.ebayConnection.upsert.mock.calls[0][0];
    for (const data of [create, update]) {
      expect(data.accessToken).toMatch(/^enc:v1:/);
      expect([decryptToken(data.accessToken), decryptToken(data.refreshToken)]).toEqual([ACCESS, REFRESH]);
    }
  });

  it('stay out of the log and the answer when storing them fails', async () => {
    const error = Object.assign(new Error(`Invalid invocation { accessToken: "${ACCESS}", refreshToken: "${REFRESH}" }`), { name: 'PrismaClientValidationError' });
    mockPrisma.ebayConnection.upsert.mockRejectedValue(error);
    const res = await connect();
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: 'Failed to process OAuth callback' });
    expect(logged).toContain('OAuth callback error: PrismaClientValidationError');
    expect(logged).not.toContain('for-tests');
  });

  it('are not part of the connection status', async () => {
    for (const stored of [ACCESS, encryptToken(ACCESS)]) {
      connected(stored);
      const res = await call(checkEbayConnection);
      expect(res.body.connected).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(stored);
      expect(JSON.stringify(res.body)).not.toContain(ACCESS);
    }
  });

  it('disconnecting signs its call to eBay with the token itself, from either form', async () => {
    for (const stored of [ACCESS, encryptToken(ACCESS)]) {
      connected(stored);
      mockFetch.mockClear();
      expect((await call(disconnectEbay)).statusCode).toBe(200);
      expect(subscriptionDeletes()[0][1].headers.Authorization).toBe(`Bearer ${ACCESS}`);
    }
  });

  it('disconnecting still works when the stored token cannot be read, and sends nothing to eBay', async () => {
    connected(`${encryptToken(ACCESS).slice(0, -2)}00`);
    expect((await call(disconnectEbay)).statusCode).toBe(200);
    expect(subscriptionDeletes()).toHaveLength(0);
    expect(mockPrisma.ebayConnection.deleteMany).toHaveBeenCalledTimes(1);
    expect(logged).toContain('could not be decrypted');
  });
});
