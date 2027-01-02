/**
 * Booth rent changed by the hub owner: refused when it makes no sense, automatic payment off when it goes up, the vendor told either way.
 */
jest.mock('../middleware/auth', () => ({}));
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/squareConnectService', () => ({ buildSquareAuthorizeUrl: jest.fn(), resolveExistingSquareIdentityForUser: jest.fn() }));
jest.mock('../utils/square', () => ({ getSquarePlatformClient: jest.fn() }));
jest.mock('../services/squareVendorBoothCartService', () => ({ createSquareSharedCardForBoothFee: jest.fn(async () => ({ platformCustomerId: 'cus_new', sharedCardId: 'card_new' })) }));
jest.mock('../services/vendorBoothInviteEmailService', () => ({ sendVendorBoothInviteEmail: jest.fn(async () => ({ sent: false })), escapeHtml: (t: string) => t }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn(async () => undefined) } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isHardSuppressed: jest.fn(async () => false) } }));
jest.mock('../services/emailTemplateService', () => ({ buildEmail: (m: { body: string }) => m.body }));

import { prisma } from '../lib/prisma';
import { createNotification } from '../services/notificationService';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { cancelVendorBoothFeeBillingSetup, squareSetupVendorBoothFeeBilling, updateVendorBooth } from '../controllers/vendorBoothController';
import { notifyBoothRentCharged, notifyBoothRentChargeFailed } from '../services/vendorBoothLifecycleNotificationService';

const db = prisma as any;
const send = transactionalEmailService.emails.send as unknown as jest.Mock;
const SINCE = new Date('2026-06-12T15:00:00Z');
let booth: any;

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: any) => ((res.body = b), res);
  return res;
}
async function setFee(boothFee: unknown) {
  const res = makeRes();
  await updateVendorBooth({ user: { id: 'uOwner' }, params: { hubId: 'hub1', boothId: 'b1' }, body: { boothFee } } as any, res);
  await new Promise((r) => setTimeout(r, 0)); // the notice is sent after the answer
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RESEND_API_KEY = 'test';
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  booth = {
    id: 'b1', hubId: 'hub1', boothNumber: '7', vendorName: 'Vera', vendorEmail: 'vera@example.com', userId: 'uVendor', status: 'CONFIRMED', deletedAt: null,
    isHubOwnerBooth: false, boothToken: 'tok', boothFee: 100, revenueSharePercent: 0, vendorSquarePlatformCustomerId: 'cus_1', vendorSquareCardId: 'card_1', vendorSquareBillingCancelledAt: null,
    rentAutoPaySince: SINCE, confirmedAt: new Date('2026-06-10T15:00:00Z'), createdAt: new Date('2026-06-01T15:00:00Z'),
    user: { email: 'vera@example.com' }, hub: { name: 'Market', organizer: { businessName: 'Owner Co', userId: 'uOwner', squareOnboarded: true, squareMerchantId: 'M1', squareAccessTokenEncrypted: 't', squareLocationId: 'L1', user: { email: 'owner@example.com' } } },
  };
  Object.assign(db, {
    vendorBoothRentChange: { findMany: jest.fn(async () => []) },
    vendorBoothFeeCharge: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 0 })) },
    organizer: { findUnique: jest.fn(async () => ({ id: 'org1' })) },
    organizerWorkspace: { findFirst: jest.fn(async () => ({ id: 'ws1' })) },
    saleHub: { findFirst: jest.fn(async () => ({ id: 'hub1' })) },
    vendorBooth: {
      findFirst: jest.fn(async () => ({ ...booth })),
      findUnique: jest.fn(async () => ({ ...booth })),
      update: jest.fn(async ({ data }: any) => ({ ...Object.assign(booth, data) })),
      updateMany: jest.fn(async ({ data }: any) => (Object.assign(booth, data), { count: 1 })),
    },
  });
});

