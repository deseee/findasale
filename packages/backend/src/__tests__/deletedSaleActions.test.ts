/**
 * What is left of a deleted sale (Sale.deletedAt) outside the sale page itself, through the real handlers and the test Postgres.
 * Nothing new starts on it and it earns no XP. What was there before still ends well: pickups, donations and their receipts,
 * leaving a line, a waitlist or an RSVP, turning its texts off.
 */
const mockText = jest.fn(async (..._args: any[]) => ({ outcome: 'sent', sent: 0 }));
jest.mock('../services/compliantSms', () => ({ sendCompliantSms: mockText, sendCompliantSmsBatch: mockText, sendConsentConfirmationSms: mockText }));
const mockMail = jest.fn(async (..._args: any[]) => ({ sent: true }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: mockMail } } }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));

import { PassThrough } from 'stream';
import { LINE_OPEN_MARKER, writeLineMarker } from '../lib/lineQueue';
import { prisma } from '../lib/prisma';
import { createDonation, generateReceipt, getDonations } from '../controllers/donationController';
import {
  broadcastPositionUpdates, callNext, closeLine, getLineStatus, getMyPosition, joinLine, leaveLine, markAsEntered, removeEntry, skipEntry, startLine,
} from '../controllers/lineController';
import { getSmsAudienceSummary, getUserSubscriptions, sendSMSUpdate, subscribeToSale, unsubscribeFromSale } from '../controllers/notificationController';
import { awardShareXp, createStation, deleteStation, likeShare, listShares, listStations, photoStationScan, submitShare, updateStation } from '../controllers/photoOpController';
import { bookSlot, cancelBooking, createSlot, createSlotsBatch, deleteSlot, getMyBookings, getSlots } from '../controllers/pickupController';
import {
  getDirectionalSignKit, getFullSignKitPDF, getHangTagKit, getPriceSheet, getPrintKit, getTableTentKit, getTearOffFlyer, getYardSignKit,
} from '../controllers/printKitController';
import { createRipple, getRippleSummaryHandler, getRippleTrendHandler } from '../controllers/rippleController';
import { getMyRSVPStatus, getRSVPAttendees, getRSVPCount, removeRSVP, toggleSaleRSVP } from '../controllers/rsvpController';
import { getSaleWaitlistStatus, joinSaleWaitlist, leaveSaleWaitlist, notifySaleWaitlist } from '../controllers/saleWaitlistController';
import { cancelSale, deleteSale } from '../controllers/saleController';
import { generateShareLink, getShareLink, recordShareClick } from '../controllers/shareLinksController';
import { createTestimonial } from '../controllers/testimonialController';
import { createClue, deleteClue, getClue, getProgress, listClues, markClueFound } from '../controllers/treasureHuntQRController';

const RUN = `dsx${Date.now()}`;
const ORG = `${RUN}-o`;
const SALE = `${RUN}-sale`;
const id = (name: string) => `${RUN}-${name}`;
const person = (name: string) => ({ id: id(name), role: 'USER', roles: ['USER'], emailVerified: true });
/** The regular had it all before the sale was deleted, the stranger comes after, the buyer paid for something. */
const [regular, stranger, buyer] = ['regular', 'stranger', 'buyer'].map(person);
const profile = { id: ORG, businessName: RUN, subscriptionTier: 'TEAMS', timezone: 'America/Detroit' };
const organizer = { id: id('org'), role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizer: profile, organizerProfile: profile };
const SLOT = { startsAt: '2099-01-01T15:00:00Z', endsAt: '2099-01-01T16:00:00Z' };
const PHOTO = 'https://res.cloudinary.com/x/a.jpg';

async function call(handler: any, over: any = {}) {
  const res: any = new PassThrough();
  res.resume();
  Object.assign(res, { statusCode: 200, locals: {}, set: () => res, setHeader: () => res });
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  res.redirect = (c: number) => { res.statusCode = c; return res; };
  await handler({ params: { id: SALE, saleId: SALE, ...over.params }, headers: {}, query: over.query ?? {}, body: over.body ?? {}, user: over.user, get: () => undefined }, res, () => undefined);
  return res;
}
const deleted = (yes: boolean) => prisma.sale.update({ where: { id: SALE }, data: { deletedAt: yes ? new Date() : null } });

