/**
 * authController (2026-12-27): linking a social login, signing in after a reset, and leaving a support session.
 *
 * WHAT THIS PROVES
 *   - a login is linked only to an account with a verified email, and only when the provider's address is the account's
 *     own or the current password is given; the owner gets a notice
 *   - after a reset cleared the Google link, the password signs in and Google asks to be linked again
 *   - "exit" restores the admin session only for someone who is still an admin with an unchanged token version
 */
var mockPrisma: any;
const mockNotify = jest.fn();
jest.mock('../index', () => {
  mockPrisma = {
    user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    organizer: { findUnique: jest.fn() },
    userRoleSubscription: { findFirst: jest.fn() },
    refreshToken: { create: jest.fn().mockResolvedValue({}) },
  };
  return { prisma: mockPrisma };
});
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../controllers/userController', () => ({ handleReferralBadge: jest.fn() }));
jest.mock('../services/mailerliteService', () => ({
  addShopperSubscriber: jest.fn(), addOrganizerSubscriber: jest.fn(), isTestOrSyntheticEmail: jest.fn().mockReturnValue(true),
}));
jest.mock('../services/referralService', () => ({ processReferral: jest.fn() }));
jest.mock('../services/xpService', () => ({ awardXp: jest.fn(), XP_AWARDS: {} }));
jest.mock('../services/referralTrancheService', () => ({ referralTrancheService: { recordLogin: jest.fn() } }));
jest.mock('../lib/fraudDetectionService', () => ({ recordRegistration: jest.fn() }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn() } } }));
jest.mock('../lib/notificationService', () => ({ createNotification: (...a: unknown[]) => mockNotify(...a) }));

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { exitImpersonation, linkOAuthProvider, login, oauthLogin } from '../controllers/authController';
import { signOAuthAssertion } from '../utils/oauthAssertion';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined, cookies: {} };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.cookie = (n: string, v: string) => { res.cookies[n] = v; return res; };
  res.clearCookie = jest.fn();
  return res;
};
const googleProfile = (email: string) => {
  const fields = { provider: 'google', providerId: 'g-1', email };
  return { ...fields, oauthAssertion: signOAuthAssertion(fields, 'bridge-secret') };
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.OAUTH_BRIDGE_SECRET = 'bridge-secret';
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  process.env.JWT_REFRESH_SECRET = 'unit-test-refresh-secret';
  mockPrisma.user.findFirst.mockResolvedValue(null);
  mockNotify.mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => { delete process.env.OAUTH_BRIDGE_SECRET; });

describe('linkOAuthProvider', () => {
  const account = { id: 'u1', email: 'owner@example.com', emailVerified: true, password: null as string | null, oauthProvider: null, oauthId: null };
  const link = async (over: Record<string, unknown>, body: Record<string, unknown>) => {
    mockPrisma.user.findUnique.mockResolvedValue({ ...account, ...over });
    const res = makeRes();
    await linkOAuthProvider({ user: { id: 'u1' }, body, headers: {}, cookies: {} } as any, res);
    return res;
  };

  it('links a Google account with the same address and tells the owner', async () => {
    const res = await link({}, googleProfile('Owner@Example.com'));
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { oauthProvider: 'google', oauthId: 'g-1' } });
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', type: 'oauth_linked', sendEmail: true }));
  });

  it('needs a verified email', async () => {
    const res = await link({ emailVerified: false }, googleProfile('owner@example.com'));
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });

  it('a different address needs the current password', async () => {
    const password = await bcrypt.hash('the-password', 4);
    const other = googleProfile('personal@example.net');
    const asked = await link({ password }, other);
    expect([asked.statusCode, asked.body.code]).toEqual([403, 'PASSWORD_REQUIRED']);
    const wrong = await link({ password }, { ...other, currentPassword: 'nope' });
    expect([wrong.statusCode, wrong.body.code]).toEqual([403, 'PASSWORD_INCORRECT']);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    const ok = await link({ password }, { ...other, currentPassword: 'the-password' });
    expect(ok.statusCode).toBe(200);
    expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
  });

  it('a different address on an account without a password cannot be linked', async () => {
    const res = await link({ password: null }, { ...googleProfile('personal@example.net'), currentPassword: 'x' });
    expect([res.statusCode, res.body.code]).toEqual([403, 'OAUTH_EMAIL_MISMATCH']);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });
});

describe('signing in after a reset cleared the Google link', () => {
  it('the new password works, and Google asks to be linked again instead of creating a second account', async () => {
    const row = {
      id: 'u1', email: 'owner@example.com', name: 'O', role: 'USER', roles: ['USER'], tokenVersion: 3, createdAt: new Date(),
      suspendedAt: null, deletedAt: null, emailVerified: true, oauthProvider: null, oauthId: null, password: await bcrypt.hash('the-new-password', 4),
    };
    mockPrisma.user.findUnique.mockResolvedValue(row);
    const byPassword = makeRes();
    await login({ body: { email: row.email, password: 'the-new-password' }, headers: {}, cookies: {} } as any, byPassword);
    expect(byPassword.statusCode).toBe(200);
    expect(byPassword.cookies.accessToken).toBeTruthy();

    const byGoogle = makeRes();
    await oauthLogin({ body: googleProfile(row.email), headers: {}, cookies: {} } as any, byGoogle);
    expect([byGoogle.statusCode, byGoogle.body.code]).toEqual([409, 'OAUTH_LINK_REQUIRED']);
  });
});

describe('exitImpersonation', () => {
  const admin = {
    id: 'admin-1', email: 'admin@example.com', name: 'A', role: 'ADMIN', roles: ['USER', 'ADMIN'], tokenVersion: 7,
    createdAt: new Date(), suspendedAt: null, deletedAt: null, emailVerified: true,
  };
  const exit = async (adminRow: any, claims: Record<string, unknown> = { impersonatedBy: 'admin-1', impersonatingAdminTokenVersion: 7 }) => {
    mockPrisma.user.findUnique.mockResolvedValue(adminRow);
    const accessToken = jwt.sign({ id: 'u1', ...claims }, 'unit-test-jwt-secret', { expiresIn: '15m' });
    const res = makeRes();
    await exitImpersonation({ user: { id: 'u1', impersonatedBy: 'admin-1' }, body: {}, headers: {}, cookies: { accessToken } } as any, res);
    return res;
  };

  it('restores the session of an unchanged admin', async () => {
    const res = await exit(admin);
    expect(res.statusCode).toBe(200);
    expect((jwt.verify(res.cookies.accessToken, 'unit-test-jwt-secret') as any).id).toBe('admin-1');
  });

  it('gives no session to someone who is no longer an admin', async () => {
    const res = await exit({ ...admin, role: 'USER', roles: ['USER'] });
    expect(res.statusCode).toBe(403);
    expect(res.cookies).toEqual({});
    expect(res.clearCookie).toHaveBeenCalledWith('accessToken', expect.anything());
  });

  it('gives no session when the token version changed, or was never recorded', async () => {
    expect((await exit({ ...admin, tokenVersion: 8 })).statusCode).toBe(401);
    const unrecorded = await exit(admin, { impersonatedBy: 'admin-1' });
    expect(unrecorded.statusCode).toBe(401);
    expect(unrecorded.cookies).toEqual({});
  });
});
