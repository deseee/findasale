/**
 * An item at one of the locations of the workspace (Item.locationId), through the real handlers and the test Postgres. The
 * item form sent it and the inventory page filters on it, but no handler stored it.
 */
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));

import { prisma } from '../lib/prisma';
import { createItem, getItemById, getItemForEdit, updateItem } from '../controllers/itemController';
import { getInventoryItems } from '../services/itemInventoryService';
import { deleteLocation, getLocationInventory, listLocations } from '../controllers/locationController';

const RUN = `ilo${Date.now()}`;
const person = (key: string) => ({
  id: `${RUN}-${key}`, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizer: { id: `${RUN}-${key}-o` }, organizerProfile: { id: `${RUN}-${key}-o` },
});
const mine = person('mine');
const theirs = person('theirs');
const SALE = `${RUN}-sale`;
const REFUSED = [400, 'INVALID_LOCATION'];
const [shop, barn, elsewhere] = ['shop', 'barn', 'elsewhere'].map((name) => `${RUN}-${name}`);

async function call(handler: any, body: any, id?: string, user: any = mine) {
  const res: any = { statusCode: 200, headersSent: false, set: () => res, setHeader: () => res };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  await handler({ params: { id }, headers: {}, query: {}, body, user, get: () => undefined }, res);
  return res;
}
const locationOf = async (id: string) => (await prisma.item.findUniqueOrThrow({ where: { id } })).locationId;
const newItem = (locationId?: unknown) => call(createItem, { saleId: SALE, title: 'Lamp', price: '5', ...(locationId === undefined ? {} : { locationId }) });
/** An inventory item: it belongs to no sale. */
const rackItem = (data: object = {}) =>
  prisma.item.create({ data: { title: 'Rack', organizerId: mine.organizer.id, inInventory: true, embedding: [], photoUrls: [], ...data } as any });

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const [user, places] of [[mine, [shop, barn]], [theirs, [elsewhere]]] as const) {
    await prisma.user.create({ data: { id: user.id, email: `${user.id}@location.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true } as any });
    await prisma.organizer.create({ data: { id: user.organizer.id, userId: user.id, businessName: user.id, address: '', subscriptionTier: 'TEAMS' } as any });
    await prisma.organizerWorkspace.create({ data: { id: `${user.id}-w`, ownerId: user.organizer.id, name: user.id, slug: `${user.id}-w` } as any });
    for (const id of places) await prisma.location.create({ data: { id, workspaceId: `${user.id}-w`, name: id } });
  }
  await prisma.sale.create({
    data: {
      id: SALE, title: 'S', organizerId: mine.organizer.id, status: 'PUBLISHED', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079',
      startDate: new Date('2099-01-01'), endDate: new Date('2099-01-02'), photoUrls: [],
    } as any,
  });
});
afterEach(async () => { await prisma.item.deleteMany({ where: { organizerId: { startsWith: RUN } } }); });
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 200)); // the work createItem leaves behind its answer
  await prisma.sale.deleteMany({ where: { id: SALE } });
  await prisma.organizerWorkspace.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe('the location of an item', () => {
  it('is saved by create, changed and taken off by an edit, and read back in the form', async () => {
    const created = await newItem(shop);
    expect([created.statusCode, created.body.locationId]).toEqual([201, shop]); // was null
    const { id } = created.body;
    expect((await call(getItemForEdit, {}, id)).body.locationId).toBe(shop); // else the next save of the form would take it off

    expect((await call(updateItem, { locationId: barn }, id)).statusCode).toBe(200);
    expect(await locationOf(id)).toBe(barn); // was null
    await call(updateItem, { title: 'Desk lamp' }, id);
    expect(await locationOf(id)).toBe(barn);
    for (const none of [null, '']) {
      await prisma.item.update({ where: { id }, data: { locationId: barn } });
      expect((await call(updateItem, { locationId: none }, id)).statusCode).toBe(200);
      expect(await locationOf(id)).toBeNull();
    }
    expect((await newItem()).body.locationId).toBeNull();
    expect((await newItem('')).body.locationId).toBeNull(); // a form with files sends no null
  });

  it('is what the inventory page filters on, for an item without a sale too', async () => {
    const [one, two] = [await rackItem(), await rackItem()];
    expect((await call(updateItem, { locationId: shop }, one.id)).statusCode).toBe(200);
    await call(updateItem, { locationId: barn }, two.id);
    const rack = await getInventoryItems(mine.organizer.id);
    expect(rack.filter((i) => i.locationId === shop).map((i) => i.id)).toEqual([one.id]);
  });

  it('has to be one of their own', async () => {
    for (const locationId of [elsewhere, `${RUN}-gone`, { contains: '' }, 7]) {
      const res = await newItem(locationId);
      expect([res.statusCode, res.body.code]).toEqual(REFUSED);
    }
    expect(await prisma.item.count({ where: { saleId: SALE } })).toBe(0);

    const { id } = (await newItem(shop)).body;
    for (const locationId of [elsewhere, { contains: '' }]) {
      const res = await call(updateItem, { title: 'Other', locationId }, id);
      expect([res.statusCode, res.body.code]).toEqual(REFUSED);
    }
    expect(await prisma.item.findUnique({ where: { id } })).toMatchObject({ title: 'Lamp', locationId: shop });
    const rack = await rackItem();
    const res = await call(updateItem, { locationId: elsewhere }, rack.id);
    expect([res.statusCode, res.body.code]).toEqual(REFUSED);
  });

  it('saves an item that has one already without looking it up again, and keeps shoppers out of it', async () => {
    const { id } = (await newItem(shop)).body;
    // Sent along with every save of the form. One that isn't theirs any more doesn't hold back the rest of the item.
    await prisma.item.update({ where: { id }, data: { locationId: elsewhere } });
    expect((await call(updateItem, { title: 'Still saves', locationId: elsewhere }, id)).statusCode).toBe(200);
    expect((await call(getItemById, {}, id, null)).body).not.toHaveProperty('locationId');
  });

  it('holds the location back from being deleted', async () => {
    const { id } = (await newItem(barn)).body;
    expect((await call(deleteLocation, {}, barn)).statusCode).toBe(409);
    await call(updateItem, { locationId: null }, id);
    expect((await call(deleteLocation, {}, barn)).statusCode).toBe(200);
  });

  it('of a deleted sale holds nothing back, unless the item is in the inventory', async () => {
    const [attic, gone] = [`${RUN}-attic`, `${RUN}-gone-sale`];
    await prisma.location.create({ data: { id: attic, workspaceId: `${mine.id}-w`, name: attic } });
    const { id: _id, ...sale } = await prisma.sale.findUniqueOrThrow({ where: { id: SALE } });
    await prisma.sale.create({ data: { ...sale, id: gone, deletedAt: new Date() } as any });
    const counted = async () => (await call(listLocations, {})).body.find((l: any) => l.id === attic)._count.items;
    try {
      const left = await rackItem({ saleId: gone, inInventory: false, locationId: attic });
      expect(await counted()).toBe(0); // the page only offers to delete a location that counts none
      const kept = await rackItem({ saleId: gone, locationId: attic });
      expect(await counted()).toBe(1);
      const { items, pagination } = (await call(getLocationInventory, {}, attic)).body;
      expect([items.map((i: any) => i.id), pagination.total]).toEqual([[kept.id], 1]); // the same items as it counts
      expect((await call(deleteLocation, {}, attic)).statusCode).toBe(409);
      await prisma.item.update({ where: { id: kept.id }, data: { locationId: null } });
      expect((await call(deleteLocation, {}, attic)).statusCode).toBe(200); // was 409, for an item nobody can see or move
      expect(await locationOf(left.id)).toBeNull(); // the item itself stays
    } finally {
      await prisma.item.deleteMany({ where: { saleId: gone } });
      await prisma.sale.deleteMany({ where: { id: gone } });
    }
  });
});
