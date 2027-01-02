/**
 * Passkeys (2026-12-27): one can only be added to an account with a verified email, its label is cleaned before it is
 * quoted in the notice email, and the sign-in answer carries the same trimmed user row as every other sign-in.
 */
var mockPrisma: any;
const mockNotify = jest.fn();
jest.mock('../lib/prisma', () => {
  mockPrisma = {
    user: { findUnique: jest.fn() },
    passkeyCredential: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  };
  return { prisma: mockPrisma };
});
jest.mock('../lib/notificationService', () => ({ createNotification: (...a: unknown[]) => mockNotify(...a) }));
jest.mock('../services/refreshTokenService', () => ({ issueRefreshToken: jest.fn().mockResolvedValue('refresh') }));
const mockLogin = jest.fn();
jest.mock('../services/referralTrancheService', () => ({ referralTrancheService: { recordLogin: (...a: unknown[]) => mockLogin(...a) } }));
jest.mock('../lib/webauthnChallenges', () => ({
  generateAndStoreChallenge: jest.fn().mockReturnValue('challenge'),
  getAndValidateChallenge: jest.fn().mockResolvedValue('challenge'),
  clearChallenge: jest.fn(),
}));
jest.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: jest.fn().mockResolvedValue({ rp: {} }),
  verifyRegistrationResponse: jest.fn().mockResolvedValue({
    verified: true, registrationInfo: { credentialID: 'cred-1', credentialPublicKey: new Uint8Array([1, 2]), counter: 0 },
  }),
  generateAuthenticationOptions: jest.fn(),
  verifyAuthenticationResponse: jest.fn().mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 2 } }),
}));

import { authenticateComplete, registerBegin, registerComplete } from '../controllers/passkeyController';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.cookie = jest.fn();
  return res;
};
const run = async (handler: any, body: any = {}) => {
  const res = makeRes();
  await handler({ user: { id: 'u1' }, body, headers: {} } as any, res);
  return res;
};
const newPasskey = { id: 'cred-1', rawId: 'cred-1', response: {}, type: 'public-key', deviceName: '<b>Shop</b> laptop' };

beforeEach(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  mockPrisma.user.findUnique.mockReset();
  mockPrisma.passkeyCredential.findUnique.mockReset().mockResolvedValue(null);
  mockPrisma.passkeyCredential.create.mockReset().mockImplementation(async ({ data }: any) => ({ id: 'pk-1', createdAt: new Date(), ...data }));
  mockPrisma.passkeyCredential.updateMany.mockReset().mockResolvedValue({ count: 1 });
  mockNotify.mockReset().mockResolvedValue(undefined);
});

describe('adding a passkey', () => {
  it('is refused at both steps until the email is verified', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@example.com', emailVerified: false });
    for (const res of [await run(registerBegin), await run(registerComplete, newPasskey)]) {
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
    }
    expect(mockPrisma.passkeyCredential.create).not.toHaveBeenCalled();
  });

  it('works for a verified account, with a clean label in the notice', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@example.com', emailVerified: true });
    expect((await run(registerBegin)).body.publicKeyOptions.challenge).toBe('challenge');
    const res = await run(registerComplete, newPasskey);
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.passkeyCredential.create.mock.calls[0][0].data.deviceName).toBe('bShop/b laptop');
    expect(mockNotify.mock.calls[0][0].body).not.toMatch(/[<>]/);
  });
});

describe('signing in with a passkey', () => {
  it('returns the user without credential or internal columns', async () => {
    mockPrisma.passkeyCredential.findUnique.mockResolvedValue({
      id: 'pk-1', publicKey: 'AQI', counter: 1,
      user: {
        id: 'u1', email: 'a@example.com', name: 'A', role: 'USER', roles: ['USER'], tokenVersion: 0, createdAt: new Date(), suspendedAt: null, deletedAt: null,
        password: 'hash', resetToken: 'r', resetTokenExpiry: new Date(), emailVerificationToken: 'v', emailVerificationTokenExpiry: new Date(),
        deviceFingerprint: 'f', fraudSuspect: false,
      },
    });
    const res = await run(authenticateComplete, { id: 'cred-1', rawId: 'cred-1', response: {}, type: 'public-key', challengeId: 'c' });
    expect(res.statusCode).toBe(200);
    expect(res.body.user).toMatchObject({ id: 'u1', role: 'USER' });
    for (const k of ['password', 'resetToken', 'resetTokenExpiry', 'emailVerificationToken', 'emailVerificationTokenExpiry', 'deviceFingerprint', 'fraudSuspect']) {
      expect(res.body.user).not.toHaveProperty(k);
    }
    // An invited friend's login day counts, however they sign in.
    expect(mockLogin).toHaveBeenCalledWith('u1');
  });
});
