/** Booth rent: an unanswered charge counts no attempt and tells nobody it failed; the retry sweep repeats it and respects a payout hold. */
const mockBoothFindMany = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockChargeFindMany = jest.fn();
const mockCharge = jest.fn();
const mockHold = jest.fn();
const mockFailedNotice = jest.fn();

jest.mock('../../lib/prisma', () => ({
  prisma: {
    vendorBooth: { findMany: (...a: any[]) => mockBoothFindMany(...a) },
    vendorBoothFeeCharge: {
      create: (...a: any[]) => mockCreate(...a),
      update: (...a: any[]) => mockUpdate(...a),
      findMany: (...a: any[]) => mockChargeFindMany(...a),
    },
  },
}));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../../services/connectAccountGuard', () => ({ isPayoutFlaggedForReview: (...a: any[]) => mockHold(...a) }));
jest.mock('../../services/squarePaymentService', () => ({
  resolveOrganizerSquareAccessToken: jest.fn(async () => 'token'),
  SquareOnboardingIncompleteError: class SquareOnboardingIncompleteError extends Error {},
}));
jest.mock('../../services/squareVendorBoothCartService', () => ({ chargeVendorBoothFeeOnHubOwnerAccount: (...a: any[]) => mockCharge(...a) }));
jest.mock('../../services/vendorBoothLifecycleNotificationService', () => ({
  notifyBoothRentChargeFailed: (...a: any[]) => mockFailedNotice(...a),
  notifyBoothRentChargeFailedFinal: (...a: any[]) => mockFailedNotice(...a),
  notifyBoothRentCharged: jest.fn(async () => undefined),
}));

import { runBoothFeeBilling } from '../vendorBoothFeeBillingCron';
import { runBoothFeeRetrySweep } from '../vendorBoothFeeRetryCron';

const booth = {
  id: 'b1', hubId: 'h1', boothFee: 50, status: 'CONFIRMED', deletedAt: null,
  vendorSquarePlatformCustomerId: 'c1', vendorSquareCardId: 'k1',
  hub: { organizer: { id: 'org1', squareOnboarded: true, squareLocationId: 'loc1' } },
};
const written = () => Object.assign({}, ...mockUpdate.mock.calls.map((c: any[]) => c[0].data));

beforeEach(() => {
  jest.clearAllMocks();
  mockBoothFindMany.mockResolvedValue([booth]);
  mockCreate.mockResolvedValue({ id: 'ch1', amountCents: 5000 });
  mockUpdate.mockResolvedValue({});
  mockHold.mockResolvedValue(false);
  mockFailedNotice.mockResolvedValue(undefined);
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

describe('monthly run', () => {
  const run = () => runBoothFeeBilling(new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));

  it('an unanswered charge stays PROCESSING, with no attempt counted and no failure notice', async () => {
    mockCharge.mockRejectedValue(new Error('timeout'));
    await run();
    expect(written().status).toBe('PROCESSING');
    expect(written().attemptCount).toBeUndefined();
    expect(mockFailedNotice).not.toHaveBeenCalled();
  });

  it('a decline still counts as attempt 1 and is announced', async () => {
    mockCharge.mockResolvedValue({ ok: false, code: 'CARD_DECLINED', message: 'declined' });
    await run();
    expect(written().status).toBe('FAILED_RETRYING');
    expect(written().attemptCount).toBe(1);
    expect(mockFailedNotice).toHaveBeenCalledTimes(1);
  });
});

describe('retry sweep', () => {
  const due = { id: 'ch1', amountCents: 5000, attemptCount: 0, status: 'PROCESSING', createdAt: new Date('2026-12-01T06:00:00Z'), vendorBooth: booth };

  it('repeats an unanswered first attempt as attempt 1', async () => {
    mockChargeFindMany.mockResolvedValue([due]);
    mockCharge.mockResolvedValue({ ok: true, paymentId: 'p1', status: 'COMPLETED' });
    await runBoothFeeRetrySweep(new Date('2026-12-02T07:00:00Z'));
    expect(mockCharge.mock.calls[0][0].attemptNumber).toBe(1);
    expect(written().status).toBe('COMPLETED');
  });

  it('charges nobody while the hub owner is on a payout hold', async () => {
    mockChargeFindMany.mockResolvedValue([{ ...due, attemptCount: 1, status: 'FAILED_RETRYING' }]);
    mockHold.mockResolvedValue(true);
    await runBoothFeeRetrySweep(new Date('2026-12-04T07:00:00Z'));
    expect(mockCharge).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
