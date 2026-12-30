/**
 * Early access and rarity in item search (services/itemSearchService) on a REAL Postgres: which rows a visitor, a member
 * with a rank and a Hunt Pass holder find, in the list, the total, the filter counts, the sales, the text match and the
 * saved search alerts. The SQL is held to the rule of the item page (lib/saleLocationPrivacy.isItemEmbargoedForViewer).
 *
 * REQUIRES A REAL DATABASE with migrations applied (CI provides one), and fails loudly without one. Never point it at
 * production: it creates and deletes rows. It uses its own PrismaClient, like saleVisitXpDb.test.ts.
 */
jest.mock('../lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client');
  return { prisma: new PrismaClient() };
});

import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';
import { newItemIdsFor, notEmbargoedSql, searchItemIds, searchItems } from '../services/itemSearchService';

if (!process.env.DATABASE_URL) {
  throw new Error('searchEarlyAccessDb.test.ts requires DATABASE_URL pointing at a throwaway Postgres with migrations applied.');
}

const HOUR = 3600000;
const HEX = randomUUID().slice(0, 8);
const RUN = `sea-${HEX}-`;
/** A word no other row has. */
const WORD = `t${HEX}lamp`;
const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * HOUR);

const PASS = { id: 'p', explorerRank: 'INITIATE', huntPassActive: true, huntPassExpiry: new Date('2126-01-01T00:00:00Z') };
const SAGE = { id: 's', explorerRank: 'SAGE' }; // Legendary items 4 hours early
const NEWCOMER = { id: 'n', explorerRank: 'INITIATE' };

/** One sale each, so the sales of a search say which items they come from. */
const ITEMS: Record<string, Record<string, unknown>> = {
  open: { createdAt: ago(48) },
  brandNew: { createdAt: ago(0.1) },
  embargoed: { createdAt: ago(48), earlyAccessUntil: ago(-1) },
  rareHeld: { createdAt: ago(1), rarity: 'RARE' },
  rareJustOpened: { createdAt: ago(6.2), rarity: 'RARE' },
  rareOpen: { createdAt: ago(20), rarity: 'RARE' },
  legendaryHeld: { createdAt: ago(3), rarity: 'LEGENDARY', legendaryVisibleAt: null },
  markedHeld: { createdAt: ago(8.2), isLegendary: true, rarity: 'RARE', legendaryVisibleAt: ago(-3.8) }, // open to a Sage since 0.2 hours
  markedJustOpened: { createdAt: ago(12.2), isLegendary: true, legendaryVisibleAt: ago(0.2) },
  publishedLater: { createdAt: ago(200), legendaryVisibleAt: ago(0.2) }, // drafted long before
  // Text only: the whole word is on a held item, and the start of it on an open one
  heldClock: { createdAt: ago(1), rarity: 'RARE', title: `${WORD}clock` },
  openClockwork: { createdAt: ago(48), title: `${WORD}clockwork` },
};
const names = (ids: string[]) => ids.map((id) => id.slice(RUN.length)).sort();

