/**
 * A booth or organizer reads "connected" only when a card payment can really go through (2026-12-30). The booth "Artifact MI" had
 * the flag and a Square account but no sign-in of its own; every page went by the flag, and "connect" answered "already connected".
 */
const mockPrisma: any = {
  vendorBooth: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
  organizer: { findMany: jest.fn(async () => []), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/squareConnectService', () => ({
  buildSquareAuthorizeUrl: jest.fn(() => ({ url: 'https://square.example/authorize', state: 's' })),
  resolveExistingSquareIdentityForUser: jest.fn(),
  decodeSquareOAuthState: jest.fn(() => ({ ownerType: 'ORGANIZER', ownerId: 'org1', userId: 'u1' })),
  exchangeSquareAuthorizationCode: jest.fn(async () => ({ accessToken: 'new', refreshToken: 'r', expiresAt: null, merchantId: 'M2' })),
  getSquareAccountStatus: jest.fn(async () => ({ merchantId: 'M2', locationId: 'L2', active: true })),
  fetchAndCheckSquareBankFingerprints: jest.fn(), isPayoutFlaggedForReview: jest.fn(async () => false),
  isSquareTokenDead: jest.fn(), resolveSquareOwners: jest.fn(),
}));
jest.mock('../services/vendorBoothLifecycleNotificationService', () => ({ notifyOrganizerBoothSquareConnected: jest.fn(async () => undefined) }));
jest.mock('../services/vendorBoothInviteEmailService', () => ({}));
jest.mock('../services/squareVendorBoothCartService', () => ({}));
jest.mock('../services/squarePosPaymentAdapter', () => ({ resolveAndBackfillSquareLocationId: jest.fn() }));
jest.mock('../services/consignorSquareConnectService', () => ({ persistConsignorSquareConnection: jest.fn() }));
jest.mock('../services/consignorPayoutAccountService', () => ({ announcePendingPayoutAccount: jest.fn(), loadPendingPayoutAccounts: jest.fn() }));
jest.mock('../utils/tokenCrypto', () => ({ encryptToken: (t: string) => `enc:${t}`, decryptToken: (t: string) => t.replace('enc:', '') }));

import { boothCardRefusal, hasUsableSquareSignIn, loadBoothSquareStates, organizerSquareState } from '../services/squareReadinessService';
import { getVendorBoothSquareStatus, startVendorBoothSquareOnboarding } from '../controllers/vendorBoothController';
import { forgetRevokedSquareSignIns } from '../controllers/squareWebhookController';
import { getHubOwnerSquareStatus, getSquareOrganizerStatus, handleSquareConnectCallback, initiateSquareOrganizerOnboarding } from '../controllers/squareConnectController';

const { resolveExistingSquareIdentityForUser, isSquareTokenDead } = jest.requireMock('../services/squareConnectService');
const past = new Date(Date.now() - 1000);
const booth = (over: any = {}) => ({
  id: 'b1', userId: 'u1', hubId: 'h1', vendorName: 'Artifact MI', deletedAt: null, squareAccountId: 'M1', squareOnboarded: true,
  squareAccessTokenEncrypted: null, squareRefreshTokenEncrypted: null, squareTokenExpiresAt: null, payoutsFlaggedForReview: false, ...over,
});
const organizer = (over: any = {}) => ({
  id: 'org1', userId: 'u1', squareMerchantId: 'M1', squareOnboarded: true, squareLocationId: 'L1',
  squareAccessTokenEncrypted: 'enc:a', squareRefreshTokenEncrypted: null, squareTokenExpiresAt: null, payoutsFlaggedForReview: false, ...over,
});
const given = (b: any, o: any = null) => {
  mockPrisma.vendorBooth.findMany.mockResolvedValue([b]);
  mockPrisma.vendorBooth.findUnique.mockResolvedValue(b);
  mockPrisma.organizer.findMany.mockResolvedValue(o ? [o] : []);
  mockPrisma.organizer.findUnique.mockResolvedValue(o);
  mockPrisma.organizer.findFirst.mockResolvedValue(o);
  resolveExistingSquareIdentityForUser.mockResolvedValue(
    o?.squareMerchantId ? { organizerId: o.id, squareMerchantId: o.squareMerchantId, squareLocationId: null, squareOnboarded: o.squareOnboarded } : null
  );
};
const call = async (handler: any, req: any = {}) => {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: any) => ((res.body = b), res);
  await handler({ user: { id: 'u1' }, params: { vendorBoothId: 'b1' }, body: {}, ...req }, res);
  return res;
};
beforeEach(() => { jest.clearAllMocks(); jest.spyOn(console, 'log').mockImplementation(() => undefined); });

