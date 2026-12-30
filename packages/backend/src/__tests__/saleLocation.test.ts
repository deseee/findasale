/**
 * A sale at one of the locations of the workspace (Sale.locationId), through the real handlers and the test Postgres. The
 * choice on create-sale was dropped: the schema didn't know the field.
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

import { prisma } from '../lib/prisma';
import { cloneSale, createSale, getSale, updateSale } from '../controllers/saleController';
import { deleteLocation, listLocations } from '../controllers/locationController';

const RUN = `slo${Date.now()}`;
const person = (key: string) => ({ id: `${RUN}-${key}`, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizerProfile: undefined as any });
const mine = person('mine');
const theirs = person('theirs');
const admin = { id: `${RUN}-a`, role: 'ADMIN', roles: ['USER', 'ADMIN'], emailVerified: true };
const base = {
  title: 'Yard sale', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9,
  startDate: '2099-02-20T14:00:00Z', endDate: '2099-02-21T20:00:00Z',
};
const REFUSED = [400, 'INVALID_LOCATION'];
const [shop, barn, elsewhere] = ['shop', 'barn', 'elsewhere'].map((name) => `${RUN}-${name}`);

async function call(handler: any, body: any, id?: string, user: any = mine) {
  const res: any = { statusCode: 200, headersSent: false, set: () => res, setHeader: () => res };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  await handler({ params: { id }, headers: {}, query: {}, body, user, get: () => undefined }, res);
  return res;
}
const locationOf = async (id: string) => (await prisma.sale.findUniqueOrThrow({ where: { id } })).locationId;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const [user, places] of [[mine, [shop, barn]], [theirs, [elsewhere]]] as const) {
    await prisma.user.create({ data: { id: user.id, email: `${user.id}@location.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'] } as any });
    user.organizerProfile = await prisma.organizer.create({
      data: { id: `${user.id}-o`, userId: user.id, businessName: user.id, address: '', subscriptionTier: 'TEAMS' } as any,
    });
    await prisma.organizerWorkspace.create({ data: { id: `${user.id}-w`, ownerId: `${user.id}-o`, name: user.id, slug: `${user.id}-w` } as any });
    for (const id of places) await prisma.location.create({ data: { id, workspaceId: `${user.id}-w`, name: id } });
  }
});
afterEach(async () => { await prisma.sale.deleteMany({ where: { organizerId: { startsWith: RUN } } }); });
afterAll(async () => {
  await prisma.organizerWorkspace.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe('the location of a sale', () => {
  it('is saved by create, changed and taken off by an edit, and read back', async () => {
    const created = await call(createSale, { ...base, locationId: shop });
    expect([created.statusCode, created.body.locationId]).toEqual([201, shop]); // was null
    const { id } = created.body;
    expect((await call(getSale, {}, id)).body.locationId).toBe(shop);

    expect((await call(updateSale, { locationId: barn }, id)).statusCode).toBe(200);
    expect(await locationOf(id)).toBe(barn);
    await call(updateSale, { title: 'New title' }, id);
    expect(await locationOf(id)).toBe(barn);
    expect((await call(updateSale, { locationId: null }, id)).statusCode).toBe(200);
    expect(await locationOf(id)).toBeNull();
  });

  it('goes along with a copy', async () => {
    const { id } = (await call(createSale, { ...base, locationId: shop })).body;
    expect((await call(cloneSale, {}, id)).body).toMatchObject({ title: 'Copy of Yard sale', locationId: shop });
  });

  it('has to be one of their own, also when an admin saves the sale for them', async () => {
    const before = await prisma.sale.count({ where: { organizerId: `${mine.id}-o` } });
    for (const locationId of [elsewhere, `${RUN}-gone`]) {
      const res = await call(createSale, { ...base, locationId });
      expect([res.statusCode, res.body.code]).toEqual(REFUSED);
    }
    expect(await prisma.sale.count({ where: { organizerId: `${mine.id}-o` } })).toBe(before);

    const { id } = (await call(createSale, { ...base, locationId: shop })).body;
    for (const user of [mine, admin]) {
      const res = await call(updateSale, { title: 'Other', locationId: elsewhere }, id, user);
      expect([res.statusCode, res.body.code]).toEqual(REFUSED);
    }
    expect(await prisma.sale.findUnique({ where: { id } })).toMatchObject({ title: 'Yard sale', locationId: shop });
    expect((await call(updateSale, { locationId: barn }, id, admin)).statusCode).toBe(200);
  });

  it('holds the location back from being deleted, but a deleted sale does not', async () => {
    const { id } = (await call(createSale, { ...base, locationId: barn })).body;
    const salesAt = async () => (await call(listLocations, {})).body.find((l: any) => l.id === barn)._count.sales;
    expect(await salesAt()).toBe(1);
    expect((await call(deleteLocation, {}, barn)).statusCode).toBe(409);
    await prisma.sale.update({ where: { id }, data: { deletedAt: new Date() } });
    expect(await salesAt()).toBe(0); // nobody can move a deleted sale to another location
    expect((await call(deleteLocation, {}, barn)).statusCode).toBe(200);
    expect(await locationOf(id)).toBeNull();
  });
});
