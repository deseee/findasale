/**
 * Every shopper-facing surface outside the item list follows the early-access rule (lib/saleLocationPrivacy): holds,
 * favorites, price-drop alerts, bounties, messages and the public sale feed. Prisma is a lazy mock.
 */
var mockPrisma: any;
jest.mock('../lib/prisma', () => {
  const models: Record<string, any> = {};
  mockPrisma = new Proxy({ $transaction: jest.fn(async (fn: any) => (typeof fn === 'function' ? fn(mockPrisma) : Promise.all(fn))) } as any, {
    get: (target, name: string) => {
      if (name in target) return target[name];
      if (name === 'then' || name === '$extends') return undefined;
      models[name] = models[name] || new Proxy({} as any, { get: (m, fn: string) => (m[fn] = m[fn] || jest.fn()) });
      return models[name];
    },
  });
  return { prisma: mockPrisma };
});
jest.mock('../index', () => ({ prisma: require('../lib/prisma').prisma }));
jest.mock('@sentry/node', () => new Proxy({ __esModule: true }, { get: (t: any, k: string) => (k in t ? t[k] : jest.fn()) }));
// Some of the controllers' imports refuse to load without a token encryption key.
process.env.SOCIAL_TOKEN_ENC_KEY = process.env.SOCIAL_TOKEN_ENC_KEY || 'a1'.repeat(32);
jest.mock('../lib/socket', () => ({ getIO: jest.fn(() => ({ to: () => ({ emit: jest.fn() }) })) }));
jest.mock('../services/liveFeedService', () => ({ pushEvent: jest.fn() }));
jest.mock('../services/saleStatusService', () => ({ pushSaleStatus: jest.fn(async () => undefined) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => undefined) }));

import { placeHold, getItemReservation, cancelHold } from '../controllers/reservationController';
import { toggleItemFavorite, getUserFavorites } from '../controllers/favoriteController';
import { completeBountyPurchase, getMyBounties, getMySubmissions } from '../controllers/bountyController';
import { sendMessage } from '../controllers/messageController';
import { notifyPriceDropAlerts } from '../services/priceDropService';
import { createNotification } from '../lib/notificationService';
import { pushEvent } from '../services/liveFeedService';

const HOUR = 3600000;
const HELD = { rarity: 'COMMON', isLegendary: true, createdAt: new Date(Date.now() - 100 * HOUR), legendaryVisibleAt: new Date(Date.now() + 11 * HOUR), earlyAccessUntil: null };
const SHOPPER = { id: 'shopper', role: 'USER', roles: ['USER'], explorerRank: 'INITIATE' };
const PASS = { ...SHOPPER, huntPassActive: true, huntPassExpiry: new Date(Date.now() + 24 * HOUR) };
const sale = { id: 's1', status: 'PUBLISHED', deletedAt: null, organizerId: 'org1', organizer: { id: 'org1', userId: 'owner', businessName: 'Maple', timezone: 'America/Detroit' } };
const heldItem = { id: 'i1', title: 'Secret lamp', price: 900, status: 'AVAILABLE', isActive: true, draftStatus: 'PUBLISHED', listingType: 'FIXED', saleId: 's1', organizerId: 'org1', sale, ...HELD };

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}
const run = async (handler: any, req: any) => {
  const res = makeRes();
  await handler({ params: {}, query: {}, body: {}, ...req }, res);
  return res;
};

beforeEach(() => jest.clearAllMocks());

describe('holds', () => {
  it('placeHold: a held item is a 404', async () => {
    mockPrisma.item.findUnique.mockResolvedValue(heldItem);
    const res = await run(placeHold, { user: SHOPPER, body: { itemId: 'i1' } });
    expect(res.statusCode).toBe(404);
    expect(mockPrisma.itemReservation.create).not.toHaveBeenCalled();
  });

  it('workspace staff see the hold on a held item and keep their favorite on it', async () => {
    const reservation = { itemId: 'i1', status: 'PENDING', expiresAt: new Date() };
    const staff = { id: 'staff', role: 'USER', roles: ['USER'] };
    mockPrisma.item.findUnique.mockResolvedValue(heldItem);
    mockPrisma.itemReservation.findUnique.mockResolvedValue(reservation);
    mockPrisma.organizer.findUnique.mockResolvedValue(null);
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: 'wm1' });
    expect((await run(getItemReservation, { params: { itemId: 'i1' }, user: staff })).body).toEqual(reservation);
    mockPrisma.favorite.findMany.mockImplementation(async (args: any) =>
      args.where.itemId && args.include ? [{ item: { ...heldItem, sale: { ...sale, startDate: new Date(), endDate: new Date() } } }] : []);
    expect((await run(getUserFavorites, { user: staff })).body.favorites).toHaveLength(1);
    mockPrisma.workspaceMember.findFirst.mockResolvedValue(null);
    expect((await run(getUserFavorites, { user: staff })).body.favorites).toEqual([]);
  });

  it('GET hold by item: null for a viewer without access, the countdown for Hunt Pass and the owner', async () => {
    const reservation = { itemId: 'i1', status: 'PENDING', expiresAt: new Date() };
    mockPrisma.item.findUnique.mockResolvedValue(heldItem);
    mockPrisma.itemReservation.findUnique.mockResolvedValue(reservation);
    expect((await run(getItemReservation, { params: { itemId: 'i1' } })).body).toBeNull();
    expect((await run(getItemReservation, { params: { itemId: 'i1' }, user: SHOPPER })).body).toBeNull();
    expect((await run(getItemReservation, { params: { itemId: 'i1' }, user: PASS })).body).toEqual(reservation);
    expect((await run(getItemReservation, { params: { itemId: 'i1' }, user: { id: 'owner', roles: [] } })).body).toEqual(reservation);
  });
});

