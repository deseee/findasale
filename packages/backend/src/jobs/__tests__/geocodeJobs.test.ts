/** The geocoding crons: a sale with no match is retried ever less often, and an outage counts against nobody. */
const cursor: { value: string | null } = { value: null };
const prisma = {
  sale: { findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  cronCursor: {
    findUnique: jest.fn(async () => (cursor.value === null ? null : { cursor: cursor.value })),
    upsert: jest.fn(async ({ update }: any) => { cursor.value = update.cursor; }),
  },
  cityCoordinate: { findMany: jest.fn(), upsert: jest.fn() },
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
};
jest.mock('../../lib/prisma', () => ({ prisma }));
const address = jest.fn();
const city = jest.fn();
jest.mock('../../services/geocodingService', () => ({
  geocodeAddressWithStatus: (...a: unknown[]) => address(...a),
  geocodeCityStateWithStatus: (...a: unknown[]) => city(...a),
}));

import { recordMisses, runGeocodeBacklog } from '../geocodeBacklogJob';
import { runCityCoordinateBackfill } from '../cityCoordinateBackfillJob';
import { bulkUpdateGeocodedSales, getBatchOfUngeocodedSales } from '../../controllers/internalGeocodingController';

const HOUR = 3600_000;
const sale = (id: string, street = `${id} Main St`, pin: { lat: number; lng: number } | null = null) => ({
  id, address: street, city: 'Troy', state: 'MI', zip: '48083', lat: pin && pin.lat, lng: pin && pin.lng, sourceName: null,
});
const miss = { result: null, status: 'not_found' };
const outage = { result: null, status: 'error' };
let backlog: ReturnType<typeof sale>[];
const tried = () => address.mock.calls.map((c) => c[0]);

const run = async (job: () => Promise<unknown>) => {
  address.mockClear();
  const done = job();
  await jest.advanceTimersByTimeAsync(5 * 60_000);
  await done;
};

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse('2026-12-29T18:00:00Z') });
  jest.clearAllMocks();
  cursor.value = null;
  backlog = [sale('1'), sale('2')];
  prisma.sale.findMany.mockImplementation(async () => backlog);
  prisma.sale.findUnique.mockResolvedValue(null);
  prisma.sale.updateMany.mockResolvedValue({ count: 1 });
  prisma.$queryRaw.mockResolvedValue([]);
  address.mockResolvedValue(miss);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.useRealTimers());

