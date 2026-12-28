/**
 * Guarded GET for addresses found in scraped data: public hosts only, every redirect rechecked,
 * size and time bounded.
 */

const mockGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => mockGet(...a) } }));

import { fetchPublicUrl, isFetchablePublicUrl } from '../publicPageFetch';
import { SAFE_PUBLIC_AXIOS_OPTIONS } from '../../../utils/safeFetchPublicUrl';

const page = (html: string) => ({ status: 200, headers: { 'content-type': 'text/html' }, data: Buffer.from(html) });
const redirect = (to: string) => ({ status: 302, headers: { location: to }, data: Buffer.from('') });

beforeEach(() => mockGet.mockReset());

describe('isFetchablePublicUrl', () => {
  test.each(['https://shop.example.com/about', 'http://shop.example.com'])('allows %s', (url) => {
    expect(isFetchablePublicUrl(url)).toBe(true);
  });
  test.each([
    'http://192.0.2.10/',
    'https://192.0.2.10/',
    'http://localhost/',
    'http://service.internal/',
    'http://intranet/',
    'http://shop.example.com:8080/',
    'http://user:pw@shop.example.com/',
    'ftp://shop.example.com/',
    'not a url',
    null,
  ])('refuses %s', (url) => {
    expect(isFetchablePublicUrl(url)).toBe(false);
  });
});

describe('fetchPublicUrl', () => {
  it('returns the page and passes the pinned agents, size cap and no automatic redirects', async () => {
    mockGet.mockResolvedValueOnce(page('<p>hi</p>'));
    const res = await fetchPublicUrl('http://shop.example.com/', { maxBytes: 1000 });
    expect(res.ok).toBe(true);
    expect(res.contentType).toBe('text/html');
    expect(res.body.toString()).toBe('<p>hi</p>');
    const opts = mockGet.mock.calls[0][1];
    expect(opts.maxRedirects).toBe(0);
    expect(opts.maxContentLength).toBe(1000);
    expect(opts.httpAgent).toBe(SAFE_PUBLIC_AXIOS_OPTIONS.httpAgent);
    expect(opts.httpsAgent).toBe(SAFE_PUBLIC_AXIOS_OPTIONS.httpsAgent);
    expect(opts.signal).toBeDefined();
  });

  it('follows a redirect to another public host, relative targets included', async () => {
    mockGet
      .mockResolvedValueOnce(redirect('https://www.shop.example.com/'))
      .mockResolvedValueOnce(redirect('/home'))
      .mockResolvedValueOnce(page('ok'));
    const res = await fetchPublicUrl('http://shop.example.com/');
    expect(res.body.toString()).toBe('ok');
    expect(mockGet.mock.calls.map((c: any[]) => c[0])).toEqual([
      'http://shop.example.com/',
      'https://www.shop.example.com/',
      'https://www.shop.example.com/home',
    ]);
  });

  it('does not follow a redirect to a non-public address', async () => {
    mockGet.mockResolvedValueOnce(redirect('http://192.0.2.10/'));
    await expect(fetchPublicUrl('https://shop.example.com/')).rejects.toThrow('public web address');
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('stops after a few redirects', async () => {
    mockGet.mockResolvedValue(redirect('https://shop.example.com/'));
    await expect(fetchPublicUrl('https://shop.example.com/')).rejects.toThrow('Too many redirects');
    expect(mockGet).toHaveBeenCalledTimes(6);
  });
});