/** Every row a handler here could write, to see that a refusal wrote none. */
const rows = async () => {
  const saleId = SALE;
  const station = { station: { saleId } };
  const clicks = await prisma.saleShareLink.findMany({ where: { saleId }, select: { totalClicks: true, uniqueClicks: true, totalXpAwarded: true } });
  return JSON.stringify([
    await prisma.pointsTransaction.count({ where: { userId: { startsWith: RUN } } }),
    await prisma.saleRSVP.count({ where: { saleId } }), await prisma.saleWaitlist.findMany({ where: { saleId } }), await prisma.saleSubscriber.findMany({ where: { saleId } }),
    await prisma.lineEntry.findMany({ where: { saleId }, orderBy: { id: 'asc' } }), await prisma.saleShareLinkClick.count({ where: { shareLink: { saleId } } }), clicks,
    await prisma.photoOpStation.findMany({ where: { saleId } }), await prisma.photoOpShare.findMany({ where: station }), await prisma.treasureHuntQRClue.count({ where: { saleId } }),
    await prisma.pickupSlot.count({ where: { saleId } }), await prisma.pickupBooking.count({ where: { slot: { saleId } } }), await prisma.saleRipple.count({ where: { saleId } }),
  ]);
};

beforeAll(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const u of [organizer, regular, stranger, buyer]) {
    await prisma.user.create({ data: { id: u.id, email: `${u.id}@deleted.test`, name: 'Ann Lee', role: u.role, roles: u.roles, emailVerified: true } as any });
  }
  await prisma.organizer.create({ data: { ...profile, userId: organizer.id, address: '' } as any });
  await prisma.sale.create({
    data: {
      id: SALE, title: 'Yard sale', organizerId: ORG, status: 'PUBLISHED', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079',
      startDate: new Date(Date.now() - 3_600_000), endDate: new Date(Date.now() + 43_200_000), photoUrls: [],
    } as any,
  });
});
beforeEach(async () => {
  const [saleId, userId] = [SALE, regular.id];
  await deleted(false);
  await prisma.saleRSVP.create({ data: { saleId, userId } });
  await prisma.saleWaitlist.create({ data: { saleId, userId } });
  await prisma.saleSubscriber.create({ data: { saleId, userId, phone: '+12695550100', email: 'a@deleted.test', smsConsentAt: new Date() } });
  await writeLineMarker(prisma as any, ORG, SALE, LINE_OPEN_MARKER); // a line exists only once the organizer opened it
  await prisma.lineEntry.create({ data: { id: id('entry'), saleId, userId, position: 1 } });
  await prisma.saleShareLink.create({ data: { saleId, userId, code: id('code') } });
  await prisma.photoOpStation.create({ data: { id: id('station'), saleId, name: 'Porch', lat: 42.2, lng: -85.9, shares: { create: { id: id('share'), photoUrl: PHOTO, likesCount: 3 } } } });
  await prisma.treasureHuntQRClue.create({ data: { id: id('clue'), saleId, clueText: 'Look up', scans: { create: { userId } } } });
  await prisma.pickupSlot.create({ data: { id: id('slot'), saleId, ...SLOT, capacity: 5, bookings: { create: { id: id('booking'), userId } } } });
  await prisma.pickupSlot.create({ data: { id: id('empty'), saleId, ...SLOT } });
  await prisma.saleRipple.create({ data: { saleId, type: 'VIEW' } });
  for (const name of ['lamp', 'sold']) {
    await prisma.item.create({ data: { id: id(name), title: name, price: 5, saleId, organizerId: ORG, status: name === 'sold' ? 'SOLD' : 'AVAILABLE', embedding: [], photoUrls: [] } as any });
  }
  await prisma.purchase.create({ data: { userId: buyer.id, itemId: id('sold'), saleId, amount: 5, status: 'PAID' } });
  await deleted(true);
  jest.clearAllMocks();
});
const clear = async () => {
  const saleId = SALE;
  await prisma.donatedItem.deleteMany({ where: { donation: { saleId } } });
  for (const table of ['saleDonation', 'purchase', 'item', 'saleRSVP', 'saleWaitlist', 'saleSubscriber', 'lineEntry', 'smsSendLog', 'saleShareLink', 'photoOpStation', 'treasureHuntQRClue', 'pickupSlot', 'saleRipple', 'testimonial'] as const) {
    await (prisma[table] as any).deleteMany({ where: { saleId } });
  }
  await prisma.pointsTransaction.deleteMany({ where: { userId: { startsWith: RUN } } });
};
afterEach(clear);
afterAll(async () => {
  await prisma.sale.deleteMany({ where: { id: SALE } });
  await prisma.organizer.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.$disconnect();
});

