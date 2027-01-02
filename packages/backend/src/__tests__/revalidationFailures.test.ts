/**
 * Which pages triggerRevalidation says were not made again, so the caller can ask once more, and the pages of a very large
 * change, which follow in batches. fetch is mocked.
 */
import {
  LATER_BATCH_PATHS, LATER_BATCH_WAIT_MS, MAX_TAKEDOWN_ITEM_PATHS, revalidateLater, triggerRevalidation, triggerSaleTakedownRevalidation,
} from '../services/revalidationService';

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
  mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, results: PATHS.map((path) => ({ path, revalidated: true })) }) });
  expect(await triggerRevalidation(PATHS)).toEqual([]);
});

it('the ones the page server names in a 207', async () => {
  mockFetch.mockResolvedValue({
    ok: true, status: 207, text: async () => JSON.stringify({ ok: false, results: [{ path: '/sales/s1', revalidated: true }, { path: '/items/i1', revalidated: false, error: 'timeout' }] }),
  });
  expect(await triggerRevalidation(PATHS)).toEqual(['/items/i1']);
});

it('all of them when the request fails or runs out of time', async () => {
  mockFetch.mockResolvedValue({ ok: false, status: 504, text: async () => '' });
  expect(await triggerRevalidation(PATHS)).toEqual(PATHS);
  mockFetch.mockRejectedValue(new Error('aborted'));
  expect(await triggerRevalidation(PATHS)).toEqual(PATHS);
});

it('asked right away, a page is made again whether or not it was opened before', async () => {
  mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
  await triggerRevalidation(PATHS);
  expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ paths: PATHS });
});

it('nothing to ask again without a secret', async () => {
  delete process.env.REVALIDATE_SECRET;
  expect(await triggerRevalidation(PATHS)).toEqual([]);
  expect(mockFetch).not.toHaveBeenCalled();
});

describe('revalidateLater', () => {
  const pathsOf = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `/items/i${from + i}`);
  const requests = (): string[][] => mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body).paths);
  const nextBatch = () => jest.advanceTimersByTimeAsync(LATER_BATCH_WAIT_MS);

  beforeEach(() => {
    jest.useFakeTimers();
    mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
  });
  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0); // nothing is left waiting
    jest.useRealTimers();
  });

  it('makes every page, a batch at a time in small requests, each page once', async () => {
    const paths = pathsOf(LATER_BATCH_PATHS * 2 + 30);
    revalidateLater(paths);
    revalidateLater(paths.slice(0, 50)); // asked for twice, still made once
    expect(mockFetch).not.toHaveBeenCalled();
    await nextBatch();
    expect(requests().flat()).toEqual(paths.slice(0, LATER_BATCH_PATHS));
    expect(Math.max(...requests().map((asked) => asked.length))).toBe(5);
    // A sale can have thousands of item pages: one that nobody ever opened is not built for this
    for (const [, init] of mockFetch.mock.calls) expect(JSON.parse(init.body).onlyGenerated).toBe(true);
    await nextBatch();
    await nextBatch();
    expect(requests().flat()).toEqual(paths);
  });

  it('sends one request at a time, also when more pages are added meanwhile', async () => {
    let open = 0;
    let most = 0;
    mockFetch.mockImplementation(async () => {
      most = Math.max(most, (open += 1));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      open -= 1;
      return { ok: true, status: 200, text: async () => '' };
    });
    revalidateLater(pathsOf(20));
    await nextBatch();
    revalidateLater(pathsOf(20, 100));
    await nextBatch();
    await nextBatch();
    expect(most).toBe(1);
    expect(new Set(requests().flat()).size).toBe(40);
  });

  it('asks again for a page that failed, and gives up in the end', async () => {
    mockFetch.mockRejectedValueOnce(new Error('aborted'));
    revalidateLater(pathsOf(1));
    await nextBatch();
    await nextBatch();
    expect(requests()).toEqual([['/items/i0'], ['/items/i0']]);
    mockFetch.mockReset().mockRejectedValue(new Error('page server down'));
    revalidateLater(pathsOf(1));
    for (let i = 0; i < 5; i++) await nextBatch();
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('a sale with more items than the first request holds has all of its item pages made again', async () => {
    const ids = Array.from({ length: MAX_TAKEDOWN_ITEM_PATHS + 40 }, (_, i) => `i${i}`);
    await triggerSaleTakedownRevalidation('s1', ids, 'paw-paw-mi');
    expect(requests().flat()).toHaveLength(MAX_TAKEDOWN_ITEM_PATHS + 2); // sale, city and the first items, right away
    expect(Math.max(...requests().map((asked) => asked.length))).toBe(8);
    await nextBatch();
    expect(requests().flat()).toEqual(['/sales/s1', '/city/paw-paw-mi', ...ids.map((id) => `/items/${id}`)]);
  });
});
