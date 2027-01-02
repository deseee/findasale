/** What the email search asks a site for, and when it stops (services/siteEmailScrape.ts). */
const mockFetch = jest.fn();
jest.mock('../scraper/publicPageFetch', () => ({ fetchPublicUrl: (...a: any[]) => mockFetch(...a) }));

import { scrapeSiteEmails, emailsInPage, aroundAtSigns, EMAIL_SCRAPE_USER_AGENT } from '../siteEmailScrape';
import { preprocessTextForExtraction } from '../emailProvenance';

const SITE = 'https://shop.com';
const reply = (status: number, body = '') => ({ status, ok: status >= 200 && status < 300, contentType: '', body: Buffer.from(body) });
/** The site: what each path answers. Anything else is a 404. */
const site = (pages: Record<string, any>) =>
  mockFetch.mockImplementation(async (url: string) => {
    const page = pages[url.replace(SITE, '')] ?? reply(404);
    if (page instanceof Error) throw page;
    return page;
  });
const asked = () => mockFetch.mock.calls.map(([url]) => url.replace(SITE, ''));
const waits: number[] = [];
const scrape = () => scrapeSiteEmails(SITE, async (ms) => { waits.push(ms); });

beforeEach(() => {
  mockFetch.mockReset();
  waits.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

it('reads robots.txt first, asks as FindA.Sale, and stops at the first page with an address', async () => {
  site({ '/about': reply(200, '<a href="mailto:jo@shop.com">Jo</a>') });
  expect(await scrape()).toEqual({ outcome: 'read', emails: ['jo@shop.com'] });
  expect(asked()).toEqual(['/robots.txt', '/contact', '/contact-us', '/about']);
  for (const [, options] of mockFetch.mock.calls) expect(options.headers['User-Agent']).toBe(EMAIL_SCRAPE_USER_AGENT);
  expect(EMAIL_SCRAPE_USER_AGENT).toContain('finda.sale');
});

it('keeps to robots.txt, for everyone and for us by name, and to its crawl delay', async () => {
  site({ '/robots.txt': reply(200, 'User-agent: *\nDisallow: /contact\nCrawl-delay: 4'), '/about': reply(200, 'hi') });
  await scrape();
  expect(asked()).toEqual(['/robots.txt', '/about', '/team', '/']);
  expect(waits).toEqual([4000, 4000, 4000]);

  mockFetch.mockClear();
  site({ '/robots.txt': reply(200, 'User-agent: FindA.Sale\nDisallow: /') });
  expect(await scrape()).toEqual({ outcome: 'robots', emails: [] });
  expect(asked()).toEqual(['/robots.txt']);
});

it.each([
  ['read ECONNRESET', 'refused'],
  ['Client network socket disconnected before secure TLS connection was established', 'refused'],
  ['getaddrinfo ENOTFOUND shop.com', 'unreachable'],
  ['self-signed certificate', 'unreachable'],
  ['canceled', 'unreachable'], // our own time limit
])('one request is enough when it ends in "%s"', async (message, outcome) => {
  site({ '/robots.txt': new Error(message) });
  expect(await scrape()).toEqual({ outcome, emails: [] });
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it.each([403, 429, 503])('a %i on the first page ends it as refused', async (status) => {
  site({ '/contact': reply(status) });
  expect((await scrape()).outcome).toBe('refused');
  expect(asked()).toEqual(['/robots.txt', '/contact']);
});

it('leaves a site alone whose robots.txt it cannot get, and reads one that has none', async () => {
  site({ '/robots.txt': reply(500) });
  expect((await scrape()).outcome).toBe('unreachable');
  site({ '/': reply(200, 'no address') });
  expect(await scrape()).toEqual({ outcome: 'read', emails: [] });
});

it('a page in a redirect loop does not hide the others', async () => {
  site({ '/contact': new Error('Too many redirects'), '/contact-us': reply(200, 'jo@shop.com') });
  expect((await scrape()).emails).toEqual(['jo@shop.com']);
});

describe('emailsInPage', () => {
  it('finds mailto links, plain text and structured data, and keeps neighbours apart', () => {
    const page = `<body><p>209.232.2709</p><p>hope@thrift.org</p><a href="mailto:%20jo@shop.com?subject=x">Write</a>
      <script type="application/ld+json">{"email":"ld@shop.com","founder":{"email":["cal@list.com"]}}</script></body>`;
    expect([...new Set(emailsInPage(page))].sort()).toEqual(['cal@list.com', 'hope@thrift.org', 'jo@shop.com', 'ld@shop.com']);
  });

  it('reads a 5 MB page without holding the server up, and still finds the address in its footer', () => {
    const row = '<div class="card"><a href="/p/lamp"><img src="a.jpg" alt="Lamp"></a><p>Lamp $25.00</p></div>\n';
    const page = `<body>${row.repeat(52_000)}<footer><a href="mailto:jo@shop.com">Write to us</a></footer></body>`;
    expect(page.length).toBeGreaterThan(4_500_000);
    const start = performance.now();
    expect(emailsInPage(page)).toContain('jo@shop.com');
    expect(performance.now() - start).toBeLessThan(400); // over a second when it was parsed whole, twice
  });

  it('a long page full of at signs is held to the same size', () => {
    expect(aroundAtSigns('@media{a}'.repeat(500_000)).length).toBeLessThanOrEqual(400_000);
  });

  it('text full of open brackets is read once, not from every bracket to the end', () => {
    const start = performance.now();
    preprocessTextForExtraction('['.repeat(100_000));
    preprocessTextForExtraction('[a '.repeat(50_000));
    expect(performance.now() - start).toBeLessThan(1000); // 20 s before
  });

  it('markdown links are still taken apart', () => {
    expect(preprocessTextForExtraction('[Mail us](mailto:hello@example.com?subject=a) [site](https://x.com/a@b.com) [email]').trim()).toBe('hello@example.com');
  });
});

describe('a page with tags nested very deep', () => {
  it.each([
    ['divs', '<div>'.repeat(40_000)],
    ['list items', '<ul><li>'.repeat(5_000)],
    ['bold tags', '<b>'.repeat(40_000)],
  ])('is read at once, not parsed into a tree (%s)', (_name, nest) => {
    const page = `<body>${nest}<a href="mailto:owner@shop.co">write</a> or hello&#64;shop.co <script>var x = "no@script.co";</script>`;
    const started = Date.now();
    const found = emailsInPage(page);
    expect(found).toEqual(expect.arrayContaining(['owner@shop.co', 'hello@shop.co']));
    expect(found).not.toContain('no@script.co');
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
