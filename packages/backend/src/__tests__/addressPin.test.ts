/**
 * A map position belongs to exactly the address it was found for (lib/addressPin.ts): saving another address without one
 * drops the old position and looks the new address up. Sales, hubs, organizers and scraped sales whose address is filled in.
 */
let row: any; // the sale, hub or organizer under test
const table = () => ({
  findUnique: jest.fn(async () => row && { ...row, organizer: { isClaimed: false } }),
  update: jest.fn(async ({ data }: any) => ({ ...Object.assign(row, data) })),
  updateMany: jest.fn(async ({ where, data }: any) => {
    const matches = Object.entries(where).every(([k, v]) => row[k] === v);
    if (matches) Object.assign(row, data);
    return { count: matches ? 1 : 0 };
  }),
});
const mockPrisma: any = {
  sale: { ...table(), count: jest.fn(async () => 0) },
  saleHub: table(),
  organizer: { ...table(), findUnique: jest.fn(async () => ({ id: 'org1', userId: 'u1', subscriptionTier: 'PRO' })) },
  saleDay: { findMany: jest.fn(async () => []) },
  item: { count: jest.fn(async () => 1), findMany: jest.fn(async () => []) },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
const geocode = jest.fn();
jest.mock('../services/geocodingService', () => ({
  geocodeAddress: (...a: unknown[]) => geocode(...a),
  geocodeAddressWithStatus: async (...a: unknown[]) => {
    const result = await geocode(...a);
    return { result, status: result ? 'ok' : 'not_found' };
  },
}));
const mockRevalidate = jest.fn();
jest.mock('../services/revalidationService', () => ({
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  triggerSaleTakedownRevalidation: jest.fn(async () => undefined),
  debouncedTriggerSaleAndCityRevalidation: (...a: unknown[]) => mockRevalidate(...a),
  citySlugFromCityState: () => 'troy-mi',
}));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));

import { saleCreateSchema, updateSale, updateSaleStatus } from '../controllers/saleController';
import { updateHub } from '../controllers/hubController';
import { bulkUpsertEnrichedSales } from '../controllers/internalSaleDetailEnrichmentController';
import { lookUpOrganizerPin, lookUpSalePin } from '../services/pinLookupService';
import { pinToSave } from '../lib/addressPin';

const user = { id: 'u1', role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizerProfile: { id: 'org1' } };
const FOUND = { lat: 42.6, lng: -83.1 };
const OLD = { lat: 42.2, lng: -85.9 };

const settle = () => new Promise((r) => setTimeout(r, 5));
async function call(handler: any, body: any, extra: any = {}) {
  const res: any = { statusCode: 200, headersSent: false };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; res.saved = { ...row }; return res; }; // saved: before any lookup after it
  await handler({ params: { id: 's1', hubId: 'h1' }, headers: {}, body, user, ...extra }, res);
  await settle();
  return res;
}
const pin = () => ({ lat: row.lat, lng: row.lng });

