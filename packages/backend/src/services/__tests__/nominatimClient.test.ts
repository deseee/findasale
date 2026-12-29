/** One polite queue in front of Nominatim, a pause when it refuses, and "not found" kept apart from "couldn't ask". No network. */
const get = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: unknown[]) => get(...a) } }));

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const refusal = (status: number, headers = {}) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers } });

let client: typeof import('../nominatimClient');
let geo: typeof import('../geocodingService');
/** What was asked, and when. */
let asked: Array<{ q: unknown; at: number; url: string }>;
let answer: (params: any, url: string) => unknown;
const t0 = Date.parse('2026-12-29T18:00:00Z');
const toNominatim = () => asked.filter((a) => a.url === NOMINATIM);
const settled = (p: Promise<unknown>) => p.then((v) => v, (e) => e.reason ?? e.message);

beforeEach(() => {
  jest.useFakeTimers({ now: t0 });
  jest.resetModules(); // the queue, the pause and the memories live in the modules
  client = require('../nominatimClient');
  geo = require('../geocodingService');
  asked = [];
  answer = () => [];
  get.mockReset().mockImplementation(async (url: string, { params }: any) => {
    asked.push({ q: params.q, at: Date.now() - t0, url });
    const data = await answer(params, url);
    return { data };
  });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.useRealTimers());

describe('queue', () => {
  it('sends simultaneous callers one at a time, pages first and 1.1 s apart, jobs 15 s apart', async () => {
    const all = Promise.all([
      client.searchNominatim({ q: 'job1' }, 'job'), client.searchNominatim({ q: 'job2' }, 'job'), client.searchNominatim({ q: 'page1' }, 'page'), client.searchNominatim({ q: 'page2' }, 'page'),
    ]);
    await jest.advanceTimersByTimeAsync(20_000);
    await all;
    expect(asked.map(({ q, at }) => [q, at])).toEqual([['job1', 0], ['page1', 1100], ['page2', 2200], ['job2', 15_000]]);
  });

  it('asks for a page at once while jobs wait for their turn, and gives jobs 4 a minute however long they wait', async () => {
    const jobs = Promise.all([...Array(9).keys()].map((n) => client.searchNominatim({ q: `job${n}` }, 'job')));
    await jest.advanceTimersByTimeAsync(7000);
    expect(await client.searchNominatim({ q: 'page' }, 'page')).toEqual([]);
    await jest.advanceTimersByTimeAsync(7900);
    const late = client.searchNominatim({ q: 'late page' }, 'page'); // the job due at 15 s comes 1.1 s after it
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    await Promise.all([jobs, late]);
    expect(asked.slice(0, 5).map(({ q, at }) => [q, at])).toEqual([['job0', 0], ['page', 7000], ['late page', 14_900], ['job1', 16_000], ['job2', 31_000]]);
    expect(asked).toHaveLength(11);
    expect(asked[10].at).toBe(121_000);
  });

  it('never has two requests open at once', async () => {
    let open = 0;
    let most = 0;
    answer = async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 3000));
      open--;
      return [];
    };
    const all = Promise.all([1, 2, 3].map((q) => client.searchNominatim({ q }, 'page')));
    await jest.advanceTimersByTimeAsync(10_000);
    await all;
    expect(most).toBe(1);
  });

  it('turns a page away after 15 s when a slow answer is in the way, and at once when the line is too long', async () => {
    answer = () => new Promise((r) => setTimeout(() => r([]), 20_000));
    const job = client.searchNominatim({ q: 'slow' }, 'job');
    const pages = [...Array(14).keys()].map((q) => settled(client.searchNominatim({ q }, 'page')));
    expect(await settled(client.searchNominatim({ q: 'one too many' }, 'page'))).toBe('busy');
    await jest.advanceTimersByTimeAsync(15_000);
    expect(new Set(await Promise.all(pages))).toEqual(new Set(['busy']));
    await jest.advanceTimersByTimeAsync(5000);
    expect(await job).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it('keeps pages waiting 4 s only while Nominatim gives no answers, and gives up on a page being asked too', async () => {
    answer = () => Promise.reject(new Error('timeout of 8000ms exceeded'));
    await settled(client.searchNominatim({}, 'job'));
    answer = () => new Promise((r) => setTimeout(() => r([]), 7000));
    const pages = [1, 2].map((q) => settled(client.searchNominatim({ q }, 'page')));
    await jest.advanceTimersByTimeAsync(4000);
    expect(await Promise.all(pages)).toEqual(['busy', 'busy']);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(asked).toHaveLength(2); // the job, and the page that was being asked
    expect(client.pagePatienceMs()).toBe(15_000); // it answered after all
  });

  it('is not thrown off when the server clock is set', async () => {
    answer = () => Promise.reject(refusal(429));
    await settled(client.searchNominatim({}, 'job'));
    jest.setSystemTime(t0 + 24 * 3600_000);
    expect(await settled(client.searchNominatim({}, 'job'))).toBe('paused');
    jest.setSystemTime(t0 - 24 * 3600_000);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    answer = () => [];
    expect(await client.searchNominatim({}, 'job')).toEqual([]);
  });
});