describe('geocodeBacklog', () => {
  it('tries a sale without a match again after a day, three times, then weekly, and never gives up', async () => {
    const tries: number[] = [];
    for (let hour = 0; hour < 40 * 24; hour += 2) {
      jest.setSystemTime(Date.parse('2026-12-29T18:00:00Z') + hour * HOUR);
      await run(runGeocodeBacklog);
      if (tried().length) tries.push(Math.round(hour / 24));
    }
    expect(tries).toEqual([0, 1, 2, 3, 10, 17, 24, 31, 38]);
  });

  it('takes new sales first, and a corrected address at once', async () => {
    await run(runGeocodeBacklog);
    backlog = [sale('1'), sale('2', '2 Corrected Ave'), sale('3')];
    await run(runGeocodeBacklog);
    expect(tried()).toEqual(['2 Corrected Ave', '3 Main St']);

    jest.advanceTimersByTime(25 * HOUR);
    backlog = [sale('1'), sale('4')];
    await run(runGeocodeBacklog);
    expect(tried()).toEqual(['4 Main St', '1 Main St']);
    expect(Object.keys(JSON.parse(cursor.value!))).toHaveLength(2); // sales that left the backlog are forgotten
  });

  it('does not count an outage, and asks as a background job', async () => {
    address.mockResolvedValue(outage);
    await run(runGeocodeBacklog);
    expect(address.mock.calls[0][4]).toBe('job');
    await run(runGeocodeBacklog);
    expect(tried()).toHaveLength(2);
  });

  it('saves the position it finds, and starts afresh from an unreadable record', async () => {
    cursor.value = 'not json';
    address.mockResolvedValue({ result: { lat: 1, lng: 2 }, status: 'ok' });
    await run(runGeocodeBacklog);
    expect(prisma.sale.updateMany).toHaveBeenCalledWith({
      where: { id: '1', lat: null, address: '1 Main St', city: 'Troy', state: 'MI', zip: '48083' }, // not if the address was corrected meanwhile
      data: { lat: 1, lng: 2 },
    });
    expect(cursor.value).toBe('{}');
  });

  it('an entrance pin of the address before goes when the new position is far from it, and stays when it is near', async () => {
    backlog = [sale('1')];
    address.mockResolvedValue({ result: { lat: 42.6, lng: -83.1 }, status: 'ok' });
    prisma.sale.findUnique.mockResolvedValue({ entranceLat: 42.61, entranceLng: -83.1 });
    await run(runGeocodeBacklog);
    expect(prisma.sale.updateMany).toHaveBeenCalledTimes(1);
    prisma.sale.findUnique.mockResolvedValue({ entranceLat: 42.2, entranceLng: -85.9 });
    await run(runGeocodeBacklog);
    expect(prisma.sale.updateMany).toHaveBeenLastCalledWith({
      where: { id: '1', entranceLat: 42.2, entranceLng: -85.9 }, data: { entranceLat: null, entranceLng: null },
    });
  });

  it("looks up a sale that is still at its city's position too, and leaves it there until something better is found", async () => {
    prisma.$queryRaw.mockResolvedValue([{ id: '1' }]);
    backlog = [sale('1', '1 Main St', { lat: 42.5, lng: -83 })];
    await run(runGeocodeBacklog);
    expect(prisma.sale.findMany.mock.calls[0][0].where).toMatchObject({ OR: [{ lat: null }, { id: { in: ['1'] } }], status: 'PUBLISHED' });
    expect(prisma.sale.updateMany).not.toHaveBeenCalled();

    jest.advanceTimersByTime(25 * HOUR);
    address.mockResolvedValue({ result: { lat: 42.5, lng: -83 }, status: 'ok' }); // the same again: no reason to ask every two hours
    await run(runGeocodeBacklog);
    await run(runGeocodeBacklog);
    expect(tried()).toEqual([]);
    expect(prisma.sale.updateMany).not.toHaveBeenCalled();

    jest.advanceTimersByTime(25 * HOUR);
    address.mockResolvedValue({ result: { lat: 42.6, lng: -83.1 }, status: 'ok' });
    await run(runGeocodeBacklog);
    expect(prisma.sale.updateMany).toHaveBeenCalledWith({
      where: { id: '1', address: '1 Main St', city: 'Troy', state: 'MI', zip: '48083', lat: 42.5, lng: -83 }, // not if it was placed by hand meanwhile
      data: { lat: 42.6, lng: -83.1 },
    });
  });

  it('stops after 55 minutes and leaves the rest for the next run, which waits its turn', async () => {
    address.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 29_000)); // two lookups 15 s apart; the job itself waits 1 s more
      return miss;
    });
    backlog = Array.from({ length: 150 }, (_, i) => sale(`${i}`));
    const first = runGeocodeBacklog();
    await jest.advanceTimersByTimeAsync(20 * 60_000);
    await runGeocodeBacklog(); // does nothing: the first is still going
    expect(prisma.sale.findMany).toHaveBeenCalledTimes(1);
    expect(Object.keys(JSON.parse(cursor.value!))).toHaveLength(40); // a restart now would lose nothing
    await jest.advanceTimersByTimeAsync(36 * 60_000);
    await first;
    expect(tried()).toHaveLength(110);

    address.mockClear();
    const second = runGeocodeBacklog();
    await jest.advanceTimersByTimeAsync(56 * 60_000);
    await second;
    expect(tried()).toEqual(backlog.slice(110).map((s) => s.address));
  });

  it('runs again after a run that failed', async () => {
    prisma.sale.findMany.mockRejectedValueOnce(new Error('no database'));
    await expect(runGeocodeBacklog()).rejects.toThrow('no database');
    await run(runGeocodeBacklog);
    expect(tried()).toHaveLength(2);
  });

  it('leaves out removed sales, and forgets them, the last one too', async () => {
    await run(runGeocodeBacklog);
    expect(prisma.sale.findMany.mock.calls[0][0].where.deletedAt).toBeNull();
    expect(Object.keys(JSON.parse(cursor.value!))).toHaveLength(2);
    backlog = [];
    await run(runGeocodeBacklog);
    expect(cursor.value).toBe('{}');
  });
});

