/**
 * The daily bulk budget running out partway through the Sunday picks: the rest are saved, sent by the next run,
 * and nobody is sent twice or through the outreach mailbox. Prisma, Resend rail and suppression are in memory.
 */
const mockGmailSend = jest.fn();
jest.mock('../lib/emailService', () => {
  class QuotaExceededError extends Error {}
  return { emailService: { emails: { send: (...a: unknown[]) => mockGmailSend(...a) } }, QuotaExceededError };
});

var mockBudget = 0;
var mockDelivered: string[] = [];
const mockTxnSend = jest.fn(async (m: any) => {
  if (mockBudget <= 0) return { sent: false, reason: 'daily_bulk_budget' };
  mockBudget--;
  mockDelivered.push(m.to);
  return { sent: true };
});
jest.mock('../lib/transactionalEmailService', () => ({
  transactionalEmailService: { emails: { send: (m: any) => mockTxnSend(m) } },
}));

var mockOptedOut = new Set<string>();
jest.mock('../services/suppressionService', () => ({
  suppressionService: {
    isSuppressed: jest.fn(async (e: string) => mockOptedOut.has(e)),
    isHardSuppressed: jest.fn(async () => false),
  },
}));
jest.mock('../controllers/unsubscribeController', () => ({ generateUnsubscribeToken: jest.fn().mockResolvedValue('tok') }));
jest.mock('../services/emailTemplateService', () => ({ buildEmail: jest.fn().mockReturnValue('<p>x</p>') }));
jest.mock('../lib/publicSaleGate', () => ({ publicItemWhere: jest.fn().mockReturnValue({}) }));
jest.mock('../config/regionConfig', () => ({ regionConfig: { stateAbbr: 'MI', stateName: 'Michigan', timezone: 'America/Detroit', city: 'Grand Rapids' } }));

var mockRows: any[] = [];
var mockUsers: any[] = [];
var mockNext = 0;
var mockTokens: Array<{ token: string; type: string; userId: string }> = [];
var mockAccounts: Record<string, { notificationPrefs: unknown; deletedAt: Date | null }> = {};
jest.mock('../lib/prisma', () => {
  const matches = (row: any, where: any) =>
    (!where.id || row.id === where.id) &&
    (!where.status || row.status === where.status) &&
    (!where.updatedAt || row.updatedAt < where.updatedAt.lt);
  return {
    prisma: {
      user: {
        findMany: jest.fn(async () => mockUsers),
        findUnique: jest.fn(async ({ where }: any) => mockAccounts[where.id] ?? null),
      },
      unsubscribeToken: {
        findUnique: jest.fn(async ({ where }: any) => mockTokens.find((t) => t.token === where.token) ?? null),
        create: jest.fn(async ({ data }: any) => { mockTokens.push(data); return data; }),
      },
      sale: { findMany: jest.fn(async () => [{ id: 's1', title: 'Sale', startDate: new Date(), endDate: new Date(), address: '1 Main', city: 'X', state: 'MI', zip: '1', photoUrls: [], items: [{ id: 'i1', title: 'Lamp', price: 10, category: 'Lighting', photoUrls: [] }] }]) },
      purchase: { findMany: jest.fn(async () => []) },
      favorite: { findMany: jest.fn(async () => []) },
      deferredEmail: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `q${mockNext++}`, status: 'pending', createdAt: new Date(), updatedAt: new Date(), ...data };
          mockRows.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) => mockRows.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = mockRows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
          return { count: hit.length };
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const hit = mockRows.filter((r) => matches(r, where));
          mockRows = mockRows.filter((r) => !hit.includes(r));
          return { count: hit.length };
        }),
      },
    },
  };
});

import { sendWeeklyEmails, weeklySendPacing } from '../services/weeklyEmailService';
import { sendDeferredEmails, deferredEmailPacing } from '../services/deferredEmailService';
import { subscriberEmailService } from '../lib/subscriberEmailService';

const address = (i: number) => `u${i}@shopper.net`;
const all = [0, 1, 2, 3, 4].map(address);

