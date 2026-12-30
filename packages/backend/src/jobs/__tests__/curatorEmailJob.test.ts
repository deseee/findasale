/** The weekly picks mail respects its own unsubscribe link and escapes what organizers type. */
const mockFindMany = jest.fn();
const mockSend = jest.fn();
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../../lib/prisma', () => ({ prisma: { organizer: { findMany: (...a: any[]) => mockFindMany(...a) } } }));
jest.mock('../../config/regionConfig', () => ({ regionConfig: { city: 'Springfield' } }));
jest.mock('../../lib/emailService', () => ({ emailService: { emails: { send: (...a: any[]) => mockSend(...a) } } }));
jest.mock('../../lib/subscriberEmailService', () => ({ subscriberEmailService: { emails: { send: (...a: any[]) => mockSend(...a) } } }));
jest.mock('../../utils/bulkEmailGate', () => ({ bulkEmailEnabled: () => true }));
jest.mock('../../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn(async () => false) } }));
jest.mock('../../controllers/unsubscribeController', () => ({ generateUnsubscribeToken: jest.fn(async () => 'tok') }));

import { sendWeeklyCuratorDigest } from '../curatorEmailJob';

const follower = (n: number, notificationPrefs: any) => ({ userId: `u${n}`, user: { email: `person${n}@example.com`, notificationPrefs } });

it('skips a follower who switched the mail off and escapes names and titles', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockSend.mockResolvedValue({});
  mockFindMany.mockResolvedValue([{
    businessName: 'Smith & Sons <Antiques>',
    timezone: null,
    user: { name: 'S' },
    followers: [follower(1, { emailNewSalesFromFollowed: false }), follower(2, null), follower(3, { emailNewSalesFromFollowed: true })],
    sales: [{ id: 's1', title: 'Chairs <b>& more</b>', city: 'Springfield', state: 'IL', startDate: new Date('2027-01-02T01:00:00Z'), endDate: new Date('2027-01-03T01:00:00Z'), sourceName: null, isOngoing: false }],
  }]);
  await sendWeeklyCuratorDigest();
  expect(mockSend.mock.calls.map((c: any[]) => c[0].to)).toEqual(['person2@example.com', 'person3@example.com']);
  const { html } = mockSend.mock.calls[0][0];
  expect(html).toContain('Chairs &lt;b&gt;&amp; more&lt;/b&gt;');
  expect(html).not.toContain('<Antiques>');
  expect(html).toContain('Fri, Jan 1 – Sat, Jan 2'); // 7 PM in Illinois, already the next day in UTC
});
