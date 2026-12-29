/**
 * DB-backed: the triggers that start the Legendary early-access hold (Item.legendaryVisibleAt = publish + 12h) on every
 * publish path, and never restart it. Needs a throwaway Postgres with `prisma migrate deploy` applied (CI provides one).
 * Never point it at production.
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const RUN = `lgh-${randomUUID().slice(0, 8)}-`;
const USER_ID = `${RUN}user`;
const ORG_ID = `${RUN}org`;
const HOUR = 3600000;
let seq = 0;

const makeSale = async (status: 'DRAFT' | 'PUBLISHED' | 'ENDED') => {
  const start = new Date();
  return (await prisma.sale.create({
    data: {
      id: `${RUN}sale-${++seq}`, title: 'Legendary hold sale', startDate: start, endDate: new Date(start.getTime() + 24 * HOUR),
      address: '219 E Michigan Ave', city: 'Paw Paw', state: 'MI', zip: '49079', organizerId: ORG_ID, status,
    },
  })).id;
};

const itemData = (saleId: string | null, extra: Record<string, unknown> = {}) => ({
  id: `${RUN}item-${++seq}`, title: 'Hold item', photoUrls: [], embedding: [], saleId, organizerId: ORG_ID,
  draftStatus: 'PUBLISHED', isLegendary: true, ...extra,
});

const make = async (saleId: string | null, extra: Record<string, unknown> = {}) =>
  (await prisma.item.create({ data: itemData(saleId, extra) as any })).id;

const holdOf = async (id: string) => (await prisma.item.findUniqueOrThrow({ where: { id }, select: { legendaryVisibleAt: true } })).legendaryVisibleAt;

/** A hold of 12h from now, with slack for clock differences between the test runner and the database. */
const expectFullHold = async (id: string) => {
  const at = await holdOf(id);
  expect(at).not.toBeNull();
  expect(Math.abs(at!.getTime() - (Date.now() + 12 * HOUR))).toBeLessThan(5 * 60000);
};
const expectNotHeld = async (id: string) => {
  const at = await holdOf(id);
  if (at) expect(at.getTime()).toBeLessThan(Date.now() + 60000);
};

let live: string;

beforeAll(async () => {
  await prisma.user.create({ data: { id: USER_ID, email: `${USER_ID}@legendaryhold.test`, name: 'Hold Organizer', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
  await prisma.organizer.create({ data: { id: ORG_ID, userId: USER_ID, businessName: 'Hold Test Sales', address: '219 E Michigan Ave' } });
  live = await makeSale('PUBLISHED');
});

afterAll(async () => {
  try {
    await prisma.item.deleteMany({ where: { id: { startsWith: RUN } } });
    await prisma.sale.deleteMany({ where: { id: { startsWith: RUN } } });
    await prisma.organizer.deleteMany({ where: { id: ORG_ID } });
    await prisma.user.deleteMany({ where: { id: USER_ID } });
  } finally {
    await prisma.$disconnect();
  }
});

it('create (POS, card intake, imports): a published switch-marked or LEGENDARY item starts held', async () => {
  await expectFullHold(await make(live));
  await expectFullHold(await make(live, { isLegendary: false, rarity: 'LEGENDARY' }));
});

it('createMany (CSV imports) starts the hold', async () => {
  const rows = [itemData(live), itemData(live)];
  await prisma.item.createMany({ data: rows as any });
  for (const r of rows) await expectFullHold(r.id);
});

it('ordinary items and unpublished items get no hold', async () => {
  expect(await holdOf(await make(live, { isLegendary: false }))).toBeNull();
  expect(await holdOf(await make(live, { draftStatus: 'DRAFT' }))).toBeNull();
  expect(await holdOf(await make(live, { draftStatus: 'PENDING_REVIEW' }))).toBeNull();
  expect(await holdOf(await make(null))).toBeNull();
});

it('single publish (update) and bulk publish (updateMany) start the hold; upsert too', async () => {
  const one = await make(live, { draftStatus: 'PENDING_REVIEW' });
  await prisma.item.update({ where: { id: one }, data: { draftStatus: 'PUBLISHED' } });
  await expectFullHold(one);

  const many = await make(live, { draftStatus: 'DRAFT' });
  await prisma.item.updateMany({ where: { id: many }, data: { draftStatus: 'PUBLISHED' } });
  await expectFullHold(many);

  const upserted = await make(live, { draftStatus: 'DRAFT' });
  await prisma.item.upsert({ where: { id: upserted }, create: itemData(live) as any, update: { draftStatus: 'PUBLISHED' } });
  await expectFullHold(upserted);
});

it('sale publish starts the hold for items already marked published in the draft sale', async () => {
  const draft = await makeSale('DRAFT');
  const id = await make(draft);
  expect(await holdOf(id)).toBeNull();
  await prisma.sale.update({ where: { id: draft }, data: { status: 'PUBLISHED' } });
  await expectFullHold(id);
});

it('moving an inventory item into a live sale starts the hold', async () => {
  const id = await make(null);
  await prisma.item.update({ where: { id }, data: { saleId: live } });
  await expectFullHold(id);
});

it('the organizer switch holds an already public item', async () => {
  const id = await make(live, { isLegendary: false });
  await prisma.item.update({ where: { id }, data: { isLegendary: true } });
  await expectFullHold(id);
});

it('never restarts a hold: republish, switch off and on, relist to another sale, sale republish', async () => {
  const sale = await makeSale('PUBLISHED');
  const id = await make(sale);
  const past = new Date(Date.now() - HOUR);
  await prisma.item.update({ where: { id }, data: { legendaryVisibleAt: past } });

  await prisma.item.update({ where: { id }, data: { draftStatus: 'DRAFT' } });
  await prisma.item.update({ where: { id }, data: { draftStatus: 'PUBLISHED' } });
  await prisma.item.update({ where: { id }, data: { isLegendary: false } });
  await prisma.item.update({ where: { id }, data: { isLegendary: true } });
  await prisma.item.updateMany({ where: { id }, data: { saleId: live } });
  await prisma.sale.update({ where: { id: live }, data: { status: 'PUBLISHED' } });

  expect((await holdOf(id))!.getTime()).toBe(past.getTime());
});

it('an edit that raises a public item to LEGENDARY rarity does not hide it', async () => {
  const id = await make(live, { isLegendary: false });
  await prisma.item.update({ where: { id }, data: { rarity: 'LEGENDARY', price: 900 } });
  await expectNotHeld(id);
});

it('reopening an ended sale does not hide its items', async () => {
  const sale = await makeSale('PUBLISHED');
  const id = await make(sale);
  const past = new Date(Date.now() - HOUR);
  await prisma.item.update({ where: { id }, data: { legendaryVisibleAt: past } });
  await prisma.sale.update({ where: { id: sale }, data: { status: 'ENDED' } });
  await prisma.sale.update({ where: { id: sale }, data: { status: 'PUBLISHED' } });
  expect((await holdOf(id))!.getTime()).toBe(past.getTime());
});
