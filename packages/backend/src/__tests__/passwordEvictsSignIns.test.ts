/**
 * A new password replaces every other way in (2026-12-27).
 *
 * WHAT THIS PROVES (real express router, mocked Prisma)
 *   - POST /auth/reset-password removes the passkeys and the linked social login in the same transaction as the password
 *   - a link that loses the single-use claim removes nothing
 *   - POST /auth/change-password does the same, keeps this browser signed in, and never does so for a support session
 */
var mockPrisma: any;
var mockTx: any;
var mockUser: any;
const mockStartSession = jest.fn();
const mockNotify = jest.fn();
jest.mock('../lib/prisma', () => {
  mockTx = { user: { update: jest.fn(), updateMany: jest.fn() }, passkeyCredential: { deleteMany: jest.fn() } };
  mockPrisma = {
    user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    $transaction: jest.fn(async (fn: any) => fn(mockTx)),
  };
  return { prisma: mockPrisma };
});
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn() } } }));
jest.mock('../lib/notificationService', () => ({ createNotification: (...a: unknown[]) => mockNotify(...a) }));
jest.mock('../lib/socket', () => ({ disconnectUserSockets: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => { req.user = mockUser; next(); },
  optionalAuthenticate: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../controllers/authController', () => {
  const noop = (_req: any, res: any) => res.json({});
  return {
    register: noop, login: noop, oauthLogin: noop, redeemInvite: noop, verifyEmail: noop,
    oauthVerifyAge: noop, linkOAuthProvider: noop, getRegistrationChallenge: noop, exitImpersonation: noop,
    startSession: (...a: unknown[]) => mockStartSession(...a),
  };
});

import http from 'http';
import express from 'express';
import bcrypt from 'bcryptjs';
import authRouter from '../routes/auth';
import { hashOpaqueToken } from '../utils/authSecurity';

let server: http.Server;
let base = '';
let ip = 0;

beforeAll(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/auth', authRouter);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

async function post(path: string, body: unknown) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${++ip}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json(), setCookie: r.headers.get('set-cookie') ?? '' };
}

beforeEach(() => {
  mockTx.user.update.mockReset();
  mockTx.user.updateMany.mockReset();
  mockTx.passkeyCredential.deleteMany.mockReset().mockResolvedValue({ count: 2 });
  mockPrisma.user.findUnique.mockReset();
  mockStartSession.mockReset().mockResolvedValue({});
  mockNotify.mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('POST /auth/reset-password', () => {
  const stored = hashOpaqueToken('raw-token');
  const body = { token: 'raw-token', password: 'a-new-password' };
  beforeEach(() => {
    // An account that only ever signed in with Google: no password yet.
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'u1', password: null, oauthProvider: 'google', oauthId: 'g-1', resetToken: stored, resetTokenExpiry: new Date(Date.now() + 60_000),
    });
  });

  it('sets the password and removes passkeys and the linked login, so the new password is the way in', async () => {
    mockTx.user.updateMany.mockResolvedValue({ count: 1 });
    const res = await post('/auth/reset-password', body);
    expect(res.status).toBe(200);
    const { data } = mockTx.user.updateMany.mock.calls[0][0];
    expect(data).toMatchObject({ oauthProvider: null, oauthId: null, resetToken: null, tokenVersion: { increment: 1 } });
    expect(await bcrypt.compare('a-new-password', data.password)).toBe(true);
    expect(mockTx.passkeyCredential.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', type: 'password_changed', sendEmail: true }));
  });

  it('removes nothing when the link was already used', async () => {
    mockTx.user.updateMany.mockResolvedValue({ count: 0 });
    expect((await post('/auth/reset-password', body)).status).toBe(400);
    expect(mockTx.passkeyCredential.deleteMany).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });
});

describe('POST /auth/change-password', () => {
  const body = { currentPassword: 'the-old-password', newPassword: 'the-new-password' };
  const updated = { id: 'u1', tokenVersion: 5 };
  beforeEach(async () => {
    mockUser = { id: 'u1' };
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'u1', password: await bcrypt.hash('the-old-password', 4) });
    mockTx.user.update.mockResolvedValue(updated);
  });

  it('removes the other ways in and keeps this browser signed in with a fresh session', async () => {
    const res = await post('/auth/change-password', body);
    expect(res.status).toBe(200);
    expect(res.json.signedIn).toBe(true);
    expect(mockTx.passkeyCredential.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(mockTx.user.update.mock.calls[0][0].data).toMatchObject({ oauthProvider: null, oauthId: null, tokenVersion: { increment: 1 } });
    expect(mockStartSession.mock.calls[0][2]).toEqual(updated);
    expect(res.setCookie).not.toMatch(/accessToken=;/);
  });

  it('changes nothing when the current password is wrong', async () => {
    const res = await post('/auth/change-password', { ...body, currentPassword: 'not-it' });
    expect(res.status).toBe(400);
    expect(mockTx.user.update).not.toHaveBeenCalled();
    expect(mockTx.passkeyCredential.deleteMany).not.toHaveBeenCalled();
    expect(mockStartSession).not.toHaveBeenCalled();
  });

  it('a support session is signed out instead of getting a session of its own', async () => {
    mockUser = { id: 'u1', impersonatedBy: 'admin-1' };
    const res = await post('/auth/change-password', body);
    expect(res.json.signedIn).toBe(false);
    expect(mockStartSession).not.toHaveBeenCalled();
    expect(res.setCookie).toMatch(/accessToken=;/);
  });
});
