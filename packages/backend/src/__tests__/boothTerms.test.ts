/**
 * Booth terms (services/boothRevenueShare.ts, services/boothRentOwed.ts and their routes): a higher market share waits for the vendor,
 * a lower one counts at once, and rent no card is charged for is recorded, told once and closed by hand.
 */
jest.mock('../middleware/auth', () => ({}));
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('@prisma/client/runtime/library', () => {
  // Enough of Decimal for these paths, in plain numbers.
  class Decimal {
    n: number;
    constructor(n: any) { this.n = Number(n); }
    plus(o: any) { return new Decimal(this.n + Number(o)); }
    minus(o: any) { return new Decimal(this.n - Number(o)); }
    div(o: any) { return new Decimal(this.n / Number(o)); }
    toFixed(d: number) { return this.n.toFixed(d); }
    toString() { return String(this.n); }
    valueOf() { return this.n; }
  }
  return { Decimal };
});
jest.mock('../services/squareConnectService', () => ({ buildSquareAuthorizeUrl: jest.fn(), resolveExistingSquareIdentityForUser: jest.fn() }));
jest.mock('../utils/square', () => ({ getSquarePlatformClient: jest.fn() }));
jest.mock('../services/squareVendorBoothCartService', () => ({ createSquareSharedCardForBoothFee: jest.fn() }));
jest.mock('../services/vendorBoothInviteEmailService', () => ({ sendVendorBoothInviteEmail: jest.fn(async () => ({ sent: false })), escapeHtml: (t: string) => t }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn(async () => ({ sent: true })) } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isHardSuppressed: jest.fn(async () => false) } }));
jest.mock('../services/emailTemplateService', () => ({ buildEmail: (m: { body: string }) => m.body }));

import { prisma } from '../lib/prisma';
import { createNotification } from '../services/notificationService';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { suppressionService } from '../services/suppressionService';
import {
  acceptBoothRevenueShare, cancelVendorBoothFeeBillingSetup, claimVendorBooth, deleteVendorBooth, getPublicBoothSummary, getVendorBoothPayouts,
  markBoothFeeChargePaid, updateVendorBooth,
} from '../controllers/vendorBoothController';
import { previewVendorBoothSettlement } from '../controllers/vendorBoothSettlementController';
import { currentRevenueShare, planRevenueShareChange, waitingRevenueShare } from '../services/boothRevenueShare';
import { sendUnpaidRentNotices } from '../services/boothRentOwed';
import { notifyBoothRentChargedLater, notifyBoothRentUnanswered, retryShareRaiseNotices, sendShareRaiseNotice } from '../services/vendorBoothLifecycleNotificationService';

const db = prisma as any;
const send = transactionalEmailService.emails.send as unknown as jest.Mock;
const notify = createNotification as unknown as jest.Mock;
const suppressed = suppressionService.isHardSuppressed as unknown as jest.Mock;
const DAY = 24 * 60 * 60 * 1000;
const d = (s: string) => new Date(s.length === 10 ? `${s}T00:00:00Z` : s);

let booth: any;
let charges: any[];
let changes: any[];

