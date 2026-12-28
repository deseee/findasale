/** Vendor booth answers (controllers/vendorBoothController.ts): no stored credentials, and a booth is claimed by one person, and its dates move only on a real change of status. */
const mockState: { booth: any } = { booth: null };
const mockNotify = jest.fn(async (..._a: unknown[]) => ({ sent: true }));
const mockPrisma: any = {
  organizer: { findUnique: jest.fn(async () => ({ id: 'org1', subscriptionTier: 'TEAMS' })) },
  organizerWorkspace: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
  saleHub: { findFirst: jest.fn(async () => ({ id: 'h1' })), findUnique: jest.fn(async () => ({ organizer: { userId: 'owner' } })) },
  vendorBooth: {
    findUnique: jest.fn(async () => ({ ...mockState.booth })),
    findFirst: jest.fn(async ({ where }: any) => (where.userId ? null : { ...mockState.booth })),
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (where.userId !== null || mockState.booth.userId !== null) return { count: 0 };
      Object.assign(mockState.booth, data);
      return { count: 1 };
    }),
    update: jest.fn(async ({ data }: any) => ({ ...Object.assign(mockState.booth, data) })),
  },
  vendorBoothFeeCharge: { findMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('@prisma/client/runtime/library', () => ({ Decimal: class {} }));
jest.mock('../utils/square', () => ({ getSquarePlatformClient: jest.fn() }));
jest.mock('../services/squareConnectService', () => ({ buildSquareAuthorizeUrl: jest.fn(), resolveExistingSquareIdentityForUser: jest.fn() }));
jest.mock('../services/squareVendorBoothCartService', () => ({ createSquareSharedCardForBoothFee: jest.fn() }));
jest.mock('../services/vendorBoothInviteEmailService', () => ({ sendVendorBoothInviteEmail: jest.fn() }));
jest.mock('../services/vendorBoothLifecycleNotificationService', () => ({
  notifyOrganizerBoothClaimed: (...a: unknown[]) => mockNotify(...a), notifyVendorBoothConfirmed: jest.fn(async () => undefined), notifyVendorBoothDecision: jest.fn(async () => undefined),
  notifyOrganizerBoothStripeConnected: jest.fn(), notifyOrganizerBoothSquareConnected: jest.fn(), notifyOrganizerBoothAutopayCancelled: jest.fn(),
}));

import { claimVendorBooth, getVendorBooth, listHubVendorBoothFeeCharges, updateVendorBooth } from '../controllers/vendorBoothController';

const PRIVATE = {
  squareAccessTokenEncrypted: 'private', squareRefreshTokenEncrypted: 'private', squareTokenExpiresAt: 'private',
  vendorStripeCustomerId: 'private', vendorPaymentMethodId: 'private', vendorSquarePlatformCustomerId: 'private', vendorSquareCardId: 'private',
  finixIdentityId: 'private', finixMerchantId: 'private',
};
const call = async (handler: any, userId: string, params: Record<string, string>, body: unknown = {}) => {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ user: { id: userId }, params, body }, res);
  return res;
};
const claim = (userId: string) => call(claimVendorBooth, userId, { boothToken: 't1' });

beforeEach(() => {
  mockNotify.mockClear();
  mockState.booth = {
    id: 'b1', hubId: 'h1', boothNumber: '12', vendorName: 'Sam', status: 'CONFIRMED', userId: null, deletedAt: null,
    boothFee: { toString: () => '25.00' }, boothToken: 't1', notes: 'organizer only', squareOnboarded: true, finixOnboarded: false, ...PRIVATE,
  };
});

it('the organizer\'s answer keeps the fields the pages use and their notes, without credentials', async () => {
  const { body } = await call(getVendorBooth, 'owner', { hubId: 'h1', boothId: 'b1' });
  expect(body).toMatchObject({ id: 'b1', boothNumber: '12', boothFee: '25.00', squareOnboarded: true, finixOnboarded: false, boothToken: 't1', notes: 'organizer only' });
  for (const field of Object.keys(PRIVATE)) expect(body).not.toHaveProperty(field);
});

it('the claim answer leaves out the organizer\'s notes too, first time and on a repeat', async () => {
  for (let i = 0; i < 2; i++) {
    const { statusCode, body } = await claim('vendor');
    expect(statusCode).toBe(200);
    expect(body).toMatchObject({ id: 'b1', userId: 'vendor', boothFee: '25.00' });
    expect(JSON.stringify(body)).not.toMatch(/private|organizer only/);
  }
  expect(mockNotify).toHaveBeenCalledTimes(1);
});

it('two people claiming at once: one gets it, the other a 409', async () => {
  const codes = (await Promise.all([claim('a'), claim('b')])).map((r) => r.statusCode);
  expect(codes.sort()).toEqual([200, 409]);
  expect(mockNotify).toHaveBeenCalledTimes(1);
});

it('the same person clicking twice gets it once, without a second notice', async () => {
  const codes = (await Promise.all([claim('a'), claim('a')])).map((r) => r.statusCode);
  expect(codes).toEqual([200, 200]);
  expect(mockNotify).toHaveBeenCalledTimes(1);
});

it('sending the same status again leaves confirmedAt and rejectedAt alone; a real change sets them', async () => {
  const setStatus = (status: string) => call(updateVendorBooth, 'owner', { hubId: 'h1', boothId: 'b1' }, { status });
  const then = new Date('2026-06-10T15:00:00Z');
  Object.assign(mockState.booth, { confirmedAt: then, rejectedAt: null });
  expect((await setStatus('CONFIRMED')).statusCode).toBe(200);
  expect(mockState.booth.confirmedAt).toBe(then);

  await setStatus('REJECTED');
  const rejectedAt = mockState.booth.rejectedAt;
  expect(rejectedAt).toBeInstanceOf(Date);
  await setStatus('REJECTED');
  expect(mockState.booth.rejectedAt).toBe(rejectedAt);

  await setStatus('CONFIRMED');
  expect(mockState.booth.confirmedAt.getTime()).toBeGreaterThan(then.getTime());
});

it('the hub owner\'s charge list carries the first covered day and why, and no saved-card ids', async () => {
  const charge = { id: 'ch1', periodStart: new Date('2026-12-01T00:00:00Z'), periodEnd: new Date('2027-01-01T00:00:00Z'), amountCents: 4000, status: 'COMPLETED' };
  const vendorBooth = { boothNumber: '12', vendorName: 'Sam', confirmedAt: new Date('2026-06-10T15:00:00Z'), createdAt: new Date('2026-06-01T15:00:00Z'), ...PRIVATE };
  const coversFrom = new Date('2026-12-28T00:00:00Z');
  mockPrisma.vendorBoothFeeCharge.findMany.mockResolvedValue([{ ...charge, coversFrom, vendorBooth }, { ...charge, id: 'ch2', coversFrom: null, vendorBooth }]);
  const { body } = await call(listHubVendorBoothFeeCharges, 'owner', { hubId: 'h1' });
  expect(body.charges[0]).toMatchObject({ coversFrom, partPeriodReason: 'AUTO_PAY' });
  expect(body.charges[1]).toMatchObject({ coversFrom: null, partPeriodReason: null });
  expect(JSON.stringify(body)).not.toContain('private');
});
