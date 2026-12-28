/**
 * What comes in from eBay: the inventory import, the ended-listing check and the order notifications. Everything the
 * controller touches is a jest mock. No network, no database, no eBay call.
 */
import crypto from 'crypto';

const mockPrisma: any = {
  item: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  organizer: { findUnique: jest.fn() },
  sale: { findFirst: jest.fn() },
  ebayConnection: { findUnique: jest.fn(), update: jest.fn() },
  notification: { create: jest.fn() },
};
const mockKey = jest.fn();
const mockLive = jest.fn();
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
  getEbayNotificationPublicKey: (...a: any[]) => mockKey(...a),
}));
jest.mock('../lib/ebayListingFeeCheck', () => ({ checkEbayListingFee: (...a: any[]) => mockCheckFee(...a) }));
jest.mock('../services/ebayLiveListingsService', () => ({
  fetchLiveEbayListings: (...a: any[]) => mockLive(...a),
  itemIdFromFasSku: (sku: string | null) => (sku?.startsWith('FAS-') ? sku.slice(4).split(' ')[0] : null),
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

jest.mock('../lib/publishGate', () => ({ userCanPublish: async () => true, emailNotVerifiedBody: () => ({}) }));

import { handleEbayNotification, importInventoryFromEbay, payloadFieldNames, syncEndedListingsForOrganizer } from '../controllers/ebayController';

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}

let logs: string[];
beforeEach(() => {
  Object.values(mockPrisma).forEach((m: any) => Object.values(m).forEach((fn: any) => fn.mockReset()));
  mockRefresh.mockReset().mockResolvedValue('tok');
  mockKey.mockReset();
  mockLive.mockReset().mockResolvedValue({ listings: [], complete: true });
  mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'org1', userId: 'user1' });
  mockPrisma.ebayConnection.findUnique.mockResolvedValue({ organizerId: 'org1', accessToken: 'tok', ebayUserId: 'seller' });
  mockPrisma.sale.findFirst.mockResolvedValue({ id: 'container' });
  mockPrisma.item.findFirst.mockResolvedValue(null);
  mockPrisma.item.findMany.mockResolvedValue([]);
  mockPrisma.item.create.mockResolvedValue({ id: 'new' });
  mockPrisma.item.updateMany.mockResolvedValue({ count: 1 });
  logs = [];
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());

describe('importInventoryFromEbay quantities', () => {
  const runImport = async (inventoryItems: any[], tradingItems: string) => {
    (global as any).fetch = jest.fn(async (url: string) => {
      const path = decodeURIComponent(url);
      if (path.includes('/ws/api.dll')) {
        const xml = `<R><Ack>Success</Ack><ActiveList><ItemArray>${tradingItems}</ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></ActiveList></R>`;
        return { ok: true, status: 200, text: async () => xml };
      }
      if (path.includes('/offer?sku=')) return { ok: true, status: 200, json: async () => ({ offers: [{ listing: { listingId: '900' } }] }) };
      return { ok: true, status: 200, json: async () => ({ inventoryItems }) };
    });
    const res = makeRes();
    await importInventoryFromEbay({ user: { id: 'user1' } } as any, res);
    return res;
  };
  const created = () => mockPrisma.item.create.mock.calls.map((c: any[]) => c[0].data);

  it('a partly sold listing comes in with the units that are left, not its original total', async () => {
    await runImport([], '<Item><ItemID>101</ItemID><Title>Mugs</Title><Quantity>5</Quantity><QuantityAvailable>2</QuantityAvailable><SellingStatus><QuantitySold>3</QuantitySold></SellingStatus></Item>');
    expect(created()).toHaveLength(1);
    expect(created()[0]).toMatchObject({ ebayListingId: '101', stockTotal: 2, ebayQuantityAvailable: 2 });
  });

  it('without a remaining count the sold units are taken off the total', async () => {
    await runImport([], '<Item><ItemID>102</ItemID><Title>Mugs</Title><Quantity>5</Quantity><SellingStatus><QuantitySold>3</QuantitySold></SellingStatus></Item>');
    expect(created()[0].stockTotal).toBe(2);
  });

  it('an eBay inventory item with nothing left is not put up for sale', async () => {
    const stock = (quantity: number) => ({ availability: { shipToLocationAvailability: { quantity } } });
    const res = await runImport([
      { sku: 'A1', product: { title: 'Sold vase' }, ...stock(0) },
      { sku: 'A2', product: { title: 'Vase' }, ...stock(3) },
    ], '');
    expect(created().map((d: any) => [d.title, d.stockTotal])).toEqual([['Vase', 3]]);
    expect(res.body).toMatchObject({ imported: 1, skipped: 1 });
  });
});

describe('syncEndedListingsForOrganizer', () => {
  it('does not unlink an item that was listed again while the check was running', async () => {
    mockPrisma.item.findMany.mockResolvedValue([{ id: 'i1', title: 'Lamp', ebayListingId: '101', saleId: null }]);
    mockPrisma.item.updateMany.mockResolvedValue({ count: 0 });
    (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => '<R><Ack>Success</Ack><ListingStatus>Ended</ListingStatus></R>' }));
    const out = await syncEndedListingsForOrganizer('org1');
    expect(mockPrisma.item.updateMany.mock.calls[0][0].where).toEqual({ id: 'i1', ebayListingId: '101' });
    expect(out.ended).toBe(0);
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
  });
});

describe('handleEbayNotification', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const payload = Buffer.from(JSON.stringify({
    metadata: { topic: 'ORDER_CONFIRMATION' },
    data: { orderId: '12-3', buyer: { fullName: 'Pat Example', addressLine1: '1 Example Street' }, lineItems: [{ lineItemId: '9' }] },
  }));
  const send = async (header: unknown, body = payload) => {
    const res = makeRes();
    const value = Buffer.from(JSON.stringify(header)).toString('base64');
    await handleEbayNotification({ body, header: () => value } as any, res);
    return res;
  };
  const sign = (body: Buffer) => crypto.sign('sha1', body, { key: privateKey, dsaEncoding: 'der' }).toString('base64');

  it('logs the field names of a signed order, never the buyer', async () => {
    mockKey.mockResolvedValue(pem);
    const res = await send({ kid: 'a1b2-c3', signature: sign(payload) });
    expect(res.statusCode).toBe(200);
    const out = logs.join('\n');
    expect(out).toContain('addressLine1');
    expect(out).not.toContain('Pat Example');
    expect(out).not.toContain('1 Example Street');
    expect(out).not.toContain('12-3');
  });

  it('refuses a changed body, and a key id that is not one without looking it up', async () => {
    mockKey.mockResolvedValue(pem);
    expect((await send({ kid: 'a1b2-c3', signature: sign(payload) }, Buffer.from('{}'))).statusCode).toBe(412);
    mockKey.mockClear();
    for (const kid of ['a/b', 'a b', 'x'.repeat(200), 5, { a: 1 }]) expect((await send({ kid, signature: 'AA==' })).statusCode).toBe(412);
    expect(mockKey).not.toHaveBeenCalled();
  });

  it('payloadFieldNames keeps the shape only', () => {
    expect(payloadFieldNames({ a: 'x', b: [{ c: 1 }, { c: 2 }], d: null })).toEqual({ a: 'string', b: [{ c: 'number' }], d: 'object' });
  });
});