/** The part of a Prisma `where` these paths use. */
const same = (a: any, b: any) => (a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : (a ?? null) === b);
function matches(row: any, where: any = {}): boolean {
  return Object.entries(where).every(([key, want]: [string, any]) => {
    if (want === undefined) return true;
    if (key === 'OR') return want.some((w: any) => matches(row, w));
    const have = row[key] ?? null;
    if (want === null || want instanceof Date || typeof want !== 'object') return same(have, want);
    if ('in' in want) return want.in.includes(have);
    if ('not' in want) return have !== want.not;
    if (have === null) return false;
    return (want.lt === undefined || have < want.lt) && (want.lte === undefined || have <= want.lte) && (want.gte === undefined || have >= want.gte) && (want.gt === undefined || have > want.gt);
  });
}
const table = (rows: () => any[], view = (r: any) => ({ ...r })) => ({
  findUnique: jest.fn(async ({ where }: any) => { const r = rows().find((x) => matches(x, where)); return r ? view(r) : null; }),
  findFirst: jest.fn(async ({ where }: any) => { const r = rows().find((x) => matches(x, where)); return r ? view(r) : null; }),
  findMany: jest.fn(async ({ where }: any = {}) => rows().filter((x) => matches(x, where)).map(view)),
  update: jest.fn(async ({ where, data }: any) => {
    const r = rows().find((x) => matches(x, where));
    if (!r) throw Object.assign(new Error('not found'), { code: 'P2025' });
    const { rentChanges, ...rest } = data;
    if (rentChanges) changes.push({ vendorBoothId: r.id, ...rentChanges.create });
    return view(Object.assign(r, rest));
  }),
  updateMany: jest.fn(async ({ where, data }: any) => { const hit = rows().filter((x) => matches(x, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; }),
});

async function call(handler: any, userId: string, params: Record<string, string>, body: unknown = {}) {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  res.send = () => res;
  await handler({ user: { id: userId }, params, body, query: {} }, res);
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); // notices that go out after the answer
  return res;
}
const put = (body: unknown) => call(updateVendorBooth, 'uOwner', { hubId: 'hub1', boothId: 'b1' }, body);
const accept = (revenueSharePercent: unknown, userId = 'uVendor') => call(acceptBoothRevenueShare, userId, { vendorBoothId: 'b1' }, { revenueSharePercent });
const mails = () => send.mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RESEND_API_KEY = 'test';
  send.mockImplementation(async () => ({ sent: true }));
  suppressed.mockImplementation(async () => false);
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  charges = [];
  changes = [];
  const hub = { id: 'hub1', name: 'Market', organizer: { id: 'org1', businessName: 'Owner Co', userId: 'uOwner', subscriptionTier: 'TEAMS', user: { email: 'owner@example.com' } } };
  booth = {
    id: 'b1', hubId: 'hub1', boothNumber: '7', vendorName: 'Vera', vendorEmail: 'vera@example.com', userId: 'uVendor', status: 'CONFIRMED', deletedAt: null, isHubOwnerBooth: false,
    boothToken: 'tok', boothFee: 0, revenueSharePercent: 10, pendingRevenueSharePercent: null, pendingRevenueShareSetAt: null, pendingRevenueShareStartsAt: null, pendingRevenueShareTriedAt: null,
    vendorSquarePlatformCustomerId: null, vendorSquareCardId: null, rentAutoPaySince: null, inviteSentAt: d('2026-06-01'), confirmedAt: d('2026-06-10'), createdAt: d('2026-06-01'),
    user: { email: 'vera@example.com' }, hub, items: [{ id: 'i1', price: 500 }],
  };
  Object.assign(db, {
    organizer: { findUnique: jest.fn(async () => ({ id: 'org1', subscriptionTier: 'TEAMS' })) },
    organizerWorkspace: { findFirst: jest.fn(async () => ({ id: 'ws1' })) },
    saleHub: { findFirst: jest.fn(async () => ({ id: 'hub1' })), findUnique: jest.fn(async () => ({ organizer: { userId: 'uOwner' } })) },
    vendorBooth: table(() => [booth], (r) => ({ ...r, rentChanges: [...changes] })),
    vendorBoothPayout: { findMany: jest.fn(async () => []) },
    vendorBoothSettlementBatch: { findFirst: jest.fn(async () => null) },
    vendorBoothRentChange: { findMany: jest.fn(async () => [...changes]) },
    vendorBoothFeeCharge: {
      ...table(() => charges, (r) => ({ ...r, vendorBooth: { ...booth } })),
      create: jest.fn(async ({ data }: any) => {
        if (charges.some((c) => same(c.periodStart, data.periodStart) && same(c.periodEnd, data.periodEnd))) throw Object.assign(new Error('exists'), { code: 'P2002' });
        charges.push({ id: `ch${charges.length + 1}`, createdAt: new Date(), unpaidNoticeAt: null, laterChargeNoticeAt: null, noticeTriedAt: null, ...data });
        return charges[charges.length - 1];
      }),
    },
  });
  db.vendorBooth.findFirst.mockImplementation(async ({ where }: any) => (where.id?.not || !matches(booth, where) ? null : { ...booth }));
});

