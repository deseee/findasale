/**
 * DB-backed: the triggers that start the Legendary early-access hold (Item.legendaryVisibleAt = publish + 12h) on every
 * publish path, and never restart it. Needs a throwaway Postgres with `prisma migrate deploy` applied (CI provides one).
 * Never point it at production.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { isItemEmbargoedForViewer, notEmbargoedForPublicWhere } from '../lib/saleLocationPrivacy';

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

it('ordinary public items are only marked as public; unpublished items get nothing', async () => {
  await expectNotHeld(await make(live, { isLegendary: false }));
  expect(await holdOf(await make(live, { isLegendary: false }))).not.toBeNull();
  expect(await holdOf(await make(live, { draftStatus: 'DRAFT' }))).toBeNull();
  expect(await holdOf(await make(live, { draftStatus: 'PENDING_REVIEW' }))).toBeNull();
  expect(await holdOf(await make(await makeSale('DRAFT')))).toBeNull();
});

it('a published switch-marked item with no sale is held, and moving it into a sale does not restart the hold', async () => {
  const id = await make(null);
  await expectFullHold(id);
  const past = new Date(Date.now() - HOUR);
  await prisma.item.update({ where: { id }, data: { legendaryVisibleAt: past } });
  await prisma.item.update({ where: { id }, data: { saleId: live } });
  expect((await holdOf(id))!.getTime()).toBe(past.getTime());
});

it('the switch holds no live auction and no item with bids', async () => {
  const auction = await make(live, { isLegendary: false, listingType: 'AUCTION' });
  await prisma.item.update({ where: { id: auction }, data: { isLegendary: true } });
  await expectNotHeld(auction);

  const startPrice = await make(live, { isLegendary: false, auctionStartPrice: 5 });
  await prisma.item.update({ where: { id: startPrice }, data: { isLegendary: true } });
  await expectNotHeld(startPrice);

  const bidOn = await make(live, { isLegendary: false });
  await prisma.bid.create({ data: { itemId: bidOn, userId: USER_ID, amount: 5 } });
  await prisma.item.update({ where: { id: bidOn }, data: { isLegendary: true } });
  await expectNotHeld(bidOn);
});

it('the switch still holds a public item after a price change raised it to LEGENDARY rarity', async () => {
  const id = await make(live, { isLegendary: false });
  await prisma.item.update({ where: { id }, data: { rarity: 'LEGENDARY' } });
  await expectNotHeld(id);
  await prisma.item.update({ where: { id }, data: { isLegendary: true } });
  await expectFullHold(id);
});

it.each(['DRAFT', 'PENDING_REVIEW'])('public, %s, repriced to LEGENDARY, republished: never hidden again', async (between) => {
  const id = await make(live, { isLegendary: false });
  await prisma.item.update({ where: { id }, data: { draftStatus: between } });
  await prisma.item.update({ where: { id }, data: { rarity: 'LEGENDARY', price: 900 } });
  await prisma.item.update({ where: { id }, data: { draftStatus: 'PUBLISHED' } });
  await expectNotHeld(id);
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

it('moving an unpublished-to-shoppers item (draft sale) into a live sale starts the hold', async () => {
  const id = await make(await makeSale('DRAFT'));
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

it('the public where clause hides exactly the rows the viewer rule hides for an anonymous shopper', async () => {
  const sale = await makeSale('PUBLISHED');
  const past = new Date(Date.now() - HOUR);
  const future = new Date(Date.now() + HOUR);
  const old = new Date(Date.now() - 100 * HOUR);
  const rows: Record<string, unknown>[] = [
    { isLegendary: false },
    { isLegendary: false, createdAt: old, rarity: 'RARE' },
    { isLegendary: false, rarity: 'RARE' },
    { isLegendary: false, earlyAccessUntil: future },
    { isLegendary: false, earlyAccessUntil: past },
    { legendaryVisibleAt: future, createdAt: old },
    { legendaryVisibleAt: past },
    { isLegendary: false, rarity: 'LEGENDARY', legendaryVisibleAt: past },
    { isLegendary: false, rarity: 'LEGENDARY', legendaryVisibleAt: future, createdAt: old },
    { isLegendary: false, legendaryVisibleAt: future },
  ];
  const ids: string[] = [];
  for (const extra of rows) {
    const id = await make(sale, extra);
    if (extra.legendaryVisibleAt) await prisma.item.update({ where: { id }, data: { legendaryVisibleAt: extra.legendaryVisibleAt as Date } });
    ids.push(id);
  }
  // A never-stamped LEGENDARY row (draft) exercises the SQL NULL branch.
  ids.push(await make(sale, { isLegendary: false, rarity: 'LEGENDARY', draftStatus: 'DRAFT' }));
  ids.push(await make(sale, { isLegendary: false, rarity: 'LEGENDARY', draftStatus: 'DRAFT', createdAt: old }));

  const now = new Date();
  const all = await prisma.item.findMany({ where: { id: { in: ids } } });
  const open = await prisma.item.findMany({ where: { AND: [{ id: { in: ids } }, notEmbargoedForPublicWhere(now)] } });
  const expected = all.filter((i) => !isItemEmbargoedForViewer(i, null, now)).map((i) => i.id).sort();
  expect(open.map((i) => i.id).sort()).toEqual(expected);
  expect(expected.length).toBeGreaterThan(0);
  expect(expected.length).toBeLessThan(ids.length);
});

// The second migration is one DO statement; it is run here again, limited to this test's rows.
async function runBackfill() {
  const sql = readFileSync(join(__dirname, '../../../database/prisma/migrations/z20261229000002_item_legendary_hold_backfill/migration.sql'), 'utf8');
  // As on its first run: not yet marked done (it writes the marker again at the end).
  await prisma.$executeRawUnsafe(`DELETE FROM "ItemLegendaryHold" WHERE "itemId" = '__backfill_done__'`);
  await prisma.$executeRawUnsafe(sql.slice(sql.indexOf('DO $$')).split('/*SCOPE*/').join(`AND i."id" LIKE '${RUN}bf-%'`));
}
const bf = async (name: string, saleId: string | null, extra: Record<string, unknown> = {}) => {
  await prisma.item.create({ data: { ...itemData(saleId, extra), id: `${RUN}bf-${name}` } as any });
  return `${RUN}bf-${name}`;
};
/** Rows as they were before the migration: no trigger, no stamp, created before the triggers, backfill not done. */
async function asExistingRows(build: () => Promise<void>) {
  try {
    await prisma.$executeRawUnsafe('ALTER TABLE "Item" DISABLE TRIGGER "Item_legendary_hold"');
    await prisma.$executeRawUnsafe(`DELETE FROM "ItemLegendaryHold" WHERE "itemId" = '__backfill_done__'`);
    // This test's rows are "older than the triggers".
    await prisma.$executeRawUnsafe(`UPDATE "ItemLegendaryHold" SET "heldAt" = (now() AT TIME ZONE 'UTC') + interval '1 hour' WHERE "itemId" = '__triggers_installed__'`);
    await build();
  } finally {
    await prisma.$executeRawUnsafe(`UPDATE "ItemLegendaryHold" SET "heldAt" = now() AT TIME ZONE 'UTC' WHERE "itemId" = '__triggers_installed__'`);
    await prisma.$executeRawUnsafe('ALTER TABLE "Item" ENABLE TRIGGER "Item_legendary_hold"');
  }
}
const wasPublicSale = async (status: string) => {
  const id = await makeSale(status);
  await prisma.sale.update({ where: { id }, data: { publishedAt: new Date(Date.now() - 100 * HOUR) } });
  return id;
};

