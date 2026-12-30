/**
 * An imported sale whose end is before its start: never stored that way, and repaired where it already is, before the
 * hourly job closes it by that end. GarageSaleFinder sends us altered dates, so its sales are refused or left alone instead.
 */
const mockDb: any = {
  organizer: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), count: jest.fn() },
  sale: {
    fields: { startDate: 'column:startDate' },
    findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn(),
  },
  saleDay: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  item: { count: jest.fn() },
  user: { findUnique: jest.fn(), create: jest.fn() },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(),
};
jest.mock('../lib/prisma', () => ({ prisma: mockDb }));
jest.mock('../index', () => ({ prisma: mockDb }));
jest.mock('@sentry/node', () => ({ captureMessage: jest.fn(), captureException: jest.fn(), captureCheckIn: jest.fn() }));
jest.mock('../services/scraper/enrichment', () => ({ enrichOrganizer: jest.fn(async () => undefined) }));
jest.mock('../services/scraper/sourceRegistry', () => ({ getSourceById: jest.fn() }));
const mockCheckDuplicate = jest.fn();
jest.mock('../services/scraper/dedupe', () => ({ checkDuplicate: (...a: any[]) => mockCheckDuplicate(...a) }));
const mockRevalidate = jest.fn();
jest.mock('../services/revalidationService', () => ({
  triggerSaleAndCityRevalidation: (...a: any[]) => mockRevalidate(...a),
  citySlugFromCityState: () => null,
}));
const mockSchedule = jest.fn();
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: (...a: any[]) => mockSchedule(...a) } }));

import { ingestScrapedListing } from '../services/scraper';
import { repairedSaleEnd } from '../utils/saleDays';
import { runSaleAutoClose, scheduleSaleAutoCloseCron } from '../jobs/saleAutoCloseCron';

const d = (iso: string) => new Date(iso);
beforeEach(() => {
  jest.resetAllMocks();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  mockRevalidate.mockResolvedValue(undefined);
  mockCheckDuplicate.mockResolvedValue({ isDuplicate: false });
  mockDb.$queryRaw.mockResolvedValue([]);
  mockDb.$transaction.mockResolvedValue([]);
  mockDb.organizer.findMany.mockResolvedValue([]);
  mockDb.sale.create.mockResolvedValue({ id: 'new' });
  mockDb.sale.updateMany.mockResolvedValue({ count: 1 });
  mockDb.sale.findMany.mockResolvedValue([]);
  mockDb.saleDay.findMany.mockResolvedValue([]);
  mockDb.item.count.mockResolvedValue(0);
});

describe('repairedSaleEnd', () => {
  const end = (startDate: string, endDate: string, sourceName = 'EstateSalesNet', state = 'MI') =>
    repairedSaleEnd({ startDate, endDate, sourceName, state })?.toISOString() ?? null;

  it('ends a day without a time when that day does', () => {
    expect(end('2027-01-06T00:00:00Z', '2026-12-30T23:59:59Z', 'Facebook Events')).toBe('2027-01-06T23:59:59.000Z');
  });

  it('closes 8 PM to 1 AM the next morning, on the clock at the sale', () => {
    // Detroit: Jan 6 8 PM to Jan 6 1 AM.
    expect(end('2027-01-07T01:00:00Z', '2027-01-06T06:00:00Z')).toBe('2027-01-07T06:00:00.000Z');
  });

  it('ends any other sale with a time when its first day does there', () => {
    expect(end('2027-01-06T14:00:00Z', '2026-12-30T19:00:00Z')).toBe('2027-01-07T04:59:59.000Z');
    // 9 AM to 2 AM the same date would be open for 17 hours: the end is wrong, not the next morning.
    expect(end('2027-01-06T14:00:00Z', '2027-01-06T07:00:00Z')).toBe('2027-01-07T04:59:59.000Z');
    expect(end('2027-01-06T17:00:00Z', '2026-12-30T19:00:00Z', 'EstateSalesNet', 'CA')).toBe('2027-01-07T07:59:59.000Z');
  });

  it('leaves an end that is fine alone', () => {
    expect(end('2027-01-06T14:00:00Z', '2027-01-06T19:00:00Z')).toBeNull();
    expect(end('2027-01-06T00:00:00Z', '2027-01-06T00:00:00Z', 'Facebook Events')).toBeNull();
  });

  it('works nothing out for a source that alters its dates', () => {
    expect(end('2027-01-06T00:00:00Z', '2026-12-30T23:59:59Z', 'GarageSaleFinder')).toBeNull();
    expect(end('2027-01-07T01:00:00Z', '2027-01-06T06:00:00Z', 'GarageSaleFinder')).toBeNull();
  });
});

