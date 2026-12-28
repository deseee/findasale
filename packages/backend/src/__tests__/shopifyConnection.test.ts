/**
 * Shopify (controllers/shopifyController.ts, services/shopifyService.ts): the access token is stored encrypted and never
 * logged, plain tokens from before still work, and an item is pushed only when it is for sale and not listed yet.
 */
process.env.SOCIAL_TOKEN_ENC_KEY = '11'.repeat(32);

const mockPost = jest.fn();
const mockCreate = jest.fn((..._a: unknown[]) => ({ post: (...a: unknown[]) => mockPost(...a) }));
const mockPrisma: any = {
  organizer: { findUnique: jest.fn(), update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
  item: { findUnique: jest.fn() },
  shopifyListing: { findUnique: jest.fn(), upsert: jest.fn(), count: jest.fn(async () => 0) },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('axios', () => ({ __esModule: true, default: { create: (...a: unknown[]) => mockCreate(...a) } }));
jest.mock('../services/bulkLot/bulkLotExportFilter', () => ({ marketplaceLotRefusal: jest.fn(async () => null) }));

import { connectShopify, disconnectShopifyAccount, getShopifyConnectionStatus, pushItemAction } from '../controllers/shopifyController';
import { getShopifyClient } from '../services/shopifyService';
import { decryptToken, encryptToken } from '../utils/tokenCrypto';

const TOKEN = 'shop-token-for-tests';
const organizer = (extra: Record<string, unknown> = {}): any => ({
  id: 'org1', businessName: 'Biz', subscriptionTier: 'TEAMS', shopifyEnabled: true, shopifyShopDomain: 'x.myshopify.com', shopifyAccessToken: encryptToken(TOKEN), ...extra,
});
const item = (extra: Record<string, unknown> = {}) => ({
  id: 'i1', organizerId: 'org1', sale: null, status: 'AVAILABLE', draftStatus: 'PUBLISHED', title: 'T', price: 5, tags: [], photos: [], photoUrls: [],
  stockTotal: null, stockSold: 0, listingType: 'FIXED', ...extra,
});
const call = async (handler: any, extra: Record<string, unknown> = {}) => {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ user: { id: 'u1' }, params: { itemId: 'i1' }, body: {}, ...extra }, res);
  return res;
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const sentToken = () => (mockCreate.mock.calls[0][0] as any).headers['X-Shopify-Access-Token'];
let logged: string;

beforeEach(() => {
  jest.clearAllMocks();
  logged = '';
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation((...a: unknown[]) => { logged += `${require('util').inspect(a, { depth: 8 })}\n`; });
  }
  mockPrisma.organizer.findUnique.mockResolvedValue(organizer());
  mockPrisma.item.findUnique.mockResolvedValue(item());
  mockPrisma.shopifyListing.findUnique.mockResolvedValue(null);
  mockPrisma.shopifyListing.upsert.mockResolvedValue({ shopifyProductId: '1', shopifyVariantId: '2' });
  mockPost.mockReset().mockResolvedValue({ data: { product: { id: 1, variants: [{ id: 2 }] } } });
});
afterEach(() => jest.restoreAllMocks());

describe('the access token', () => {
  it('is stored encrypted on connect', async () => {
    mockPrisma.organizer.update.mockResolvedValueOnce({ shopifyEnabled: true, shopifyShopDomain: 'x.myshopify.com' });
    const res = await call(connectShopify, { body: { accessToken: TOKEN, shopDomain: 'x.myshopify.com' } });
    expect(res.statusCode).toBe(200);
    const stored = mockPrisma.organizer.update.mock.calls[0][0].data.shopifyAccessToken;
    expect(stored).toMatch(/^enc:v1:/);
    expect(decryptToken(stored)).toBe(TOKEN);
  });

  it('is decrypted for the request', async () => {
    getShopifyClient(organizer());
    await settle();
    expect(sentToken()).toBe(TOKEN);
    expect(mockPrisma.organizer.updateMany).not.toHaveBeenCalled();
  });

  it('a plain one from before works and is encrypted the first time it is used', async () => {
    getShopifyClient(organizer({ shopifyAccessToken: TOKEN }));
    await settle();
    expect(sentToken()).toBe(TOKEN);
    const { where, data } = mockPrisma.organizer.updateMany.mock.calls[0][0];
    expect(where).toEqual({ id: 'org1', shopifyAccessToken: TOKEN });
    expect(decryptToken(data.shopifyAccessToken)).toBe(TOKEN);
  });
});

it('disconnect and status work after leaving TEAMS; connecting and pushing do not', async () => {
  mockPrisma.organizer.findUnique.mockResolvedValue(organizer({ subscriptionTier: 'SIMPLE' }));
  expect((await call(disconnectShopifyAccount)).statusCode).toBe(200);
  expect(mockPrisma.organizer.update.mock.calls[0][0].data).toMatchObject({ shopifyAccessToken: null, shopifyEnabled: false });
  expect((await call(getShopifyConnectionStatus)).body).toMatchObject({ connected: true, shopDomain: 'x.myshopify.com' });
  expect((await call(connectShopify, { body: { accessToken: TOKEN, shopDomain: 'x.myshopify.com' } })).statusCode).toBe(403);
  expect((await call(pushItemAction)).statusCode).toBe(403);
});

describe('pushing an item', () => {
  it.each([
    ['a draft', { draftStatus: 'DRAFT' }, 'ITEM_NOT_PUBLISHED'],
    ['a sold item', { status: 'SOLD' }, 'ITEM_NOT_AVAILABLE'],
  ])('%s is refused', async (_name, extra, code) => {
    mockPrisma.item.findUnique.mockResolvedValue(item(extra));
    const res = await call(pushItemAction);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe(code);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('one already listed is refused, one taken down earlier is not', async () => {
    mockPrisma.shopifyListing.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    expect((await call(pushItemAction)).body.code).toBe('ALREADY_LISTED');
    mockPrisma.shopifyListing.findUnique.mockResolvedValue({ status: 'REMOVED' });
    expect((await call(pushItemAction)).statusCode).toBe(200);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('two clicks make one product', async () => {
    const codes = (await Promise.all([call(pushItemAction), call(pushItemAction)])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([200, 409]);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('an unexpected failure answers the fixed message, and neither the answer nor the log holds the token', async () => {
    mockPost.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 500'), {
        config: { headers: { 'X-Shopify-Access-Token': TOKEN } }, response: { status: 500, data: {}, config: { headers: { 'X-Shopify-Access-Token': TOKEN } } },
      }),
    );
    const res = await call(pushItemAction);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to push item to Shopify' });
    expect(logged).toContain('HTTP 500');
    expect(logged).not.toContain(TOKEN);
  });

  it('a refusal the organizer can act on keeps its words', async () => {
    mockPost.mockRejectedValue({ response: { status: 422, data: { errors: { title: ['is too long'] } } } });
    const res = await call(pushItemAction);
    expect(res.statusCode).toBe(422);
    expect(res.body.message).toBe('Shopify rejected this item: title: is too long');
  });
});