describe('which connections can take a card', () => {
  it.each([
    ['its own sign-in', booth({ squareAccessTokenEncrypted: 'enc:t' }), null, 'CONNECTED'],
    ['an expired sign-in that can be renewed', booth({ squareAccessTokenEncrypted: 'enc:t', squareTokenExpiresAt: past, squareRefreshTokenEncrypted: 'enc:r' }), null, 'CONNECTED'],
    ['an expired sign-in that cannot', booth({ squareAccessTokenEncrypted: 'enc:t', squareTokenExpiresAt: past }), null, 'RECONNECT'],
    ["its owner's organizer account, same Square account", booth(), organizer(), 'CONNECTED'],
    ["its owner's organizer account, another Square account", booth(), organizer({ squareMerchantId: 'M2' }), 'RECONNECT'],
    ["its owner's organizer account without a sign-in", booth(), organizer({ squareAccessTokenEncrypted: null }), 'RECONNECT'],
    ['the flag and no sign-in anywhere', booth(), null, 'RECONNECT'],
    ['nothing', booth({ squareAccountId: null, squareOnboarded: false }), organizer(), 'NOT_CONNECTED'],
  ])('booth with %s', async (_n, b, o, expected) => {
    given(b, o);
    expect((await loadBoothSquareStates(['b1'])).get('b1')).toBe(expected);
  });

  it('organizer', () => {
    expect(organizerSquareState(organizer())).toBe('CONNECTED');
    expect(organizerSquareState(organizer({ squareAccessTokenEncrypted: null }))).toBe('RECONNECT');
    expect(organizerSquareState(organizer({ squareOnboarded: false }))).toBe('RECONNECT');
    expect(organizerSquareState(organizer({ squareMerchantId: null }))).toBe('NOT_CONNECTED');
    expect(hasUsableSquareSignIn(null)).toBe(false);
  });

  it('the register is told who has to do what', () => {
    expect(boothCardRefusal({ vendorName: 'Alma' }, 'CONNECTED')).toBeNull();
    expect(boothCardRefusal({ vendorName: 'Alma' }, 'RECONNECT')).toMatch(/Booth "Alma".*connect Square again.*Take cash/);
    expect(boothCardRefusal({ vendorName: 'Own', isHubOwnerBooth: true }, 'NOT_CONNECTED')).toMatch(/Settings/);
  });
});

describe('a half connected booth says so and can be connected again', () => {
  it('status', async () => {
    given(booth());
    expect((await call(getVendorBoothSquareStatus)).body).toMatchObject({ squareAccountId: 'M1', squareOnboarded: false, squareState: 'RECONNECT' });
  });
  it('connect opens Square instead of answering "already connected"', async () => {
    given(booth());
    expect((await call(startVendorBoothSquareOnboarding)).body).toEqual({ onboardingUrl: 'https://square.example/authorize', alreadyOnboarded: false });
  });
  it("is linked to the organizer's working connection when there is one, never to a broken one", async () => {
    given(booth(), organizer({ squareMerchantId: 'M2' }));
    expect((await call(startVendorBoothSquareOnboarding)).body).toMatchObject({ linkedExistingAccount: true });
    expect(mockPrisma.vendorBooth.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { squareAccountId: 'M2', squareOnboarded: true } });
    mockPrisma.vendorBooth.update.mockClear();
    given(booth({ squareAccountId: null, squareOnboarded: false }), organizer({ squareAccessTokenEncrypted: null }));
    expect((await call(startVendorBoothSquareOnboarding)).body.onboardingUrl).toBeTruthy();
    expect(mockPrisma.vendorBooth.update).not.toHaveBeenCalled();
  });
  it('a working booth is still "already connected"', async () => {
    given(booth({ squareAccessTokenEncrypted: 'enc:t' }));
    expect((await call(startVendorBoothSquareOnboarding)).body).toMatchObject({ alreadyOnboarded: true });
  });
});