describe('a deleted sale starts nothing new', () => {
  const station = { stationId: id('station') };
  it.each<[string, any, any]>([
    ['an RSVP', toggleSaleRSVP, { user: stranger }],
    ['the public list of who is going', getRSVPAttendees, { user: stranger }],
    ['the public count of who is going', getRSVPCount, {}],
    ['a photo station scan', photoStationScan, { user: stranger }],
    ['XP for sharing it', awardShareXp, { user: stranger }],
    ['a new photo station', createStation, { user: organizer, body: { name: 'Gate', lat: 1, lng: 1 } }],
    ['its photo stations', listStations, { user: organizer }],
    ['another name for a station', updateStation, { user: organizer, params: station, body: { name: 'Gate' } }],
    ['a photo at a station', submitShare, { params: station, body: { photoUrl: PHOTO } }],
    ['the photos of a station', listShares, { params: station }],
    ['a like of a photo', likeShare, { params: { shareId: id('share') }, body: { isLike: true } }],
    ['a share link', generateShareLink, { user: stranger }],
    ['a click on a share link', recordShareClick, { user: stranger, params: { code: id('code') } }],
    ['opening its line', startLine, { user: organizer }],
    ['calling the next in line', callNext, { user: organizer }],
    ['texting the line', broadcastPositionUpdates, { user: organizer }],
    ['letting someone in', markAsEntered, { user: organizer, params: { lineEntryId: id('entry') } }],
    ['closing its line', closeLine, { user: organizer }],
    ['moving someone back in its line', skipEntry, { user: organizer, params: { lineEntryId: id('entry') } }],
    ['taking someone out of its line', removeEntry, { user: organizer, params: { lineEntryId: id('entry') } }],
    ['joining its line', joinLine, { user: stranger }],
    ['joining its waitlist', joinSaleWaitlist, { user: stranger }],
    ['mailing its waitlist', notifySaleWaitlist, { user: organizer }],
    ['a pickup slot', createSlot, { user: organizer, body: { saleId: SALE, ...SLOT } }],
    ['pickup slots', createSlotsBatch, { user: organizer, body: { saleId: SALE, slots: [SLOT] } }],
    ['a pickup by someone who bought nothing', bookSlot, { user: stranger, params: { slotId: id('slot') } }],
    ['a subscription', subscribeToSale, { user: stranger, body: { saleId: SALE, email: 'b@deleted.test' } }],
    ['a subscription that only says no', subscribeToSale, { user: stranger, body: { saleId: SALE, email: null } }],
    ['another number for its texts', subscribeToSale, { user: regular, body: { saleId: SALE, phone: '2695550111', smsConsent: true } }],
    ['texting its subscribers', sendSMSUpdate, { user: organizer, body: { saleId: SALE, message: 'Hi' } }],
    ['who would be texted', getSmsAudienceSummary, { user: organizer }],
    ['a clue', createClue, { user: organizer, body: { clueText: 'Under the mat' } }],
    ['its clues', listClues, {}],
    ['one of its clues', getClue, { user: stranger, params: { clueId: id('clue') } }],
    ['finding a clue', markClueFound, { user: stranger, params: { clueId: id('clue') }, body: { latitude: 1, longitude: 1 } }],
    ['the print kit', getPrintKit, { user: organizer }],
    ['yard signs', getYardSignKit, { user: organizer }],
    ['directional signs', getDirectionalSignKit, { user: organizer }],
    ['table tents', getTableTentKit, { user: organizer }],
    ['tear-off flyers', getTearOffFlyer, { user: organizer }],
    ['hang tags', getHangTagKit, { user: organizer }],
    ['the full sign kit', getFullSignKitPDF, { user: organizer }],
    ['the price sheet', getPriceSheet, { user: organizer }],
  ])('answers 404 to %s, and writes and sends nothing', async (_what, handler, over) => {
    const before = await rows();
    expect((await call(handler, over)).statusCode).toBe(404);
    expect(await rows()).toBe(before);
    expect(mockText).not.toHaveBeenCalled();
    expect(mockMail).not.toHaveBeenCalled();
  });

  it('counts no more views, and says so without an error, as for a sale that never was', async () => {
    const res = await call(createRipple, { body: { type: 'VIEW' } });
    expect([res.statusCode, res.body.message]).toEqual([200, 'Sale not found']);
    expect(await prisma.saleRipple.count({ where: { saleId: SALE } })).toBe(1);
  });

  it('earned XP for all three before it was deleted', async () => {
    await deleted(false);
    await call(toggleSaleRSVP, { user: stranger });
    await call(photoStationScan, { user: stranger });
    await call(awardShareXp, { user: stranger });
    expect((await call(recordShareClick, { user: stranger, params: { code: id('code') } })).statusCode).toBe(302);
    const types = (await prisma.pointsTransaction.findMany({ where: { userId: { startsWith: RUN } } })).map((t) => t.type).sort();
    expect(types).toEqual(['PHOTO_STATION_SCAN', 'RSVP', 'SHARE', 'SHARE']);
  });
});

