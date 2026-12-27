/**
 * DB-backed: the Item trigger that keeps Best Offer dollar amounts below the price when a price drops.
 * Needs a throwaway Postgres with `prisma migrate deploy` applied (CI provides one). Never point it at production.
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';

if (!process.env.DATABASE_URL) {
  throw new Error('bestOfferFollowsPrice.test.ts requires DATABASE_URL pointing at a throwaway, migrated Postgres.');
}

const prisma = new PrismaClient();
const RUN = `bof-${randomUUID().slice(0, 8)}-`;
let seq = 0;

const make = async (price: number, accept: number | null, minimum: number | null) =>
  (await prisma.item.create({
    data: { id: RUN + ++seq, title: 'Best offer item', price, photoUrls: [], embedding: [],
      allowBestOffer: true, bestOfferAutoAcceptAmt: accept, bestOfferMinimumAmt: minimum },
  })).id;

const amounts = async (id: string) => {
  const i = await prisma.item.findUniqueOrThrow({ where: { id } });
  return [i.bestOfferAutoAcceptAmt?.toNumber() ?? null, i.bestOfferMinimumAmt?.toNumber() ?? null];
};

afterAll(async () => {
  await prisma.item.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

it('scales both amounts when a markdown leaves them above the price (set-based update included)', async () => {
  const id = await make(100, 90, 75);
  await prisma.item.updateMany({ where: { id }, data: { price: 70 } });
  expect(await amounts(id)).toEqual([63, 52.5]);
});

it('leaves amounts alone on a price increase, and on a drop that keeps them below the price', async () => {
  const id = await make(100, 80, 60);
  await prisma.item.update({ where: { id }, data: { price: 140 } });
  await prisma.item.update({ where: { id }, data: { price: 90 } });
  expect(await amounts(id)).toEqual([80, 60]);
});

it('keeps amounts the same write sets, and never invents a missing one', async () => {
  const set = await make(100, 90, 75);
  await prisma.item.update({ where: { id: set }, data: { price: 70, bestOfferAutoAcceptAmt: 65, bestOfferMinimumAmt: 40 } });
  expect(await amounts(set)).toEqual([65, 40]);
  const onlyMinimum = await make(20, null, 15);
  await prisma.item.update({ where: { id: onlyMinimum }, data: { price: 10 } });
  expect(await amounts(onlyMinimum)).toEqual([null, 7.5]);
});
