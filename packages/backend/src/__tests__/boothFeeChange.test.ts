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
import { squareSetupVendorBoothFeeBilling, updateVendorBooth } from '../controllers/vendorBoothController';

const db = prisma as any;
const send = transactionalEmailService.emails.send as unknown as jest.Mock;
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
    user: { email: 'vera@example.com' }, hub: { name: 'Market', organizer: { businessName: 'Owner Co', userId: 'uOwner', squareOnboarded: true, squareLocationId: 'L1', user: { email: 'owner@example.com' } } },
  };
  Object.assign(db, {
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
    expect(booth).toMatchObject({ vendorSquareCardId: null, vendorSquarePlatformCustomerId: null });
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
    expect(booth.vendorSquareCardId).toBe('card_1');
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
});
