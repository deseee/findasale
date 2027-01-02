/**
 * A sale of one day passes from the form to publishing, and an end that isn't after the start is refused by the server too.
 */
var row: any;
var created: any;
var mockPrisma: any = {
  sale: {
    findUnique: jest.fn(async () => row),
    create: jest.fn(async ({ data }: any) => (created = { id: 'new1', ...data, startDate: new Date(data.startDate), endDate: new Date(data.endDate) })),
    update: jest.fn(async ({ data }: any) => {
      for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = k === 'startDate' || k === 'endDate' ? new Date(v as string) : v;
      return { ...row };
    }),
    count: jest.fn(async () => 0),
  },
  saleDay: { findMany: jest.fn(async () => []), deleteMany: jest.fn(), createMany: jest.fn() },
  item: { count: jest.fn(async () => 1), findMany: jest.fn(async () => []) },
  organizer: { findUnique: jest.fn(async () => ({ id: 'org1', userId: 'u1', subscriptionTier: 'SIMPLE', createdAt: new Date('2026-01-01') })) },
  pointsTransaction: { findFirst: jest.fn(async () => ({})) },
  $transaction: jest.fn(async (x: any) => (typeof x === 'function' ? x(mockPrisma) : Promise.all(x))),
};
jest.mock('../index', () => ({ prisma: mockPrisma, io: { to: () => ({ emit: jest.fn() }) } }));
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/salePublishReadinessService', () => ({ getSalePublishReadiness: jest.fn(async () => ({ readyItems: [], notReadyItems: [] })) }));
jest.mock('../services/geocodingService', () => ({ geocodeAddress: jest.fn(async () => null) }));
jest.mock('../services/revalidationService', () => ({
  ...jest.requireActual('../services/revalidationService'),
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  triggerSaleTakedownRevalidation: jest.fn(async () => undefined),
}));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
// What goes out after a publish is not looked at here.
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../services/followerNotificationService', () => ({ notifyFollowersOfNewSale: jest.fn(async () => undefined) }));
jest.mock('../services/buyerMatchService', () => ({ notifyMatchedBuyers: jest.fn(async () => undefined) }));
jest.mock('../services/rippleService', () => ({ notifyNearbyFavorites: jest.fn(async () => undefined) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));

import { createSale, redateSale, updateSale, updateSaleStatus } from '../controllers/saleController';
import { formatSaleDateRange, isOneDaySale } from '../utils/saleTimeZone';
import { resolveSaleDays } from '../utils/saleDays';

const user = { id: 'u1', role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizerProfile: { id: 'org1', subscriptionTier: 'SIMPLE', createdAt: new Date('2026-01-01') } };
async function call(handler: any, body: any, asUser: any = user) {
  const res: any = { statusCode: 200, headersSent: false };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ params: { id: 's1' }, headers: {}, query: {}, body, user: asUser }, res);
  return res;
}

// Friday, February 20 2099, 9 AM to 3 PM in Detroit
const NINE = '2099-02-20T14:00:00.000Z';
const THREE = '2099-02-20T20:00:00.000Z';
const base = { title: 'Yard sale', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9 };