it('backfill: stamps only items that are or were public, keeps recent switch items held, and can run twice', async () => {
  const old = new Date(Date.now() - 100 * HOUR);
  const sale = await makeSale('PUBLISHED');
  const draft = await makeSale('DRAFT');
  const ids: Record<string, string> = {};
  await asExistingRows(async () => {
    ids.recent = await bf('recent', sale);
    ids.old = await bf('old', sale, { createdAt: old });
    ids.auction = await bf('auction', sale, { listingType: 'AUCTION' });
    ids.startPrice = await bf('startprice', sale, { auctionStartPrice: 5 });
    ids.draftSale = await bf('draftsale', draft, { earlyAccessUntil: new Date(Date.now() + HOUR) });
    ids.favorited = await bf('favorited', sale, { draftStatus: 'DRAFT' });
    ids.neverShown = await bf('nevershown', sale, { draftStatus: 'DRAFT' });
    ids.ebay = await bf('ebay', sale, { draftStatus: 'PENDING_REVIEW', listedOnEbayAt: old });
    await prisma.favorite.create({ data: { itemId: ids.favorited, userId: USER_ID } });
  });
  await runBackfill();
  await runBackfill();

  await expectFullHold(ids.recent);
  for (const name of ['old', 'auction', 'startPrice']) await expectNotHeld(ids[name]);
  expect(await holdOf(ids.old)).not.toBeNull();
  expect(await holdOf(ids.draftSale)).toBeNull();
  expect(await holdOf(ids.neverShown)).toBeNull();
  expect(await holdOf(ids.favorited)).not.toBeNull();
  expect(await holdOf(ids.ebay)).not.toBeNull();

  await prisma.sale.update({ where: { id: draft }, data: { status: 'PUBLISHED' } });
  await expectFullHold(ids.draftSale);
});