describe('changing the rent of a booth', () => {
  it('refuses negative, absurd and non-numeric amounts and changes nothing', async () => {
    for (const bad of [-1, 10000.01, 'abc', '', null, NaN, Infinity, [], {}]) {
      const res = await setFee(bad);
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toContain('Booth fee must be');
    }
    expect(db.vendorBooth.update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('a raise turns automatic payment off in the same write and tells the vendor both amounts and what to do', async () => {
    const res = await setFee(150);
    expect(res.statusCode).toBe(200);
    expect(res.body.autoPayTurnedOff).toBe(true);
    expect(db.vendorBooth.update).toHaveBeenCalledTimes(1);
    expect(booth).toMatchObject({ vendorSquareCardId: null, vendorSquarePlatformCustomerId: null, rentAutoPaySince: null });
    expect(booth.vendorSquareBillingCancelledAt).toBeInstanceOf(Date);
    const mail = send.mock.calls[0][0];
    expect(mail.to).toBe('vera@example.com');
    expect(mail.html).toContain('$100.00');
    expect(mail.html).toContain('$150.00');
    expect(mail.html).toContain('turn on auto-pay again');
    expect((createNotification as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['uVendor', 'uOwner']);
  });

  it('a lower rent keeps automatic payment on and just says so', async () => {
    const res = await setFee('80');
    expect(res.statusCode).toBe(200);
    expect(res.body.autoPayTurnedOff).toBeUndefined();
    expect(booth).toMatchObject({ vendorSquareCardId: 'card_1', rentAutoPaySince: SINCE });
    expect(send.mock.calls[0][0].html).toContain('Auto-pay stays on');
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('saving the same rent again tells nobody and leaves automatic payment alone', async () => {
    await setFee(100);
    expect(send).not.toHaveBeenCalled();
    expect(booth.vendorSquareCardId).toBe('card_1');
  });
});

describe('turning automatic payment on again', () => {
  const setup = async (body: any) => {
    const res = makeRes();
    await squareSetupVendorBoothFeeBilling({ user: { id: 'uVendor' }, params: { vendorBoothId: 'b1' }, body } as any, res);
    return res;
  };

  it('saves the card when the page showed the current rent, and refuses when it showed an older one', async () => {
    expect((await setup({ sourceId: 's', boothFee: '90' })).statusCode).toBe(409);
    expect(booth.vendorSquareCardId).toBe('card_1');
    expect((await setup({ sourceId: 's', boothFee: '100' })).statusCode).toBe(200);
    expect(booth).toMatchObject({ vendorSquareCardId: 'card_new', vendorSquareBillingCancelledAt: null });
  });

  it('a swapped card keeps the start date; a first card, or one saved without a date, starts today', async () => {
    await setup({ sourceId: 's' });
    expect(booth).toMatchObject({ vendorSquareCardId: 'card_new', rentAutoPaySince: SINCE });
    for (const before of [{ vendorSquareCardId: null, rentAutoPaySince: null }, { vendorSquareCardId: 'card_1', rentAutoPaySince: null }]) {
      Object.assign(booth, before);
      const from = Date.now();
      await setup({ sourceId: 's' });
      expect(booth.rentAutoPaySince.getTime()).toBeGreaterThanOrEqual(from);
    }
  });

  it('cancelling clears the start date, so turning it on again starts a new one', async () => {
    await cancelVendorBoothFeeBillingSetup({ user: { id: 'uVendor' }, params: { vendorBoothId: 'b1' } } as any, makeRes());
    expect(booth).toMatchObject({ vendorSquareCardId: null, rentAutoPaySince: null });
    await setup({ sourceId: 's' });
    expect(booth.rentAutoPaySince.getTime()).toBeGreaterThan(SINCE.getTime());
  });
});

describe('what the rent notices say was covered', () => {
  const charge = (over: any) => {
    db.vendorBoothFeeCharge = {
      findUnique: jest.fn(async () => ({
        id: 'ch1', amountCents: 4000, periodStart: new Date('2026-12-01T00:00:00Z'), periodEnd: new Date('2027-01-01T00:00:00Z'), coversFrom: null, ...over, vendorBooth: { ...booth },
      })),
    };
  };
  const from = new Date('2026-12-20T00:00:00Z');

  it('a receipt names the month, or the days and why it is only part of it', async () => {
    charge({});
    await notifyBoothRentCharged('ch1');
    expect(send.mock.calls[0][0].html).toContain('covering December 2026.');
    expect(send.mock.calls[0][0].html).not.toContain('part of the month');

    charge({ coversFrom: from });
    await notifyBoothRentCharged('ch1');
    expect(send.mock.calls[1][0].html).toContain('covering December 20 to 31, 2026.');
    expect(send.mock.calls[1][0].html).toContain('This is for part of the month: automatic payment started on December 20.');

    booth.confirmedAt = new Date('2026-12-20T15:00:00Z');
    charge({ coversFrom: from });
    await notifyBoothRentCharged('ch1');
    expect(send.mock.calls[2][0].html).toContain('This is for part of the month: your booth started on December 20.');
  });

  it('a failure notice names the same days to both sides', async () => {
    charge({ coversFrom: from });
    await notifyBoothRentChargeFailed('ch1');
    expect(send.mock.calls.map((c) => c[0].to)).toEqual(['vera@example.com', 'owner@example.com']);
    for (const [mail] of send.mock.calls) expect(mail.html).toContain('for December 20 to 31, 2026');
  });
});