beforeEach(() => {
  jest.clearAllMocks();
  created = undefined;
  row = {
    id: 's1', organizerId: 'org1', status: 'DRAFT', sourceName: null, ...base, isOnlineOnly: false, publishedAt: null, entranceLat: null, entranceLng: null,
    startDate: new Date('2099-02-13T14:00:00Z'), endDate: new Date('2099-02-14T20:00:00Z'),
  };
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

it('one day is created, edited to, re-dated to and published', async () => {
  const made = await call(createSale, { ...base, startDate: NINE, endDate: THREE });
  expect([made.statusCode, created.startDate.toISOString(), created.endDate.toISOString()]).toEqual([201, NINE, THREE]);

  expect((await call(updateSale, { startDate: NINE, endDate: THREE })).statusCode).toBe(200);
  expect([row.startDate.toISOString(), row.endDate.toISOString()]).toEqual([NINE, THREE]);

  expect((await call(redateSale, { startDate: NINE, endDate: THREE })).statusCode).toBe(200);
  const published = await call(updateSaleStatus, { status: 'PUBLISHED' });
  expect([published.statusCode, row.status]).toEqual([200, 'PUBLISHED']);
  expect(await resolveSaleDays(row)).toMatchObject({ source: 'single', days: [{ startsAt: new Date(NINE), endsAt: new Date(THREE) }] });
});

it('one day sent without times is that whole day', async () => {
  expect((await call(createSale, { ...base, startDate: '2099-02-20', endDate: '2099-02-20' })).statusCode).toBe(201);
});

it.each([
  ['the day before', '2099-02-19T20:00:00.000Z'],
  ['before it opens', '2099-02-20T13:00:00.000Z'],
  ['the minute it opens', NINE],
])('a sale that ends %s is refused, with a message that says so', async (_name, endDate) => {
  for (const handler of [createSale, updateSale]) {
    const res = await call(handler, { ...base, startDate: NINE, endDate });
    expect([res.statusCode, res.body]).toEqual([400, { code: 'SALE_DATES_INVALID', message: expect.stringContaining('has to end after it starts') }]);
  }
  expect(mockPrisma.sale.create).not.toHaveBeenCalled();
  expect(mockPrisma.sale.update).not.toHaveBeenCalled();
});

it('only a new end is checked against the stored start', async () => {
  expect((await call(updateSale, { endDate: '2099-02-13T13:00:00.000Z' })).statusCode).toBe(400);
  expect((await call(updateSale, { endDate: THREE })).statusCode).toBe(200);
});

it('only a new start moves the sale: the end moves by the same length', async () => {
  // Stored: Feb 13 9 AM to Feb 14 3 PM. Feb 20 is past that end, which gave a 400.
  expect((await call(updateSale, { startDate: NINE })).statusCode).toBe(200);
  expect([row.startDate.toISOString(), row.endDate.toISOString()]).toEqual([NINE, '2099-02-21T20:00:00.000Z']);
  expect((await call(updateSale, { startDate: '2099-02-06T14:00:00.000Z' })).statusCode).toBe(200);
  expect(row.endDate.toISOString()).toBe('2099-02-07T20:00:00.000Z');
  // The start it has already moves nothing.
  expect((await call(updateSale, { title: 'Same day', startDate: '2099-02-06T14:00:00.000Z' })).statusCode).toBe(200);
  expect(row.endDate.toISOString()).toBe('2099-02-07T20:00:00.000Z');
});

it('a new start on a sale with a broken end needs an end too', async () => {
  row.endDate = new Date('2099-02-12T00:00:00Z');
  expect((await call(updateSale, { startDate: NINE })).statusCode).toBe(400);
  expect((await call(updateSale, { startDate: NINE, endDate: THREE })).statusCode).toBe(200);
});

it('odd dates from before do not stand in the way of a new title', async () => {
  row.endDate = new Date(row.startDate);
  const res = await call(updateSale, { title: 'New title', startDate: row.startDate.toISOString(), endDate: row.endDate.toISOString() });
  expect([res.statusCode, row.title]).toEqual([200, 'New title']);
});

it('a storefront has no end to check', async () => {
  row.saleType = 'RETAIL';
  expect((await call(updateSale, { startDate: NINE })).statusCode).toBe(200);
});

it('a sale created with only a start gets an end after it', async () => {
  expect((await call(createSale, { ...base, isOnlineOnly: true, startDate: NINE })).statusCode).toBe(201);
  expect(created.endDate.toISOString()).toBe('2099-02-23T14:00:00.000Z'); // used to be three days from today
});

it('emails, signs and posts write one day once', () => {
  const evening = { startDate: '2099-02-20T22:00:00Z', endDate: '2099-02-21T02:00:00Z', state: 'MI', sourceName: null }; // 5 PM to 9 PM
  expect([isOneDaySale(evening), formatSaleDateRange(evening)]).toEqual([true, 'Fri, Feb 20']);
  const dayOnly = { startDate: '2099-02-20T00:00:00Z', endDate: '2099-02-20T23:59:59Z', state: 'MI', sourceName: null };
  expect(formatSaleDateRange(dayOnly)).toBe('Fri, Feb 20');
  const weekend = { ...evening, endDate: '2099-02-23T02:00:00Z' };
  expect(formatSaleDateRange(weekend, { start: { month: 'short', day: 'numeric' }, separator: ' through ' })).toBe('Feb 20 through Feb 22');
});
