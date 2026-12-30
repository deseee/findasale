/**
 * placeHold with the organizer's location and QR rules on (2026-12-30), on real rows in the test Postgres: what a hold request
 * has to bring, what counts as a scan of the sale's code, and that the in-app notices do not depend on the emails.
 */
const mockPlacedAlert = jest.fn(async (..._a: unknown[]) => undefined);
const mockPlacedToShopper = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../services/saleAlertEmailService', () => ({
  sendHoldPlacedAlert: (...a: unknown[]) => mockPlacedAlert(...a),
  sendHoldPlacedToShopper: (...a: unknown[]) => mockPlacedToShopper(...a),
  sendHoldStatusToShopper: jest.fn(async () => undefined),
  sendItemSoldAlert: jest.fn(async () => undefined),
}));
jest.mock('../lib/socket', () => ({ getIO: jest.fn(() => ({ to: jest.fn().mockReturnValue({ emit: jest.fn() }) })) }));
jest.mock('../services/liveFeedService', () => ({ pushEvent: jest.fn() }));
jest.mock('../services/saleStatusService', () => ({ pushSaleStatus: jest.fn(async () => undefined) }));
jest.mock('../services/crewInvasionService', () => ({ checkCrewInvasion: jest.fn(async () => undefined) }));
jest.mock('../services/checkoutGuard', () => ({ assertCheckoutAllowed: jest.fn(async () => undefined), CheckoutGuardError: class CheckoutGuardError extends Error {} }));
jest.mock('../services/fraudDetectionService', () => ({ checkForFraud: jest.fn(async () => undefined), calculateConfidenceScore: jest.fn(async () => ({ score: 0, signals: [] })) }));

import { prisma } from '../lib/prisma';
import { placeHold } from '../controllers/reservationController';

const RUN = `holdrules-${Date.now()}`;
const [OWNER, SHOPPER, ORG, SALE, OTHER_SALE] = ['owner', 'shopper', 'org', 'sale', 'sale2'].map((n) => `${RUN}-${n}`);
const HERE = { lat: 42.2178, lng: -85.8919 };
const NEAR = { latitude: 42.2181, longitude: -85.8921 };
const FAR = { latitude: 41.8781, longitude: -87.6298 };
const HOUR = 3600 * 1000;
let n = 0;

const makeItem = async () => {
  const id = `${RUN}-item-${++n}`;
  await prisma.item.create({ data: { id, title: `Lamp ${n}`, price: 20, saleId: SALE, organizerId: ORG, embedding: [], status: 'AVAILABLE' } as any });
  return id;
};
async function hold(body: Record<string, unknown> = {}) {
  const itemId = await makeItem();
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await placeHold({ user: { id: SHOPPER, role: 'USER', roles: ['USER'] }, body: { itemId, ...body } } as any, res);
  return { itemId, status: res.statusCode, body: res.body };
}
const rules = (data: { enableGpsValidation?: boolean; enableQrValidation?: boolean }) =>
  prisma.organizerHoldSettings.update({ where: { organizerId: ORG }, data: { enableGpsValidation: false, enableQrValidation: false, ...data } });
const checkin = (over: Record<string, unknown> = {}) =>
  prisma.saleCheckin.create({ data: { saleId: SALE, userId: SHOPPER, latitude: NEAR.latitude, longitude: NEAR.longitude, checkinAt: new Date(Date.now() - HOUR), ...over } as any });

beforeAll(async () => {
  for (const m of ['log', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const [id, role] of [[OWNER, 'ORGANIZER'], [SHOPPER, 'USER']] as const) {
    await prisma.user.create({ data: { id, email: `${id}@holds.test`, name: 'Holds', role, roles: ['USER'] } as any });
  }
  await prisma.organizer.create({ data: { id: ORG, userId: OWNER, businessName: 'Holds', address: '1 Main St' } });
  await prisma.organizerHoldSettings.create({ data: { organizerId: ORG, fraudCheckEnabled: false } });
  for (const id of [SALE, OTHER_SALE]) {
    await prisma.sale.create({
      data: { id, title: 'Holds sale', startDate: new Date(Date.now() - HOUR), endDate: new Date(Date.now() + 24 * HOUR), address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', ...HERE, organizerId: ORG, status: 'PUBLISHED', holdsEnabled: true } as any,
    });
  }
});
afterEach(async () => {
  await prisma.itemReservation.deleteMany({ where: { userId: SHOPPER } });
  await prisma.saleCheckin.deleteMany({ where: { userId: SHOPPER } });
  await prisma.notification.deleteMany({ where: { userId: { in: [OWNER, SHOPPER] } } });
});
afterAll(async () => {
  await prisma.item.deleteMany({ where: { id: { startsWith: `${RUN}-` } } });
  await prisma.sale.deleteMany({ where: { organizerId: ORG } });
  await prisma.organizerHoldSettings.deleteMany({ where: { organizerId: ORG } });
  await prisma.organizer.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: [OWNER, SHOPPER] } } });
  await prisma.$disconnect();
});