describe('refusals', () => {
  it.each([429, 403, 503, 509, 629])('stops asking after a %i, turns away who waits, and asks again after the pause', async (status) => {
    answer = () => Promise.reject(refusal(status));
    const waiting = Promise.all([1, 2, 3].map((q) => settled(client.searchNominatim({ q }, 'job'))));
    await jest.advanceTimersByTimeAsync(0);
    expect(await waiting).toEqual(['paused', 'paused', 'paused']);
    expect(await settled(client.searchNominatim({ q: 'page' }, 'page'))).toBe('paused');
    expect(asked).toHaveLength(1);

    answer = () => [{ name: 'Troy' }];
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(await client.searchNominatim({ q: 'again' }, 'page')).toEqual([{ name: 'Troy' }]);
  });

  it.each([['3600', 3600_000], [new Date(t0 + 1800_000).toUTCString(), 1800_000]])('waits as long as Retry-After: %s says', async (header, ms) => {
    answer = () => Promise.reject(refusal(429, { 'retry-after': header }));
    await settled(client.searchNominatim({}, 'job'));
    await jest.advanceTimersByTimeAsync(ms - 1);
    await settled(client.searchNominatim({}, 'job'));
    expect(asked).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    await settled(client.searchNominatim({}, 'job'));
    expect(asked).toHaveLength(2);
  });

  it('pauses twice as long when refused again', async () => {
    answer = () => Promise.reject(refusal(629));
    await settled(client.searchNominatim({}, 'job'));
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await settled(client.searchNominatim({}, 'job'));
    await jest.advanceTimersByTimeAsync(19 * 60_000);
    await settled(client.searchNominatim({}, 'job'));
    expect(asked).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(60_000);
    await settled(client.searchNominatim({}, 'job'));
    expect(asked).toHaveLength(3);
  });

  it('pauses for a block page served as 200, but not for a timeout or an error in JSON', async () => {
    const next = async () => {
      const p = settled(client.searchNominatim({}, 'page'));
      await jest.advanceTimersByTimeAsync(1100);
      return p;
    };
    answer = () => Promise.reject(new Error('timeout of 8000ms exceeded'));
    expect(await next()).toContain('timeout');
    answer = () => ({ error: 'x' });
    expect(await next()).toContain('other than a list');
    answer = () => '<html>Access blocked</html>';
    expect(await next()).toBe('paused');
    expect(await next()).toBe('paused');
    expect(asked).toHaveLength(3);
  });
});

