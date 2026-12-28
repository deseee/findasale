/** Unusual sign-ins to accounts the automatic quarantine leaves alone are reported to the admins. */
var mockPrisma: any;
jest.mock('../lib/prisma', () => {
  mockPrisma = { user: { findUnique: jest.fn(), findMany: jest.fn() }, refreshToken: { findMany: jest.fn() } };
  return { prisma: mockPrisma };
});
jest.mock('@sentry/node', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../services/revalidationService', () => ({ triggerRevalidation: jest.fn() }));
const mockStore = new Map<string, string>();
jest.mock('../middleware/rateLimitShared', () => ({
  redisGetValue: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  redisSetValue: jest.fn(async (key: string, value: string) => { mockStore.set(key, value); }),
}));

import { networkOf, watchSignIn } from '../services/signInWatch';
import { createNotification } from '../lib/notificationService';

const BROWSER = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'accept-language': 'en-US', accept: '*/*', origin: 'https://finda.sale',
};
const signIn = (over: { ip?: string; url?: string; headers?: Record<string, string> } = {}) =>
  watchSignIn('user-1', { ip: over.ip ?? '192.0.2.5', originalUrl: over.url ?? '/api/auth/oauth', headers: over.headers ?? BROWSER } as any);
const told = (): string[] => (createNotification as jest.Mock).mock.calls.map(([n]) => n.body);

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  process.env.ACCOUNT_WATCH_EXEMPT_USER_IDS = 'user-1';
  delete process.env.INTERNAL_EMAILS_CSV;
  mockPrisma.user.findUnique.mockResolvedValue({ name: 'The Shop', email: 'shop@example.com', emailVerified: true, role: 'USER', roles: ['USER', 'ORGANIZER'], oauthProvider: 'google' });
  mockPrisma.user.findMany.mockResolvedValue([{ id: 'admin-1' }]);
  mockPrisma.refreshToken.findMany.mockResolvedValue([{ ip: '192.0.2.99' }]);
});
afterAll(() => { delete process.env.ACCOUNT_WATCH_EXEMPT_USER_IDS; });

it('says nothing about the usual sign-in, or about an account the quarantine can act on', async () => {
  await signIn();
  process.env.ACCOUNT_WATCH_EXEMPT_USER_IDS = 'someone-else';
  await signIn({ ip: '203.0.113.4', url: '/api/auth/login' });
  expect(told()).toEqual([]);
});

it('reports a new address, a script and a password, and each only once in a while', async () => {
  await signIn({ ip: '203.0.113.4' });
  await signIn({ ip: '203.0.113.8' });
  await signIn({ url: '/api/auth/login' });
  await signIn({ headers: { 'user-agent': 'python-requests/2.32' } });
  expect(told()).toHaveLength(3);
  expect(told()[0]).toContain('not seen in the last 30 days (203.0.113.4)');
  expect(told()[1]).toContain('with a password');
  expect(told()[2]).toContain('by a script');
});

it("does not take our proxy's address for the visitor's", async () => {
  await signIn({ ip: '203.0.113.4', headers: { ...BROWSER, 'x-vercel-id': 'x' } });
  expect(told()).toEqual([]);
});

it('never fails a sign-in', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockPrisma.user.findUnique.mockRejectedValue(new Error('down'));
  await expect(signIn()).resolves.toBeUndefined();
});

it.each([
  ['192.0.2.5', '192.0.2.'], ['::ffff:192.0.2.5', '192.0.2.'], ['2001:db8:0001:2::1', '2001:db8:1:'], ['2001:db8::1', '2001:db8:0:'],
])('networkOf %s', (ip, network) => {
  expect(networkOf(ip)).toBe(network);
});