describe('the GitHub workflow', () => {
  const call = async (handler: Function, req: object) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await handler({ headers: { 'x-scraper-key': 'k' }, query: {}, ...req }, res);
    await jest.advanceTimersByTimeAsync(0);
    return res.json.mock.calls[0][0];
  };
  const batch = (query = {}) => call(getBatchOfUngeocodedSales, { query });
  const post = (body: object) => call(bulkUpdateGeocodedSales, { body });
  const ids = (answer: any) => answer.sales.map((s: any) => s.id);
  beforeEach(() => { process.env.INTERNAL_SCRAPER_KEY = 'k'; });
  afterAll(() => { delete process.env.INTERNAL_SCRAPER_KEY; });

  it('gets only the sales that are due', async () => {
    await run(runGeocodeBacklog); // misses both
    backlog = [sale('1'), sale('2'), sale('3'), sale('4')];
    expect(await batch({ limit: '1', offset: '1' })).toMatchObject({ sales: [{ id: '4' }], total: 2, hasMore: false });
    expect(prisma.sale.findMany.mock.lastCall![0].where).toMatchObject({ OR: [{ lat: null }, { id: { in: [] } }], deletedAt: null });
    jest.advanceTimersByTime(25 * HOUR);
    expect(ids(await batch())).toEqual(['3', '4', '1', '2']);
  });

  it('has its own misses put on the schedule, each once', async () => {
    const { sales } = await batch();
    await post({ results: [], notFound: [sales[0].key] });
    await post({ results: [], notFound: [sales[0].key] });
    expect(JSON.parse(cursor.value!)[sales[0].key][0]).toBe(1);
    expect(ids(await batch())).toEqual(['2']);
    await run(runGeocodeBacklog);
    expect(tried()).toEqual(['2 Main St']);
  });

  it('keeps its misses when it reports them during a run of the job', async () => {
    const { sales } = await batch();
    backlog = [sale('1'), sale('2'), sale('3')];
    address.mockImplementationOnce(async () => {
      await recordMisses([sales[1].key]);
      return miss;
    }).mockResolvedValueOnce(outage);
    await run(runGeocodeBacklog);
    expect(Object.values(JSON.parse(cursor.value!)).map((m: any) => m[0])).toEqual([1, 1, 1]);
  });

  it('saves a position only for the address that was looked up', async () => {
    const [one, two] = (await batch()).sales;
    prisma.sale.findUnique.mockImplementation(async ({ where }: any) => {
      const { sourceName: _s, ...row } = where.id === '1' ? sale('1', '1 Corrected Ave') : sale('2');
      return row;
    });
    await post({ results: [{ id: '1', lat: 1, lng: 1, key: one.key }, { id: '2', lat: 2, lng: 2, key: two.key }] });
    expect(prisma.sale.updateMany.mock.calls.map((c) => [c[0].where.id, c[0].where.address, c[0].data.lat])).toEqual([['2', '2 Main St', 2]]);
  });
});

describe("the GitHub workflow's results", () => {
  const post = async (body: object) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await bulkUpdateGeocodedSales({ headers: { 'x-scraper-key': 'k' }, query: {}, body } as any, res);
    await jest.advanceTimersByTimeAsync(0);
  };
  beforeEach(() => { process.env.INTERNAL_SCRAPER_KEY = 'k'; });
  afterAll(() => { delete process.env.INTERNAL_SCRAPER_KEY; });

  it("replace the city's position, never another one", async () => {
    const city = { lat: 42.5, lng: -83 };
    const rows: Record<string, object> = {
      city: { ...sale('city', '1 A St', city), scrapedMetadata: { cityPin: city } },
      byHand: { ...sale('byHand', '1 A St', { lat: 42.51, lng: -83 }), scrapedMetadata: { cityPin: city } },
      own: { ...sale('own', '1 A St', city), scrapedMetadata: null },
    };
    prisma.sale.findUnique.mockImplementation(async ({ where }: any) => rows[where.id]);
    await post({ results: Object.keys(rows).map((id) => ({ id, lat: 42.6, lng: -83.1 })) });
    expect(prisma.sale.updateMany.mock.calls.map((c) => c[0].where.id)).toEqual(['city']);
    prisma.sale.updateMany.mockClear();
    await post({ results: [{ id: 'city', ...city }] });
    expect(prisma.sale.updateMany).not.toHaveBeenCalled();
    expect(Object.keys(JSON.parse(cursor.value!))).toHaveLength(1); // tried again ever less often
  });
});

describe('cityCoordinateBackfill', () => {
  beforeEach(() => {
    prisma.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => (sql.join('').includes('CityGeocodeFailure') ? [] : [{ city: 'Troy', state: 'MI', count: 1n }]));
    prisma.cityCoordinate.findMany.mockResolvedValue([]);
    backlog = [];
  });

  it.each([[miss, 1], [outage, 0]])('after %j, failures recorded against the city: %i', async (outcome, recorded) => {
    city.mockResolvedValue(outcome);
    await run(runCityCoordinateBackfill);
    expect(city).toHaveBeenCalledWith('Troy', 'MI', 'job');
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(recorded);
  });
});
