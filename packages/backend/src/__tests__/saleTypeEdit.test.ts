/**
 * Another kind of sale through the real handlers and the test Postgres: a new storefront needs the TEAMS plan by every way in,
 * one that exists closes and reopens on any plan, a subtype doesn't stay behind, and older kinds that the server no longer
 * takes keep what they have when only the title changes.
 */
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/geocodingService', () => ({ ...jest.requireActual('../services/geocodingService'), geocodeAddress: jest.fn(async () => null) }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));
jest.mock('../services/revalidationService', () => ({
  ...jest.requireActual('../services/revalidationService'),
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
  triggerSaleTakedownRevalidation: jest.fn(async () => undefined),
}));
// What goes out after a publish is not looked at here.
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../services/followerNotificationService', () => ({ notifyFollowersOfNewSale: jest.fn(async () => undefined) }));
jest.mock('../services/buyerMatchService', () => ({ notifyMatchedBuyers: jest.fn(async () => undefined) }));
jest.mock('../services/rippleService', () => ({ notifyNearbyFavorites: jest.fn(async () => undefined) }));

import { prisma } from '../lib/prisma';
import { cloneSale, createSale, saleUpdateSchema, updateSale, updateSaleStatus } from '../controllers/saleController';

const RUN = `ste${Date.now()}`;
const organizer = { id: `${RUN}-u`, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizerProfile: undefined as any };
const admin = { id: `${RUN}-a`, role: 'ADMIN', roles: ['USER', 'ADMIN'], emailVerified: true };
const base = { title: 'Yard sale', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9 };
const DATES = { startDate: new Date('2099-02-20T14:00:00Z'), endDate: new Date('2099-02-21T20:00:00Z') };
const REFUSED = [403, { message: 'Storefront requires TEAMS tier', code: 'RETAIL_MODE_REQUIRES_TEAMS', upgradeUrl: '/pricing' }];

async function call(handler: any, body: any, id?: string, user: any = organizer) {
  const res: any = { statusCode: 200, headersSent: false, set: () => res, setHeader: () => res };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  await handler({ params: { id }, headers: {}, query: {}, body, user, get: () => undefined }, res);
  return res;
}
const stored = async (data: Record<string, unknown> = {}) =>
  (await prisma.sale.create({ data: { ...base, ...DATES, organizerId: `${RUN}-o`, status: 'DRAFT', ...data } as any })).id;