it('the public sale feed does not announce a held item', async () => {
  mockPrisma.itemReservation.findUnique.mockResolvedValue({ id: 'r1', userId: 'shopper', status: 'PENDING', itemId: 'i1', item: { status: 'RESERVED', sale: { organizerId: 'org1' } } });
  const cancel = async (item: any) => {
    mockPrisma.item.findUnique.mockResolvedValue(item);
    return run(cancelHold, { user: SHOPPER, params: { id: 'r1' } });
  };
  expect((await cancel(heldItem)).statusCode).toBe(200);
  expect(pushEvent).not.toHaveBeenCalled();
  await cancel({ ...heldItem, isLegendary: false, legendaryVisibleAt: null });
  expect(pushEvent).toHaveBeenCalledTimes(1);
});

describe('favorites', () => {
  const toggle = async (item: any, user: any = SHOPPER) => {
    mockPrisma.favorite.findUnique.mockResolvedValue(null);
    mockPrisma.item.findUnique.mockResolvedValue(item);
    return run(toggleItemFavorite, { user, params: { id: 'i1' } });
  };

  it('a held item cannot be favorited without access, with a sale or without one', async () => {
    expect((await toggle(heldItem)).statusCode).toBe(404);
    expect((await toggle({ ...heldItem, saleId: null, sale: null })).statusCode).toBe(404);
    expect(mockPrisma.favorite.create).not.toHaveBeenCalled();
    expect((await toggle(heldItem, PASS)).statusCode).toBe(200);
  });

  it('a published item with no sale can be favorited; a draft one cannot', async () => {
    const open = { ...heldItem, saleId: null, sale: null, isLegendary: false, legendaryVisibleAt: null };
    expect((await toggle(open)).statusCode).toBe(200);
    expect((await toggle({ ...open, draftStatus: 'DRAFT' })).statusCode).toBe(404);
  });

  it('the list leaves out held items until they open for the viewer, and never returns the gate fields', async () => {
    mockPrisma.favorite.findMany.mockImplementation(async (args: any) =>
      args.where.itemId && args.include ? [{ item: { ...heldItem, sale: { ...sale, startDate: new Date(), endDate: new Date() } } }] : []);
    expect((await run(getUserFavorites, { user: SHOPPER })).body.favorites).toEqual([]);
    const seen = (await run(getUserFavorites, { user: PASS })).body.favorites;
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty('legendaryVisibleAt');
    expect(seen[0].sale.organizer).not.toHaveProperty('userId');
  });
});

it('price-drop alerts skip favoriters who cannot see the item yet', async () => {
  mockPrisma.item.findUnique.mockResolvedValue(heldItem);
  mockPrisma.favorite.findMany.mockResolvedValue([{ user: { ...SHOPPER, email: 'a@x.test' } }]);
  await notifyPriceDropAlerts('i1', 900, 500);
  await new Promise((r) => setImmediate(r));
  expect(createNotification).not.toHaveBeenCalled();
});

describe('bounties', () => {
  it('my requests do not name a linked item that is still held', async () => {
    mockPrisma.missingListingBounty.findMany.mockResolvedValue([{ id: 'b1', sale: null, item: heldItem }]);
    expect((await run(getMyBounties, { user: SHOPPER })).body[0].item).toBeNull();
  });

  it('submissions keep their row but not the title, photo or price of a held item', async () => {
    mockPrisma.bountySubmission.findMany.mockResolvedValue([{ id: 'sub1', bounty: { id: 'b1' }, item: { ...heldItem, photoUrls: ['p.jpg'] } }]);
    mockPrisma.bountySubmission.count.mockResolvedValue(1);
    const body = (await run(getMySubmissions, { user: SHOPPER })).body;
    expect(body.submissions).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain('Secret lamp');
    expect(body.submissions[0].item).toMatchObject({ id: 'i1', price: null, photoUrls: [] });
    const withPass = (await run(getMySubmissions, { user: PASS })).body;
    expect(withPass.submissions[0].item.title).toBe('Secret lamp');
  });

  it('a held item cannot be bought through a bounty', async () => {
    mockPrisma.bountySubmission.findUnique.mockResolvedValue({ id: 'sub1', status: 'APPROVED', itemId: 'i1', item: heldItem, bounty: { id: 'b1', userId: 'shopper' } });
    const res = await run(completeBountyPurchase, { user: SHOPPER, params: { id: 'sub1' } });
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe('This item is not available for purchase yet.');
  });
});

it('a message cannot attach, and so echo, an item the sender cannot see yet', async () => {
  mockPrisma.item.findUnique.mockResolvedValue(heldItem);
  const res = await run(sendMessage, { user: SHOPPER, body: { organizerId: 'org1', saleId: 's1', itemId: 'i1', body: 'hi' } });
  expect(res.statusCode).toBe(400);
  expect(mockPrisma.message.create).not.toHaveBeenCalled();
});
