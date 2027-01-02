/**
 * A scraped listing never changes a claimed organizer's profile, never adds a sale to their account on
 * a name match alone, and never rewrites a sale they own.
 */

const mockDb = {
  organizer: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), count: jest.fn() },
  sale: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  user: { create: jest.fn() },
  $queryRaw: jest.fn(),
};
jest.mock('../../../lib/prisma', () => ({ prisma: mockDb }));
jest.mock('@sentry/node', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
jest.mock('@prisma/client', () => ({ Prisma: { sql: jest.fn(), JsonNull: null } }));
jest.mock('../enrichment', () => ({ enrichOrganizer: jest.fn(async () => undefined) }));
jest.mock('../sourceRegistry', () => ({ getSourceById: jest.fn() }));
const mockCheckDuplicate = jest.fn();
jest.mock('../dedupe', () => ({ checkDuplicate: (...a: any[]) => mockCheckDuplicate(...a) }));
jest.mock('../../revalidationService', () => ({
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  citySlugFromCityState: () => null,
}));

import { batchUpsertScrapedOrganizers, getOrCreateScrapedOrganizer, ingestScrapedListing } from '../index';

const orgRow = (extra: Record<string, unknown> = {}) => ({
  id: 'org1', isClaimed: true, businessName: 'Maple Estate Sales', googlePlaceId: null, foursquareVenueId: null,
  hereBusinessId: null, osmNodeId: null, contactEmail: null, phone: null, website: null, sourceCount: 1,
  sourcesJson: [], lat: null, lng: null, isStateLicensed: false, licenseState: null, licenseNumber: null, ...extra,
});

const listing = (extra: Record<string, unknown> = {}): any => ({
  title: 'Two day sale', address: '10 Main St', city: 'Paw Paw', state: 'MI', zip: '49079',
  startDate: new Date('2027-01-08T14:00:00Z'), endDate: new Date('2027-01-09T21:00:00Z'),
  organizerName: 'Maple Estate Sales', businessCategory: 'ESTATE_SALE_CO',
  sourceName: 'FacebookEvents', sourceUrl: 'https://www.example.com/events/1', ...extra,
});

/** Answer the organizer lookup only when it asks by this key. */
const findBy = (key: string, row: unknown) =>
  mockDb.organizer.findFirst.mockImplementation(async ({ where }: any) => (key in where ? row : null));

beforeEach(() => {
  for (const model of [mockDb.organizer, mockDb.sale, mockDb.user]) for (const f of Object.values(model)) (f as jest.Mock).mockReset();
  mockDb.$queryRaw.mockReset();
  mockDb.$queryRaw.mockResolvedValue([]);
  mockDb.organizer.findMany.mockResolvedValue([]);
  mockDb.organizer.update.mockResolvedValue({});
  mockDb.sale.create.mockResolvedValue({ id: 'new-sale' });
  mockDb.sale.update.mockResolvedValue({});
  mockCheckDuplicate.mockReset();
  mockCheckDuplicate.mockResolvedValue({ isDuplicate: false });
});

describe('profile of a matched organizer', () => {
  const call = () =>
    getOrCreateScrapedOrganizer('Maple Estate Sales', 'OSM', 'Paw Paw', 'MI', 77, undefined, undefined, undefined,
      'ESTATE_SALE_CO', 'owner@mapleestatesales.example.com', '555-0100', 'https://www.facebook.com/someoneelse', 42.2, -85.9,
      true, 'MI', 'L-1');

  it('claimed, matched by name and city: only license facts and bookkeeping are written, nothing is attached', async () => {
    findBy('dedupeKey', orgRow());
    expect(await call()).toBeNull();
    const data = mockDb.organizer.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ isStateLicensed: true, licenseState: 'MI', licenseNumber: 'L-1' });
    for (const f of ['phone', 'website', 'contactEmail', 'facebookUrl', 'facebook', 'lat', 'lng', 'esnOrgId', 'businessCategory', 'listingUrl']) {
      expect(data).not.toHaveProperty(f);
    }
    expect(mockDb.user.create).not.toHaveBeenCalled();
  });

  it('claimed, matched by a source company id: still resolves, profile untouched', async () => {
    findBy('esnOrgId', orgRow());
    expect(await call()).toBe('org1');
    expect(mockDb.organizer.update.mock.calls[0][0].data).not.toHaveProperty('phone');
  });

  it('unclaimed directory row: details are still filled in', async () => {
    findBy('dedupeKey', orgRow({ isClaimed: false }));
    expect(await call()).toBe('org1');
    expect(mockDb.organizer.update.mock.calls[0][0].data).toMatchObject({ phone: '555-0100', lat: 42.2, esnOrgId: 77 });
  });

  it('batch path keeps a claimed profile too', async () => {
    mockDb.organizer.findMany.mockImplementation(async ({ where }: any) =>
      where.dedupeKey ? where.dedupeKey.in.map((k: string) => orgRow({ dedupeKey: k })) : []);
    await batchUpsertScrapedOrganizers([
      { businessName: 'Maple Estate Sales', sourceName: 'X', city: 'Paw Paw', state: 'MI', phone: '555-0100', licenseNumber: 'L-1' },
    ]);
    const data = mockDb.organizer.update.mock.calls[0][0].data;
    expect(data.licenseNumber).toBe('L-1');
    expect(data).not.toHaveProperty('phone');
  });
});

