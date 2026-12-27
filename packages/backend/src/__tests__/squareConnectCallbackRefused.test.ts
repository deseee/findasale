/** A code Square refuses is the caller's problem (400), a Square outage is not (500) (2026-12-27). */
const mockPrisma: any = { organizer: { findFirst: jest.fn(), update: jest.fn() } };
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../services/squareConnectService', () => ({
  decodeSquareOAuthState: jest.fn(() => ({ ownerType: 'ORGANIZER', ownerId: 'org1', userId: 'u1' })),
  exchangeSquareAuthorizationCode: jest.fn(),
  getSquareAccountStatus: jest.fn(),
  buildSquareAuthorizeUrl: jest.fn(), fetchAndCheckSquareBankFingerprints: jest.fn(), isPayoutFlaggedForReview: jest.fn(),
}));
jest.mock('../services/vendorBoothLifecycleNotificationService', () => ({ notifyOrganizerBoothSquareConnected: jest.fn() }));
jest.mock('../services/squarePosPaymentAdapter', () => ({ resolveAndBackfillSquareLocationId: jest.fn() }));
jest.mock('../services/consignorSquareConnectService', () => ({ persistConsignorSquareConnection: jest.fn() }));
jest.mock('../utils/tokenCrypto', () => ({ encryptToken: jest.fn() }));

import { handleSquareConnectCallback } from '../controllers/squareConnectController';

const { exchangeSquareAuthorizationCode } = jest.requireMock('../services/squareConnectService');

it.each([[401, 400], [400, 400], [429, 500], [503, 500], [undefined, 500]])('Square answers %s: we answer %s', async (statusCode, expected) => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockPrisma.organizer.findFirst.mockResolvedValue({ id: 'org1' });
  exchangeSquareAuthorizationCode.mockRejectedValue(Object.assign(new Error('refused'), { statusCode }));
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handleSquareConnectCallback({ user: { id: 'u1' }, body: { code: 'c', state: 's' } } as any, res);
  expect(res.statusCode).toBe(expected);
  expect(mockPrisma.organizer.update).not.toHaveBeenCalled();
});
