/**
 * GET /api/organizers/:id (2026-12-27): the profile of a suspended or deleted account is not public, and the shoppers it
 * names follow the same opt-in rule as every other public list. Express Router is a recording stub.
 */
const mockRoutes: Array<{ method: string; path: string; handlers: any[] }> = [];
jest.mock('express', () => {
  const Router = () => {
    const r: any = {};
    for (const m of ['get', 'post', 'put', 'delete', 'patch', 'use']) {
      r[m] = (path: unknown, ...handlers: any[]) => {
        mockRoutes.push({ method: m, path: String(path), handlers });
        return r;
      };
    }
    return r;
  };
  return { __esModule: true, default: { Router }, Router };
});
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => jest.fn() }));

const mockPrisma: any = {
  organizer: { findUnique: jest.fn(), count: jest.fn() },
  review: { aggregate: jest.fn() },
  follow: { findUnique: jest.fn() },
};
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));

const mockProxyFactory = () => {
  const target: any = { __esModule: true };
  return new Proxy(target, {
    get: (obj, prop) => {
      if (typeof prop === 'symbol') return undefined;
      if (!(prop in obj)) obj[prop] = jest.fn();
      return obj[prop];
    },
  });
};
jest.mock('../middleware/auth', () => mockProxyFactory());
jest.mock('../middleware/rateLimitShared', () => mockProxyFactory());
jest.mock('../middleware/requireTier', () => ({ __esModule: true, requireTier: () => jest.fn() }));
jest.mock('../controllers/csvExportController', () => mockProxyFactory());
jest.mock('../controllers/donationController', () => mockProxyFactory());
jest.mock('../controllers/exportController', () => mockProxyFactory());
jest.mock('../controllers/extensionController', () => mockProxyFactory());
jest.mock('../controllers/labelComposerController', () => mockProxyFactory());
jest.mock('../controllers/performanceController', () => mockProxyFactory());
jest.mock('../controllers/platformStatsController', () => mockProxyFactory());
jest.mock('../controllers/posTiersController', () => mockProxyFactory());
jest.mock('../controllers/printKitController', () => mockProxyFactory());
jest.mock('../controllers/watermarkController', () => mockProxyFactory());
jest.mock('../lib/publicSaleGate', () => ({ __esModule: true, gateSalesForViewer: (sales: any[]) => sales }));
jest.mock('../lib/saleLocationPrivacy', () => mockProxyFactory());
jest.mock('../lib/saleProFeatures', () => mockProxyFactory());
jest.mock('../lib/transactionalEmailService', () => mockProxyFactory());
jest.mock('../services/facebookMarketplaceEmailSoldDetection', () => mockProxyFactory());
jest.mock('../services/organizerEmailForwardingService', () => mockProxyFactory());
jest.mock('../services/organizerFollowService', () => mockProxyFactory());
jest.mock('../services/referralService', () => mockProxyFactory());
jest.mock('../services/suppressionService', () => mockProxyFactory());
jest.mock('../utils/audienceAccess', () => mockProxyFactory());

import organizersRouter from '../routes/organizers';

void organizersRouter;

const getProfile = async (user?: any) => {
  const route = mockRoutes.find((r) => r.method === 'get' && r.path === '/:id')!;
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await route.handlers[route.handlers.length - 1]({ params: { id: 'org1' }, headers: {}, user }, res);
  return res;
};

const organizer = (user: Record<string, unknown> | null, over: Record<string, unknown> = {}) => ({
  id: 'org1', userId: 'owner', businessName: 'Maple Co', phone: '555-0100', address: '1 Example St', lat: null, lng: null,
  sales: [], broadcasts: [], hours: [], _count: { followers: 0 },
  user: user && { userBadges: [], suspendedAt: null, deletedAt: null, ...user },
  shopperIntroductions: [
    { introducedAt: '2026-01-01', shopper: { id: 'acct-1', name: 'Jane Example', notificationPrefs: { showNameInGoingList: true } } },
    { introducedAt: '2026-01-02', shopper: { id: 'acct-2', name: 'John Sample', notificationPrefs: null } },
  ],
  ...over,
});

beforeEach(() => {
  mockPrisma.review.aggregate.mockResolvedValue({ _count: 0, _avg: { rating: null } });
  mockPrisma.follow.findUnique.mockResolvedValue(null);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('GET /organizers/:id', () => {
  it('404s for a suspended or deleted owner, except to an admin', async () => {
    for (const blocked of [{ suspendedAt: new Date() }, { deletedAt: new Date() }]) {
      mockPrisma.organizer.findUnique.mockResolvedValue(organizer(blocked));
      const res = await getProfile();
      expect(res.statusCode).toBe(404);
      expect(res.body).toEqual({ message: 'Organizer not found' });
      expect((await getProfile({ id: 'boss', role: 'ADMIN', roles: ['ADMIN'] })).statusCode).toBe(200);
    }
  });

  it('shows an active organizer, and an unclaimed listing with no owner', async () => {
    for (const o of [organizer({}), organizer(null, { userId: null })]) {
      mockPrisma.organizer.findUnique.mockResolvedValue(o);
      const res = await getProfile();
      expect(res.statusCode).toBe(200);
      expect(res.body.businessName).toBe('Maple Co');
      expect(res.body.phone).toBeNull();
    }
  });

  it('404s for an unclaimed business whose only listings were abroad, and for no other business without listings', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(organizer(null, { userId: null, isUnmanagedListing: true }));
    mockPrisma.organizer.count.mockResolvedValue(1);
    expect((await getProfile()).statusCode).toBe(404);
    mockPrisma.organizer.count.mockResolvedValue(0);
    expect((await getProfile()).statusCode).toBe(200);
  });

  it('names a shopper only if they opted in, and never gives an account id', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(organizer({}));
    const { foundingShoppers } = (await getProfile()).body;
    expect(foundingShoppers.map((s: any) => s.name)).toEqual(['Jane E.', 'Someone']);
    expect(new Set(foundingShoppers.map((s: any) => s.id)).size).toBe(2);
    expect(JSON.stringify(foundingShoppers)).not.toMatch(/acct-|Example|Sample/);
  });
});