describe('the organizer pages', () => {
  it('say not connected without a sign-in, and connect opens Square', async () => {
    given(booth(), organizer({ squareAccessTokenEncrypted: null }));
    mockPrisma.saleHub = { findFirst: jest.fn(async () => ({ id: 'h1' })) };
    expect((await call(getSquareOrganizerStatus)).body).toMatchObject({ squareMerchantId: 'M1', squareOnboarded: false, squareState: 'RECONNECT' });
    expect((await call(getHubOwnerSquareStatus)).body).toMatchObject({ onboarded: false, needsAccount: false });
    expect((await call(initiateSquareOrganizerOnboarding)).body).toMatchObject({ alreadyOnboarded: false });
  });

  it('connecting another Square account takes the booths that use it along', async () => {
    given(booth(), organizer());
    await call(handleSquareConnectCallback, { body: { code: 'c', state: 's' } });
    expect(mockPrisma.vendorBooth.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', deletedAt: null, squareAccessTokenEncrypted: null, squareTokenExpiresAt: null, squareAccountId: { not: null } },
      data: { squareAccountId: 'M2', squareOnboarded: true },
    });
  });
});

describe('access ended in Square', () => {
  it.each([[true, 1], [false, 0]])('stored sign-in dropped only when Square says it is dead (%s)', async (dead, dropped) => {
    mockPrisma.organizer.findMany.mockResolvedValue([{ id: 'org1', squareAccessTokenEncrypted: 'enc:a' }]);
    mockPrisma.vendorBooth.findMany.mockResolvedValue([]);
    isSquareTokenDead.mockResolvedValue(dead);
    expect(await forgetRevokedSquareSignIns('M1')).toBe(dropped);
    expect(isSquareTokenDead).toHaveBeenCalledWith('a');
    expect(mockPrisma.organizer.updateMany).toHaveBeenCalledTimes(dropped);
  });
});

describe('a booth that signed in itself and then ended our access', () => {
  /** The booth row as the database has it after the revoke notice. */
  const revoked = async () => {
    const row: any = booth({ squareAccountId: 'M9', squareAccessTokenEncrypted: 'enc:own', squareRefreshTokenEncrypted: 'enc:r' });
    mockPrisma.organizer.findMany.mockResolvedValue([]);
    mockPrisma.vendorBooth.findMany.mockResolvedValue([row]);
    isSquareTokenDead.mockResolvedValue(true);
    await forgetRevokedSquareSignIns('M9');
    return { ...row, ...mockPrisma.vendorBooth.updateMany.mock.calls[0][0].data };
  };

  it('is sent to Square to sign in again, never linked to its owner’s account', async () => {
    const row = await revoked();
    mockPrisma.vendorBooth.update.mockClear();
    given(row, organizer());
    expect((await call(getVendorBoothSquareStatus)).body).toMatchObject({ squareAccountId: 'M9', squareState: 'RECONNECT' });
    expect((await call(startVendorBoothSquareOnboarding)).body).toMatchObject({ onboardingUrl: expect.any(String) });
    expect(mockPrisma.vendorBooth.update).not.toHaveBeenCalled();
  });

  it('is not moved when its owner connects another account', async () => {
    const row = await revoked();
    mockPrisma.vendorBooth.updateMany.mockClear();
    given(row, organizer());
    await call(handleSquareConnectCallback, { body: { code: 'c', state: 's' } });
    const { where } = mockPrisma.vendorBooth.updateMany.mock.calls[0][0];
    // The move takes only rows whose every column named here matches.
    expect(where.squareTokenExpiresAt).toBeNull();
    expect(row.squareTokenExpiresAt).not.toBeNull();
  });
});