describe('which share a sale has', () => {
  const now = d('2027-01-15');
  it('the old one until the raise starts, the new one from that moment', () => {
    const b = { revenueSharePercent: 10, pendingRevenueSharePercent: 15, pendingRevenueShareStartsAt: now };
    expect(currentRevenueShare(b, new Date(+now - 1))).toBe(10);
    expect(currentRevenueShare(b, now)).toBe(15);
    expect(waitingRevenueShare(b, now)).toBeNull();
    // No notice, no start, however long ago it was set.
    const untold = { ...b, pendingRevenueShareStartsAt: null, pendingRevenueShareSetAt: d('2020-01-01') };
    expect(currentRevenueShare(untold, now)).toBe(10);
    expect(waitingRevenueShare(untold, now)).toEqual({ percent: 15, startsAt: null });
  });

  it('a raise that has started is the share later changes are measured from', () => {
    const b = { userId: 'v', revenueSharePercent: 10, pendingRevenueSharePercent: 20, pendingRevenueShareStartsAt: d('2027-01-01') };
    expect(planRevenueShareChange(b, 20, now)).toBeNull();
    expect(planRevenueShareChange(b, 15, now)).toMatchObject({ kind: 'NOW', from: 20, to: 15, data: { revenueSharePercent: 15, pendingRevenueSharePercent: null } });
    expect(planRevenueShareChange(b, 25, now)).toMatchObject({ kind: 'RAISE', from: 20, data: { revenueSharePercent: 20, pendingRevenueSharePercent: 25, pendingRevenueShareStartsAt: null } });
  });
});