it('with no rule on, a hold needs neither a location nor a scan', async () => {
  await rules({});
  const made = await hold();
  expect(made.status).toBe(201);
  expect(await prisma.item.findUniqueOrThrow({ where: { id: made.itemId }, select: { status: true } })).toEqual({ status: 'RESERVED' });
});

it('both people get an in-app notice, also when no email goes out', async () => {
  await rules({});
  const made = await hold();
  const { title } = await prisma.item.findUniqueOrThrow({ where: { id: made.itemId }, select: { title: true } });
  // Notices are written after the answer, so wait for this hold's own; one from the test before can still arrive late.
  const notices = async (userId: string) => (await prisma.notification.findMany({ where: { userId, body: { contains: `"${title}"` } } })).map((x) => [x.title, x.link]);
  for (let i = 0; i < 100 && ((await notices(SHOPPER)).length === 0 || (await notices(OWNER)).length === 0 || !mockPlacedToShopper.mock.calls.length); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await notices(SHOPPER)).toEqual([['Hold placed', `/items/${made.itemId}`]]);
  expect(await notices(OWNER)).toEqual([['New hold placed', '/organizer/holds']]);
  expect([mockPlacedAlert, mockPlacedToShopper].map((m) => m.mock.calls.length > 0)).toEqual([true, true]);
});

describe('the location rule', () => {
  beforeAll(() => rules({ enableGpsValidation: true }));

  it.each([
    ['nothing', {}],
    ['half a position', { latitude: NEAR.latitude }],
    ['text', { latitude: '12abc', longitude: 'x' }],
    ['a position that is not on the map', { latitude: 942, longitude: -85 }],
    ['empty values', { latitude: null, longitude: '' }],
  ])('asks for the location when the request brings %s', async (_name, body) => {
    const made = await hold(body);
    expect([made.status, made.body.code]).toEqual([403, 'LOCATION_REQUIRED']);
    expect(made.body.message).toMatch(/location/i);
    expect(await prisma.itemReservation.count({ where: { userId: SHOPPER } })).toBe(0);
  });

  it('takes a hold from someone at the sale and keeps the position, and refuses one from far away', async () => {
    const far = await hold(FAR);
    expect([far.status, far.body.code]).toEqual([403, 'OUT_OF_RANGE']);
    const near = await hold(NEAR);
    expect(near.status).toBe(201);
    expect(near.body).toMatchObject({ gpsLatitude: NEAR.latitude, gpsLongitude: NEAR.longitude, enRoute: false });
  });
});

describe('the QR rule', () => {
  beforeAll(() => rules({ enableQrValidation: true }));

  it('a value in the request is no scan', async () => {
    for (const qrScanId of [undefined, 'x', SALE, true]) {
      const made = await hold({ qrScanId });
      expect([made.status, made.body.code]).toEqual([403, 'QR_CHECKIN_REQUIRED']);
    }
  });

  it('a check-in at another sale, or from an earlier day, is no scan', async () => {
    await checkin({ saleId: OTHER_SALE });
    expect((await hold()).body.code).toBe('QR_CHECKIN_REQUIRED');
    await checkin({ checkinAt: new Date(Date.now() - 25 * HOUR) });
    expect((await hold()).body.code).toBe('QR_CHECKIN_REQUIRED');
  });

  it("today's check-in at this sale is, and the hold names it", async () => {
    const { id } = await checkin();
    const made = await hold({ qrScanId: 'something else' });
    expect([made.status, made.body.qrScanId]).toEqual([201, id]);
  });

  it('a check-in without a location needs one from the hold', async () => {
    await checkin({ latitude: 0, longitude: 0 });
    expect((await hold()).body.code).toBe('LOCATION_REQUIRED');
    expect((await hold(FAR)).body.code).toBe('OUT_OF_RANGE');
    expect((await hold(NEAR)).status).toBe(201);
  });

  it('a sale without a position on the map takes the check-in alone', async () => {
    await prisma.sale.update({ where: { id: SALE }, data: { lat: null, lng: null } });
    await checkin({ latitude: 0, longitude: 0 });
    expect((await hold()).status).toBe(201);
    await prisma.sale.update({ where: { id: SALE }, data: HERE });
  });
});