describe('geocodingService', () => {
  const run = async <T,>(p: Promise<T>): Promise<T> => {
    await jest.advanceTimersByTimeAsync(5000);
    return p;
  };

  const place = (name: string) => [{ class: 'boundary', name, display_name: name, lat: '42', lon: '-85', address: { state: 'Michigan', country_code: 'us' } }];

  it('answers ten new city pages at once, with one lookup each', async () => {
    answer = (p) => place(p.city);
    const names = ['Troy', 'Paw Paw', 'Mattawan', 'Lawton', 'Decatur', 'Hartford', 'Bangor', 'Bloomingdale', 'Gobles', 'Covert'];
    const pages = Promise.all(names.map((n) => geo.geocodeCityStateWithStatus(n, 'MI')));
    await jest.advanceTimersByTimeAsync(10_000);
    expect((await pages).map((p) => p.status)).toEqual(names.map(() => 'ok'));
    expect(asked).toHaveLength(10);
  });

  it('shares one lookup between simultaneous visitors of a city, but no page waits for a job', async () => {
    answer = () => place('Troy');
    const job = client.searchNominatim({ q: 'other' }, 'job');
    const all = Promise.all([geo.geocodeCityStateWithStatus('Troy', 'MI', 'job'), ...Array(20).fill(0).map(() => geo.geocodeCityStateWithStatus('Troy', 'MI'))]);
    await jest.advanceTimersByTimeAsync(20_000);
    await job;
    expect(new Set((await all).map((r) => r.status))).toEqual(new Set(['ok']));
    expect(asked).toHaveLength(3);
    await run(geo.geocodeCityStateWithStatus('Troy', 'MI')); // done with, so asked anew
    expect(asked).toHaveLength(4);
  });

  it('answers someone waiting for an address within 10 s, the Census included', async () => {
    answer = () => new Promise(() => {});
    let done = -1;
    void geo.geocodeAddressWithStatus('1 Main St', 'Troy', 'MI').then((r) => { expect(r.status).toBe('error'); done = Date.now() - t0; });
    get.mockImplementation((url: string, { params, timeout }: any) => {
      asked.push({ q: params.q, at: Date.now() - t0, url });
      return new Promise((_r, reject) => setTimeout(() => reject(new Error('timeout')), timeout));
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(asked.map((a) => [a.url === NOMINATIM, a.at])).toEqual([[true, 0], [false, 6000]]);
    expect(done).toBe(10_000);
  });

  it('remembers a city that does not exist, for a week', async () => {
    expect(await run(geo.geocodeCityStateWithStatus('Tijuana', 'BC'))).toEqual({ result: null, status: 'not_found' });
    expect(asked).toHaveLength(2);
    expect((await run(geo.geocodeCityStateWithStatus('Tijuana', 'BC'))).status).toBe('not_found');
    expect(asked).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(7 * 24 * 3600_000);
    await run(geo.geocodeCityStateWithStatus('Tijuana', 'BC'));
    expect(asked).toHaveLength(4);
  });

  it('never remembers or reports an outage as "not found"', async () => {
    answer = (p) => (p.q ? Promise.reject(refusal(629)) : []); // the first lookup is clean, the second refused
    expect((await run(geo.geocodeCityStateWithStatus('Troy', 'MI'))).status).toBe('error');
    expect((await geo.geocodeCityStateWithStatus('Troy', 'MI')).status).toBe('error');
    expect(asked).toHaveLength(2);
    answer = () => [{ class: 'boundary', name: 'Troy', display_name: 'Troy, Michigan', lat: '42.6', lon: '-83.1', address: { state: 'Michigan', country_code: 'us' } }];
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(await run(geo.geocodeCityStateWithStatus('Troy', 'MI'))).toMatchObject({ status: 'ok', result: { lat: 42.6 } });
  });

  it('still finds an address through the Census while Nominatim refuses', async () => {
    const census = { result: { addressMatches: [{ coordinates: { x: -85.9, y: 42.2 }, matchedAddress: '1 MAIN ST' }] } };
    answer = (_p, url) => (url === NOMINATIM ? Promise.reject(refusal(629)) : census);
    expect(await run(geo.geocodeAddressWithStatus('1 Main St', 'Paw Paw', 'MI', '49079', 'job'))).toMatchObject({ status: 'ok', result: { lat: 42.2, lng: -85.9, source: 'census' } });
    expect(toNominatim()).toHaveLength(1);

    answer = () => ({ result: { addressMatches: [] } });
    expect((await run(geo.geocodeAddressWithStatus('2 Main St', 'Paw Paw', 'MI', null, 'job'))).status).toBe('error');
    expect((await run(geo.geocodeAddressWithStatus('2 Main St', 'Hope', 'BC', null, 'job'))).status).toBe('error');
    expect(asked.filter((a) => a.url !== NOMINATIM)).toHaveLength(2); // the Census knows no Canadian address
  });

  it('looks for a Canadian address in Canada, and refuses one in another province', async () => {
    const hit = (state: string) => [{ lat: '49.2', lon: '-123', display_name: 'x', address: { state, country_code: 'ca' } }];
    answer = () => hit('Ontario');
    expect((await run(geo.geocodeAddressWithStatus('1 Main St', 'Burnaby', 'BC'))).status).toBe('not_found');
    expect(get.mock.calls.map((c) => c[1].params.country ?? c[1].params.countrycodes)).toEqual(['ca', 'ca']);
    answer = () => hit('British Columbia');
    expect((await run(geo.geocodeAddressWithStatus('1 Main St', 'Burnaby', 'BC'))).result).toMatchObject({ lat: 49.2, lng: -123 });
  });
});
