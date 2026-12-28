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
jest.mock('../lib/prisma', () => {
  const matches = (row: any, where: any) =>
    (!where.id || row.id === where.id) &&
    (!where.status || row.status === where.status) &&
    (!where.updatedAt || row.updatedAt < where.updatedAt.lt);
  return {
    prisma: {
      user: { findMany: jest.fn(async () => mockUsers) },
      sale: { findMany: jest.fn(async () => [{ id: 's1', title: 'Sale', startDate: new Date(), endDate: new Date(), address: '1 Main', city: 'X', state: 'MI', zip: '1', photoUrls: [], items: [{ id: 'i1', title: 'Lamp', price: 10, category: 'Lighting', photoUrls: [] }] }]) },
      purchase: { findMany: jest.fn(async () => []) },
      favorite: { findMany: jest.fn(async () => []) },
      deferredEmail: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `q${mockNext++}`, status: 'pending', updatedAt: new Date(), ...data };
          mockRows.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) => mockRows.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = mockRows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
          return { count: hit.length };
        }),
        update: jest.fn(async ({ where, data }: any) => Object.assign(mockRows.find((r) => r.id === where.id), data, { updatedAt: new Date() })),
        delete: jest.fn(async ({ where }: any) => { mockRows = mockRows.filter((r) => r.id !== where.id); }),
      },
    },
  };
});

import { sendWeeklyEmails, weeklySendPacing } from '../services/weeklyEmailService';
import { sendDeferredEmails, deferredEmailPacing } from '../services/deferredEmailService';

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