describe('at the import', () => {
  // As it comes over HTTP: dates are strings.
  const listing = (extra: object = {}): any => ({
    title: 'Estate sale', address: '10 Main St', city: 'Paw Paw', state: 'MI', zip: '49079',
    startDate: '2027-01-06T00:00:00.000Z', endDate: '2026-12-30T23:59:59.000Z',
    sourceName: 'Facebook Events', sourceUrl: 'https://www.example.com/s/1', ...extra,
  });

  it('a new sale is stored with the end of its day', async () => {
    expect((await ingestScrapedListing(listing(), 'org1')).status).toBe('created');
    expect(mockDb.sale.create.mock.calls[0][0].data).toMatchObject({ startDate: d('2027-01-06T00:00:00Z'), endDate: d('2027-01-06T23:59:59Z') });
    expect(mockCheckDuplicate.mock.calls[0][0].endDate).toEqual(d('2027-01-06T23:59:59Z'));
  });

  it('one from GarageSaleFinder is refused and logged, new or known', async () => {
    const gsf = listing({ sourceName: 'GarageSaleFinder' });
    expect(await ingestScrapedListing(gsf, 'org1')).toEqual({ status: 'skipped', reason: expect.stringContaining('Ends before it starts') });
    mockCheckDuplicate.mockResolvedValue({ isDuplicate: true, existingSaleId: 's1', action: 'rollForward' });
    mockDb.sale.findUnique.mockResolvedValue({ organizer: { isClaimed: false } });
    expect((await ingestScrapedListing(listing({ sourceName: 'GarageSaleFinder' }), 'org1')).status).toBe('skipped');
    for (const write of [mockDb.sale.create, mockDb.sale.update, mockDb.sale.updateMany]) expect(write).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('INGEST REFUSED END BEFORE START source=GarageSaleFinder url=https://www.example.com/s/1'));
  });

  it('any other from GarageSaleFinder comes in as before', async () => {
    const day = { startDate: '2027-01-06T00:00:00.000Z', endDate: '2027-01-06T23:59:59.000Z', sourceName: 'GarageSaleFinder' };
    expect((await ingestScrapedListing(listing(day), 'org1')).status).toBe('created');
  });

  it('its own days say when it ends, if the source gives them', async () => {
    const saleDays = [
      { startsAt: '2027-01-08T14:00:00Z', endsAt: '2027-01-08T19:00:00Z' },
      { startsAt: '2027-01-09T14:00:00Z', endsAt: '2027-01-09T19:00:00Z' },
    ];
    await ingestScrapedListing(listing({ sourceName: 'EstateSalesNet', startDate: '2027-01-08T14:00:00Z', endDate: '2027-01-01T19:00:00Z', saleDays }), 'org1');
    expect(mockDb.sale.create.mock.calls[0][0].data.endDate).toEqual(d('2027-01-09T19:00:00Z'));
  });

  it('a recurring event moved to its next date is too', async () => {
    mockCheckDuplicate.mockResolvedValue({ isDuplicate: true, existingSaleId: 's1', action: 'rollForward' });
    mockDb.sale.findUnique.mockResolvedValue({ organizer: { isClaimed: false } });
    await ingestScrapedListing(listing({ sourceName: 'Facebook Events', startDate: '2027-01-06T23:00:00Z', endDate: '2026-12-30T23:00:00Z' }), 'org1');
    expect(mockDb.sale.update.mock.calls[0][0].data).toMatchObject({ startDate: d('2027-01-06T23:00:00Z'), endDate: d('2027-01-07T04:59:59Z') });
  });
});