describe('Sunday picks when the daily budget runs out partway', () => {
  const env = { key: process.env.RESEND_API_KEY, bulk: process.env.BULK_EMAIL_ENABLED };
  beforeEach(() => {
    mockRows = []; mockDelivered = []; mockOptedOut = new Set(); mockGmailSend.mockClear(); mockTxnSend.mockClear();
    mockUsers = all.map((email, i) => ({ id: `u${i}`, email, name: `U${i}`, notificationPrefs: null }));
    process.env.RESEND_API_KEY = 're_test';
    process.env.BULK_EMAIL_ENABLED = 'true';
    weeklySendPacing.sleep = async () => undefined;
    deferredEmailPacing.sleep = async () => undefined;
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterAll(() => {
    if (env.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = env.key;
    if (env.bulk === undefined) delete process.env.BULK_EMAIL_ENABLED; else process.env.BULK_EMAIL_ENABLED = env.bulk;
  });

  it('saves the rest, sends each exactly once over later runs, and never uses the outreach mailbox', async () => {
    mockBudget = 2;
    await sendWeeklyEmails();
    expect(mockDelivered).toEqual(all.slice(0, 2));
    expect(mockRows.map((r) => r.toEmail)).toEqual(all.slice(2));

    await sendDeferredEmails(); // same day: budget still used up
    expect(mockRows.map((r) => r.status)).toEqual(['pending', 'pending', 'pending']);

    mockBudget = 2; // next day
    await sendDeferredEmails();
    mockBudget = 70; // the day after
    await sendDeferredEmails();
    await sendDeferredEmails();

    expect(mockDelivered).toEqual(all);
    expect(mockRows).toEqual([]);
    expect(mockGmailSend).not.toHaveBeenCalled();
  });

  it('drops a saved message only when the person has since unsubscribed', async () => {
    mockBudget = 0;
    await sendWeeklyEmails();
    mockOptedOut.add(address(1));
    mockBudget = 70;
    await sendDeferredEmails();
    expect(mockDelivered).toEqual(all.filter((e) => e !== address(1)));
    expect(mockRows).toEqual([]);
  });

  it('keeps a message with an unknown outcome for review instead of sending it again', async () => {
    mockBudget = 0;
    await sendWeeklyEmails();
    mockBudget = 70;
    mockTxnSend.mockRejectedValueOnce(new Error('Resend send failed: Unable to fetch data'));
    mockRows[1].status = 'sending';
    mockRows[1].updatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await sendDeferredEmails();
    await sendDeferredEmails();
    expect(mockDelivered).toEqual([address(2), address(3), address(4)]);
    expect(mockRows.map((r) => [r.toEmail, r.status])).toEqual([[address(0), 'failed'], [address(1), 'failed']]);
  });
});

describe('a saved message is checked again before it goes out', () => {
  const env = { key: process.env.RESEND_API_KEY, bulk: process.env.BULK_EMAIL_ENABLED };
  const TOKEN = 'a'.repeat(64);
  const DAY = 24 * 60 * 60 * 1000;
  const alert = (extra: object = {}) => subscriberEmailService.emails.send({
    to: 'pat@shopper.net', subject: 'New sale', html: `<a href="https://finda.sale/unsubscribe?token=${TOKEN}">Unsubscribe</a>`,
    listUnsubscribe: `<https://finda.sale/api/unsubscribe?token=${TOKEN}>`, ...extra,
  });
  beforeEach(() => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.BULK_EMAIL_ENABLED = 'true';
    deferredEmailPacing.sleep = async () => undefined;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    mockRows = []; mockDelivered = []; mockOptedOut = new Set(); mockBudget = 0;
    mockTokens = [{ token: TOKEN, type: 'newSales', userId: 'pat' }];
    mockAccounts = { pat: { notificationPrefs: null, deletedAt: null } };
  });
  afterAll(() => {
    if (env.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = env.key;
    if (env.bulk === undefined) delete process.env.BULK_EMAIL_ENABLED; else process.env.BULK_EMAIL_ENABLED = env.bulk;
  });
  const nextRun = async () => { mockBudget = 70; return sendDeferredEmails(); };

  it('remembers which type of mail it is and sends it while that type is on', async () => {
    await alert();
    expect(mockRows[0].payload.unsub).toEqual({ token: TOKEN, type: 'newSales', userId: 'pat' });
    await nextRun();
    expect(mockDelivered).toEqual(['pat@shopper.net']);
  });

  it.each([
    ['this type was switched off', () => { mockAccounts.pat.notificationPrefs = { emailNewSalesFromFollowed: false }; }],
    ['the account was closed', () => { mockAccounts.pat.deletedAt = new Date(); }],
    ['the account is gone', () => { mockAccounts = {}; mockTokens = []; }],
  ])('drops it when %s', async (_name, change) => {
    await alert();
    change();
    await nextRun();
    expect(mockDelivered).toEqual([]);
    expect(mockRows).toEqual([]);
  });

  it('leaves it when another type was switched off', async () => {
    await alert();
    mockAccounts.pat.notificationPrefs = { emailWeeklyDigest: false };
    await nextRun();
    expect(mockDelivered).toHaveLength(1);
  });

  it('drops a message saved before the type was kept, once its link was used', async () => {
    await alert();
    delete mockRows[0].payload.unsub;
    mockTokens = [];
    await nextRun();
    expect(mockDelivered).toEqual([]);
    expect(mockRows).toEqual([]);
  });

  it('keeps its unsubscribe link working when the person used it and then switched the mail on again', async () => {
    await alert();
    mockTokens = [];
    mockAccounts.pat.notificationPrefs = { emailNewSalesFromFollowed: true };
    await nextRun();
    expect(mockDelivered).toHaveLength(1);
    expect(mockTokens).toEqual([{ token: TOKEN, type: 'newSales', userId: 'pat' }]);
  });

  it('drops an alert after the next day, also while bulk mail is off, and keeps a slower kind for longer', async () => {
    await alert();
    await alert({ jobName: 'postSaleRecap' });
    for (const r of mockRows) r.createdAt = new Date(Date.now() - 1.7 * DAY);
    process.env.BULK_EMAIL_ENABLED = 'false';
    await nextRun();
    expect(mockRows.map((r) => r.payload.jobName)).toEqual(['postSaleRecap']);
    process.env.BULK_EMAIL_ENABLED = 'true';
    await nextRun();
    expect(mockDelivered).toHaveLength(1);
  });

  it('still sends an alert saved in the first minutes of a day whose budget was already used, at the next first run', async () => {
    await alert();
    mockRows[0].createdAt = new Date(Date.now() - 37.4 * 60 * 60 * 1000);
    await nextRun();
    expect(mockDelivered).toEqual(['pat@shopper.net']);
  });

  it('sends mail to someone without an account, whose unsubscribe link is a signed one', async () => {
    const signed = `${'h'.repeat(36)}.${'p'.repeat(60)}.${'s'.repeat(43)}`;
    mockTokens = [];
    await alert({
      html: `<a href="https://finda.sale/api/outreach/unsubscribe?token=${signed}">Unsubscribe</a>`,
      listUnsubscribe: `<https://finda.sale/api/outreach/unsubscribe?token=${signed}>`,
    });
    await nextRun();
    expect(mockDelivered).toEqual(['pat@shopper.net']);
  });

  it('forgets failed messages after 30 days', async () => {
    mockRows = [29, 31].map((days) => ({ id: `f${days}`, status: 'failed', createdAt: new Date(0), updatedAt: new Date(Date.now() - days * DAY), payload: {} }));
    await sendDeferredEmails();
    expect(mockRows.map((r) => r.id)).toEqual(['f29']);
  });

  it('is not disturbed by a message that disappears while it is being sent', async () => {
    await alert();
    await alert({ to: 'sam@shopper.net' });
    mockTxnSend.mockImplementationOnce(async () => { mockRows = mockRows.slice(1); throw new Error('connection lost'); });
    await expect(nextRun()).resolves.toEqual({ sent: 1, failed: 1 });
    expect(mockRows).toEqual([]);
  });

  it('leaves it for the next run when the check itself fails', async () => {
    await alert();
    jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
    const { prisma } = jest.requireMock('../lib/prisma');
    prisma.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    await nextRun();
    expect(mockRows.map((r) => r.status)).toEqual(['pending']);
    await nextRun();
    expect(mockDelivered).toHaveLength(1);
  });

  it('neither sends nor saves mail about holds and sold items once its budget is used up', async () => {
    mockTxnSend.mockImplementationOnce(async () => ({ sent: false, reason: 'daily_notice_budget' }));
    await expect(alert({ category: 'notice' })).resolves.toBeUndefined();
    mockTxnSend.mockRejectedValueOnce(new Error('Resend send failed: You have reached your daily email sending quota.'));
    await expect(alert({ category: 'notice' })).resolves.toBeUndefined();
    expect(mockRows).toEqual([]);
  });
});