describe('a deleted sale lets what was there end well', () => {
  it('lets a shopper look up and leave the line, the waitlist, the RSVP and the texts', async () => {
    const user = regular;
    expect((await call(getMyPosition, { user })).body).toMatchObject({ position: 1, status: 'WAITING', open: false, canJoin: false, saleDeleted: true, saleTitle: 'Yard sale' });
    expect((await call(leaveLine, { user })).statusCode).toBe(200);
    const gone = await call(getMyPosition, { user: stranger }); // was never in it: told that the sale is gone, not what it was
    expect([gone.statusCode, gone.body]).toEqual([404, { message: 'You are not in this line', canJoin: false, closed: false, saleDeleted: true }]);
    expect((await call(getSaleWaitlistStatus, { user })).body.onWaitlist).toBe(true);
    expect((await call(leaveSaleWaitlist, { user })).statusCode).toBe(200);
    expect((await call(getMyRSVPStatus, { user })).body.isGoing).toBe(true);
    expect((await call(toggleSaleRSVP, { user })).body.isGoing).toBe(false); // the button of the sale page
    expect((await call(removeRSVP, { user })).statusCode).toBe(200);
    expect((await call(getUserSubscriptions, { user })).body).toHaveLength(1);
    expect((await call(subscribeToSale, { user, body: { saleId: SALE, phone: '', email: null } })).body.smsStatus).toBe('OFF');
    expect(await prisma.saleSubscriber.findFirst({ where: { saleId: SALE } })).toMatchObject({ phone: null, email: null, smsConsentAt: null });
    expect((await call(unsubscribeFromSale, { user })).statusCode).toBe(200);
    const where = { saleId: SALE };
    expect(await Promise.all([prisma.saleRSVP.count({ where }), prisma.saleWaitlist.count({ where }), prisma.saleSubscriber.count({ where }), prisma.lineEntry.count({ where: { ...where, status: 'WAITING' } })])).toEqual([0, 0, 0, 0]);
  });

  it('lets a buyer still book a pickup, and everyone see and cancel theirs', async () => {
    expect((await call(getSlots, {})).body).toHaveLength(2); // the page after paying offers them
    const booked = await call(bookSlot, { user: buyer, params: { slotId: id('slot') } });
    expect([booked.statusCode, booked.body.slot.sale.address]).toEqual([201, '1 Main St']);
    expect((await call(getMyBookings, { user: buyer })).body).toHaveLength(1);
    expect((await call(cancelBooking, { user: buyer, params: { bookingId: booked.body.id } })).statusCode).toBe(200);
    expect((await call(cancelBooking, { user: regular, params: { bookingId: id('booking') } })).statusCode).toBe(200);
    expect((await call(deleteSlot, { user: organizer, params: { slotId: id('empty') } })).statusCode).toBe(200);
  });

  it('lets the organizer record what went to charity and get the receipt', async () => {
    const user = organizer;
    const made = await call(createDonation, { user, body: { charityName: 'Goodwill', itemIds: [id('lamp')] } });
    expect(made.statusCode).toBe(201);
    expect((await call(getDonations, { user })).body.donations).toHaveLength(1);
    const receipt = await call(generateReceipt, { user, params: { donationId: made.body.donation.id } });
    expect([receipt.statusCode, receipt.body]).toEqual([200, undefined]); // a PDF, no error
  });

  it('still reports to the organizer, and lets them clear up', async () => {
    const user = organizer;
    expect((await call(getLineStatus, { user })).body).toHaveLength(1);
    expect((await call(getLineStatus, { user, query: { detail: '1' } })).body).toMatchObject({ saleDeleted: true, acceptingJoins: false, entries: [{ id: id('entry') }] });
    expect((await call(getRSVPAttendees, { user })).body).toMatchObject({ audience: 'organizer', count: 1 });
    expect((await call(getRippleSummaryHandler)).body.views).toBe(1);
    expect((await call(getRippleTrendHandler)).body.totalRipples).toBe(1);
    expect((await call(getShareLink, { user: regular })).body.totalClicks).toBe(0);
    expect((await call(getProgress, { user: regular })).body).toMatchObject({ cluesFound: 1, totalClues: 1 });
    expect((await call(createTestimonial, { user, body: { body: 'It went well', saleId: SALE } })).statusCode).toBe(201);
    expect((await call(likeShare, { params: { shareId: id('share') }, body: { isLike: false } })).body.likesCount).toBe(2);
    expect((await call(deleteStation, { user, params: { stationId: id('station') } })).statusCode).toBe(200);
    expect((await call(deleteClue, { user, params: { clueId: id('clue') } })).statusCode).toBe(200);
  });
});

