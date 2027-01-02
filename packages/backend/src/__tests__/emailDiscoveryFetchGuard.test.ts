/** Email discovery reads organizer websites and registration data through the guarded public fetch. */

const mockFetch = jest.fn();
jest.mock('../services/scraper/publicPageFetch', () => ({ fetchPublicUrl: (...a: any[]) => mockFetch(...a) }));
const mockOrganizer = { findUnique: jest.fn(), update: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() };
jest.mock('../lib/prisma', () => ({ prisma: { organizer: mockOrganizer } }));
jest.mock('../services/scraper/domainFetchState', () => ({
  shouldFetch: jest.fn(async () => 'FETCH'),
  recordOutcome: jest.fn(async () => ({})),
  emailLookedForSince: jest.fn(async () => false),
  recordEmailLookup: jest.fn(async () => {}),
  isTerminal: jest.fn(async () => false),
  createRunDedupGuard: () => ({ firstTime: () => true }),
}));

import { discoverEmail } from '../services/emailDiscoveryService';
import { recordOutcome, emailLookedForSince, recordEmailLookup } from '../services/scraper/domainFetchState';

const reply = (status: number, body: string) => ({ status, ok: status < 300, contentType: 'text/html', body: Buffer.from(body) });
const realFetch = global.fetch;
const mockGlobalFetch = jest.fn();

const DAY = 86_400_000;

beforeEach(() => {
  jest.clearAllMocks();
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
  mockFetch.mockImplementation(async (url: string) => (url.endsWith('/robots.txt') ? reply(404, '') : reply(200, '<a href="mailto:jamie@maplefinds.net">Write</a>')));
  await discoverEmail('o1');
  expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(['https://maplefinds.net/robots.txt', 'https://maplefinds.net/contact']);
  expect(mockFetch.mock.calls[0][1].timeoutMs).toBe(5000);
  expect(recordEmailLookup).not.toHaveBeenCalled(); // another organizer on this site may still get it
  expect(mockGlobalFetch).not.toHaveBeenCalled();
});

it('a refused address ends as no result, not an error', async () => {
  mockFetch.mockRejectedValue(new Error('Address is not a public web address'));
  expect(await discoverEmail('o1')).toBeNull();
  expect(mockGlobalFetch).not.toHaveBeenCalled();
});

it('a site that hangs up is asked once, and not again for a month', async () => {
  mockFetch.mockRejectedValue(new Error('read ECONNRESET'));
  expect(await discoverEmail('o1')).toBeNull();
  expect(mockFetch.mock.calls.filter(([url]) => url.includes('maplefinds.net/'))).toHaveLength(1);
  // The breaker the sale-page jobs share takes it as one ordinary failure; only the email search waits a month.
  expect(recordOutcome).toHaveBeenCalledWith('maplefinds.net', false);
  expect(recordEmailLookup).toHaveBeenCalledWith('maplefinds.net');
});

it('a site that shows no address is remembered, and one that was read this month is not read again', async () => {
  mockFetch.mockResolvedValue(reply(200, ''));
  expect(await discoverEmail('o1')).toBeNull();
  expect(recordOutcome).toHaveBeenCalledWith('maplefinds.net', true);
  expect(recordEmailLookup).toHaveBeenCalledWith('maplefinds.net');

  mockFetch.mockClear();
  (emailLookedForSince as jest.Mock).mockResolvedValueOnce(true);
  expect(await discoverEmail('o1')).toBeNull();
  expect(mockFetch).not.toHaveBeenCalled();
  const since = (emailLookedForSince as jest.Mock).mock.calls.at(-1)[1];
  expect(Math.round((Date.now() - since.getTime()) / DAY)).toBe(30);
}, 20_000);

it('a site stored with http is asked over http, as its owner gave it', async () => {
  mockOrganizer.findUnique.mockResolvedValue({ id: 'o1', businessName: 'Maple Finds', website: 'http://maplefinds.net/shop', address: null, contactEmail: null });
  mockFetch.mockRejectedValue(new Error('read ECONNRESET'));
  await discoverEmail('o1');
  expect(mockFetch.mock.calls[0][0]).toBe('http://maplefinds.net/robots.txt');
});
