/**
 * adminController (2026-12-27): "Log in as" writes its log row before the session is handed out, records the admin's
 * token version in it, and moving an organizer back to TEAMS restores their team.
 */
const mockPrisma: any = {
  user: { findUnique: jest.fn() },
  organizer: { findUnique: jest.fn(), update: jest.fn() },
  userRoleSubscription: { findFirst: jest.fn() },
  adminImpersonationLog: { create: jest.fn() },
};
const mockRestore = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../lib/socket', () => ({ disconnectUserSockets: jest.fn() }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/tierGraceService', () => ({ clearGracePeriod: (...a: unknown[]) => mockRestore(...a) }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/crewService', () => ({ handOffCrewsBeforeUserDeletion: jest.fn() }));
jest.mock('../lib/aiCostTracker', () => ({}));
jest.mock('../lib/cloudinaryBandwidthTracker', () => ({}));
jest.mock('../lib/ebayRateLimiter', () => ({}));
jest.mock('../controllers/extensionController', () => ({ MAX_REMOVAL_SKIP_ATTEMPTS: 3 }));
jest.mock('../services/refundService', () => ({ executeVerifiedRefund: jest.fn(), RefundError: class RefundError extends Error {} }));
jest.mock('../services/squareRefundService', () => ({ executeVerifiedSquareRefund: jest.fn() }));
jest.mock('../services/suppressionService', () => ({ suppressionService: {} }));
jest.mock('@sentry/node', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import jwt from 'jsonwebtoken';
import { impersonateUser, updateOrganizerTier } from '../controllers/adminController';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.cookie = jest.fn();
  res.clearCookie = jest.fn();
  return res;
};

beforeEach(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  mockRestore.mockReset().mockResolvedValue(undefined);
  mockPrisma.adminImpersonationLog.create.mockReset().mockResolvedValue({});
  mockPrisma.user.findUnique.mockReset().mockResolvedValue({ id: 'u1', email: 'u1@example.com', name: 'U', role: 'USER', roles: ['USER'], tokenVersion: 0, createdAt: new Date() });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('impersonateUser', () => {
  const start = async () => {
    const res = makeRes();
    await impersonateUser({ params: { userId: 'u1' }, body: { reason: 'help' }, user: { id: 'admin-1', email: 'admin@example.com', name: 'A', tokenVersion: 7 } } as any, res);
    return res;
  };

  it('logs first, then sets the session with the admin token version in it', async () => {
    const res = await start();
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.adminImpersonationLog.create.mock.invocationCallOrder[0]).toBeLessThan(res.cookie.mock.invocationCallOrder[0]);
    const claims = jwt.verify(res.cookie.mock.calls[0][1], 'unit-test-jwt-secret') as any;
    expect(claims).toMatchObject({ id: 'u1', impersonatedBy: 'admin-1', impersonatingAdminTokenVersion: 7 });
  });

  it('hands out no session when the log row cannot be written', async () => {
    mockPrisma.adminImpersonationLog.create.mockRejectedValue(new Error('database unavailable'));
    const res = await start();
    expect(res.statusCode).toBe(500);
    expect(res.cookie).not.toHaveBeenCalled();
    expect(res.clearCookie).not.toHaveBeenCalled();
  });
});

describe('updateOrganizerTier', () => {
  const move = async (tier: string) => {
    mockPrisma.organizer.update.mockResolvedValue({ id: 'org-1', subscriptionTier: tier, tokenVersion: 1, businessName: 'B', userId: 'u1' });
    const res = makeRes();
    await updateOrganizerTier({ params: { organizerId: 'org-1' }, body: { tier }, user: { id: 'admin-1' } } as any, res);
    return res;
  };

  it('restores team access on TEAMS only', async () => {
    expect((await move('PRO')).statusCode).toBe(200);
    expect(mockRestore).not.toHaveBeenCalled();
    expect((await move('TEAMS')).statusCode).toBe(200);
    expect(mockRestore).toHaveBeenCalledWith('org-1', 'TEAMS');
  });
});
