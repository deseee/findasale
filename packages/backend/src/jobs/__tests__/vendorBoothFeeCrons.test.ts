/** Booth rent: only the days since the booth and auto-pay started are charged; an unanswered charge counts no attempt and tells nobody it failed; the retry sweep looks it up at Square first and respects a payout hold. Days no card is charged for get their own row. */
const mockBoothFindMany = jest.fn();
const mockBoothUpdateMany = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockUpdateMany = jest.fn();
const mockChargeFindMany = jest.fn();
const mockCharge = jest.fn();
const mockHold = jest.fn();
const mockFailedNotice = jest.fn();
const mockLaterNotice = jest.fn();
const mockUnpaidNotice = jest.fn();
const mockFind = jest.fn();
const mockUnansweredNotice = jest.fn();

jest.mock('../../lib/prisma', () => ({
  prisma: {
    vendorBooth: { findMany: (...a: any[]) => mockBoothFindMany(...a), updateMany: (...a: any[]) => mockBoothUpdateMany(...a) },
    vendorBoothFeeCharge: {
      create: (...a: any[]) => mockCreate(...a),
      update: (...a: any[]) => mockUpdate(...a),
      updateMany: (...a: any[]) => mockUpdateMany(...a),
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
jest.mock('../../services/squareVendorBoothCartService', () => ({
  chargeVendorBoothFeeOnHubOwnerAccount: (...a: any[]) => mockCharge(...a),
  findVendorBoothFeePayment: (...a: any[]) => mockFind(...a),
  isSquareKeyReused: (err: any) => err?.message === 'IDEMPOTENCY_KEY_REUSED',
}));
jest.mock('../../services/vendorBoothLifecycleNotificationService', () => ({
  notifyBoothRentChargeFailed: (...a: any[]) => mockFailedNotice(...a),
  notifyBoothRentChargeFailedFinal: (...a: any[]) => mockFailedNotice(...a),
  notifyBoothRentCharged: jest.fn(async () => undefined),
  notifyBoothRentChargedLater: (...a: any[]) => mockLaterNotice(...a),
  notifyBoothRentUnpaid: (...a: any[]) => mockUnpaidNotice(...a),
  notifyBoothRentUnanswered: (...a: any[]) => mockUnansweredNotice(...a),
  retryShareRaiseNotices: jest.fn(async () => undefined),
  laterChargeUntil: (d: Date) => new Date(d.getTime() + 60 * 24 * 60 * 60 * 1000),
}));

import { SquareOnboardingIncompleteError, resolveOrganizerSquareAccessToken } from '../../services/squarePaymentService';
import { runBoothFeeBilling } from '../vendorBoothFeeBillingCron';
import { catchUpMonthlyRun, runBoothFeeRetrySweep } from '../vendorBoothFeeRetryCron';

const booth = {
  id: 'b1', hubId: 'h1', boothFee: 50, status: 'CONFIRMED', deletedAt: null,
  confirmedAt: new Date('2026-06-10T15:00:00Z'), createdAt: new Date('2026-06-01T15:00:00Z'),
  vendorSquarePlatformCustomerId: 'c1', vendorSquareCardId: 'k1', rentAutoPaySince: new Date('2026-06-12T15:00:00Z'),
  hub: { organizer: { id: 'org1', squareOnboarded: true, squareLocationId: 'loc1' } }, rentChanges: [] as any[], feeCharges: [] as any[],
};
/** Everything written to the charge row after it was created, in order. */
const written = () => {
  const calls = [mockUpdateMany, mockUpdate].flatMap((m) => m.mock.calls.map((c: any[], i: number) => ({ at: m.mock.invocationCallOrder[i], data: c[0].data })));
  return Object.assign({}, ...calls.sort((a, b) => a.at - b.at).map((c) => c.data));
};
const settle = () => new Promise((r) => setTimeout(r, 0)); // notices go out after the run

beforeEach(() => {
  jest.clearAllMocks();
  mockBoothFindMany.mockResolvedValue([booth]);
  mockBoothUpdateMany.mockResolvedValue({ count: 1 });
  mockCreate.mockImplementation(async ({ data }: any) => ({ id: 'ch1', ...data }));
  mockUpdate.mockResolvedValue({});
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockChargeFindMany.mockResolvedValue([]);
  mockLaterNotice.mockResolvedValue({ sent: true });
  mockUnpaidNotice.mockResolvedValue({ sent: true });
  mockUnansweredNotice.mockResolvedValue({ sent: true });
  mockFind.mockResolvedValue(null);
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
    const rows = mockCreate.mock.calls.map((c: any[]) => c[0].data);
    const row = rows.find((x: any) => x.status !== 'UNPAID');
    return { summary, row, unpaid: rows.filter((x: any) => x.status === 'UNPAID'), charged: mockCharge.mock.calls[0]?.[0].amountCents, status: written().status ?? row?.status };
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
    // At the same time: both rows exist by the time this run writes them.
    mockCreate.mockRejectedValue(Object.assign(new Error('exists'), { code: 'P2002' }));
    const r = await bill('2026-12', { rentAutoPaySince: day('2026-12-28') });
    expect(r.summary.alreadyBilled).toBe(1);
    expect(mockCharge).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    // Later: the finished month is seen up front, whatever happened to the card since.
    mockCreate.mockClear();
    const later = await bill('2026-12', { rentAutoPaySince: day('2026-12-30'), feeCharges: [{ periodEnd: new Date('2027-01-01T00:00:00Z') }] });
    expect(later.summary.alreadyBilled).toBe(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('the days before automatic payment began get their own unpaid row, and every day is counted once', async () => {
    const r = await bill('2026-12', { confirmedAt: day('2026-12-05'), rentAutoPaySince: day('2026-12-20') });
    expect(r.charged).toBe(12000);
    expect(r.unpaid).toHaveLength(1);
    expect(r.unpaid[0]).toMatchObject({ amountCents: 15000, periodEnd: new Date('2026-12-20T00:00:00Z'), coversFrom: new Date('2026-12-05T00:00:00Z') });
    // Automatic payment from the first day on: nothing else to say.
    jest.clearAllMocks();
    expect((await bill('2026-12', {})).unpaid).toEqual([]);
  });

  it('goes on after days that already have a row', async () => {
    const r = await bill('2026-12', { feeCharges: [{ periodEnd: new Date('2026-12-11T00:00:00Z') }] });
    expect(r.charged).toBe(21000);
    expect(r.row.coversFrom.toISOString()).toBe('2026-12-11T00:00:00.000Z');
    expect(r.unpaid).toEqual([]);
  });

  it('a rent changed mid-month counts each day at the rent of that day', async () => {
    const lowered = { changedAt: day('2026-12-11'), oldFeeCents: 31000, newFeeCents: 15500 };
    // 10 days at 10.00, then 21 days at 5.00: the day of the change has the lower rent.
    expect((await bill('2026-12', { boothFee: 155, rentChanges: [lowered] })).charged).toBe(20500);
    jest.clearAllMocks();
    const toZero = await bill('2026-12', { boothFee: 0, rentChanges: [{ ...lowered, newFeeCents: 0 }] });
    expect(toZero.charged).toBe(10000);
    jest.clearAllMocks();
    const wasZero = await bill('2026-12', { boothFee: 0, rentChanges: [{ ...lowered, oldFeeCents: 0, newFeeCents: 0 }] });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(wasZero.summary.nothingOwed).toBe(1);
  });

  it('asks only for booths with rent now or a rent change in the month', async () => {
    await bill('2026-12', {});
    expect(mockBoothFindMany.mock.calls[0][0].where).toMatchObject({
      status: 'CONFIRMED', deletedAt: null, OR: [{ boothFee: { gt: 0 } }, { rentChanges: { some: { changedAt: { gte: new Date('2026-12-01T00:00:00Z') } } } }],
    });
  });

  it('charges nothing when automatic payment ended while the run was going on', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    await bill('2026-12', {});
    expect(mockUpdateMany.mock.calls[0][0].where).toMatchObject({ status: 'PENDING', vendorBooth: { status: 'CONFIRMED', deletedAt: null, vendorSquareCardId: 'k1' } });
    expect(mockCharge).not.toHaveBeenCalled();
  });

  it('without Square the vendor with a card is told it is charged later; without a card nothing waits', async () => {
    const hub = { organizer: { id: 'org1', squareOnboarded: false, squareLocationId: null } };
    const waiting = await bill('2026-12', { hub });
    expect(waiting.status).toBe('PENDING_SQUARE_ONBOARDING');
    expect(mockLaterNotice).toHaveBeenCalledWith('ch1');
    expect(mockCharge).not.toHaveBeenCalled();

    jest.clearAllMocks();
    const noCard = await bill('2026-12', { hub, vendorSquarePlatformCustomerId: null, vendorSquareCardId: null, rentAutoPaySince: null });
    expect(noCard.status).toBe('PENDING_PAYMENT_METHOD');
    expect(mockLaterNotice).not.toHaveBeenCalled();
  });

  it('tells both sides about unpaid rows after the run', async () => {
    mockChargeFindMany.mockResolvedValue([{ id: 'ch1' }, { id: 'ch2' }]);
    await bill('2026-12', { vendorSquarePlatformCustomerId: null, vendorSquareCardId: null, rentAutoPaySince: null });
    await settle();
    expect(mockUnpaidNotice.mock.calls.map((c) => c[0])).toEqual(['ch1', 'ch2']);
  });

  it('a part month below the smallest card charge is recorded, not tried, and nobody gets a failure notice', async () => {
    const r = await bill('2026-12', { boothFee: 20, rentAutoPaySince: day('2026-12-31') });
    expect(r.row.amountCents).toBe(65);
    expect(r.status).toBe('CANCELLED');
    expect(r.summary).toMatchObject({ tooSmall: 1, failed: 0 });
    expect(mockCharge).not.toHaveBeenCalled();
    expect(mockFailedNotice).not.toHaveBeenCalled();
  });

  it('the same for the first days before a rent went down to zero', async () => {
    const r = await bill('2026-12', { boothFee: 0, rentChanges: [{ changedAt: day('2026-12-02'), oldFeeCents: 2000, newFeeCents: 0 }] });
    expect(r.row).toMatchObject({ amountCents: 65, coversFrom: null });
    expect(r.status).toBe('CANCELLED');
    expect(mockCharge).not.toHaveBeenCalled();
  });
});

describe('a monthly run that was missed or cut off', () => {
  const january = (day: number) => new Date(Date.UTC(2027, 0, day, 7));

  it('is made up for in the first week, for the same month and with the same amount', async () => {
    mockCharge.mockResolvedValue({ ok: true, paymentId: 'p1', status: 'COMPLETED' });
    await catchUpMonthlyRun(january(2));
    expect(mockCreate.mock.calls[0][0].data).toMatchObject({ periodStart: new Date('2026-12-01T00:00:00Z'), periodEnd: new Date('2027-01-01T00:00:00Z'), amountCents: 5000 });
    expect(mockCharge).toHaveBeenCalledTimes(1);
  });

  it('charges nothing for a booth that has its row, and does nothing later in the month', async () => {
    mockBoothFindMany.mockResolvedValue([{ ...booth, feeCharges: [{ periodEnd: new Date('2027-01-01T00:00:00Z') }] }]);
    await catchUpMonthlyRun(january(1));
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCharge).not.toHaveBeenCalled();
    mockBoothFindMany.mockClear();
    await catchUpMonthlyRun(january(8));
    expect(mockBoothFindMany).not.toHaveBeenCalled();
  });

  it('a second server finds the row taken, and a fault never stops the sweep that follows', async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error('exists'), { code: 'P2002' }));
    await catchUpMonthlyRun(january(1));
    expect(mockCharge).not.toHaveBeenCalled();
    mockBoothFindMany.mockRejectedValue(new Error('database away'));
    await expect(catchUpMonthlyRun(january(1))).resolves.toBeUndefined();
  });
});

describe('retry sweep', () => {
  const due = {
    id: 'ch1', amountCents: 1234, attemptCount: 0, status: 'PROCESSING', createdAt: new Date('2026-12-01T06:00:00Z'), vendorBooth: booth,
    periodStart: new Date('2026-11-01T00:00:00Z'), periodEnd: new Date('2026-12-01T00:00:00Z'), coversFrom: null, laterChargeNoticeAt: null,
    lastAttemptAt: new Date('2026-12-01T06:00:10Z'), attemptStartedAt: new Date('2026-12-01T06:00:05Z'), attemptCardId: 'k1', attemptLocationId: 'loc1',
  };
  const sweep = (over: Record<string, unknown>, at = '2026-12-04T07:00:00Z') => {
    mockChargeFindMany.mockResolvedValueOnce([{ ...due, ...over }]);
    return runBoothFeeRetrySweep(new Date(at));
  };
  const statuses = () => mockUpdateMany.mock.calls.map((c) => c[0].data.status).filter(Boolean);
  const swapped = { ...booth, vendorSquareCardId: 'k2' };

  it('repeats an unanswered first attempt as attempt 1', async () => {
    mockCharge.mockResolvedValue({ ok: true, paymentId: 'p1', status: 'COMPLETED' });
    await sweep({}, '2026-12-02T07:00:00Z');
    expect(mockCharge.mock.calls[0][0].attemptNumber).toBe(1);
    expect(mockCharge.mock.calls[0][0].amountCents).toBe(1234); // the stored amount, not the booth's monthly rent
    expect(written().status).toBe('COMPLETED');
  });

  it('asks Square about an unanswered payment first, and charges nothing when it went through', async () => {
    mockFind.mockResolvedValue({ outcome: 'PAID', paymentId: 'p9' });
    // Also after a card swap, and also when the booth has ended since.
    for (const vendorBooth of [booth, swapped, { ...booth, status: 'CANCELLED', vendorSquareCardId: null }]) {
      mockUpdate.mockClear();
      await sweep({ vendorBooth });
      expect(mockFind.mock.calls.slice(-1)[0][0]).toMatchObject({ chargeId: 'ch1', locationId: 'loc1', since: due.attemptStartedAt });
      expect(mockUpdate.mock.calls[0][0].data).toMatchObject({ status: 'COMPLETED', squarePaymentId: 'p9', attemptCount: 1 });
    }
    expect(mockCharge).not.toHaveBeenCalled();
  });

  it('an unanswered payment Square declined counts as a declined attempt', async () => {
    mockFind.mockResolvedValue({ outcome: 'DECLINED' });
    await sweep({});
    expect(mockCharge).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ status: 'FAILED_RETRYING', attemptCount: 1 });
    expect(written().nextRetryAt.getTime()).toBeGreaterThan(new Date('2026-12-04T07:00:00Z').getTime());
  });

  it('after a card swap the same attempt is repeated under the same number, never as a second payment', async () => {
    mockCharge.mockResolvedValueOnce({ ok: true, paymentId: 'p1', status: 'COMPLETED' });
    await sweep({ vendorBooth: swapped });
    expect(mockCharge.mock.calls.map((c) => [c[0].sharedCardId, c[0].attemptNumber])).toEqual([['k2', 1]]);

    // Square holds the first request after all: its answer is fetched with that exact request.
    mockCharge.mockReset();
    mockUpdate.mockClear();
    mockCharge.mockRejectedValueOnce(new Error('IDEMPOTENCY_KEY_REUSED')).mockResolvedValueOnce({ ok: true, paymentId: 'p1', status: 'COMPLETED' });
    await sweep({ vendorBooth: swapped });
    expect(mockCharge.mock.calls.map((c) => [c[0].sharedCardId, c[0].attemptNumber])).toEqual([['k2', 1], ['k1', 1]]);
    expect(mockUpdate.mock.calls[0][0].data).toMatchObject({ status: 'COMPLETED', squarePaymentId: 'p1' });
  });

  it('leaves the row alone when Square cannot be read', async () => {
    mockFind.mockRejectedValue(new Error('timeout'));
    await sweep({});
    expect(mockCharge).not.toHaveBeenCalled();
    expect(statuses()).toEqual([]);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('leaves the row alone when nothing is found and the organizer has another Square location now', async () => {
    for (const vendorBooth of [booth, { ...booth, vendorSquareCardId: null }]) {
      await sweep({ vendorBooth, attemptLocationId: 'loc-before' });
      expect(mockFind.mock.calls.slice(-1)[0][0]).toMatchObject({ locationId: 'loc-before' });
    }
    expect(mockCharge).not.toHaveBeenCalled();
    expect(statuses()).toEqual([]);
    expect(mockUnansweredNotice.mock.calls).toEqual([['ch1'], ['ch1']]); // the notice itself goes out once per row
  });

  it('two servers at once: the one that does not get the row charges nothing', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    await sweep({});
    await sweep({ status: 'FAILED_RETRYING', attemptCount: 1 });
    expect(mockFind).not.toHaveBeenCalled();
    expect(mockCharge).not.toHaveBeenCalled();
  });

  it('charges nobody while the hub owner is on a payout hold', async () => {
    mockHold.mockResolvedValue(true);
    await sweep({ attemptCount: 1, status: 'FAILED_RETRYING' });
    expect(mockCharge).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('never charges once the agreement ended, and records the rent as unpaid', async () => {
    const ended = [
      { ...booth, status: 'CANCELLED' }, { ...booth, deletedAt: new Date() }, { ...booth, vendorSquareCardId: null },
      { ...booth, rentAutoPaySince: new Date('2026-12-02T00:00:00Z') }, // turned off and on again after these days
    ];
    for (const vendorBooth of ended) {
      for (const status of ['FAILED_RETRYING', 'PENDING_SQUARE_ONBOARDING', 'PROCESSING', 'PENDING']) {
        mockUpdateMany.mockClear();
        const summary = await sweep({ vendorBooth, status, laterChargeNoticeAt: new Date() });
        expect(statuses()).toEqual(['UNPAID']);
        expect(summary.unpaid).toBe(1);
      }
    }
    expect(mockCharge).not.toHaveBeenCalled();
  });

  describe('rent that waits for the organizer to connect Square', () => {
    const waiting = { status: 'PENDING_SQUARE_ONBOARDING', laterChargeNoticeAt: new Date('2026-12-01T06:01:00Z'), lastAttemptAt: null, attemptStartedAt: null };
    const noSquare = { ...booth, hub: { organizer: { id: 'org1', squareOnboarded: false, squareLocationId: null } } };

    it('is charged once Square is connected and the vendor was told, as a first attempt', async () => {
      mockCharge.mockResolvedValue({ ok: false, code: 'CARD_DECLINED', message: 'declined' });
      await sweep(waiting, '2027-01-20T07:00:00Z');
      expect(mockCharge.mock.calls[0][0]).toMatchObject({ amountCents: 1234, attemptNumber: 1, sharedCardId: 'k1' });
      expect(written().noticeTriedAt).toBeNull(); // free again for a notice about this attempt
      expect(written()).toMatchObject({ status: 'FAILED_RETRYING', attemptCount: 1, nextRetryAt: new Date('2027-01-23T07:00:00Z') });
    });

    it('is not charged before the vendor was told; the notice goes first', async () => {
      await sweep({ ...waiting, laterChargeNoticeAt: null });
      expect(mockLaterNotice).toHaveBeenCalledWith('ch1');
      expect(mockCharge).not.toHaveBeenCalled();
    });

    it('leaves rows from before these notices alone', async () => {
      await sweep(waiting, '2027-01-20T07:00:00Z');
      const picks = mockChargeFindMany.mock.calls[0][0].where.OR.find((w: any) => w.status === 'PENDING_SQUARE_ONBOARDING');
      expect(picks.OR).toEqual([{ noticeTriedAt: { not: null } }, { createdAt: { gte: new Date('2027-01-06T07:00:00Z') } }]);
    });

    it('becomes unpaid when the vendor cannot be told, or after 60 days', async () => {
      mockLaterNotice.mockResolvedValue({ sent: false, undeliverable: true });
      await sweep({ ...waiting, laterChargeNoticeAt: null });
      expect(statuses()).toEqual(['UNPAID']);
      mockUpdateMany.mockClear();
      await sweep(waiting, '2027-01-31T07:00:00Z');
      expect(statuses()).toEqual(['UNPAID']);
      expect(mockCharge).not.toHaveBeenCalled();
    });

    it('a retry that finds Square disconnected waits like the others, and an unanswered payment keeps its status', async () => {
      await sweep({ status: 'FAILED_RETRYING', attemptCount: 1, vendorBooth: noSquare });
      expect(statuses()).toEqual(['PENDING_SQUARE_ONBOARDING']);
      expect(mockLaterNotice).toHaveBeenCalledTimes(1);
      expect(mockUpdateMany.mock.calls[0][0].data.noticeTriedAt).toBeNull();
      // The vendor was told before: the date stays set, so later sweeps still pick the row up.
      mockUpdateMany.mockClear();
      await sweep({ status: 'FAILED_RETRYING', attemptCount: 1, vendorBooth: noSquare, laterChargeNoticeAt: waiting.laterChargeNoticeAt });
      expect(mockUpdateMany.mock.calls[0][0].data.noticeTriedAt).toEqual(waiting.laterChargeNoticeAt);
      mockUpdateMany.mockClear();
      await sweep({ vendorBooth: noSquare }, '2026-12-02T05:00:00Z');
      expect(mockUnansweredNotice).not.toHaveBeenCalled(); // less than a day old: Square may be back tomorrow
      await sweep({ vendorBooth: noSquare });
      expect(mockUnansweredNotice).toHaveBeenCalledWith('ch1');
      (resolveOrganizerSquareAccessToken as jest.Mock).mockRejectedValueOnce(new (SquareOnboardingIncompleteError as any)('x'));
      await sweep({});
      expect(mockUpdateMany).not.toHaveBeenCalled();
    });
  });
});
