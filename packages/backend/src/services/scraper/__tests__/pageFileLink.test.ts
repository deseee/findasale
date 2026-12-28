/** Links found on state licensing pages: same registrable domain or a listed one, guarded fetch only. */

const mockGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => mockGet(...a) } }));
jest.mock('../rateLimiter', () => ({ defaultRateLimiter: { waitBeforeRequest: jest.fn(async () => undefined) } }));
jest.mock('../index', () => ({
  batchUpsertScrapedOrganizers: jest.fn(async (rows: any[]) => rows.map(() => 'id')),
  getOrCreateScrapedOrganizer: jest.fn(async () => 'id'),
  recordScrapedOrganizerWrites: jest.fn(),
}));
const mockPdf = jest.fn();
jest.mock('pdf-parse', () => ({ __esModule: true, default: (...a: any[]) => mockPdf(...a) }));

import { isAllowedPageLink, fetchPageLink, bodyText } from '../pageFileLink';
import { discoverAuctionLinks } from '../sources/virginiaPhase2Scraper';
import { runOklahomaphase2Scraper } from '../sources/oklahomaphase2Scraper';

const PAGE = 'https://licenses.example.gov/lists';

describe('isAllowedPageLink', () => {
  test.each([
    'https://licenses.example.gov/files/list.csv',
    'https://files.example.gov/list.csv',
    'http://example.gov/list.csv',
    'https://www.state-files.example/list.csv',
  ])('follows %s', (url) => {
    expect(isAllowedPageLink(url, PAGE, ['state-files.example'])).toBe(true);
  });
  test.each([
    'https://files.example.com/list.csv',
    'https://notexample.gov/list.csv',
    'https://example.gov.example.com/list.csv',
    'https://licenses.example.gov@files.example.com/list.csv',
    'https://licenses.example.gov:8443/list.csv',
    'http://192.0.2.10/list.csv',
    'http://localhost/list.csv',
    'not a url',
  ])('refuses %s', (url) => {
    expect(isAllowedPageLink(url, PAGE, ['state-files.example'])).toBe(false);
  });
});

it('fetches with a larger size cap and drops a byte order mark', async () => {
  mockGet.mockReset().mockResolvedValueOnce({ status: 200, headers: {}, data: Buffer.from('\uFEFFname,city') });
  const res = await fetchPageLink('https://files.example.gov/list.csv', { timeoutMs: 1000 });
  expect(bodyText(res)).toBe('name,city');
  expect(mockGet.mock.calls[0][1].maxContentLength).toBe(50 * 1024 * 1024);
  expect(mockGet.mock.calls[0][1].maxRedirects).toBe(0);
});

it('Virginia keeps links on its own site only', () => {
  const html = '<a href="/files/auction.txt"></a><a href="https://files.example.com/auction.csv"></a>';
  expect(discoverAuctionLinks(html)).toEqual(['https://www.dpor.virginia.gov/files/auction.txt']);
});

describe('Oklahoma PDF link', () => {
  const run = async (href: string) => {
    mockPdf.mockReset().mockResolvedValue({ text: '' });
    mockGet.mockReset()
      .mockResolvedValueOnce({ status: 200, headers: {}, data: `<a href="${href}">Pawn</a>` })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: Buffer.from('pdf') });
    await runOklahomaphase2Scraper();
    return mockGet.mock.calls.map((c: any[]) => c[0]);
  };
  it('downloads a file on the state site', async () => {
    expect(await run('/files/pawn.pdf')).toEqual([
      'https://oklahoma.gov/okdocc/licenses-we-regulate.html',
      'https://oklahoma.gov/files/pawn.pdf',
    ]);
    expect(mockPdf).toHaveBeenCalledTimes(1);
  });
  it('does not download a file from another site', async () => {
    expect(await run('https://files.example.com/pawn.pdf')).toEqual(['https://oklahoma.gov/okdocc/licenses-we-regulate.html']);
    expect(mockPdf).not.toHaveBeenCalled();
  });
});
