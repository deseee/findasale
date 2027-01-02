/**
 * Refreshing cached pages, both ends: services/revalidationService.ts and the site's pages/api/revalidate.ts.
 * On 2026-12-30 25 city pages in one request, one after another, took 14 s and were given up on at 10 s, with no second try.
 */
process.env.REVALIDATE_SECRET = 's3cret';
import { triggerRevalidation } from '../services/revalidationService';
import revalidateRoute from '../../../frontend/pages/api/revalidate';

const city = (n: number) => Array.from({ length: n }, (_, i) => `/city/town-${i}-mi`);
const mockFetch = jest.fn();
const asked = () => mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body).paths as string[]);
const ok = () => new Response('{"ok":true}', { status: 200 });

let errors: jest.SpyInstance;
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  mockFetch.mockReset().mockImplementation(async () => ok());
  global.fetch = mockFetch as any;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const run = async (paths: string[]) => {
  const done = triggerRevalidation(paths);
  await jest.runAllTimersAsync();
  await done;
};

describe('triggerRevalidation', () => {
  it('asks for a few pages per request, each page once', async () => {
    await run([...city(25), '/city/town-0-mi']);
    expect(asked().map((p) => p.length)).toEqual([8, 8, 8, 1]);
    expect(asked().flat()).toEqual(city(25));
    expect(errors).not.toHaveBeenCalled();
  });

  it('asks once more for the pages of a request that timed out, and only for those', async () => {
    mockFetch.mockImplementationOnce(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
    await run(city(10));
    expect(asked()).toEqual([city(8), city(10).slice(8), city(8)]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('asks again only for the pages the site says failed', async () => {
    const results = [{ path: '/city/town-0-mi', revalidated: true }, { path: '/city/town-1-mi', revalidated: false }];
    mockFetch.mockImplementationOnce(async () => new Response(JSON.stringify({ ok: false, results }), { status: 207 }));
    await run(city(2));
    expect(asked()).toEqual([city(2), ['/city/town-1-mi']]);
  });

  it('stops after the second try, says what was missed, and does not throw', async () => {
    mockFetch.mockImplementation(async () => new Response('down', { status: 503 }));
    await expect(run(city(2))).resolves.toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls[0][0]).toContain('2 of 2 path(s) not refreshed');
  });

  it('does not repeat a request the site refused', async () => {
    mockFetch.mockImplementation(async () => new Response('{"message":"Unauthorized"}', { status: 401 }));
    await run(city(2));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalled();
  });
});

describe('POST /api/revalidate on the site', () => {
  const call = async (paths: unknown[], revalidate: (path: string) => Promise<void>) => {
    const res: any = { revalidate, statusCode: 0, setHeader: jest.fn(), status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
    await revalidateRoute({ method: 'POST', query: { secret: 's3cret' }, headers: {}, body: { paths } } as any, res);
    return res;
  };

  it('refreshes four pages at a time and answers in the order asked', async () => {
    jest.useRealTimers();
    let now = 0, most = 0;
    const res = await call(city(10), async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
    });
    expect(most).toBe(4);
    expect(res.statusCode).toBe(200);
    expect(res.body.results.map((r: any) => r.path)).toEqual(city(10));
  });

  it('one page that fails, or is no path at all, does not stop the others', async () => {
    const res = await call(['/city/a-mi', 'nope', '/city/b-mi'], async (p) => { if (p === '/city/a-mi') throw new Error('boom'); });
    expect(res.statusCode).toBe(207);
    expect(res.body.results.map((r: any) => r.revalidated)).toEqual([false, false, true]);
  });
});
