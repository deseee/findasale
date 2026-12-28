/** Email discovery reads organizer websites and registration data through the guarded public fetch. */

const mockFetch = jest.fn();
jest.mock('../services/scraper/publicPageFetch', () => ({ fetchPublicUrl: (...a: any[]) => mockFetch(...a) }));
const mockOrganizer = { findUnique: jest.fn(), update: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() };
jest.mock('../lib/prisma', () => ({ prisma: { organizer: mockOrganizer } }));
jest.mock('../services/scraper/domainFetchState', () => ({
  shouldFetch: jest.fn(async () => 'FETCH'),
  recordOutcome: jest.fn(async () => ({})),
  isTerminal: jest.fn(async () => false),
  createRunDedupGuard: () => ({ firstTime: () => true }),
}));

import { discoverEmail } from '../services/emailDiscoveryService';

const reply = (status: number, body: string) => ({ status, ok: status < 300, contentType: 'text/html', body: Buffer.from(body) });
const realFetch = global.fetch;
const mockGlobalFetch = jest.fn();

beforeEach(() => {
  mockFetch.mockReset();
  mockGlobalFetch.mockReset();
  (global as any).fetch = mockGlobalFetch;
  mockOrganizer.update.mockResolvedValue({});
  mockOrganizer.updateMany.mockResolvedValue({ count: 0 });
  mockOrganizer.findUnique.mockResolvedValue({
    id: 'o1', businessName: 'Maple Finds', website: 'https://maplefinds.net', address: null, contactEmail: null,
  });
});
afterAll(() => { (global as any).fetch = realFetch; });

it('finds a mailto address on a page read through the guard', async () => {
  mockFetch.mockResolvedValue(reply(200, '<a href="mailto:jamie@maplefinds.net">Write</a>'));
  await discoverEmail('o1');
  expect(mockFetch.mock.calls[0][0]).toBe('https://maplefinds.net/contact');
  expect(mockFetch.mock.calls[0][1].timeoutMs).toBe(5000);
  expect(mockGlobalFetch).not.toHaveBeenCalled();
});

it('a refused address ends as no result, not an error', async () => {
  mockFetch.mockRejectedValue(new Error('Address is not a public web address'));
  expect(await discoverEmail('o1')).toBeNull();
  expect(mockGlobalFetch).not.toHaveBeenCalled();
});
