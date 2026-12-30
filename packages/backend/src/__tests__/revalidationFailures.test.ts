/** Which pages triggerRevalidation says were not made again, so the caller can ask once more. fetch is mocked. */
import { triggerRevalidation } from '../services/revalidationService';

const realFetch = global.fetch;
const mockFetch = jest.fn();
const PATHS = ['/sales/s1', '/items/i1'];

beforeEach(() => {
  process.env.REVALIDATE_SECRET = 'test';
  global.fetch = mockFetch as unknown as typeof fetch;
  mockFetch.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.REVALIDATE_SECRET;
  global.fetch = realFetch;
});

it('none when every page was made', async () => {
  mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, results: PATHS.map((path) => ({ path, revalidated: true })) }) });
  expect(await triggerRevalidation(PATHS)).toEqual([]);
});

it('the ones the page server names in a 207', async () => {
  mockFetch.mockResolvedValue({
    ok: true, status: 207, json: async () => ({ ok: false, results: [{ path: '/sales/s1', revalidated: true }, { path: '/items/i1', revalidated: false, error: 'timeout' }] }),
  });
  expect(await triggerRevalidation(PATHS)).toEqual(['/items/i1']);
});

it('all of them when the request fails or runs out of time', async () => {
  mockFetch.mockResolvedValue({ ok: false, status: 504, text: async () => '' });
  expect(await triggerRevalidation(PATHS)).toEqual(PATHS);
  mockFetch.mockRejectedValue(new Error('aborted'));
  expect(await triggerRevalidation(PATHS)).toEqual(PATHS);
});

it('nothing to ask again without a secret', async () => {
  delete process.env.REVALIDATE_SECRET;
  expect(await triggerRevalidation(PATHS)).toEqual([]);
  expect(mockFetch).not.toHaveBeenCalled();
});