describe('people in line when the organizer calls the sale off', () => {
  const told = async () => (await prisma.notification.findMany({ where: { userId: { startsWith: RUN }, type: 'sale_called_off_line' } })).map((n) => [n.userId, n.body, n.link]);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  beforeEach(async () => {
    await deleted(false);
    await prisma.lineEntry.create({ data: { saleId: SALE, userId: buyer.id, position: 2, status: 'ENTERED' } }); // already inside
  });
  afterEach(async () => {
    await prisma.notification.deleteMany({ where: { userId: { startsWith: RUN } } });
    await prisma.sale.update({ where: { id: SALE }, data: { status: 'PUBLISHED' } });
  });

  it('before that nothing says it was', async () => {
    expect((await call(getMyPosition, { user: regular })).body).toMatchObject({ open: true, saleDeleted: false, saleTitle: 'Yard sale' });
    expect((await call(getMyPosition, { user: stranger })).body).toMatchObject({ saleDeleted: false });
    expect((await call(getLineStatus, { user: organizer, query: { detail: '1' } })).body.saleDeleted).toBe(false);
  });

  it.each([['deleted', deleteSale], ['cancelled', cancelSale]])('%s: everyone still waiting is told, once, and nobody else', async (what, handler) => {
    const res = await call(handler, { user: organizer });
    expect(res.statusCode).toBe(200);
    if (what === 'deleted') expect(res.body.counts.waitingInLine).toBe(1);
    await settle();
    expect(await told()).toEqual([[regular.id, `The organizer ${what} "Yard sale", so nobody will be called from its line.`, `/sales/${SALE}`]]);
  });

  it.each([['deleted', deleteSale], ['cancelled', cancelSale]])('%s by two requests at the same moment: one does it, and nobody is told twice', async (_what, handler) => {
    const codes = (await Promise.all([1, 2, 3].map(() => call(handler, { user: organizer })))).map((res) => res.statusCode).sort();
    expect(codes[0]).toBe(200);
    for (const code of codes.slice(1)) expect([400, 404, 409]).toContain(code); // depends on how far the first one was
    await settle();
    expect(await told()).toHaveLength(1);
  });

  it('cancelled and then deleted: they were told already', async () => {
    await call(cancelSale, { user: organizer });
    expect((await call(deleteSale, { user: organizer })).body.counts.waitingInLine).toBe(0);
    await settle();
    expect(await told()).toHaveLength(1);
  });

  it('cancelled: the line pages say the sale is off, nothing moves its line any more, and leaving still works', async () => {
    await call(cancelSale, { user: organizer });
    expect((await call(getMyPosition, { user: regular })).body).toMatchObject({ position: 1, status: 'WAITING', open: false, canJoin: false, saleDeleted: true, saleTitle: 'Yard sale' });
    const gone = await call(getMyPosition, { user: stranger });
    expect([gone.statusCode, gone.body.saleDeleted, gone.body.canJoin]).toEqual([404, true, false]);
    const line = (await call(getLineStatus, { user: organizer, query: { detail: '1' } })).body;
    expect(line).toMatchObject({ saleDeleted: true, acceptingJoins: false });
    expect(line.entries.map((entry: any) => entry.id)).toContain(id('entry'));
    const before = await rows();
    const entry = { lineEntryId: id('entry') };
    for (const [handler, over] of [
      [startLine, { user: organizer }], [joinLine, { user: stranger }], [callNext, { user: organizer }], [closeLine, { user: organizer }],
      [markAsEntered, { user: organizer, params: entry }], [skipEntry, { user: organizer, params: entry }], [removeEntry, { user: organizer, params: entry }],
    ] as Array<[any, any]>) {
      expect((await call(handler, over)).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(await rows()).toBe(before);
    expect((await call(leaveLine, { user: regular })).statusCode).toBe(200);
  });

  it('a line of an earlier day is not told', async () => {
    await prisma.lineEntry.updateMany({ where: { id: id('entry') }, data: { updatedAt: new Date(Date.now() - 86_400_000) } });
    expect((await call(deleteSale, { user: organizer })).body.counts.waitingInLine).toBe(0);
    await settle();
    expect(await told()).toEqual([]);
  });
});
