/** The Vinted wardrobe report on real rows in the test Postgres (the plan itself: vintedLiveListings.test.ts). */
import { prisma } from '../lib/prisma';
import { recordVintedLive, vintedKitOverlaps } from '../services/vintedLiveListings';
import { liveListingsByItemPlatform } from '../services/liveListingState';

const RUN = `vlive-${Date.now()}`;
const [USER, ORG] = [`${RUN}-user`, `${RUN}-org`];
const [USER2, ORG2] = [`${RUN}-user2`, `${RUN}-org2`];
const ids = { quarter: `${RUN}-quarter`, penny: `${RUN}-penny`, kit: `${RUN}-kit` };
const [Q, P, K, OLD] = ['10652913349', '10944948833', '10944902064', '10944902065'];

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  await prisma.user.create({ data: { id: USER, email: `${USER}@vlive.test`, name: 'V', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
  await prisma.organizer.create({ data: { id: ORG, userId: USER, businessName: 'V', address: '1 Main St' } });
  const old = new Date(Date.now() - 9 * 86400000);
  for (const [id, title, over] of [[ids.quarter, 'Quarter tubes test item', {}], [ids.penny, 'Penny tubes test item', {}], [ids.kit, 'Coin tubes test kit', { listingType: 'KIT' }]] as const) {
    await prisma.item.create({ data: { id, title, price: 2, organizerId: ORG, embedding: [], status: 'AVAILABLE', stockTotal: 5, ...over } as any });
  }
  await prisma.marketplaceListingJob.createMany({ data: [[ids.quarter, Q], [ids.penny, P]].map(([itemId, remoteListingId]) => ({ itemId, action: 'POST', status: 'POSTED', platform: 'VINTED', remoteListingId, createdAt: old })) as any });
  await prisma.itemKitComponent.create({ data: { kitItemId: ids.kit, componentItemId: ids.quarter } });
});
afterAll(async () => {
  await prisma.processedWebhookEvent.deleteMany({ where: { OR: [{ eventId: { startsWith: `vinted-hidden:${RUN}` } }, { eventId: `vinted-hidden:${OLD}` }] } });
  await prisma.notification.deleteMany({ where: { userId: { in: [USER, USER2] } } });
  await prisma.itemKitComponent.deleteMany({ where: { kitItemId: ids.kit } });
  await prisma.item.deleteMany({ where: { id: { startsWith: `${RUN}-` } } });
  await prisma.organizer.deleteMany({ where: { userId: { in: [USER, USER2] } } });
  await prisma.user.deleteMany({ where: { id: { in: [USER, USER2] } } });
  await prisma.$disconnect();
});

it('records what Vinted has up, tells about a hidden listing once, and knows what a live kit covers', async () => {
  const listings = [{ vintedId: P, title: 'Penny tubes test item', state: 'hidden' as const }, { vintedId: K, title: 'Coin tubes test kit', state: 'live' as const }];
  const first = await recordVintedLive(ORG, USER, listings);
  expect([first.close.length, first.add.length, first.hidden.length]).toEqual([1, 1, 1]);
  const again = await recordVintedLive(ORG, USER, listings);
  expect([again.close.length, again.add.length, again.hidden.length]).toEqual([0, 0, 1]);

  const live = liveListingsByItemPlatform(await prisma.marketplaceListingJob.findMany({ where: { itemId: { startsWith: `${RUN}-` } } }) as any);
  expect([...live.keys()].sort()).toEqual([`${ids.kit}:VINTED`, `${ids.penny}:VINTED`]);
  expect(live.get(`${ids.kit}:VINTED`)!.remoteListingId).toBe(K);
  // The closing row names no listing: one that does is read as a counted sale of it.
  expect(await prisma.marketplaceListingJob.count({ where: { itemId: ids.quarter, action: 'REMOVE', remoteListingId: null } })).toBe(1);
  expect(await prisma.notification.count({ where: { userId: USER } })).toBe(1);

  const overlaps = await vintedKitOverlaps(Object.values(ids), new Set([ids.kit, ids.penny]));
  expect([...overlaps]).toEqual([[ids.quarter, 'Coin tubes test kit']]);
});

it('tells each shop about its own hidden listing, whatever another shop was told', async () => {
  await prisma.user.create({ data: { id: USER2, email: `${USER2}@vlive.test`, name: 'V2', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } });
  await prisma.organizer.create({ data: { id: ORG2, userId: USER2, businessName: 'V2', address: '1 Main St' } });
  for (const [n, remoteListingId] of [['a', P], ['b', OLD]] as const) {
    const id = `${RUN}-second-${n}`;
    await prisma.item.create({ data: { id, title: `Second shop item ${n}`, price: 2, organizerId: ORG2, embedding: [], status: 'AVAILABLE' } as any });
    await prisma.marketplaceListingJob.create({ data: { itemId: id, action: 'POST', status: 'POSTED', platform: 'VINTED', remoteListingId } as any });
  }
  // A marker from before markers named the shop still counts.
  await prisma.processedWebhookEvent.create({ data: { eventId: `vinted-hidden:${OLD}`, status: 'COMPLETED' } });
  const listings = [{ vintedId: P, title: 'Second shop item a', state: 'hidden' as const }, { vintedId: OLD, title: 'Second shop item b', state: 'hidden' as const }, { vintedId: K, title: 'x', state: 'live' as const }];
  await recordVintedLive(ORG2, USER2, listings);
  await recordVintedLive(ORG2, USER2, listings);
  const told = await prisma.notification.findMany({ where: { userId: USER2 } });
  expect(told.map((t) => t.body)).toEqual([expect.stringContaining('Second shop item a')]);
});