const row = (id: string) => prisma.sale.findUniqueOrThrow({ where: { id } });
async function plan(subscriptionTier: string) {
  organizer.organizerProfile = await prisma.organizer.update({ where: { id: `${RUN}-o` }, data: { subscriptionTier: subscriptionTier as any } });
}

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  await prisma.user.create({ data: { id: organizer.id, email: `${RUN}@type.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'] } as any });
  await prisma.organizer.create({ data: { id: `${RUN}-o`, userId: organizer.id, businessName: 'Type', address: '' } as any });
});
beforeEach(() => plan('SIMPLE'));
afterEach(async () => { await prisma.sale.deleteMany({ where: { organizerId: `${RUN}-o` } }); });
afterAll(async () => {
  await prisma.organizer.deleteMany({ where: { id: `${RUN}-o` } });
  await prisma.user.deleteMany({ where: { id: organizer.id } });
  await prisma.$disconnect();
});

describe('a storefront needs the TEAMS plan', () => {
  it.each(['SIMPLE', 'PRO'])('on %s an edit and a copy are refused with the answer of create', async (tier) => {
    await plan(tier);
    const created = await call(createSale, { ...base, saleType: 'RETAIL' });
    expect([created.statusCode, created.body]).toEqual(REFUSED);

    const yard = await stored();
    const edited = await call(updateSale, { saleType: 'RETAIL', saleSubtype: 'storefront' }, yard); // was 200, always open
    expect([edited.statusCode, edited.body]).toEqual(REFUSED);
    expect(await row(yard)).toMatchObject({ saleType: 'YARD', isOngoing: false });

    const shop = await stored({ saleType: 'RETAIL', isOngoing: true });
    const copied = await call(cloneSale, {}, shop);
    expect([copied.statusCode, copied.body]).toEqual(REFUSED);
    expect(await prisma.sale.count({ where: { organizerId: `${RUN}-o` } })).toBe(2);
  });

  it.each(['SIMPLE', 'PRO'])('on %s the storefront they have closes and reopens, and a draft of one is published', async (tier) => {
    await plan(tier);
    // The dates of a storefront are placeholders. This one's have passed, which doesn't matter for reopening.
    const dates = { startDate: new Date('2026-01-05T14:00:00Z'), endDate: new Date('2026-02-20T14:00:00Z') };
    const id = await stored({ ...dates, saleType: 'RETAIL', saleSubtype: 'storefront', isOngoing: true, status: 'PUBLISHED' });
    const kept = { ...dates, saleType: 'RETAIL', saleSubtype: 'storefront', isOngoing: true };

    expect((await call(updateSaleStatus, { status: 'ENDED' }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ ...kept, status: 'ENDED' });
    const reopened = await call(updateSaleStatus, { status: 'PUBLISHED', allowEmpty: true }, id); // was 403, needs TEAMS
    expect([reopened.statusCode, reopened.body.code]).toEqual([200, undefined]);
    expect(await row(id)).toMatchObject({ ...kept, status: 'PUBLISHED' });

    await prisma.sale.update({ where: { id }, data: { status: 'DRAFT' } });
    expect((await call(updateSaleStatus, { status: 'PUBLISHED', allowEmpty: true }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ ...kept, status: 'PUBLISHED' });
  });

  it('and with it all of them work', async () => {
    await plan('TEAMS');
    const id = await stored();
    expect((await call(updateSale, { saleType: 'RETAIL', saleSubtype: 'consignment' }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ saleType: 'RETAIL', saleSubtype: 'consignment', isOngoing: true });
    expect((await call(cloneSale, {}, id)).body).toMatchObject({ saleType: 'RETAIL', saleSubtype: 'consignment', isOngoing: true });
    expect((await call(updateSaleStatus, { status: 'PUBLISHED', allowEmpty: true }, id)).statusCode).toBe(200);
  });

  it('an owner who went to a lower plan can still edit, close and turn the storefront they have into a sale', async () => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    // edit-sale and older pages send the type along.
    expect((await call(updateSale, { title: 'Corner shop', saleType: 'RETAIL' }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ title: 'Corner shop', saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    expect((await call(updateSaleStatus, { status: 'ENDED' }, id)).statusCode).toBe(200);
    expect((await call(updateSale, { saleType: 'YARD', startDate: '2099-03-01T14:00:00Z', endDate: '2099-03-01T20:00:00Z' }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ saleType: 'YARD', isOngoing: false });
  });

  it('an admin may do it for them', async () => {
    const id = await stored();
    expect((await call(updateSale, { saleType: 'RETAIL' }, id, admin)).statusCode).toBe(200);
    expect((await call(cloneSale, {}, id, admin)).statusCode).toBe(201);
    expect((await call(updateSaleStatus, { status: 'PUBLISHED', allowEmpty: true }, id, admin)).statusCode).toBe(200);
  });

  it('someone else learns nothing about the plan', async () => {
    const id = await stored();
    const res = await call(updateSale, { saleType: 'RETAIL' }, id, { ...organizer, id: `${RUN}-other` });
    expect([res.statusCode, res.body.code]).toEqual([403, undefined]);
  });
});

describe('the subtype', () => {
  it('goes when the type changes without one, and stays with everything else', async () => {
    const id = await stored({ saleSubtype: 'moving', isCharitySale: true, isOnlineOnly: true });
    await call(updateSale, { title: 'New title' }, id);
    await call(updateSale, { title: 'Newer title', saleType: 'YARD' }, id);
    expect(await row(id)).toMatchObject({ title: 'Newer title', saleType: 'YARD', saleSubtype: 'moving', isCharitySale: true, isOnlineOnly: true });
    await call(updateSale, { saleType: 'DORM_DASH' }, id);
    expect(await row(id)).toMatchObject({ saleType: 'DORM_DASH', saleSubtype: null, isCharitySale: true });
    await call(updateSale, { saleType: 'FLEA_MARKET', saleSubtype: 'swap_meet' }, id);
    expect(await row(id)).toMatchObject({ saleType: 'FLEA_MARKET', saleSubtype: 'swap_meet' });
  });

  it('goes along with a copy, like the charity and online-only marks', async () => {
    const id = await stored({ saleSubtype: 'moving', isCharitySale: true, isOnlineOnly: true });
    expect((await call(cloneSale, {}, id)).body).toMatchObject({ saleType: 'YARD', saleSubtype: 'moving', isCharitySale: true, isOnlineOnly: true });
  });
});

describe('what belongs to one kind of sale', () => {
  const booths = [`${RUN}-b1`, `${RUN}-b2`];
  const MOVE_OUT = new Date('2099-05-02T03:59:59Z');
  beforeAll(async () => {
    await prisma.saleHub.create({ data: { id: `${RUN}-h`, name: 'Mall', slug: `${RUN}-h`, lat: 42.2, lng: -85.9, organizerId: `${RUN}-o` } as any });
    for (const [i, id] of booths.entries()) {
      await prisma.vendorBooth.create({ data: { id, hubId: `${RUN}-h`, userId: organizer.id, boothNumber: `${i + 1}`, vendorName: `Booth ${i + 1}`, status: 'CONFIRMED' } as any });
    }
  });
  afterAll(async () => {
    await prisma.vendorBooth.deleteMany({ where: { hubId: `${RUN}-h` } });
    await prisma.saleHub.deleteMany({ where: { id: `${RUN}-h` } });
  });

  it('goes when the kind changes: the booth of a booth sale', async () => {
    const id = await stored({ saleType: 'BOOTH', vendorBoothId: booths[0] });
    expect((await call(updateSale, { title: 'Still a booth', saleType: 'BOOTH', vendorBoothId: booths[1] }, id)).statusCode).toBe(200);
    expect((await row(id)).vendorBoothId).toBe(booths[1]);
    // edit-sale and older pages send the booth they loaded along with the new kind.
    expect((await call(updateSale, { saleType: 'YARD', saleSubtype: 'yard', vendorBoothId: booths[1] }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ saleType: 'YARD', vendorBoothId: null });
    await call(updateSale, { title: 'No booth', vendorBoothId: 'someone-elses' }, id); // was a 500, or anyone's booth
    expect(await row(id)).toMatchObject({ title: 'No booth', vendorBoothId: null });
  });

  it('and the building and move-out date of a dorm sale, which stay while it is one', async () => {
    const id = await stored({ saleType: 'DORM_DASH', dormBuilding: 'North Hall', moveOutDate: MOVE_OUT });
    await call(updateSale, { title: 'Room 204' }, id);
    expect(await row(id)).toMatchObject({ title: 'Room 204', dormBuilding: 'North Hall', moveOutDate: MOVE_OUT });
    await call(updateSale, { dormBuilding: null, moveOutDate: null }, id); // emptied in the form
    expect(await row(id)).toMatchObject({ dormBuilding: null, moveOutDate: null });
    await call(updateSale, { dormBuilding: 'East Hall', moveOutDate: MOVE_OUT.toISOString() }, id);
    await call(updateSale, { saleType: 'ESTATE', saleSubtype: 'estate', dormBuilding: 'East Hall', moveOutDate: MOVE_OUT.toISOString() }, id);
    expect(await row(id)).toMatchObject({ saleType: 'ESTATE', dormBuilding: null, moveOutDate: null });
    // So a cleared date doesn't double the markdowns when it becomes a dorm sale again.
    await call(updateSale, { saleType: 'DORM_DASH' }, id);
    expect(await row(id)).toMatchObject({ saleType: 'DORM_DASH', dormBuilding: null, moveOutDate: null });
  });
});

it('emptied text is taken off a draft, as create-sale sends it', async () => {
  const id = await stored({ description: 'Lots of tools', notes: 'Park in back', entranceNote: 'Side gate' });
  expect((await call(updateSale, { description: '', notes: '', entranceNote: '' }, id)).statusCode).toBe(200);
  expect(await row(id)).toMatchObject({ description: '', notes: '', entranceNote: '' });
});

it.each(['MOVING', 'GARAGE', 'DOWNSIZING', 'LIQUIDATION', 'SWAP_MEET', 'POPUP', 'CONSIGNMENT', 'CHARITY', 'ONLINE'])(
  'an older sale stored as %s keeps that with a new title, although the server refuses it as a new type',
  async (saleType) => {
    expect(saleUpdateSchema.safeParse({ saleType }).success).toBe(false);
    const id = await stored({ saleType });
    expect((await call(updateSale, { title: 'New title' }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ title: 'New title', saleType, saleSubtype: null, isCharitySale: false, isOnlineOnly: false });
    // And with a mark, which edit-sale sends on its own.
    expect((await call(updateSale, { isOnlineOnly: true }, id)).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ saleType, saleSubtype: null, isOnlineOnly: true, isOngoing: false });
  }
);