it('backfill: a row another transaction has locked is waited for, not skipped', async () => {
  const sale = await makeSale('PUBLISHED');
  let id = '';
  await asExistingRows(async () => { id = await bf('locked', sale, { createdAt: new Date(Date.now() - 100 * HOUR) }); });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const holder = prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT "id" FROM "Item" WHERE "id" = '${id}' FOR UPDATE`);
    locked();
    await gate;
  }, { timeout: 20000 });
  await isLocked;
  const running = runBackfill();
  await new Promise((r) => setTimeout(r, 1500));
  release();
  await Promise.all([holder, running]);
  expect(await holdOf(id)).not.toBeNull();
});

// The window between the two migrations: triggers exist, existing rows are not stamped yet.
it.each([
  ['unpublished and republished', async (id: string) => {
    await prisma.item.update({ where: { id }, data: { draftStatus: 'DRAFT' } });
    await prisma.item.update({ where: { id }, data: { rarity: 'LEGENDARY' } });
    await prisma.item.update({ where: { id }, data: { draftStatus: 'PUBLISHED' } });
  }],
  ['its sale unpublished and republished', async (id: string) => {
    const { saleId } = (await prisma.item.findUnique({ where: { id }, select: { saleId: true } }))!;
    await prisma.sale.update({ where: { id: saleId! }, data: { status: 'DRAFT' } });
    await prisma.sale.update({ where: { id: saleId! }, data: { status: 'PUBLISHED' } });
  }],
])('before the backfill, an old public item %s is not hidden', async (name, change) => {
  const sale = await wasPublicSale('PUBLISHED');
  let id = '';
  await asExistingRows(async () => {
    id = await bf(`window-${name.replace(/ /g, '-')}`, sale, { createdAt: new Date(Date.now() - 100 * HOUR) });
  });
  await change(id);
  await expectNotHeld(id);
  expect(await holdOf(id)).not.toBeNull();
});

it('before the backfill, republishing a sale that was public does not hide its items', async () => {
  const sale = await wasPublicSale('DRAFT');
  let id = '';
  await asExistingRows(async () => { id = await bf('republish', sale, { rarity: 'LEGENDARY', createdAt: new Date(Date.now() - 100 * HOUR) }); });
  const done = await prisma.$executeRawUnsafe(`DELETE FROM "ItemLegendaryHold" WHERE "itemId" = '__backfill_done__'`);
  try {
    await prisma.sale.update({ where: { id: sale }, data: { status: 'PUBLISHED' } });
    await expectNotHeld(id);
  } finally {
    if (done) await prisma.$executeRawUnsafe(`INSERT INTO "ItemLegendaryHold" ("itemId") VALUES ('__backfill_done__') ON CONFLICT DO NOTHING`);
  }
});

it('after the backfill, an item added to a sale that went back to draft is held when the sale returns', async () => {
  await runBackfill();
  const sale = await makeSale('PUBLISHED');
  await prisma.sale.update({ where: { id: sale }, data: { publishedAt: new Date(), status: 'DRAFT' } });
  const id = await make(sale, { isLegendary: false });
  await prisma.item.update({ where: { id }, data: { isLegendary: true } });
  expect(await holdOf(id)).toBeNull();
  await prisma.sale.update({ where: { id: sale }, data: { status: 'PUBLISHED' } });
  await expectFullHold(id);
});

it('before the backfill, an item created after the sale went back to draft is not taken for a public one', async () => {
  const sale = await wasPublicSale('DRAFT');
  await new Promise((r) => setTimeout(r, 20));
  let id = '';
  await asExistingRows(async () => { id = await bf('added-in-draft', sale, { isLegendary: false, createdAt: new Date() }); });
  try {
    await prisma.item.update({ where: { id }, data: { isLegendary: true } });
    expect(await holdOf(id)).toBeNull();
    await prisma.sale.update({ where: { id: sale }, data: { status: 'PUBLISHED' } });
    await expectFullHold(id);
  } finally {
    await runBackfill();
  }
});

it('backfill: more rows than one batch are all stamped in the one pass', async () => {
  const sale = await makeSale('PUBLISHED');
  const createdAt = new Date(Date.now() - 100 * HOUR);
  const ids = Array.from({ length: 1201 }, (_, n) => `${RUN}bf-many-${String(n).padStart(4, '0')}`);
  await asExistingRows(async () => {
    await prisma.item.createMany({ data: ids.map((id) => ({ ...itemData(sale, { createdAt }), id })) as any });
  });
  await runBackfill();
  expect(await prisma.item.count({ where: { id: { in: ids }, legendaryVisibleAt: null } })).toBe(0);
});

describe('apply-prod-migrations: recovering a failed legendary-hold migration', () => {
  const { recover, RECOVERABLE, MARKER, detectSql } = require('../../../database/scripts/resolve-failed-backfill');
  const [HOLD, BACKFILL] = RECOVERABLE as string[];
  const fake = (check: (sql: string) => { status: number; output: string }) => {
    const calls: string[][] = [];
    const run = (args: string[], sql?: string) => { calls.push(args); return args[0] === 'db' ? check(sql!) : { status: 0, output: '' }; };
    return { calls, run, log: () => undefined, resolves: () => calls.filter((c) => c[0] === 'migrate').map((c) => c[3]) };
  };
  const allFailed = () => ({ status: 1, output: `ERROR: ${MARKER}` });

  it('knows exactly the two legendary-hold migrations', () => {
    expect(RECOVERABLE).toEqual(['z20261229000001_item_legendary_hold', 'z20261229000002_item_legendary_hold_backfill']);
  });

  it.each([0, 1])('resolves failed migration %i alone when only it is expected', (n) => {
    const f = fake(allFailed);
    expect(recover({ expected: `a_migration, ${RECOVERABLE[n]}`, ...f })).toEqual([RECOVERABLE[n]]);
    expect(f.resolves()).toEqual([RECOVERABLE[n]]);
    expect(f.calls[1].slice(0, 4)).toEqual(['migrate', 'resolve', '--rolled-back', RECOVERABLE[n]]);
  });

  it('resolves only the one recorded as failed when both are expected', () => {
    const f = fake((sql) => (sql.includes(`'${HOLD}'`) ? allFailed() : { status: 0, output: '' }));
    expect(recover({ expected: `${HOLD},${BACKFILL}`, ...f })).toEqual([HOLD]);
    expect(f.resolves()).toEqual([HOLD]);
  });

  it('does nothing for other names, and throws rather than resolving when it cannot check', () => {
    const other = fake(allFailed);
    expect(recover({ expected: 'some_other_migration', ...other })).toEqual([]);
    expect(other.calls).toEqual([]);
    const broken = fake(() => ({ status: 1, output: 'cannot reach database server' }));
    expect(() => recover({ expected: HOLD, ...broken })).toThrow('Could not check');
    expect(broken.resolves()).toEqual([]);
  });

  it.each([0, 1])('the check for migration %i fires only on its own unfinished record', async (n) => {
    const id = `${RUN}mig${n}`;
    const sql = detectSql(RECOVERABLE[n]);
    try {
      await prisma.$executeRawUnsafe(sql);
      await prisma.$executeRawUnsafe(
        `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name") VALUES ('${id}', 'x', 'some_other_migration')`);
      await prisma.$executeRawUnsafe(sql);
      await prisma.$executeRawUnsafe(`UPDATE "_prisma_migrations" SET "migration_name" = '${RECOVERABLE[n]}' WHERE "id" = '${id}'`);
      await expect(prisma.$executeRawUnsafe(sql)).rejects.toThrow(MARKER);
      await prisma.$executeRawUnsafe(`UPDATE "_prisma_migrations" SET "rolled_back_at" = now() WHERE "id" = '${id}'`);
      await prisma.$executeRawUnsafe(sql);
    } finally {
      await prisma.$executeRawUnsafe(`DELETE FROM "_prisma_migrations" WHERE "id" = '${id}'`);
    }
  });
});
