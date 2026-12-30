/**
 * Sunday picks: sales already running and permanent storefronts count, and their date never reads "Today".
 */
var mockSaleQuery = jest.fn();
jest.mock('../lib/prisma', () => ({
  prisma: {
    user: { findMany: jest.fn(async () => [{ id: 'u1', email: 'u1@shopper.net', name: 'U', notificationPrefs: null }]) },
    sale: { findMany: (...a: any[]) => mockSaleQuery(...a) },
    purchase: { findMany: jest.fn(async () => []) },
    favorite: { findMany: jest.fn(async () => []) },
  },
}));
const mockSend = jest.fn();
jest.mock('../lib/subscriberEmailService', () => ({ subscriberEmailService: { emails: { send: (...a: any[]) => mockSend(...a) } } }));
jest.mock('../lib/emailService', () => ({ QuotaExceededError: class extends Error {} }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn(async () => false) } }));
jest.mock('../controllers/unsubscribeController', () => ({ generateUnsubscribeToken: jest.fn(async () => 'tok') }));
jest.mock('../lib/publicSaleGate', () => ({ publicItemWhere: jest.fn(() => ({})) }));

import { sendWeeklyEmails, weeklySendPacing, formatPickDate } from '../services/weeklyEmailService';

const now = new Date('2026-12-28T18:00:00Z'); // Monday 1pm in Michigan
const when = (start: string, end: string, saleIsOngoing = false, saleDatesAreDayOnly = false, at = now) =>
  formatPickDate(
    { saleStartDate: new Date(start), saleEndDate: new Date(end), saleIsOngoing, saleTimeZone: 'America/Detroit', saleDatesAreDayOnly },
    at,
  );

describe('formatPickDate', () => {
  it('says a permanent storefront is open, however long ago it started', () => {
    expect(when('2026-06-29T14:00:00Z', '2026-07-29T14:00:00Z', true)).toBe('Open now');
  });
  it('gives the end date of a sale that is already running', () => {
    expect(when('2026-12-26T14:00:00Z', '2027-01-02T21:00:00Z')).toBe('On now through Sat, Jan 2');
    expect(when('2026-12-26T14:00:00Z', '2026-12-28T22:00:00Z')).toBe('On now, ends today');
  });
  it('counts calendar days in the sale time zone for one that has not started', () => {
    expect(when('2026-12-28T22:00:00Z', '2026-12-29T22:00:00Z')).toBe('Mon, Dec 28 (Today)');
    expect(when('2026-12-30T02:00:00Z', '2026-12-30T05:00:00Z')).toBe('Tue, Dec 29 (Tomorrow)');
    expect(when('2027-01-02T14:00:00Z', '2027-01-03T21:00:00Z')).toBe('Sat, Jan 2 (In 5 days)');
  });
  it('keeps the calendar day of a date stored without a time', () => {
    expect(when('2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z', false, true)).toBe('Sat, Jan 2 (In 5 days)');
    expect(when('2026-12-26T00:00:00Z', '2027-01-02T23:59:59Z', false, true)).toBe('On now through Sat, Jan 2');
    // Friday 9 PM in Michigan: Saturday's midnight UTC has passed, the sale has not started.
    const fridayNight = new Date('2027-01-02T02:00:00Z');
    expect(when('2027-01-02T00:00:00Z', '2027-01-02T23:59:59Z', false, true, fridayNight)).toBe('Sat, Jan 2 (Tomorrow)');
  });
  it('gives the evening a sale ends or starts at 7 PM in winter, which is midnight UTC', () => {
    expect(when('2026-12-26T14:00:00Z', '2027-01-03T00:00:00Z')).toBe('On now through Sat, Jan 2');
    expect(when('2027-01-02T00:00:00Z', '2027-01-02T02:00:00Z')).toBe('Fri, Jan 1 (In 4 days)');
    expect(when('2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z')).toBe('Fri, Jan 1 (In 4 days)'); // 7 PM to 7 PM
  });
});

describe('sendWeeklyEmails sale selection', () => {
  const item = (id: string) => ({ id, title: id, price: 5, category: 'x', photoUrls: [] });
  const sale = (id: string, startDays: number, endDays: number, isOngoing = false) => ({
    id, title: id, city: 'Paw Paw', state: 'MI', isOngoing, organizer: { timezone: null },
    startDate: new Date(Date.now() + startDays * 86400000), endDate: new Date(Date.now() + endDays * 86400000),
    items: [item(`item-of-${id}`)],
  });

  it('asks for running sales and storefronts with items, and lists sales about to start first', async () => {
    weeklySendPacing.sleep = async () => undefined;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    mockSaleQuery.mockResolvedValue([sale('store', -180, -150, true), sale('running', -1, 2), sale('soon', 3, 4)]);
    await sendWeeklyEmails();

    const where = mockSaleQuery.mock.calls[0][0].where;
    expect(where.items).toHaveProperty('some');
    expect(where.OR[1]).toMatchObject({ OR: [{ isOngoing: true }, { endDate: { gte: expect.any(Date) } }] });
    const html: string = mockSend.mock.calls[0][0].html;
    const order = ['item-of-soon', 'item-of-running', 'item-of-store'].map((n) => html.indexOf(n));
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('Open now');
  });

  it('shows three items and says so in the subject', async () => {
    weeklySendPacing.sleep = async () => undefined;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    mockSend.mockClear();
    const many = { ...sale('soon', 3, 4), items: ['a', 'b', 'c', 'd', 'e'].map((n) => item(`pick-${n}`)) };
    mockSaleQuery.mockResolvedValue([many]);
    await sendWeeklyEmails();

    const { subject, html } = mockSend.mock.calls[0][0];
    expect(subject).toBe('3 New Sale Finds This Week');
    expect(['a', 'b', 'c', 'd', 'e'].filter((n) => html.includes(`/items/pick-${n}"`))).toEqual(['a', 'b', 'c']);
  });
});
