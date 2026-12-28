/** Booth rent: only the days since the booth and auto-pay started are charged; an unanswered charge counts no attempt and tells nobody it failed; the retry sweep repeats it and respects a payout hold. */
const mockBoothFindMany = jest.fn();
const mockBoothUpdateMany = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockChargeFindMany = jest.fn();
const mockCharge = jest.fn();
const mockHold = jest.fn();
const mockFailedNotice = jest.fn();

jest.mock('../../lib/prisma', () => ({
  prisma: {
    vendorBooth: { findMany: (...a: any[]) => mockBoothFindMany(...a), updateMany: (...a: any[]) => mockBoothUpdateMany(...a) },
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
  confirmedAt: new Date('2026-06-10T15:00:00Z'), createdAt: new Date('2026-06-01T15:00:00Z'),
  vendorSquarePlatformCustomerId: 'c1', vendorSquareCardId: 'k1', rentAutoPaySince: new Date('2026-06-12T15:00:00Z'),
  hub: { organizer: { id: 'org1', squareOnboarded: true, squareLocationId: 'loc1' } },
};
const written = () => Object.assign({}, ...mockUpdate.mock.calls.map((c: any[]) => c[0].data));

beforeEach(() => {
  jest.clearAllMocks();
  mockBoothFindMany.mockResolvedValue([booth]);
  mockBoothUpdateMany.mockResolvedValue({ count: 1 });
  mockCreate.mockImplementation(async ({ data }: any) => ({ id: 'ch1', ...data }));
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

describe('part of a month', () => {
  const day = (s: string) => new Date(`${s}T15:30:00Z`);
  /** Bills one booth for one calendar month and returns the summary, the row written and the amount sent to Square. */
  async function bill(month: string, over: Record<string, unknown>) {
    mockBoothFindMany.mockResolvedValue([{ ...booth, boothFee: 310, ...over }]);
    mockCharge.mockResolvedValue({ ok: true, paymentId: 'p1' });
    const start = new Date(`${month}-01T00:00:00Z`);
    const summary = await runBoothFeeBilling(start, new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)));
    return { summary, row: mockCreate.mock.calls[0]?.[0].data, charged: mockCharge.mock.calls[0]?.[0].amountCents, status: written().status };
  }

  it('a full month is unchanged to the cent and records no coversFrom', async () => {
    const r = await bill('2026-11', { boothFee: 333.33 });
    expect(r.charged).toBe(33333);
    expect(r.row.coversFrom).toBeNull();
    // Started on the first of the month: still the full month.
    jest.clearAllMocks();
    const first = await bill('2026-12', { confirmedAt: day('2026-12-01'), rentAutoPaySince: day('2026-12-01') });
    expect(first.charged).toBe(31000);
    expect(first.row.coversFrom).toBeNull();
  });

  it('confirmed mid-month, card saved mid-month, or both: from the later day, that day included', async () => {
    const cases: Array<[string | null, string, string, number]> = [
      ['2026-12-20', '2026-12-05', '2026-12-20', 12000], // the booth started later than the card
      ['2026-06-10', '2026-12-28', '2026-12-28', 4000],
      ['2026-12-10', '2026-12-31', '2026-12-31', 1000],
      [null, '2026-12-05', '2026-12-22', 10000], // never stamped as confirmed: from the day it was created
    ];
    for (const [confirmed, since, from, cents] of cases) {
      jest.clearAllMocks();
      const r = await bill('2026-12', { confirmedAt: confirmed && day(confirmed), createdAt: day('2026-12-22'), rentAutoPaySince: day(since) });
      expect(r.charged).toBe(cents);
      expect(r.row.amountCents).toBe(cents);
      expect(r.row.coversFrom.toISOString()).toBe(`${from}T00:00:00.000Z`);
      // The calendar month stays the key, across the change of year too.
      expect(r.row.periodStart.toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(r.row.periodEnd.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    }
  });

  it('follows the length of the month', async () => {
    for (const [month, from, cents] of [['2027-02', '2027-02-15', 15500], ['2028-02', '2028-02-29', 1069], ['2027-04', '2027-04-16', 15500]] as const) {
      jest.clearAllMocks();
      expect((await bill(month, { rentAutoPaySince: day(from) })).charged).toBe(cents);
    }
  });

  it('a card saved only after the month ended is not charged for it', async () => {
    const r = await bill('2026-12', { confirmedAt: day('2026-12-20'), rentAutoPaySince: new Date('2027-01-01T00:00:00Z') });
    expect(mockCharge).not.toHaveBeenCalled();
    expect(r.status).toBe('PENDING_PAYMENT_METHOD');
    expect(r.summary.pendingPaymentMethod).toBe(1);
    expect(r.row.amountCents).toBe(12000); // what the booth owes for its own days
    expect(mockBoothUpdateMany).not.toHaveBeenCalled();
  });

  it('a booth without a card is recorded from the day it started', async () => {
    const r = await bill('2026-12', { confirmedAt: day('2026-12-20'), vendorSquarePlatformCustomerId: null, vendorSquareCardId: null, rentAutoPaySince: null });
    expect(r.status).toBe('PENDING_PAYMENT_METHOD');
    expect(r.row.amountCents).toBe(12000);
    expect(mockBoothUpdateMany).not.toHaveBeenCalled();
  });

  it('a booth confirmed after the month has no row at all', async () => {
    const r = await bill('2026-12', { confirmedAt: new Date('2027-01-01T00:00:00Z') });
    expect(r.summary).toMatchObject({ checked: 1, notStarted: 1, charged: 0 });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('a card with no start date is not charged for the past and counts from the end of the month', async () => {
    const r = await bill('2026-12', { rentAutoPaySince: null });
    expect(mockCharge).not.toHaveBeenCalled();
    expect(r.status).toBe('PENDING_PAYMENT_METHOD');
    expect(mockBoothUpdateMany).toHaveBeenCalledWith({
      where: { id: 'b1', rentAutoPaySince: null, vendorSquareCardId: 'k1' },
      data: { rentAutoPaySince: new Date('2027-01-01T00:00:00Z') },
    });
  });

  it('a second run for the same month charges nothing', async () => {
    mockCreate.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'P2002' }));
    const r = await bill('2026-12', { rentAutoPaySince: day('2026-12-28') });
    expect(r.summary.alreadyBilled).toBe(1);
    expect(mockCharge).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('a part month below the smallest card charge is recorded, not tried, and nobody gets a failure notice', async () => {
    const r = await bill('2026-12', { boothFee: 20, rentAutoPaySince: day('2026-12-31') });
    expect(r.row.amountCents).toBe(65);
    expect(r.status).toBe('CANCELLED');
    expect(r.summary).toMatchObject({ tooSmall: 1, failed: 0 });
    expect(mockCharge).not.toHaveBeenCalled();
    expect(mockFailedNotice).not.toHaveBeenCalled();
  });
});

describe('retry sweep', () => {
  const due = { id: 'ch1', amountCents: 1234, attemptCount: 0, status: 'PROCESSING', createdAt: new Date('2026-12-01T06:00:00Z'), vendorBooth: booth };

  it('repeats an unanswered first attempt as attempt 1', async () => {
    mockChargeFindMany.mockResolvedValue([due]);
    mockCharge.mockResolvedValue({ ok: true, paymentId: 'p1', status: 'COMPLETED' });
    await runBoothFeeRetrySweep(new Date('2026-12-02T07:00:00Z'));
    expect(mockCharge.mock.calls[0][0].attemptNumber).toBe(1);
    expect(mockCharge.mock.calls[0][0].amountCents).toBe(1234); // the stored amount, not the booth's monthly rent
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
