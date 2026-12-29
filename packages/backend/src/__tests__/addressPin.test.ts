/**
 * A map position belongs to exactly the address it was found for (lib/addressPin.ts): saving another address without one
 * drops the old position and looks the new address up. Sales, hubs, organizers and scraped sales whose address is filled in.
 */
process.env.SOCIAL_TOKEN_ENC_KEY ??= 'a'.repeat(64);
process.env.JWT_SECRET ??= 's';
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
mockPrisma.user = { update: jest.fn(async () => user), findUniqueOrThrow: jest.fn(async () => user) };
mockPrisma.userRoleSubscription = { findFirst: jest.fn(async () => null) };
mockPrisma.$transaction = jest.fn(async (all: unknown[]) => Promise.all(all));
jest.mock('../index', () => ({ prisma: mockPrisma, io: { to: () => ({ emit: jest.fn() }) } }));
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
const geocode = jest.fn();
jest.mock('../services/geocodingService', () => ({
  US_STATE_NAMES: { MI: 'Michigan', NY: 'New York' },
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
const mockYelp = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: unknown[]) => mockYelp(...a), create: jest.fn(() => ({})) } }));
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));

import { saleCreateSchema, updateSale, updateSaleStatus } from '../controllers/saleController';
import { createHub, setHubEvent, updateHub } from '../controllers/hubController';
import { confirmYelpVerification } from '../controllers/verificationController';
import organizerRoutes from '../routes/organizers';
import userRoutes from '../routes/users';
import { bulkUpsertEnrichedSales } from '../controllers/internalSaleDetailEnrichmentController';
import { lookUpOrganizerPin, lookUpSalePin } from '../services/pinLookupService';
import { isAtCityPin, organizerPinToSave } from '../lib/addressPin';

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
    expect(organizerPinToSave({ address: '1 A St, Troy, MI 48083' }, { address: '1 a st, Troy, MI 48083' })).toEqual({});
    expect(organizerPinToSave({ address: '1 A St, Troy, MI 48083' }, { address: '2 A St, Troy, MI 48083' })).toEqual({ lat: null, lng: null });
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

describe("an organizer's saved address", () => {
  const handler = (router: any, method: string, path: string) =>
    router.stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route.stack.at(-1).handle;
  const saves: Array<[string, (address: string) => Promise<any>]> = [
    ['the settings page', (address) => call(handler(organizerRoutes, 'patch', '/me'), { address })],
    ['the organizer setup', (address) => call(handler(userRoutes, 'post', '/setup-organizer'), { address })],
  ];
  beforeEach(() => {
    Object.assign(row, { address: '1 A St, Paw Paw, MI 49079', userId: 'u1' });
    mockPrisma.organizer.findUnique.mockImplementation(async () => ({ ...row }));
  });

  it.each(saves)('%s: saved incomplete, it is looked up as soon as it is complete', async (_name, save) => {
    await save('2 B St, Troy');
    expect(pin()).toEqual({ lat: null, lng: null });
    expect(geocode).not.toHaveBeenCalled();
    await save('2 B St, Troy, MI 48083');
    expect(geocode).toHaveBeenCalledWith('2 B St', 'Troy', 'MI', '48083');
    expect(pin()).toEqual(FOUND);
  });

  it.each(saves)('%s: the end left out keeps the position, and a lookup that failed is made again on the next save', async (_name, save) => {
    await save('1 A St, Paw Paw');
    expect(pin()).toEqual(OLD);
    geocode.mockResolvedValueOnce(null);
    await save('2 B St, Troy, MI 48083');
    expect(pin()).toEqual({ lat: null, lng: null });
    await save('2 B St, Troy, MI 48083');
    expect(pin()).toEqual(FOUND);
    await save('');
    if (_name === 'the settings page') expect(pin()).toEqual({ lat: null, lng: null });
  });

  it.each([
    ['2 B St, Troy MI 48083', ['2 B St', 'Troy', 'MI', '48083']],
    ['2 B St, Suite 4, Troy, MI', ['2 B St, Suite 4', 'Troy', 'MI', null]],
    ['2 B St, Troy, Michigan 48083-1234, USA', ['2 B St', 'Troy', 'MI', '48083']],
    ['2 B St, Troy, New York', ['2 B St', 'Troy', 'NY', null]],
    ['1400 Monroe Ave NE, Grand Rapids, MI 49505', ['1400 Monroe Ave NE', 'Grand Rapids', 'MI', '49505']],
    ['2 King St, Hope, BC V0X 1L0, Canada', ['2 King St', 'Hope', 'BC', 'V0X 1L0']],
    ['2 B St, Grand Rapids', null], ['Suite 4, Monroe Ave NE', null], ['1400 Monroe Ave NE', null],
  ])('%s', async (address, asked) => {
    await lookUpOrganizerPin({ id: 'org1', address, lat: null });
    expect(geocode.mock.calls).toEqual(asked ? [asked] : []);
  });

  it('from Yelp: its position is taken, and without one the address is looked up, also for an organizer who had none', async () => {
    process.env.YELP_API_KEY = 'y';
    const business = (more: object) => mockYelp.mockResolvedValue({
      data: { name: 'B', location: { address1: '2 B St', city: 'Troy', state: 'MI', zip_code: '48083' }, ...more },
    });
    business({ coordinates: { latitude: 1, longitude: 2 } });
    expect((await call(confirmYelpVerification, { businessId: 'b' })).statusCode).toBe(200);
    expect(pin()).toEqual({ lat: 1, lng: 2 });
    Object.assign(row, { address: '1 A St', lat: null, lng: null });
    business({ coordinates: { latitude: null, longitude: null } });
    await call(confirmYelpVerification, { businessId: 'b' });
    expect(geocode).toHaveBeenCalledWith('2 B St', 'Troy', 'MI', '48083');
    expect(pin()).toEqual(FOUND);
  });
});

