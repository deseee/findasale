/**
 * Every eBay route that spends the allowance shared by all sellers (eBay calls a day, AI calls a day) has a limit per
 * user, placed after sign-in and before the handler. No network, no database.
 */
const mockRefresh = jest.fn();
const mockSearch = jest.fn();
const mockNamed = (name: string) => Object.defineProperty((_req: any, _res: any, next: any) => next && next(), 'name', { value: name });

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../middleware/auth', () => ({ authenticate: mockNamed('authenticate'), requireOrganizer: mockNamed('requireOrganizer') }));
jest.mock('../middleware/rateLimitShared', () => ({ createRateLimitStore: () => undefined }));
jest.mock('../controllers/ebayController', () => new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : mockNamed(String(k))) }));
jest.mock('../controllers/ebayShippingPresetController', () => new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : mockNamed(String(k))) }));
jest.mock('../jobs/ebaySoldSyncCron', () => ({ syncSoldItemsForOrganizer: jest.fn() }));
jest.mock('../services/ebayPublishService', () => ({ ebayFetch: jest.fn() }));
jest.mock('../services/ebayHttp', () => ({ getEbayAccessToken: async () => 'app', refreshEbayAccessToken: (...a: any[]) => mockRefresh(...a) }));
jest.mock('../services/ebayTaxonomyService', () => ({
  getAspectsForCategory: jest.fn(), suggestIdentifiersFromItem: jest.fn(), suggestCategories: jest.fn(),
  searchCatalogProduct: (...a: any[]) => mockSearch(...a),
}));

import ebayRoutes from '../routes/ebay';
import ebayTaxonomyRoutes from '../routes/ebayTaxonomy';

const handlersOf = (router: any, method: string, path: string): any[] => {
  const layer = router.stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  return layer.route.stack.map((l: any) => l.handle);
};
const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined, setHeader: () => undefined, on: () => undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = res.send = (b: unknown) => { res.body = b; return res; };
  return res;
};
/** Calls until refused; the number that got through. */
async function allowance(limiter: any, userId: string, stopAt = 400): Promise<number> {
  for (let n = 0; n < stopAt; n++) {
    const res = makeRes();
    let passed = false;
    await limiter({ user: { id: userId }, ip: '192.0.2.1', headers: {}, app: { get: () => undefined } }, res, () => { passed = true; });
    if (!passed) {
      expect(res.statusCode).toBe(429);
      return n;
    }
  }
  return stopAt;
}

describe('eBay route limits', () => {
  it.each([
    [ebayRoutes, 'get', '/setup-data', 150],
    [ebayRoutes, 'post', '/shipping-preview', 200],
    [ebayRoutes, 'post', '/sync-policies', 20],
    [ebayTaxonomyRoutes, 'get', '/taxonomy/suggest', 300],
    [ebayTaxonomyRoutes, 'post', '/suggest/identifiers', 50],
  ])('limit per user (%#)', async (router, method, path, max) => {
    const handlers = handlersOf(router, method as string, path as string);
    expect(handlers[0].name).toBe('authenticate');
    const limiter = handlers[handlers.length - 2];
    expect(await allowance(limiter, 'user_1')).toBe(max);
    expect(await allowance(limiter, 'user_2', 1)).toBe(1); // another user is not affected
  });

  it('routes that draw on the same allowance share one limiter', () => {
    const limiterOf = (router: any, method: string, path: string) => handlersOf(router, method, path).slice(-2)[0];
    const sync = limiterOf(ebayRoutes, 'post', '/sync-policies');
    for (const [m, p] of [['get', '/sync-sold'], ['get', '/sync-ended-listings'], ['post', '/import-inventory']]) expect(limiterOf(ebayRoutes, m, p)).toBe(sync);
    expect(limiterOf(ebayRoutes, 'get', '/organizer/check-policies')).toBe(limiterOf(ebayRoutes, 'get', '/setup-data'));
    const lookup = limiterOf(ebayTaxonomyRoutes, 'get', '/taxonomy/suggest');
    for (const p of ['/taxonomy/aspects/:categoryId', '/catalog/search', '/listing-debug/:itemId', '/inventory-debug/:itemId']) expect(limiterOf(ebayTaxonomyRoutes, 'get', p)).toBe(lookup);
  });

  it('catalog search uses the shared token refresh, for the signed-in seller only', async () => {
    mockRefresh.mockResolvedValue('tok');
    mockSearch.mockResolvedValue([]);
    const handler = handlersOf(ebayTaxonomyRoutes, 'get', '/catalog/search').slice(-1)[0];
    const res = makeRes();
    await handler({ user: { id: 'u', organizer: { id: 'org_1' } }, query: { upc: '012345678905', organizerId: 'org_2' } }, res);
    expect(mockRefresh).toHaveBeenCalledWith('org_1');
    expect(mockSearch).toHaveBeenCalledWith('tok', { upc: '012345678905' });
    expect(res.body).toEqual({ results: [] });
  });
});
