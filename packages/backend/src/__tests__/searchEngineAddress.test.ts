/** lib/searchEngineAddress: an address counts as a search engine only when its name and the name's address agree. No network. */
const mockReverse = jest.fn();
const mockResolve4 = jest.fn();
const mockResolve6 = jest.fn();
jest.mock('dns/promises', () => ({
  reverse: (ip: string) => mockReverse(ip),
  resolve4: (host: string) => mockResolve4(host),
  resolve6: (host: string) => mockResolve6(host),
}));

import { isSearchEngineAddress } from '../lib/searchEngineAddress';

beforeEach(() => {
  mockReverse.mockReset().mockResolvedValue([]);
  mockResolve4.mockReset().mockResolvedValue([]);
  mockResolve6.mockReset().mockResolvedValue([]);
});

it('takes a name in the search engine\'s domain that points back to the address', async () => {
  mockReverse.mockResolvedValue(['crawl-192-0-2-1.googlebot.com']);
  mockResolve4.mockResolvedValue(['192.0.2.1']);
  expect(await isSearchEngineAddress('192.0.2.1')).toBe(true);
  expect(await isSearchEngineAddress('::ffff:192.0.2.1')).toBe(true);
  expect(mockReverse).toHaveBeenLastCalledWith('192.0.2.1');
});

it('works for IPv6 however the address is written', async () => {
  mockReverse.mockResolvedValue(['msnbot-1.search.msn.com']);
  mockResolve6.mockResolvedValue(['2001:db8:0:0:0:0:0:1']);
  expect(await isSearchEngineAddress('2001:db8::1')).toBe(true);
});

it('does not take a name anyone could set, a look-alike, or a rented server', async () => {
  mockReverse.mockResolvedValue(['crawl-192-0-2-2.googlebot.com']);
  mockResolve4.mockResolvedValue(['192.0.2.1']);
  expect(await isSearchEngineAddress('192.0.2.2')).toBe(false);
  mockResolve4.mockResolvedValue(['192.0.2.3']);
  for (const host of ['googlebot.com.example.net', 'notgooglebot.com', '3.2.0.192.bc.googleusercontent.com']) {
    mockReverse.mockResolvedValue([host]);
    expect(await isSearchEngineAddress('192.0.2.3')).toBe(false);
  }
});

it('is no when the lookup fails or the address is not one', async () => {
  mockReverse.mockRejectedValue(new Error('ENOTFOUND'));
  expect(await isSearchEngineAddress('192.0.2.4')).toBe(false);
  mockReverse.mockClear();
  expect(await isSearchEngineAddress('unknown')).toBe(false);
  expect(mockReverse).not.toHaveBeenCalled();
});