beforeAll(async () => {
  await prisma.user.create({ data: { id: `${RUN}user`, email: `${RUN}user@searchearlyaccess.test`, name: 'Search Organizer', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
  await prisma.organizer.create({ data: { id: `${RUN}org`, userId: `${RUN}user`, businessName: 'Search Test Sales', address: '219 E Michigan Ave' } });
  for (const [name, item] of Object.entries(ITEMS)) {
    await prisma.sale.create({
      data: {
        id: RUN + name, title: 'Search sale', startDate: ago(1), endDate: ago(-24), address: '219 E Michigan Ave', city: 'Paw Paw', state: 'MI', zip: '49079',
        organizerId: `${RUN}org`, status: 'PUBLISHED',
      },
    });
    const { legendaryVisibleAt = null, ...data } = item;
    await prisma.item.create({
      data: {
        id: RUN + name, title: `Old ${WORD}`, photoUrls: [], embedding: [], saleId: RUN + name, organizerId: `${RUN}org`, draftStatus: 'PUBLISHED',
        price: 10, category: 'Home & Garden', condition: 'USED', ...data,
      } as any,
    });
    // A trigger writes this one when an item goes public (legendaryHoldTrigger.test.ts), so it is set after that
    await prisma.item.update({ where: { id: RUN + name }, data: { legendaryVisibleAt: legendaryVisibleAt as Date | null } });
  }
});

afterAll(async () => {
  const mine = { startsWith: RUN };
  try {
    await prisma.item.deleteMany({ where: { id: mine } });
    await prisma.sale.deleteMany({ where: { id: mine } });
    await prisma.organizer.deleteMany({ where: { id: mine } });
    await prisma.user.deleteMany({ where: { id: mine } });
  } finally {
    await prisma.$disconnect();
  }
});

const OPEN = ['brandNew', 'markedJustOpened', 'open', 'publishedLater', 'rareJustOpened', 'rareOpen'];
const SHOPPERS: Array<[string, unknown, string[]]> = [
  ['nobody signed in', undefined, OPEN],
  ['a member with no early access', NEWCOMER, OPEN],
  ['a Sage', SAGE, [...OPEN, 'markedHeld'].sort()],
  ['a Hunt Pass holder', PASS, [...OPEN, 'embargoed', 'legendaryHeld', 'markedHeld', 'rareHeld'].sort()],
];

it.each(SHOPPERS)('%s finds the same items in the list, the total, the filter counts and the sales', async (_label, viewer, expected) => {
  const found = await searchItems({ q: WORD, viewer, limit: 100 });
  expect(names(found.data.map((item) => item.id))).toEqual(expected);
  expect(found.total).toBe(expected.length);
  expect(found.facets.categories).toEqual([{ name: 'Home & Garden', count: expected.length }]);
  expect(found.facets.conditions).toEqual([{ name: 'USED', count: expected.length }]);

  const ids = await searchItemIds({ q: WORD, viewer, category: 'home', limit: 100 }, { items: true, sales: true });
  expect(names(ids.ids)).toEqual(expected);
  expect(ids.total).toBe(expected.length);
  expect(names(ids.saleIds)).toEqual(expected);
});

it('the rarity filter counts an item its organizer marked as Legendary, and never as Rare', async () => {
  const found = async (rarity: 'RARE' | 'LEGENDARY' | 'RARE_OR_LEGENDARY', viewer?: unknown) => {
    const { data, total, facets } = await searchItems({ q: WORD, rarity, viewer, limit: 100 });
    expect([total, facets.categories[0]?.count ?? 0]).toEqual([data.length, data.length]);
    for (const item of data) expect(['RARE', 'LEGENDARY']).toContain(item.rarity);
    return names(data.map((item) => item.id));
  };
  expect(await found('LEGENDARY')).toEqual(['markedJustOpened']);
  expect(await found('LEGENDARY', SAGE)).toEqual(['markedHeld', 'markedJustOpened']);
  expect(await found('LEGENDARY', PASS)).toEqual(['legendaryHeld', 'markedHeld', 'markedJustOpened']);
  expect(await found('RARE')).toEqual(['rareJustOpened', 'rareOpen']);
  expect(await found('RARE', PASS)).toEqual(['rareHeld', 'rareJustOpened', 'rareOpen']);
  expect(await found('RARE_OR_LEGENDARY')).toEqual(['markedJustOpened', 'rareJustOpened', 'rareOpen']);
});

it('an item held for the public does not change what the public finds, and a member finds it by its word', async () => {
  const found = async (viewer?: unknown) => names((await searchItemIds({ q: `${WORD}clock`, viewer }, { items: true })).ids);
  expect(await found()).toEqual(['openClockwork']); // no open item has the word, so it is the start of one
  expect(await found(NEWCOMER)).toEqual(['openClockwork']);
  expect(await found(PASS)).toEqual(['heldClock']);
});

it('an alert brings what opened for the member since the last check, once', async () => {
  const alerted = async (viewer?: unknown) => names(await newItemIdsFor(WORD, ago(25 / 60), viewer));
  expect(await alerted()).toEqual(['brandNew', 'markedJustOpened', 'rareJustOpened']);
  expect(await alerted(NEWCOMER)).toEqual(['brandNew', 'markedJustOpened', 'rareJustOpened']);
  expect(await alerted(SAGE)).toEqual(['brandNew', 'markedHeld', 'rareJustOpened']);
  expect(await alerted(PASS)).toEqual(['brandNew']);
  // A pass that ran out a moment ago: nothing was held at the last check, so nothing opened since
  expect(await alerted({ ...PASS, huntPassExpiry: ago(0.1) })).toEqual(['brandNew']);
});

it('an alert brings what was drafted before the last check and published after it, unless the backfill wrote its stamp', async () => {
  const alerted = async (viewer: unknown, stampedSince: Date) => names(await newItemIdsFor(WORD, ago(25 / 60), viewer, stampedSince));
  expect(await alerted(NEWCOMER, ago(300))).toEqual(['brandNew', 'markedJustOpened', 'publishedLater', 'rareJustOpened']);
  expect(await alerted(PASS, ago(300))).toEqual(['brandNew', 'publishedLater']);
  expect(await alerted(PASS, ago(0.1))).toEqual(['brandNew']);
});

it('a pass or rank from after the last check opens what was held for the member then', async () => {
  const alerted = async (viewer: unknown, headStartHours: number) =>
    names(await newItemIdsFor(WORD, ago(25 / 60), viewer, null, { everything: false, headStartHours }));
  expect(await alerted(PASS, 0)).toEqual(['brandNew', 'embargoed', 'legendaryHeld', 'markedHeld', 'markedJustOpened', 'rareHeld', 'rareJustOpened']);
  expect(await alerted(SAGE, 0)).toEqual(['brandNew', 'markedHeld', 'markedJustOpened', 'rareJustOpened']);
  expect(await alerted(PASS, 4)).toEqual(['brandNew', 'embargoed', 'legendaryHeld', 'markedHeld', 'rareHeld', 'rareJustOpened']); // a Sage had seen the open one
});

it('an older Legendary item that the backfill stamped is not announced as if it had been held until then', async () => {
  // Every stamp here is older than the end of the backfill, a few minutes ago
  expect(names(await newItemIdsFor(WORD, ago(25 / 60), NEWCOMER, ago(0.1)))).toEqual(['brandNew', 'rareJustOpened']);
});

it('the SQL holds exactly what the item page holds, at any hour and for every rank', async () => {
  const published = new Date('2026-12-29T00:00:00Z');
  const after = (hours: number) => new Date(published.getTime() + hours * HOUR);
  const plain = { rarity: 'COMMON', isLegendary: false, createdAt: published, legendaryVisibleAt: null as Date | null, earlyAccessUntil: null as Date | null };
  const old = after(-600);
  const rows = [
    plain,
    { ...plain, earlyAccessUntil: after(5) },
    { ...plain, rarity: 'RARE' },
    { ...plain, rarity: 'RARE', earlyAccessUntil: after(9) },
    { ...plain, rarity: 'LEGENDARY' }, // never stamped
    { ...plain, rarity: 'LEGENDARY', legendaryVisibleAt: published },
    { ...plain, rarity: 'LEGENDARY', legendaryVisibleAt: after(12), earlyAccessUntil: after(12), createdAt: old },
    { ...plain, isLegendary: true, legendaryVisibleAt: after(12), createdAt: old },
    { ...plain, isLegendary: true, legendaryVisibleAt: after(12), rarity: 'RARE' },
    { ...plain, isLegendary: true, earlyAccessUntil: after(5) },
  ];
  const time = (at: Date | null) => (at ? `'${at.toISOString().slice(0, 19)}'::timestamp` : 'NULL::timestamp');
  const values = rows
    .map((r, n) => `(${n}, '${r.rarity}', ${r.isLegendary}, ${time(r.createdAt)}, ${time(r.legendaryVisibleAt)}, ${time(r.earlyAccessUntil)})`)
    .join(', ');
  const ranks = ['INITIATE', 'SCOUT', 'RANGER', 'SAGE', 'GRANDMASTER'].map((explorerRank) => ({ explorerRank }));
  for (const viewer of [undefined, ...ranks, PASS, { explorerRank: 'GRANDMASTER', fraudSuspect: true }]) {
    for (let hour = 0; hour <= 13; hour += 0.5) {
      const shown = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT i.n, $1::timestamp AS at FROM (VALUES ${values}) AS i(n, rarity, "isLegendary", "createdAt", "legendaryVisibleAt", "earlyAccessUntil")
        WHERE true${notEmbargoedSql(viewer, '$1::timestamp')} ORDER BY i.n`,
        after(hour),
      );
      const open = rows.flatMap((r, n) => (isItemEmbargoedForViewer(r, viewer, after(hour)) ? [] : [n]));
      expect([viewer, hour, shown.map((r) => r.n)]).toEqual([viewer, hour, open]);
    }
  }
});