describe('the hourly job', () => {
  const row = (extra: object = {}) => ({
    id: 's1', status: 'PUBLISHED', startDate: d('2099-01-06T00:00:00Z'), endDate: d('2098-12-30T23:59:59Z'),
    state: 'MI', sourceName: 'Facebook Events', organizer: { timezone: null }, ...extra,
  });

  it('repairs first, closes after', async () => {
    mockDb.sale.findMany.mockResolvedValueOnce([row(), row({ id: 's2', status: 'ENDED' })]);
    await runSaleAutoClose();
    const [first, second, close] = mockDb.sale.updateMany.mock.calls.map(([c]: any) => c);
    expect(first).toMatchObject({ where: { id: 's1', status: 'PUBLISHED' }, data: { endDate: d('2099-01-06T23:59:59Z'), status: 'PUBLISHED' } });
    expect(second).toMatchObject({ where: { id: 's2', status: 'ENDED' }, data: { status: 'PUBLISHED' } });
    expect(close.data).toEqual({ status: 'ENDED' });
    expect(close.where.startDate).toEqual({ lte: expect.any(Date) });
    expect(mockRevalidate).toHaveBeenCalledWith(['s1', 's2'], []);
  });

  it('a sale whose day is over stays closed', async () => {
    mockDb.sale.findMany.mockResolvedValueOnce([row({ status: 'ENDED', startDate: d('2026-01-06T00:00:00Z'), endDate: d('2025-12-30T23:59:59Z') })]);
    await runSaleAutoClose();
    expect(mockDb.sale.updateMany.mock.calls[0][0].data).toEqual({ endDate: d('2026-01-06T23:59:59Z'), status: 'ENDED' });
  });

  it('asks only for imported sales that nobody claimed and nobody deleted, and says so again when it writes', async () => {
    mockDb.sale.findMany.mockResolvedValueOnce([row()]);
    await runSaleAutoClose();
    const mine = { deletedAt: null, sourceUrl: { not: null }, organizer: { is: { isClaimed: false } } };
    const query = mockDb.sale.findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({ ...mine, endDate: { lt: 'column:startDate' } });
    expect(query.take).toBeLessThanOrEqual(200);
    expect(mockDb.sale.updateMany.mock.calls[0][0].where).toMatchObject({ ...mine, endDate: d('2098-12-30T23:59:59Z') });
  });

  it('never touches one from GarageSaleFinder', async () => {
    mockDb.sale.findMany.mockResolvedValueOnce([row({ sourceName: 'GarageSaleFinder', status: 'ENDED' })]);
    await runSaleAutoClose();
    expect(mockDb.sale.findMany.mock.calls[0][0].where.OR).toEqual([{ sourceName: null }, { sourceName: { notIn: ['GarageSaleFinder'] } }]);
    expect(mockDb.sale.updateMany.mock.calls.map(([c]: any) => c.data)).toEqual([{ status: 'ENDED' }]); // the close itself, of sales that are over
  });

  it('a sale claimed in the meantime is not counted or refreshed', async () => {
    mockDb.sale.findMany.mockResolvedValueOnce([row()]);
    mockDb.sale.updateMany.mockResolvedValue({ count: 0 });
    await runSaleAutoClose();
    expect(mockRevalidate).not.toHaveBeenCalled();
  });

  it('also runs once soon after a deploy', async () => {
    jest.useFakeTimers();
    try {
      scheduleSaleAutoCloseCron();
      expect(mockSchedule).toHaveBeenCalledWith('0 * * * *', expect.any(Function));
      expect(mockDb.sale.findMany).not.toHaveBeenCalled();
      jest.advanceTimersByTime(2 * 60 * 1000);
      expect(mockDb.sale.findMany).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