beforeEach(() => {
  jest.clearAllMocks();
  geocode.mockReset().mockResolvedValue(FOUND);
  row = {
    id: 's1', organizerId: 'org1', status: 'PUBLISHED', saleType: 'YARD', isOnlineOnly: false, publishedAt: new Date(),
    address: '5 Oak St', city: 'Paw Paw', state: 'MI', zip: '49079', ...OLD, entranceLat: null, entranceLng: null,
    startDate: new Date('2026-12-30'), endDate: new Date('2026-12-31'),
  };
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

describe('saving a sale', () => {
  it.each([
    ['another street', { address: '7 Elm St' }],
    ['another city', { city: 'Troy' }],
    ['another state', { state: 'OH' }],
    ['another ZIP', { zip: '49080' }],
    ['a null position with it', { address: '7 Elm St', lat: null, lng: null }],
  ])('%s: the old position goes at once and the new address is looked up', async (_name, body) => {
    const res = await call(updateSale, body);
    expect(res.statusCode).toBe(200);
    expect(res.saved).toMatchObject({ ...body, lat: null, lng: null });
    expect(geocode.mock.calls).toEqual([[row.address, row.city, row.state, row.zip]]);
    expect(pin()).toEqual(FOUND);
    expect(mockRevalidate).toHaveBeenLastCalledWith('s1', 'troy-mi');
  });

  it('a position sent with the address is stored as it is', async () => {
    await call(updateSale, { address: '7 Elm St', lat: 1, lng: 2 });
    expect(pin()).toEqual({ lat: 1, lng: 2 });
    expect(geocode).not.toHaveBeenCalled();
  });

  it('a position found or placed by hand stays while the address stays', async () => {
    for (const body of [
      { title: 'New title' }, { photoUrls: [] }, { address: ' 5 oak  st', city: 'Paw Paw', state: 'mi', zip: '49079' },
      { address: '5 Oak St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: null, lng: null },
    ]) {
      await call(updateSale, body);
      expect(pin()).toEqual(OLD);
    }
    expect(geocode).not.toHaveBeenCalled();
  });

  it('an address that was corrected during the lookup does not get the position of the one before', async () => {
    geocode.mockImplementationOnce(async () => { Object.assign(row, { address: '9 New St' }); return FOUND; });
    await call(updateSale, { address: '7 Elm St' });
    expect(pin()).toEqual({ lat: null, lng: null });
  });

  it('nothing found leaves no position, never the old one', async () => {
    geocode.mockResolvedValue(null);
    await call(updateSale, { address: '7 Elm St' });
    expect(pin()).toEqual({ lat: null, lng: null });
  });

  it('a published sale cannot lose its city; a draft can be saved without', async () => {
    expect((await call(updateSale, { address: '7 Elm St', city: '' })).statusCode).toBe(400);
    expect(row.address).toBe('5 Oak St');
    row.status = 'DRAFT';
    expect((await call(updateSale, { address: '7 Elm St', city: '' })).statusCode).toBe(200);
    expect(pin()).toEqual({ lat: null, lng: null });
    expect(geocode).not.toHaveBeenCalled();
  });

  it('the entrance pin stays with the address, and goes when the sale is somewhere else', async () => {
    const entrance = { entranceLat: 42.201, entranceLng: -85.9 };
    Object.assign(row, entrance);
    await call(updateSale, { title: 'x', ...entrance });
    expect(row).toMatchObject(entrance);
    await call(updateSale, { zip: '49080', lat: 42.2005, lng: -85.9, ...entrance });
    expect(row).toMatchObject(entrance);
    await call(updateSale, { city: 'Troy', ...entrance }); // found elsewhere by the lookup
    expect(row).toMatchObject({ ...FOUND, entranceLat: null, entranceLng: null });
    Object.assign(row, entrance, OLD);
    await call(updateSale, { city: 'Flint', lat: 43, lng: -83.7, ...entrance }); // moved with a position
    expect(row).toMatchObject({ entranceLat: null, entranceLng: null });
    expect((await call(updateSale, { entranceLat: 50, entranceLng: -83.7 })).statusCode).toBe(400);
  });

  it('a new sale may say that its position is not known', () => {
    expect(saleCreateSchema.parse({ title: 'x', lat: null, lng: null })).toMatchObject({ lat: null, lng: null });
  });
});

describe('publishing a sale', () => {
  it('is refused while the address has no city or state', async () => {
    Object.assign(row, { status: 'ENDED', city: '' });
    const res = await call(updateSaleStatus, { status: 'PUBLISHED' });
    expect([res.statusCode, res.body.code]).toEqual([400, 'ADDRESS_LACKS_CITY']);
    Object.assign(row, { isOnlineOnly: true });
    expect((await call(updateSaleStatus, { status: 'PUBLISHED' })).statusCode).toBe(200);
  });

  it('looks up an address without a position, once when it was saved a moment before', async () => {
    Object.assign(row, { status: 'ENDED', lat: null, lng: null });
    geocode.mockImplementation(async () => { await settle(); return FOUND; });
    const before = lookUpSalePin({ ...row });
    await call(updateSaleStatus, { status: 'PUBLISHED' });
    await before;
    expect(geocode).toHaveBeenCalledTimes(1);
    expect(pin()).toEqual(FOUND);
  });
});

describe('saving a hub', () => {
  it('another address without a position is looked up before it is saved', async () => {
    await call(updateHub, { address: '7 Elm St' });
    expect(row).toMatchObject({ address: '7 Elm St', ...FOUND });
    geocode.mockResolvedValue(null);
    expect((await call(updateHub, { address: '8 Elm St' })).statusCode).toBe(400);
    expect(row.address).toBe('7 Elm St');
  });

  it('keeps its position when only other fields change or the address is removed', async () => {
    await call(updateHub, { name: 'Mall' });
    await call(updateHub, { address: '' });
    expect(pin()).toEqual(OLD);
    await call(updateHub, { address: '7 Elm St', lat: 1, lng: 2 });
    expect(pin()).toEqual({ lat: 1, lng: 2 });
  });
});

describe('an organizer', () => {
  it('another address drops the position; a complete line is looked up', async () => {
    expect(pinToSave({ address: '1 A St, Troy, MI 48083' }, { address: '1 a st, Troy, MI 48083' })).toEqual({});
    expect(pinToSave({ address: '1 A St, Troy, MI 48083' }, { address: '2 A St, Troy, MI 48083' })).toEqual({ lat: null, lng: null });
    Object.assign(row, { address: '2 A St, Suite 4, Troy, MI 48083, USA', lat: null, lng: null });
    await lookUpOrganizerPin({ ...row });
    expect(geocode).toHaveBeenCalledWith('2 A St, Suite 4', 'Troy', 'MI', '48083');
    expect(pin()).toEqual(FOUND);
  });

  it('a line without a city is not looked up: it could be anywhere', async () => {
    Object.assign(row, { address: '2 A St', lat: null, lng: null });
    await lookUpOrganizerPin({ ...row });
    expect(geocode).not.toHaveBeenCalled();
  });
});

describe('a scraped sale whose address is filled in later', () => {
  const fill = () => call(bulkUpsertEnrichedSales, { results: [{ id: 's1', address: '5 Oak St' }] }, { headers: { 'x-scraper-key': 'k' } });
  beforeEach(() => { process.env.INTERNAL_SCRAPER_KEY = 'k'; Object.assign(row, { address: '', sourceName: 'X', scrapedMetadata: null }); });

  it('loses the position found for the city alone, so that the backlog job looks up the address', async () => {
    await fill();
    expect(row).toMatchObject({ address: '5 Oak St', lat: null, lng: null });
  });

  it('keeps the position that the source gave for the sale', async () => {
    row.scrapedMetadata = { lat: OLD.lat, lng: OLD.lng };
    await fill();
    expect(row).toMatchObject({ address: '5 Oak St', ...OLD });
  });
});
