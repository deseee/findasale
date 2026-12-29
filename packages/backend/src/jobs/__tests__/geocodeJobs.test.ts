/** The geocoding crons: a sale with no match is retried ever less often, and an outage counts against nobody. */
const cursor: { value: string | null } = { value: null };
const prisma = {
  sale: { findMany: jest.fn(), updateMany: jest.fn() },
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

import { runGeocodeBacklog } from '../geocodeBacklogJob';
import { runCityCoordinateBackfill } from '../cityCoordinateBackfillJob';

const HOUR = 3600_000;
const sale = (id: string, street = `${id} Main St`) => ({ id, address: street, city: 'Troy', state: 'MI', zip: '48083', sourceName: null });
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
  prisma.sale.updateMany.mockResolvedValue({ count: 1 });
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
    expect(prisma.sale.updateMany).toHaveBeenCalledWith({ where: { id: '1', lat: null }, data: { lat: 1, lng: 2 } });
    expect(cursor.value).toBe('{}');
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
