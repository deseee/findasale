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
  it('sends simultaneous callers one at a time, 1.1 s apart, pages before jobs', async () => {
    const all = Promise.all([
      client.searchNominatim({ q: 'job1' }, 'job'), client.searchNominatim({ q: 'job2' }, 'job'), client.searchNominatim({ q: 'page1' }, 'page'), client.searchNominatim({ q: 'page2' }, 'page'),
    ]);
    await jest.advanceTimersByTimeAsync(5000);
    await all;
    expect(asked.map(({ q, at }) => [q, at])).toEqual([['job1', 0], ['page1', 1100], ['page2', 2200], ['job2', 3300]]);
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
    const all = Promise.all([1, 2, 3].map((q) => client.searchNominatim({ q }, 'job')));
    await jest.advanceTimersByTimeAsync(10_000);
    await all;
    expect(most).toBe(1);
  });

  it('turns a page away within 4 s when a slow answer is in the way, and at once when the line is too long', async () => {
    answer = () => new Promise((r) => setTimeout(() => r([]), 8000));
    const job = client.searchNominatim({ q: 'slow' }, 'job');
    const pages = [1, 2, 3, 4].map((q) => settled(client.searchNominatim({ q }, 'page')));
    expect(await settled(client.searchNominatim({ q: 5 }, 'page'))).toBe('busy');
    await jest.advanceTimersByTimeAsync(4000);
    expect(await Promise.all(pages)).toEqual(['busy', 'busy', 'busy', 'busy']);
    await jest.advanceTimersByTimeAsync(4000);
    expect(await job).toEqual([]);
    expect(asked).toHaveLength(1);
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

  it('does not pause for a timeout, and does not read a block page as an empty list', async () => {
    answer = () => Promise.reject(new Error('timeout of 8000ms exceeded'));
    expect(await settled(client.searchNominatim({}, 'job'))).toContain('timeout');
    answer = () => '<html>Access blocked</html>';
    const second = settled(client.searchNominatim({}, 'job'));
    await jest.advanceTimersByTimeAsync(1100);
    expect(await second).toContain('other than a list');
  });
});

describe('geocodingService', () => {
  const run = async <T,>(p: Promise<T>): Promise<T> => {
    await jest.advanceTimersByTimeAsync(5000);
    return p;
  };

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
