/**
 * Tokens re-signed inside a session (2026-12-27): POST /users/setup-organizer (both branches) and
 * POST /organizers/me/onboarding-complete answer with a token that lives as long as one from a normal login, and a
 * support session stays marked as one with its own shorter lifetime.
 *
 * Express Router is a recording stub; the real handlers are called directly.
 */
const mockRoutes: Array<{ method: string; path: string; handlers: any[] }> = [];
jest.mock('express', () => {
  const Router = () => {
    const r: any = {};
    for (const m of ['get', 'post', 'put', 'delete', 'patch', 'use']) {
      r[m] = (path: unknown, ...handlers: any[]) => { mockRoutes.push({ method: m, path: String(path), handlers }); return r; };
    }
    return r;
  };
  return { __esModule: true, default: { Router }, Router };
});
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => jest.fn(), ipKeyGenerator: (ip: string) => ip }));

const mockPrisma: any = {
  organizer: { findUnique: jest.fn(), update: jest.fn(), create: jest.fn() },
  user: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn() },
  userRoleSubscription: { findFirst: jest.fn() },
  $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
};
jest.mock('../index', () => ({ __esModule: true, prisma: mockPrisma }));
jest.mock('../lib/prisma', () => ({ __esModule: true, prisma: mockPrisma }));

function mockModule() {
  return new Proxy({ __esModule: true } as any, {
    get: (obj, prop) => (typeof prop === 'symbol' ? undefined : prop in obj ? obj[prop] : (obj[prop] = jest.fn())),
  });
}
jest.mock('../middleware/auth', () => mockModule());
jest.mock('../middleware/rateLimitShared', () => mockModule());
jest.mock('../middleware/requireTier', () => ({ requireTier: () => jest.fn() }));
jest.mock('../controllers/userController', () => mockModule());
jest.mock('../controllers/brandFollowController', () => mockModule());
jest.mock('../controllers/ugcPhotoController', () => mockModule());
jest.mock('../controllers/addressController', () => mockModule());
jest.mock('../controllers/csvExportController', () => mockModule());
jest.mock('../controllers/donationController', () => mockModule());
jest.mock('../controllers/exportController', () => mockModule());
jest.mock('../controllers/extensionController', () => mockModule());
jest.mock('../controllers/facebookRelistController', () => mockModule());
jest.mock('../controllers/labelComposerController', () => mockModule());
jest.mock('../controllers/performanceController', () => mockModule());
jest.mock('../controllers/platformStatsController', () => mockModule());
jest.mock('../controllers/posTiersController', () => mockModule());
jest.mock('../controllers/printKitController', () => mockModule());
jest.mock('../controllers/watermarkController', () => mockModule());
jest.mock('../lib/publicSaleGate', () => mockModule());
jest.mock('../lib/saleLocationPrivacy', () => mockModule());
jest.mock('../lib/saleProFeatures', () => mockModule());
jest.mock('../lib/transactionalEmailService', () => mockModule());
jest.mock('../lib/notificationService', () => mockModule());
jest.mock('../services/facebookMarketplaceEmailSoldDetection', () => mockModule());
jest.mock('../services/organizerEmailForwardingService', () => mockModule());
jest.mock('../services/organizerFollowService', () => mockModule());
jest.mock('../services/referralService', () => mockModule());
jest.mock('../services/xpService', () => mockModule());
jest.mock('../services/suppressionService', () => ({ suppressionService: {}, isNonDeliverableEmail: () => false, isEmailDomainBlocked: () => false }));
jest.mock('../utils/audienceAccess', () => mockModule());
jest.mock('../utils/rankUtils', () => mockModule());

import jwt from 'jsonwebtoken';
import organizersRouter from '../routes/organizers';
import usersRouter from '../routes/users';

void organizersRouter;
void usersRouter;

const row = { id: 'u1', email: 'shop@example.com', name: 'Shop', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'], tokenVersion: 2, guildXp: 0 };
const organizer = { id: 'org-1', userId: 'u1', businessName: 'Shop', phone: '', address: '', subscriptionTier: 'SIMPLE', tokenVersion: 0, onboardingComplete: true };

async function issued(path: string, user: any): Promise<any> {
  const route = mockRoutes.find((r) => r.method === 'post' && r.path === path);
  if (!route) throw new Error(`not registered: ${path}`);
  const res: any = {};
  res.status = () => res;
  res.json = (b: any) => { res.body = b; return res; };
  await route.handlers[route.handlers.length - 1]({ user, body: { businessName: 'Shop' }, headers: {} }, res);
  return jwt.verify(res.body.token, 'unit-test-jwt-secret');
}

beforeEach(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  mockPrisma.organizer.findUnique.mockReset().mockResolvedValue(organizer);
  mockPrisma.organizer.update.mockReset().mockResolvedValue(organizer);
  mockPrisma.organizer.create.mockReset().mockResolvedValue(organizer);
  mockPrisma.user.findUnique.mockReset().mockResolvedValue(row);
  mockPrisma.user.findUniqueOrThrow.mockReset().mockResolvedValue(row);
  mockPrisma.user.update.mockReset().mockResolvedValue(row);
  mockPrisma.userRoleSubscription.findFirst.mockReset().mockResolvedValue(null);
});

const cases: Array<[string, string, () => void]> = [
  ['setup-organizer, existing profile', '/setup-organizer', () => undefined],
  ['setup-organizer, new profile', '/setup-organizer', () => mockPrisma.organizer.findUnique.mockResolvedValue(null)],
  ['onboarding-complete', '/me/onboarding-complete', () => undefined],
];

describe.each(cases)('%s', (_name, path, arrange) => {
  it('an ordinary session gets one hour and no support marker', async () => {
    arrange();
    const claims = await issued(path, { ...row });
    expect(claims.exp - claims.iat).toBe(60 * 60);
    expect(claims).not.toHaveProperty('impersonatedBy');
  });

  it('a support session stays one, for fifteen minutes', async () => {
    arrange();
    const claims = await issued(path, { ...row, impersonatedBy: 'admin-1', impersonatingAdminEmail: 'admin@example.com', impersonatingAdminName: 'A' });
    expect(claims.exp - claims.iat).toBe(15 * 60);
    expect(claims).toMatchObject({ impersonatedBy: 'admin-1', impersonatingAdminEmail: 'admin@example.com', impersonatingAdminName: 'A' });
  });
});
