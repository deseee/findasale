/** Recovery emails only go to checkouts between two hours and seven days old. */

jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_o: any, f: any) => f }));
const mockAttempt = { findMany: jest.fn(), update: jest.fn() };
jest.mock('../lib/prisma', () => ({ prisma: { checkoutAttempt: mockAttempt } }));
const mockSend = jest.fn();
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: any[]) => mockSend(...a) } } }));
jest.mock('../services/emailTemplateService', () => ({ buildEmail: () => '<p>mail</p>' }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: async () => false } }));

import { processAbandonedCheckouts } from '../jobs/abandonedCheckoutJob';

const HOUR = 60 * 60 * 1000;
const attempt = (id: string, ageHours: number) => ({
  id, createdAt: new Date(Date.now() - ageHours * HOUR),
  user: { id: null, email: `${id}@example.com`, name: 'Shopper' },
  item: { id: 'i1', title: 'Lamp', price: 10, sale: { title: 'Sale' } },
});

it('mails recent checkouts and skips fresh and old ones', async () => {
  const rows = [attempt('fresh', 1), attempt('recent', 24), attempt('lastday', 6.9 * 24), attempt('old', 7.1 * 24), attempt('ancient', 200 * 24)];
  mockAttempt.findMany.mockImplementation(async ({ where: { createdAt: c } }: any) =>
    rows.filter((r) => (!c.lte || r.createdAt <= c.lte) && (!c.gte || r.createdAt >= c.gte))
  );
  mockAttempt.update.mockResolvedValue({});
  mockSend.mockResolvedValue({ sent: true });
  await processAbandonedCheckouts();
  expect(mockSend.mock.calls.map((c: any[]) => c[0].to)).toEqual(['recent@example.com', 'lastday@example.com']);
});
