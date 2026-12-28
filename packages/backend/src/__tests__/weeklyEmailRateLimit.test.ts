/**
 * Weekly picks send (Sentry FINDASALE-NODEJS-9S): every send must opt in to retryOnRateLimit, sends are paced,
 * and the run stops as soon as the daily Gmail quota is exhausted. Prisma, mail, suppression are mocks.
 */
class MockQuotaExceededError extends Error {
  constructor(m: string) { super(m); this.name = 'QuotaExceededError'; }
}
const mockSend = jest.fn();
jest.mock('../lib/emailService', () => ({
  emailService: { emails: { send: (...a: any[]) => mockSend(...a) } },
  QuotaExceededError: MockQuotaExceededError,
}));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn().mockResolvedValue(false) } }));
jest.mock('../controllers/unsubscribeController', () => ({ generateUnsubscribeToken: jest.fn().mockResolvedValue('tok') }));
jest.mock('../services/emailTemplateService', () => ({ buildEmail: jest.fn().mockReturnValue('<p>x</p>') }));
jest.mock('../lib/publicSaleGate', () => ({ publicItemWhere: jest.fn().mockReturnValue({}) }));
jest.mock('../config/regionConfig', () => ({ regionConfig: { stateAbbr: 'MI', stateName: 'Michigan', timezone: 'America/Detroit', city: 'Grand Rapids' } }));
const mockUsers = jest.fn();
jest.mock('../lib/prisma', () => ({
  prisma: {
    user: { findMany: (...a: any[]) => mockUsers(...a) },
    sale: { findMany: jest.fn().mockResolvedValue([{ id: 's1', title: 'Sale', startDate: new Date(), endDate: new Date(), address: '1 Main', city: 'X', state: 'MI', zip: '1', photoUrls: [], items: [{ id: 'i1', title: 'Lamp', price: 10, category: 'Lighting', photoUrls: [] }] }]) },
    purchase: { findMany: jest.fn().mockResolvedValue([]) },
    favorite: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import { sendWeeklyEmails, weeklySendPacing, WEEKLY_PICKS_SEND_INTERVAL_MS } from '../services/weeklyEmailService';

const users = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `u${i}`, email: `u${i}@example.com`, name: `U${i}`, notificationPrefs: null }));

describe('sendWeeklyEmails pacing and quota handling', () => {
  const origSleep = weeklySendPacing.sleep;
  beforeEach(() => {
    mockSend.mockReset(); mockUsers.mockReset();
    weeklySendPacing.sleep = jest.fn().mockResolvedValue(undefined);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(() => { weeklySendPacing.sleep = origSleep; });

  it('passes retryOnRateLimit: true on every send and pauses 600 ms after each one', async () => {
    mockUsers.mockResolvedValue(users(3));
    mockSend.mockResolvedValue({ id: 'ok' });
    await sendWeeklyEmails();
    expect(WEEKLY_PICKS_SEND_INTERVAL_MS).toBe(600);
    expect(mockSend).toHaveBeenCalledTimes(3);
    for (const call of mockSend.mock.calls) expect(call[0].retryOnRateLimit).toBe(true);
    expect(weeklySendPacing.sleep).toHaveBeenCalledTimes(3);
    expect(weeklySendPacing.sleep).toHaveBeenCalledWith(600);
  });

  it('asks only for shoppers whose address is confirmed', async () => {
    mockUsers.mockResolvedValue([]);
    await sendWeeklyEmails();
    expect(mockUsers.mock.calls[0][0].where).toMatchObject({ role: 'USER', emailVerified: true });
  });

  it('stops the loop on QuotaExceededError instead of attempting the rest', async () => {
    mockUsers.mockResolvedValue(users(5));
    mockSend.mockResolvedValueOnce({ id: 'ok' }).mockRejectedValueOnce(new MockQuotaExceededError('Daily Gmail quota exceeded: 1800/1800. Send blocked.'));
    await sendWeeklyEmails();
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it('stops on a Google "daily user sending limit exceeded" message too', async () => {
    mockUsers.mockResolvedValue(users(5));
    mockSend.mockRejectedValueOnce(new Error('550 5.4.5 Daily user sending limit exceeded'));
    await sendWeeklyEmails();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('keeps going after an ordinary single-recipient failure', async () => {
    mockUsers.mockResolvedValue(users(3));
    mockSend.mockRejectedValueOnce(new Error('Invalid recipient')).mockResolvedValue({ id: 'ok' });
    await sendWeeklyEmails();
    expect(mockSend).toHaveBeenCalledTimes(3);
  });
});