describe("a hub's optional fields", () => {
  const hub = { name: 'Mall', slug: 'mall', lat: 1, lng: 2, contactEmail: '' };
  beforeEach(() => {
    mockPrisma.saleHub.findUnique.mockImplementationOnce(async () => null);
    mockPrisma.saleHub.create = jest.fn(async ({ data }: any) => ({ id: 'h1', ...data }));
  });

  it('may be blank: the contact email, and the event date', async () => {
    expect((await call(createHub, hub)).statusCode).toBe(200);
    expect(mockPrisma.saleHub.create.mock.calls[0][0].data.contactEmail).toBeNull();
    row.contactEmail = 'a@x.co';
    expect((await call(updateHub, { contactEmail: '' })).statusCode).toBe(200);
    expect(row.contactEmail).toBeNull();
    expect((await call(setHubEvent, { saleDate: '', eventName: 'Fair' })).statusCode).toBe(200);
    expect(row).toMatchObject({ saleDate: null, eventName: 'Fair' });
    await call(updateHub, { name: 'N' });
    expect(mockPrisma.saleHub.update.mock.lastCall[0].data).toEqual({ name: 'N' });
  });

  it.each([[createHub, { ...hub, contactEmail: 'nope' }, /^Contact email: .*valid email/], [updateHub, { name: '' }, /^Name: /], [setHubEvent, { saleDate: 'x' }, /^Sale date: /]])(
    'a refusal is text that can be shown', async (handler: any, body, text) => {
      const res = await call(handler, body);
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toMatch(text);
    });
});

describe('a scraped sale whose address is filled in later', () => {
  const fill = () => call(bulkUpsertEnrichedSales, { results: [{ id: 's1', address: '5 Oak St' }] }, { headers: { 'x-scraper-key': 'k' } });
  beforeEach(() => { process.env.INTERNAL_SCRAPER_KEY = 'k'; Object.assign(row, { address: '', sourceName: 'X', scrapedMetadata: null }); });

  it('stays at the position found for the city alone, marked so that the backlog job looks up the address', async () => {
    row.scrapedMetadata = { hours_display: 'x' };
    await fill();
    expect(row).toMatchObject({ address: '5 Oak St', ...OLD, scrapedMetadata: { hours_display: 'x', cityPin: OLD } });
    expect(isAtCityPin(row)).toBe(true);
    Object.assign(row, FOUND); // found, or placed by hand
    expect(isAtCityPin(row)).toBe(false);
  });

  it('loses a position from before its city was known', async () => {
    row.city = '';
    await call(bulkUpsertEnrichedSales, { results: [{ id: 's1', address: '5 Oak St', city: 'Troy' }] }, { headers: { 'x-scraper-key': 'k' } });
    expect(row).toMatchObject({ city: 'Troy', lat: null, lng: null, scrapedMetadata: null });
  });

  it('keeps the position that the source gave for the sale', async () => {
    row.scrapedMetadata = { lat: OLD.lat, lng: OLD.lng };
    await fill();
    expect(row).toMatchObject({ address: '5 Oak St', ...OLD });
  });
});