describe('the organizer changes the share of a claimed booth', () => {
  it('a raise waits 30 days from the notice, by mail and in-app, and both pages show it', async () => {
    const before = Date.now();
    const { body } = await put({ revenueSharePercent: 15 });
    expect(booth).toMatchObject({ revenueSharePercent: 10, pendingRevenueSharePercent: 15 });
    const days = (+booth.pendingRevenueShareStartsAt - before) / DAY;
    expect(days >= 30 && days < 30.01).toBe(true);
    expect(body).toMatchObject({ revenueSharePercent: 10, pendingRevenueShare: { percent: 15, startsAt: booth.pendingRevenueShareStartsAt } });
    expect(body).not.toHaveProperty('pendingRevenueShareTriedAt');
    expect(mails().map((m) => m.to)).toEqual(['vera@example.com']);
    for (const text of ['10%', '15%', 'accept it']) expect(mails()[0].html).toContain(text);
    expect(notify.mock.calls.map((c) => c[0])).toEqual(['uVendor']);
    const page = await call(getVendorBoothPayouts, 'uVendor', { vendorBoothId: 'b1' });
    expect(page.body).toMatchObject({ revenueSharePercent: 10, pendingRevenueShare: { percent: 15 } });
  });

  it('without a sent mail the 30 days do not start; the daily sweep sends it, once', async () => {
    send.mockImplementationOnce(async () => { throw new Error('mail down'); });
    const { body } = await put({ revenueSharePercent: 15 });
    expect(body.pendingRevenueShare).toEqual({ percent: 15, startsAt: null });
    await retryShareRaiseNotices(); // the same day: already tried
    expect(send).toHaveBeenCalledTimes(1);
    booth.pendingRevenueShareTriedAt = new Date(Date.now() - DAY);
    await Promise.all([retryShareRaiseNotices(), retryShareRaiseNotices()]); // two servers
    expect(send).toHaveBeenCalledTimes(2);
    expect(+booth.pendingRevenueShareStartsAt).toBeGreaterThan(Date.now() + 29 * DAY);
    await retryShareRaiseNotices();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a mail the mail service did not take, or an address it may not write to, starts nothing either', async () => {
    send.mockImplementation(async () => ({ sent: false, reason: 'not_configured' }));
    await put({ revenueSharePercent: 15 });
    expect(booth.pendingRevenueShareStartsAt).toBeNull();
    booth.pendingRevenueShareTriedAt = null;
    suppressed.mockImplementation(async () => true);
    expect(await sendShareRaiseNotice('b1')).toMatchObject({ sent: false, undeliverable: true });
    expect(booth.pendingRevenueShareStartsAt).toBeNull();
  });

  it('a second raise replaces the first and starts its own 30 days; the same one again changes nothing', async () => {
    await put({ revenueSharePercent: 15 });
    booth.pendingRevenueShareStartsAt = new Date(Date.now() + DAY);
    booth.pendingRevenueShareSetAt = new Date(Date.now() - 29 * DAY);
    await put({ revenueSharePercent: 15 });
    expect(send).toHaveBeenCalledTimes(1);
    await put({ revenueSharePercent: 20 });
    expect(booth).toMatchObject({ revenueSharePercent: 10, pendingRevenueSharePercent: 20 });
    expect(+booth.pendingRevenueShareStartsAt).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a lower share counts at once and ends a waiting raise; the vendor is told', async () => {
    await put({ revenueSharePercent: 15 });
    await put({ revenueSharePercent: 5 });
    expect(booth).toMatchObject({ revenueSharePercent: 5, pendingRevenueSharePercent: null, pendingRevenueShareStartsAt: null });
    expect(mails()[1].subject).toContain('is now 5%');
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('setting the current share again takes a raise back, and other edits leave it waiting', async () => {
    await put({ revenueSharePercent: 15 });
    await put({ vendorName: 'Vera B' });
    expect(booth.pendingRevenueSharePercent).toBe(15);
    await put({ revenueSharePercent: 10 });
    expect(booth.pendingRevenueSharePercent).toBeNull();
    expect(mails()[1].html).toContain('took back the raise to 15%');
  });

  it('still refuses more than 30% and changes nothing', async () => {
    expect((await put({ revenueSharePercent: 31 })).statusCode).toBe(400);
    expect(booth.pendingRevenueSharePercent).toBeNull();
  });

  it('answers 409 when the booth was claimed or a raise accepted since it was read', async () => {
    db.vendorBooth.findFirst.mockImplementationOnce(async () => ({ ...booth, userId: null }));
    expect((await put({ revenueSharePercent: 25 })).statusCode).toBe(409);
    expect(booth).toMatchObject({ revenueSharePercent: 10, pendingRevenueSharePercent: null });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the vendor accepts', () => {
  it('starts the raise now, tells the organizer, and a second click is fine', async () => {
    await put({ revenueSharePercent: 15 });
    notify.mockClear();
    expect((await accept(15)).body).toEqual({ revenueSharePercent: 15, pendingRevenueShare: null });
    expect(booth).toMatchObject({ revenueSharePercent: 15, pendingRevenueSharePercent: null });
    expect(notify.mock.calls.map((c) => c[0])).toEqual(['uOwner']);
    expect((await accept(15)).statusCode).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('only the vendor of the booth, and only the share they were shown', async () => {
    await put({ revenueSharePercent: 15 });
    expect((await accept(15, 'uOwner')).statusCode).toBe(403);
    await put({ revenueSharePercent: 20 });
    for (const wrong of [15, undefined, 'x', 30]) expect((await accept(wrong)).statusCode).toBe(409);
    expect(booth.revenueSharePercent).toBe(10);
  });
});

describe('a booth nobody has claimed', () => {
  const claim = (body: unknown) => call(claimVendorBooth, 'uVendor', { boothToken: 'tok' }, body);
  beforeEach(() => { booth.userId = null; booth.status = 'PENDING'; });

  it('shows its terms before the vendor confirms them, and not after', async () => {
    booth.boothFee = 80;
    expect((await call(getPublicBoothSummary, '', { boothToken: 'tok' })).body.terms).toEqual({ revenueSharePercent: 10, boothFee: '80' });
    booth.userId = 'uVendor';
    expect((await call(getPublicBoothSummary, '', { boothToken: 'tok' })).body).not.toHaveProperty('terms');
  });

  it('a raise is simply set, and a vendor who saw the old terms is asked to look again', async () => {
    await put({ revenueSharePercent: 25 });
    expect(booth).toMatchObject({ revenueSharePercent: 25, pendingRevenueSharePercent: null });
    expect((await claim({ revenueSharePercent: 10, boothFee: '0' })).statusCode).toBe(409);
    expect((await claim({ revenueSharePercent: 25, boothFee: '5' })).statusCode).toBe(409);
    expect(booth.userId).toBeNull();
    expect((await claim({ revenueSharePercent: 25, boothFee: '0' })).statusCode).toBe(200);
    expect(booth.userId).toBe('uVendor');
  });

  it('a share that changes while the claim is being made stops the claim', async () => {
    db.vendorBooth.findUnique.mockImplementationOnce(async () => ({ ...booth, revenueSharePercent: 5 }));
    expect((await claim({ revenueSharePercent: 5 })).statusCode).toBe(409);
    expect(booth.userId).toBeNull();
  });
});

describe('rent no card is charged for', () => {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const daysInMonth = Math.round((+monthEnd - +monthStart) / DAY);
  const withCard = { vendorSquarePlatformCustomerId: 'cus', vendorSquareCardId: 'card', rentAutoPaySince: d('2026-06-12') };
  const billed = { id: 'old', vendorBoothId: 'b1', hubId: 'hub1', amountCents: 9000, periodStart: lastMonth, periodEnd: monthStart, createdAt: now, unpaidNoticeAt: null, noticeTriedAt: null };

  it('a booth cancelled mid-month: the used days are recorded, both sides told once, and no card is kept', async () => {
    Object.assign(booth, withCard, { boothFee: daysInMonth }); // $1 a day
    charges.push({ ...billed, status: 'COMPLETED' });
    const today = now.getUTCDate();
    await call(deleteVendorBooth, 'uOwner', { hubId: 'hub1', boothId: 'b1' });
    expect(booth).toMatchObject({ status: 'CANCELLED', vendorSquareCardId: null, rentAutoPaySince: null });
    expect(charges).toHaveLength(2);
    expect(charges[1]).toMatchObject({ status: 'UNPAID', amountCents: today * 100, periodStart: monthStart, periodEnd: new Date(+monthStart + today * DAY), coversFrom: null });
    expect(charges[1].unpaidNoticeAt).toBeInstanceOf(Date);
    const unpaid = mails().filter((m) => m.subject.includes('unpaid'));
    expect(unpaid.map((m) => m.to)).toEqual(['vera@example.com', 'owner@example.com']);
    expect(unpaid[0].html).toContain('We will not charge a card for it');
    send.mockClear();
    await Promise.all([sendUnpaidRentNotices(), sendUnpaidRentNotices()]);
    expect(send).not.toHaveBeenCalled();
  });

  it('last month counts too when the monthly run has not been there', async () => {
    booth.boothFee = 100;
    await put({ status: 'REJECTED' });
    expect(charges.map((c) => c.periodStart)).toEqual([lastMonth, monthStart]);
    expect(charges[0]).toMatchObject({ status: 'UNPAID', amountCents: 10000, periodEnd: monthStart });
  });

  it('a booth without rent leaves no row and no rent mail', async () => {
    await call(deleteVendorBooth, 'uOwner', { hubId: 'hub1', boothId: 'b1' });
    expect(charges).toEqual([]);
    expect(mails().some((m) => /rent/i.test(m.subject))).toBe(false);
  });

  it('turning automatic payment off, or a raise that does so, stops charges still open and leaves the others', async () => {
    for (const end of [() => call(cancelVendorBoothFeeBillingSetup, 'uVendor', { vendorBoothId: 'b1' }), () => put({ boothFee: 95 })]) {
      Object.assign(booth, withCard, { boothFee: 90 });
      charges = [{ ...billed, status: 'FAILED_RETRYING' }, { ...billed, id: 'paid', status: 'COMPLETED' }, { ...billed, id: 'open', status: 'PROCESSING' }];
      send.mockClear();
      await end();
      expect(charges.map((c) => c.status)).toEqual(['UNPAID', 'COMPLETED', 'PROCESSING']);
      expect(mails().filter((m) => m.subject.includes('unpaid'))).toHaveLength(2);
    }
  });

  it('when automatic payment ends, the organizer hears what this month comes to so far, and no row is made for it', async () => {
    const soFar = `$${now.getUTCDate()}.00`;
    Object.assign(booth, withCard, { boothFee: daysInMonth }); // $1 a day
    await call(cancelVendorBoothFeeBillingSetup, 'uVendor', { vendorBoothId: 'b1' });
    expect(mails().map((m) => m.to)).toEqual(['owner@example.com']);
    expect(mails()[0].html).toContain(`So far this month that is ${soFar}, for `);
    expect(notify.mock.calls[0][3]).toContain(soFar);
    expect(charges).toEqual([]);

    notify.mockClear();
    Object.assign(booth, withCard, { boothFee: daysInMonth });
    await put({ boothFee: daysInMonth * 2 }); // each day so far still counts at the old rent
    expect(notify.mock.calls.find((c) => c[0] === 'uOwner')![3]).toContain(soFar);
    expect(charges).toEqual([]);
  });

  it('names no amount when the days so far have a row already, or there is no rent', async () => {
    const tomorrow = new Date(+monthStart + now.getUTCDate() * DAY);
    charges.push({ ...billed, status: 'UNPAID', periodStart: monthStart, periodEnd: tomorrow, unpaidNoticeAt: now });
    for (const boothFee of [90, 0]) {
      Object.assign(booth, withCard, { boothFee });
      send.mockClear();
      await call(cancelVendorBoothFeeBillingSetup, 'uVendor', { vendorBoothId: 'b1' });
      expect(mails()).toHaveLength(1);
      expect(mails()[0].html).not.toContain('So far this month');
      charges = [];
    }
  });

  it('a payment Square can no longer be asked about: the organizer is told once, or again when the mail did not go out', async () => {
    charges.push({ ...billed, status: 'PROCESSING', periodStart: d('2026-12-01'), periodEnd: d('2027-01-01') });
    send.mockImplementationOnce(async () => { throw new Error('mail down'); });
    await notifyBoothRentUnanswered('old');
    expect(charges[0].noticeTriedAt).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    send.mockClear();
    await Promise.all([notifyBoothRentUnanswered('old'), notifyBoothRentUnanswered('old')]);
    await notifyBoothRentUnanswered('old');
    expect(mails().map((m) => m.to)).toEqual(['owner@example.com']);
    expect(mails()[0].html).toContain('$90.00');
    expect(mails()[0].html).toContain('December 2026');
    expect(notify.mock.calls.map((c) => c[0])).toEqual(['uOwner']);
    expect(charges[0].status).toBe('PROCESSING');
  });

  it('every rent change is kept with its date, a save without a change is not', async () => {
    booth.boothFee = 90;
    await put({ boothFee: 90 });
    expect(changes).toEqual([]);
    await put({ boothFee: 60 });
    expect(changes).toMatchObject([{ oldFeeCents: 9000, newFeeCents: 6000 }]);
  });

  it('a notice that could not be sent is tried again another day', async () => {
    charges.push({ ...billed, status: 'PENDING_PAYMENT_METHOD' });
    send.mockImplementationOnce(async () => { throw new Error('mail down'); });
    await sendUnpaidRentNotices();
    expect(charges[0].unpaidNoticeAt).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    charges[0].noticeTriedAt = new Date(Date.now() - DAY);
    await sendUnpaidRentNotices();
    expect(charges[0].unpaidNoticeAt).toBeInstanceOf(Date);
    expect(notify.mock.calls.map((c) => c[0])).toEqual(['uVendor', 'uOwner']);
  });

  it('the later-charge notice names the amount and the days, and marks the row only when the mail went out', async () => {
    charges.push({ ...billed, status: 'PENDING_SQUARE_ONBOARDING', laterChargeNoticeAt: null, periodStart: d('2026-12-01'), periodEnd: d('2027-01-01'), coversFrom: d('2026-12-20') });
    send.mockImplementationOnce(async () => { throw new Error('mail down'); });
    await notifyBoothRentChargedLater('old');
    expect(charges[0].laterChargeNoticeAt).toBeNull();
    charges[0].noticeTriedAt = null;
    await Promise.all([notifyBoothRentChargedLater('old'), notifyBoothRentChargedLater('old')]);
    expect(charges[0].laterChargeNoticeAt).toBeInstanceOf(Date);
    expect(mails().slice(1).map((m) => m.to)).toEqual(['vera@example.com', 'owner@example.com']);
    expect(mails()[1].html).toContain('$90.00');
    expect(mails()[1].html).toContain('December 20 to 31, 2026');
  });

  it('the organizer marks open rent as paid by hand, and only that', async () => {
    const mark = async (over: any, userId = 'uOwner') => {
      charges = [{ ...billed, attemptStartedAt: null, lastAttemptAt: null, ...over }];
      return (await call(markBoothFeeChargePaid, userId, { hubId: 'hub1', chargeId: 'old' })).statusCode;
    };
    for (const status of ['UNPAID', 'PENDING_PAYMENT_METHOD', 'PENDING_SQUARE_ONBOARDING', 'FAILED', 'FAILED_RETRYING', 'FAILED_FINAL']) {
      expect(await mark({ status })).toBe(200);
      expect(charges[0]).toMatchObject({ status: 'PAID_BY_HAND', nextRetryAt: null });
      expect(charges[0].paidByHandAt).toBeInstanceOf(Date);
    }
    expect(await mark({ status: 'PAID_BY_HAND' })).toBe(200); // a second click
    for (const status of ['COMPLETED', 'CANCELLED', 'PENDING']) expect(await mark({ status })).toBe(409);
    // A card payment that is running stays; one without an answer for more than a day can be closed.
    const hours = (n: number) => new Date(Date.now() - n * 60 * 60 * 1000);
    expect(await mark({ status: 'PROCESSING', attemptStartedAt: hours(2), lastAttemptAt: hours(2) })).toBe(409);
    expect(await mark({ status: 'PROCESSING', attemptStartedAt: hours(50), lastAttemptAt: hours(0) })).toBe(409);
    expect(await mark({ status: 'PROCESSING', attemptStartedAt: hours(50), lastAttemptAt: hours(2) })).toBe(200);
    expect(await mark({ status: 'UNPAID', hubId: 'other' })).toBe(404);
    db.saleHub.findFirst.mockImplementationOnce(async () => null); // somebody else's market
    expect(await mark({ status: 'UNPAID' }, 'uOther')).toBe(404);
    expect(charges[0].status).toBe('UNPAID');
  });

  it('the settlement preview takes off this month\'s rent by the same days as the real charge', async () => {
    const rentShown = async (over: any) => {
      Object.assign(booth, { status: 'CONFIRMED', confirmedAt: d('2026-06-10'), boothFee: 310 }, over);
      const lines = db.vendorBooth.findMany;
      lines.mockImplementationOnce(async () => [{ ...booth, rentChanges: [...changes] }]);
      return Number((await call(previewVendorBoothSettlement, 'uOwner', { hubId: 'hub1' })).body.booths[0].boothFee);
    };
    expect(await rentShown({})).toBe(310);
    const lastDay = new Date(+monthEnd - DAY);
    expect(await rentShown({ confirmedAt: lastDay })).toBe(Math.round(31000 / daysInMonth) / 100);
    expect(await rentShown({ status: 'PENDING' })).toBe(0);
  });
});
