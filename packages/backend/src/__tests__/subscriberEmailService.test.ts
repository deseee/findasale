const mockTxnSend = jest.fn();
const mockGmailSend = jest.fn();
const mockSave = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { deferredEmail: { create: (...a: unknown[]) => mockSave(...a) } } }));
jest.mock('../lib/transactionalEmailService', () => ({
  transactionalEmailService: { emails: { send: (...a: unknown[]) => mockTxnSend(...a) } },
}));
jest.mock('../lib/emailService', () => {
  class QuotaExceededError extends Error {}
  return { emailService: { emails: { send: (...a: unknown[]) => mockGmailSend(...a) } }, QuotaExceededError };
});

import { subscriberEmailService, subscriberEmailBackoff } from '../lib/subscriberEmailService';
import { QuotaExceededError } from '../lib/emailService';

const message = { to: 'shopper@mail.test', subject: 'Hi', html: '<p>x</p>', jobName: 'job' };
const KEY = process.env.RESEND_API_KEY;
const FROM = process.env.RESEND_FROM_EMAIL;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RESEND_API_KEY = 're_test';
  delete process.env.RESEND_FROM_EMAIL;
  mockTxnSend.mockResolvedValue({ sent: true });
  mockGmailSend.mockResolvedValue({ data: { id: 'g1' } });
  subscriberEmailBackoff.sleep = async () => undefined;
});
afterAll(() => {
  if (KEY === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = KEY;
  if (FROM === undefined) delete process.env.RESEND_FROM_EMAIL; else process.env.RESEND_FROM_EMAIL = FROM;
});

describe('subscriberEmailService', () => {
  it('sends on the Resend rail from finda.sale as bulk, with one-click headers', async () => {
    await expect(subscriberEmailService.emails.send({ ...message, listUnsubscribe: '<https://finda.sale/u>' })).resolves.toEqual({ sent: true });
    expect(mockTxnSend).toHaveBeenCalledWith(expect.objectContaining({
      from: 'FindA.Sale <noreply@finda.sale>',
      category: 'bulk',
      headers: { 'List-Unsubscribe': '<https://finda.sale/u>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    }));
    expect(mockGmailSend).not.toHaveBeenCalled();
  });

  it('adds no unsubscribe headers when the caller gave no unsubscribe link', async () => {
    await subscriberEmailService.emails.send({ ...message, category: 'transactional' });
    expect(mockTxnSend.mock.calls[0][0].headers).toBeUndefined();
    expect(mockTxnSend.mock.calls[0][0].category).toBe('transactional');
  });

  it('defers at the daily bulk budget when asked to', async () => {
    mockTxnSend.mockResolvedValue({ sent: false, reason: 'daily_bulk_budget' });
    await expect(subscriberEmailService.emails.send({ ...message, overflow: 'defer' })).rejects.toBeInstanceOf(QuotaExceededError);
    expect(mockGmailSend).not.toHaveBeenCalled();
  });

  it('otherwise saves a one-off alert for a later run, never using the outreach mailbox', async () => {
    mockTxnSend.mockResolvedValue({ sent: false, reason: 'daily_bulk_budget' });
    await expect(subscriberEmailService.emails.send({ ...message, listUnsubscribe: '<https://finda.sale/u>' }))
      .resolves.toEqual({ sent: true, queued: true });
    expect(mockSave).toHaveBeenCalledWith({ data: { toEmail: message.to, payload: { ...message, listUnsubscribe: '<https://finda.sale/u>' } } });
    expect(mockGmailSend).not.toHaveBeenCalled();
  });

  it('fails the send when the message cannot be saved, so it is not recorded as sent', async () => {
    mockTxnSend.mockResolvedValue({ sent: false, reason: 'daily_bulk_budget' });
    mockSave.mockRejectedValueOnce(new Error('db down'));
    await expect(subscriberEmailService.emails.send(message)).rejects.toThrow('db down');
  });

  it('does not fall back for a suppressed recipient', async () => {
    mockTxnSend.mockResolvedValue({ sent: false, reason: 'suppressed' });
    await expect(subscriberEmailService.emails.send(message)).resolves.toBeUndefined();
    expect(mockGmailSend).not.toHaveBeenCalled();
  });

  it('treats a used-up Resend quota like the bulk budget', async () => {
    mockTxnSend.mockRejectedValue(new Error('Resend send failed: You have reached your daily email sending quota.'));
    await expect(subscriberEmailService.emails.send(message)).resolves.toEqual({ sent: true, queued: true });
    expect(mockGmailSend).not.toHaveBeenCalled();
    await expect(subscriberEmailService.emails.send({ ...message, overflow: 'defer' })).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('retries a per-second rate limit', async () => {
    mockTxnSend.mockRejectedValueOnce(new Error('Resend send failed: Too many requests'));
    await expect(subscriberEmailService.emails.send(message)).resolves.toEqual({ sent: true });
    expect(mockTxnSend).toHaveBeenCalledTimes(2);
  });
});