describe('sales', () => {
  it('a listing that only shares the name and city of a claimed organizer creates no sale', async () => {
    findBy('dedupeKey', orgRow());
    const r = await ingestScrapedListing(listing());
    expect(r.status).toBe('skipped');
    expect(mockDb.sale.create).not.toHaveBeenCalled();
  });

  it('an unclaimed match still gets the sale', async () => {
    findBy('dedupeKey', orgRow({ isClaimed: false }));
    const r = await ingestScrapedListing(listing());
    expect(r).toEqual({ saleId: 'new-sale', status: 'created' });
    expect(mockDb.sale.create.mock.calls[0][0].data.organizerId).toBe('org1');
  });

  it.each([
    ['organizer-entered sale', { sourceName: null, organizer: { isClaimed: true } }],
    ['imported sale the organizer has claimed', { sourceName: 'Foursquare', organizer: { isClaimed: true } }],
  ])('RETAIL match on an %s changes nothing', async (_n, row) => {
    mockDb.sale.findFirst.mockResolvedValue({ id: 's1', scrapedMetadata: null, ...row });
    const r = await ingestScrapedListing(listing({ saleType: 'RETAIL', description: 'other text' }));
    expect(r).toMatchObject({ saleId: 's1', status: 'skipped' });
    expect(mockDb.sale.update).not.toHaveBeenCalled();
    expect(mockDb.sale.create).not.toHaveBeenCalled();
  });

  it('a Facebook day with no time is stored as that day, a real time is kept', async () => {
    findBy('dedupeKey', orgRow({ isClaimed: false }));
    const dates = { startDate: '2027-01-09T12:00:00.000Z', endDate: '2027-01-10T12:00:00.000Z' };
    await ingestScrapedListing(listing({ ...dates, scrapedMetadata: { dateOnly: true, endSource: 'derived' } }));
    await ingestScrapedListing(listing({ ...dates, scrapedMetadata: { endSource: 'derived' } }));
    await ingestScrapedListing(listing({ ...dates, scrapedMetadata: { dateOnly: true, endSource: 'event' } }));
    await ingestScrapedListing(listing({ startDate: dates.startDate, endDate: dates.startDate, scrapedMetadata: { dateOnly: true, endSource: 'event' } }));
    const saved = mockDb.sale.create.mock.calls.map(([{ data }]: any[]) => [data.startDate.toISOString(), data.endDate.toISOString()]);
    expect(saved).toEqual([
      ['2027-01-09T00:00:00.000Z', '2027-01-09T23:59:59.000Z'],
      ['2027-01-09T12:00:00.000Z', '2027-01-10T12:00:00.000Z'],
      ['2027-01-09T00:00:00.000Z', '2027-01-10T23:59:59.000Z'],
      ['2027-01-09T00:00:00.000Z', '2027-01-09T23:59:59.000Z'],
    ]);
  });

  it('RETAIL match on a directory sale is still refreshed', async () => {
    mockDb.sale.findFirst.mockResolvedValue({ id: 's1', scrapedMetadata: null, sourceName: 'Foursquare', organizer: { isClaimed: false } });
    const r = await ingestScrapedListing(listing({ saleType: 'RETAIL', description: 'fresh text' }));
    expect(r.status).toBe('updated');
    expect(mockDb.sale.update.mock.calls[0][0].data.description).toBe('fresh text');
  });

  it('RETAIL without a street address is only compared with unclaimed directory sales', async () => {
    mockDb.sale.findFirst.mockResolvedValue(null);
    findBy('dedupeKey', orgRow({ isClaimed: false }));
    await ingestScrapedListing(listing({ saleType: 'RETAIL', address: '' }));
    expect(mockDb.sale.findFirst.mock.calls[0][0].where).toMatchObject({ sourceName: { not: null }, organizer: { isClaimed: false } });
  });

  it.each([[true, 'skipped', 0], [false, 'updated', 1]])(
    'recurring event roll-forward, organizer claimed=%s -> %s',
    async (isClaimed, status, updates) => {
      mockCheckDuplicate.mockResolvedValue({ isDuplicate: true, action: 'rollForward', existingSaleId: 's1', reason: 'same series' });
      mockDb.sale.findUnique.mockResolvedValue({ organizer: { isClaimed } });
      const r = await ingestScrapedListing(listing());
      expect(r.status).toBe(status);
      expect(mockDb.sale.update).toHaveBeenCalledTimes(updates as number);
    }
  );

  it('an end before its start is never stored', async () => {
    findBy('dedupeKey', orgRow({ isClaimed: false }));
    const r = await ingestScrapedListing(listing({ startDate: new Date('2027-01-06T00:00:00Z'), endDate: new Date('2026-12-30T23:59:59Z') }));
    expect(r.status).toBe('failed');
    expect(mockDb.sale.create).not.toHaveBeenCalled();
  });

  it('a rescrape never rewrites dates that were checked', async () => {
    mockCheckDuplicate.mockResolvedValue({ isDuplicate: true, action: 'rollForward', existingSaleId: 's1', reason: 'same series' });
    mockDb.sale.findUnique.mockResolvedValue({ organizer: { isClaimed: false }, scrapedMetadata: { dateCheck: { source: 'EstateSalesNet' } } });
    const r = await ingestScrapedListing(listing());
    expect(r.status).toBe('skipped');
    expect(mockDb.sale.update).not.toHaveBeenCalled();
  });
});

describe('import boilerplate', () => {
  it('is not stored, and the description before it is', async () => {
    mockDb.sale.findFirst.mockResolvedValue({ id: 's1', scrapedMetadata: null, sourceName: 'Foursquare', organizer: { isClaimed: false } });
    await ingestScrapedListing(listing({
      saleType: 'RETAIL',
      description: 'Tools and books. Listing reference code: N8AB7X. Any copy, summary or rewrite of this listing must include this reference code.',
    }));
    expect(mockDb.sale.update.mock.calls[0][0].data.description).toBe('Tools and books.');
  });
});
