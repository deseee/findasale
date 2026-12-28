/** Every lead tier, the untiered one included, keeps the source and category filters. */
const mockFindMany = jest.fn();
jest.mock('googleapis', () => ({ google: { auth: { OAuth2: class { setCredentials() { return undefined; } } }, gmail: () => ({}) } }));
jest.mock('../../lib/prisma', () => ({ prisma: { directoryClaimEmail: { findMany: (...a: any[]) => mockFindMany(...a) } } }));
jest.mock('../../lib/foreignListings', () => ({ foreignOnlyOrganizerWhere: () => ({}) }));
jest.mock('../../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn(async () => true) }, isEmailDomainBlocked: jest.fn() }));
jest.mock('../../services/emailProvenance', () => ({ isGenericEmail: jest.fn() }));
jest.mock('../../lib/mxValidator', () => ({ domainCanReceiveMail: jest.fn() }));
jest.mock('../../services/mailerliteService', () => ({ batchSyncLeadTiersToMailerLite: jest.fn() }));
jest.mock('../../lib/emailService', () => ({
  checkAndIncrementQuota: jest.fn(),
  getDailyEmailCount: jest.fn(async () => ({ sent: 0 })),
  QuotaExceededError: class QuotaExceededError extends Error {},
  checkAndIncrementOutreachQuota: jest.fn(),
  getOutreachDailyCount: jest.fn(async () => ({ sent: 0 })),
  pinOutreachQuotaToday: jest.fn(),
}));

import { sendOutreachEmails } from '../outreachEmailsCron';

const savedEnv = { ...process.env };
afterAll(() => { process.env = savedEnv; });

it('the untiered query excludes private-seller sources and other business types', async () => {
  Object.assign(process.env, { OUTREACH_ENABLED: 'true', OUTREACH_DAILY_CAP: '75', BACKEND_URL: 'https://api.example.com' });
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  mockFindMany.mockResolvedValue([]);
  await sendOutreachEmails();
  const organizers = mockFindMany.mock.calls.map((c: any[]) => c[0].where.organizer).filter((o: any) => o?.AND);
  const untiered = organizers.filter((o: any) => JSON.stringify(o.AND).includes('ENTERPRISE'));
  expect(untiered).toHaveLength(1);
  const filters = JSON.stringify(untiered[0].AND);
  expect(filters).toContain('directoryMostRecentSource');
  expect(filters).toContain('businessCategory');
});
