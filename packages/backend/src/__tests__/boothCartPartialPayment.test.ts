/**
 * Hub register: a card that goes through for some booths only, and adding items two carts want at once.
 *
 * Two booths (A: item a1 $10, B: items b1 $20 and b2 $5) share one cart. vendorBoothCartLifecycleService is REAL; the database is an
 * in-memory fake that enforces the conditional writes and the (payment, item) uniqueness of Purchase, and Square is a table of payments.
 */
jest.mock('../middleware/auth', () => ({}));
jest.mock('../middleware/requireBoothAuth', () => ({}));
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() }, schedule: jest.fn() }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_o: unknown, fn: unknown) => fn }));
jest.mock('../services/restrictedItem/cardPaymentGate', () => ({ gateCardCharge: jest.fn() }));
jest.mock('../services/bulkLot/bulkLotConfig', () => ({ isBulkLotsEnabled: () => false }));
jest.mock('../services/checkoutGuard', () => {
  class CheckoutGuardError extends Error {}
  return { CheckoutGuardError, assertBoothCartCheckoutAllowed: jest.fn(async () => undefined) };
});
jest.mock('../controllers/ebayController', () => ({ endEbayListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/shopifyService', () => ({ markShopifyItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/discogsListingConnector', () => ({ withdrawDiscogsListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/marketplace/reverbConnector', () => ({ withdrawReverbListingIfExists: jest.fn(async () => undefined) }));
jest.mock('../services/facebookNudgeService', () => ({ notifyFacebookExportedItemSold: jest.fn(async () => undefined) }));
jest.mock('../services/itemStockService', () => {
  class InsufficientStockError extends Error {}
  return { InsufficientStockError, sellItemUnits: jest.fn(), sellItemUnitsInTransaction: jest.fn() };
});
jest.mock('../services/marketplaceStockSyncService', () => ({ syncMarketplaceStock: jest.fn(async () => undefined) }));
jest.mock('../services/receiptService', () => ({ generateReceipt: jest.fn(async () => undefined), sendBoothCartReceiptEmail: jest.fn(async () => undefined) }));
jest.mock('../services/vendorBoothSaleNotificationService', () => ({ notifyVendorOfBoothSale: jest.fn(async () => undefined) }));
jest.mock('../services/houseBoothService', () => ({ getOrCreateHouseBooth: jest.fn(async () => null) }));
jest.mock('../services/connectAccountGuard', () => ({ isPayoutFlaggedForReview: jest.fn(async () => false) }));
jest.mock('../services/squarePaymentService', () => ({ resolveOrganizerSquareAccessToken: jest.fn() }));
jest.mock('../services/squareConnectService', () => ({ getSquareGrantedScopes: jest.fn(), SQUARE_ADDITIONAL_RECIPIENTS_SCOPE: 'X' }));
jest.mock('../services/squareVendorBoothCartService', () => ({
  resolveVendorBoothSquareAccessToken: jest.fn(),
  SquareBoothOnboardingIncompleteError: class extends Error {},
  createSquareSharedCardForCart: jest.fn(),
  authorizeSquareBoothCartLeg: jest.fn(),
  cancelSquareBoothCartLeg: jest.fn(),
  getSquareBoothCartLegStatus: jest.fn(),
  completeSquareBoothCartLeg: jest.fn(),
}));

import { prisma } from '../lib/prisma';
import { sellItemUnits } from '../services/itemStockService';
import * as square from '../services/squareVendorBoothCartService';
import { addBoothCartItems, authorizeBoothCartSquareLegs, beginBoothCartSquareCheckout, cancelBoothCart, captureBoothCart, captureBoothCartCash } from '../controllers/vendorBoothCartController';
import { sweepAbandonedBoothCarts } from '../jobs/boothCartAbandonmentSweepJob';

const db = prisma as any;
const asMock = (fn: unknown) => fn as jest.Mock;

let cart: any;
let legs: any[];
let items: any[];
let purchases: any[];
let payments: Record<string, string>; // Square payment id -> live status
let captureFails: Record<string, 'declined' | 'lost-answer'>;
let sellFailsOnce: Set<string>;

const booth = (id: string, vendorName: string) => ({
  id,
  hubId: 'hub1',
  userId: `user_${id}`,
  vendorName,
  boothNumber: id,
  status: 'CONFIRMED',
  isHubOwnerBooth: false,
  revenueSharePercent: 0,
  stripeAccountId: null,
  squareOnboarded: true,
  squareAccountId: `sq_${id}`,
  hub: { organizer: { id: 'orgHub', subscriptionTier: 'TEAMS' } },
});
const BOOTHS = [booth('boothA', 'Alma'), booth('boothB', 'Bert')];

function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, cond]: [string, any]) => {
    if (k === 'OR') return cond.some((c: any) => matches(row, c));
    const v = row[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return cond.in.includes(v);
      if ('notIn' in cond) return !cond.notIn.includes(v);
      if ('lt' in cond) return v < cond.lt;
      if ('not' in cond) return v !== cond.not;
    }
    return v === cond;
  });
}
function apply(row: any, data: any) {
  for (const [k, v] of Object.entries(data) as Array<[string, any]>) {
    if (v && typeof v === 'object' && 'increment' in v) row[k] = Number(row[k] ?? 0) + v.increment;
    else row[k] = v;
  }
  return row;
}
function table(rows: () => any[], prefix: string) {
  const find = async ({ where }: any = {}) => rows().filter((r) => matches(r, where)).map((r) => ({ ...r }));
  return {
    findMany: jest.fn(find),
    findFirst: jest.fn(async (a: any) => (await find(a))[0] ?? null),
    findUnique: jest.fn(async (a: any) => (await find(a))[0] ?? null),
    findFirstOrThrow: jest.fn(async (a: any) => (await find(a))[0]),
    count: jest.fn(async (a: any) => (await find(a)).length),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows().filter((r) => matches(r, where));
      hit.forEach((r) => apply(r, data));
      return { count: hit.length };
    }),
    update: jest.fn(async ({ where, data }: any) => ({ ...apply(rows().find((r) => r.id === where.id), data) })),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `${prefix}${rows().length + 1}`, squarePaymentId: null, processor: 'STRIPE', ...data };
      rows().push(row);
      return { ...row };
    }),
  };
}

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: any) => ((res.body = b), res);
  return res;
}
async function call(handler: any, body: any = {}) {
  const res = makeRes();
  await handler({ params: { hubId: 'hub1', cartTransactionId: 'cart1' }, body, boothAuth: { type: 'HUB_OWNER', organizerId: 'orgHub', hubId: 'hub1' } }, res);
  return res;
}
const item = (id: string) => items.find((i) => i.id === id);
const legOf = (boothId: string, rail?: string) => legs.find((l) => l.vendorBoothId === boothId && (!rail || l.rail === rail));
const soldIds = () => purchases.map((p) => p.itemId).sort();

let quiet: jest.SpyInstance[];

beforeEach(() => {
  jest.clearAllMocks();
  quiet = (['error', 'warn', 'log'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
  const reserved = { status: 'RESERVED', boothCartTransactionId: 'cart1', listingType: 'FIXED', originalPrice: null, pendingCashierDiscretionAppliedCents: 0 };
  items = [
    { id: 'a1', title: 'Lamp', price: 10, vendorBoothId: 'boothA', organizerId: 'orgA', ...reserved },
    { id: 'b1', title: 'Chair', price: 20, vendorBoothId: 'boothB', organizerId: 'orgB', ...reserved },
    { id: 'b2', title: 'Cup', price: 5, vendorBoothId: 'boothB', organizerId: 'orgB', ...reserved },
  ];
  cart = { id: 'cart1', hubId: 'hub1', status: 'IN_PROGRESS', boothsRepresented: ['boothA', 'boothB'], consignorLines: null, totalAmount: 35, cashierBoothId: null, cashierTeamMemberId: null, updatedAt: new Date(), hub: { organizerId: 'orgHub' } };
  const leg = (id: string, vendorBoothId: string, amountCents: number) => ({
    id, cartTransactionId: 'cart1', vendorBoothId, amountCents, processor: 'SQUARE', rail: 'QR', status: 'REQUIRES_CAPTURE', stripePaymentIntentId: null, squarePaymentId: `pay_${id}`, stripeAccountId: '', platformFeeCents: 100, createdAt: new Date(),
  });
  legs = [leg('legA', 'boothA', 1000), leg('legB', 'boothB', 2500)];
  payments = { pay_legA: 'APPROVED', pay_legB: 'APPROVED' };
  purchases = [];
  captureFails = {};
  sellFailsOnce = new Set();

  Object.assign(db, {
    boothCartTransaction: table(() => [cart], 'cart'),
    boothCartLeg: table(() => legs, 'leg'),
    item: table(() => items, 'item'),
    purchase: table(() => purchases, 'purchase'),
    vendorBooth: table(() => BOOTHS, 'booth'),
    organizer: table(() => [{ id: 'orgA', userId: 'user_boothA' }, { id: 'orgB', userId: 'user_boothB' }], 'org'),
    saleHub: table(() => [{ id: 'hub1', isActive: true, organizerId: 'orgHub' }], 'hub'),
    boothCartBulkLine: table(() => [], 'line'),
    $executeRaw: jest.fn(async () => 1),
  });
  const plainCreate = db.purchase.create;
  db.purchase.create = jest.fn(async (args: any) => {
    const key = (p: any) => `${p.squarePaymentId ?? p.stripePaymentIntentId}|${p.itemId}`;
    if (purchases.some((p) => key(p) === key(args.data))) throw Object.assign(new Error('unique'), { code: 'P2002', meta: { modelName: 'Purchase' } });
    return plainCreate(args);
  });
  db.$transaction = jest.fn(async (work: any) => {
    if (Array.isArray(work)) return Promise.all(work);
    const before = [JSON.stringify(items), JSON.stringify(cart)];
    try {
      return await work(db);
    } catch (err) {
      items = JSON.parse(before[0]);
      cart = JSON.parse(before[1]);
      throw err;
    }
  });
  asMock(sellItemUnits).mockImplementation(async (id: string) => {
    if (sellFailsOnce.delete(id)) throw new Error('connection lost');
    item(id).status = 'SOLD';
    return { fullySoldOut: true, remainingStock: 0 };
  });

  asMock(square.resolveVendorBoothSquareAccessToken).mockImplementation(async (b: any) => `token_${b.id}`);
  asMock(square.getSquareBoothCartLegStatus).mockImplementation(async (_t: string, id: string) => payments[id] ?? null);
  asMock(square.completeSquareBoothCartLeg).mockImplementation(async (_t: string, id: string) => {
    if (captureFails[id] === 'declined') throw new Error('declined');
    payments[id] = 'COMPLETED';
    if (captureFails[id] === 'lost-answer') throw new Error('timeout');
    return 'COMPLETED';
  });
  asMock(square.cancelSquareBoothCartLeg).mockImplementation(async (_t: string, id: string) => {
    if (payments[id] !== 'APPROVED') throw new Error('cannot cancel');
    payments[id] = 'CANCELED';
  });
});

afterEach(() => quiet.forEach((q) => q.mockRestore()));

describe('card capture that works for one booth and fails for the other', () => {
  beforeEach(() => {
    captureFails = { pay_legB: 'declined' };
  });

  it('records the paid booth right away and keeps the cart open for the other', async () => {
    const res = await call(captureBoothCart);
    expect(res.statusCode).toBe(409); // never a 2xx: the register reads any 2xx as "all paid"
    expect(res.body).toMatchObject({ code: 'BOOTH_CART_PARTLY_PAID', captured: ['boothA'], vendorBoothIds: ['boothB'] });
    expect(res.body.error).toContain('Paid: Alma');
    expect(res.body.error).toContain('Not paid: Bert');
    expect(soldIds()).toEqual(['a1']);
    expect(purchases[0]).toMatchObject({ squarePaymentId: 'pay_legA', amount: 10 });
    expect(item('a1').status).toBe('SOLD');
    expect(item('b1').status).toBe('RESERVED');
    expect(cart.status).toBe('IN_PROGRESS');
  });

  it('a retry captures the rest, charges nothing twice and writes each Purchase once', async () => {
    await call(captureBoothCart);
    captureFails = {};
    const res = await call(captureBoothCart);
    expect(res.statusCode).toBe(200);
    expect(soldIds()).toEqual(['a1', 'b1', 'b2']);
    expect(asMock(square.completeSquareBoothCartLeg).mock.calls.filter((c) => c[1] === 'pay_legA')).toHaveLength(1);
    expect(asMock(sellItemUnits).mock.calls.map((c) => c[0]).sort()).toEqual(['a1', 'b1', 'b2']);
    expect(cart.status).toBe('COMPLETED');
  });

  it('a cancel releases only the unpaid booth and closes the cart as a finished sale', async () => {
    await call(captureBoothCart);
    const res = await call(cancelBoothCart);
    expect(res.statusCode).toBe(200);
    expect(item('a1').status).toBe('SOLD');
    expect(item('b1')).toMatchObject({ status: 'AVAILABLE', boothCartTransactionId: null });
    expect(item('b2').status).toBe('AVAILABLE');
    expect(payments.pay_legB).toBe('CANCELED');
    expect(soldIds()).toEqual(['a1']);
    expect(cart.status).toBe('COMPLETED');
  });

  it('the abandonment sweep does the same', async () => {
    await call(captureBoothCart);
    cart.updatedAt = new Date(0);
    await sweepAbandonedBoothCarts();
    expect(item('a1').status).toBe('SOLD');
    expect(item('b1').status).toBe('AVAILABLE');
    expect(soldIds()).toEqual(['a1']);
    expect(cart.status).toBe('COMPLETED');
  });

  it('cash afterwards is due for the unpaid booth only and gives its card hold back first', async () => {
    await call(captureBoothCart);
    const short = await call(captureBoothCartCash, { cashReceivedCents: 2499 });
    expect(short.statusCode).toBe(400);
    expect(short.body.totalCents).toBe(2500);
    expect(payments.pay_legB).toBe('APPROVED'); // a short tender leaves the hold alone

    const res = await call(captureBoothCartCash, { cashReceivedCents: 3000 });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ totalCents: 2500, changeCents: 500 });
    expect(payments.pay_legB).toBe('CANCELED');
    expect(legOf('boothA', 'CASH')).toBeUndefined();
    expect(legOf('boothB', 'CASH')).toMatchObject({ amountCents: 2500, status: 'CAPTURED' });
    expect(soldIds()).toEqual(['a1', 'b1', 'b2']);
    expect(cart.status).toBe('COMPLETED');
  });
});

describe('the market share', () => {
  it('the market share of a sale is the one that applies at that moment: a raise that waits is left out, one that started counts', async () => {
    legs = [];
    const raise = (startsAt: Date | null) => ({ revenueSharePercent: 10, pendingRevenueSharePercent: 30, pendingRevenueShareStartsAt: startsAt });
    db.vendorBooth.findMany.mockImplementation(async () => [
      { ...BOOTHS[0], ...raise(new Date(Date.now() + 60_000)) },
      { ...BOOTHS[1], ...raise(new Date(Date.now() - 60_000)) },
    ]);
    const res = await call(captureBoothCartCash, { cashReceivedCents: 3500 });
    expect(res.statusCode).toBe(200);
    // Beside the share the register bonus of 15% is unchanged: $10 at 10% + 15%, $25 at 30% + 15%.
    expect(Number(legOf('boothA')!.hubOwnerShareAmount)).toBeCloseTo(2.5, 5);
    expect(Number(legOf('boothB')!.hubOwnerShareAmount)).toBeCloseTo(11.25, 5);
  });
});

describe('answers that got lost', () => {
  it('a capture that timed out but went through counts as paid', async () => {
    captureFails = { pay_legB: 'lost-answer' };
    const res = await call(captureBoothCart);
    expect(res.statusCode).toBe(200);
    expect(soldIds()).toEqual(['a1', 'b1', 'b2']);
    expect(cart.status).toBe('COMPLETED');
  });

  it('a cancel that finds a completed payment records the sale instead of putting the items back', async () => {
    payments.pay_legB = 'COMPLETED'; // captured, but the leg still says REQUIRES_CAPTURE
    await call(cancelBoothCart);
    expect(legOf('boothB').status).toBe('CAPTURED');
    expect(item('a1').status).toBe('AVAILABLE');
    expect(item('b1').status).toBe('SOLD');
    expect(soldIds()).toEqual(['b1', 'b2']);
  });

  it('cash takes nothing when a hold turns out to be a finished payment, and names the new total', async () => {
    payments.pay_legB = 'COMPLETED';
    const res = await call(captureBoothCartCash, { cashReceivedCents: 3500 });
    expect(res.statusCode).toBe(409);
    expect(res.body.totalCents).toBe(1000);
    expect(legs.filter((l) => l.rail === 'CASH')).toHaveLength(0);
    expect(soldIds()).toEqual(['b1', 'b2']);
    const again = await call(captureBoothCartCash, { cashReceivedCents: 1000 });
    expect(again.statusCode).toBe(200);
    expect(again.body.totalCents).toBe(1000);
    expect(soldIds()).toEqual(['a1', 'b1', 'b2']);
  });

  it('cash takes nothing when a hold cannot be released or checked', async () => {
    asMock(square.cancelSquareBoothCartLeg).mockRejectedValue(new Error('down'));
    asMock(square.getSquareBoothCartLegStatus).mockRejectedValue(new Error('down'));
    const res = await call(captureBoothCartCash, { cashReceivedCents: 3500 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('CARD_HOLD_NOT_RELEASED');
    expect(purchases).toHaveLength(0);
    expect(cart.status).toBe('IN_PROGRESS');
  });

  it('an item whose Purchase was written but whose stock write failed is finished on the next attempt, without a second Purchase', async () => {
    captureFails = { pay_legB: 'declined' };
    sellFailsOnce.add('a1');
    await call(captureBoothCart);
    expect(item('a1').status).toBe('RESERVED');
    captureFails = {};
    await call(captureBoothCart);
    expect(item('a1').status).toBe('SOLD');
    expect(soldIds()).toEqual(['a1', 'b1', 'b2']);
  });

  it('a cart left locked by an interrupted capture is unlocked by the sweep', async () => {
    cart.status = 'CAPTURING';
    cart.updatedAt = new Date(Date.now() - 20 * 60 * 1000);
    await sweepAbandonedBoothCarts();
    expect(cart.status).toBe('IN_PROGRESS');
  });
});

describe('adding items', () => {
  beforeEach(() => {
    legs = [];
    Object.assign(cart, { status: 'PENDING', boothsRepresented: [], totalAmount: 0 });
    items.forEach((i) => Object.assign(i, { status: 'AVAILABLE', vendorBoothId: null, boothCartTransactionId: null }));
  });

  it('reserves the items and adds them to the cart total and booths', async () => {
    item('a1').boothCartTransactionId = 'oldCart'; // a multi-unit item keeps the id of the last cart that sold a unit
    const res = await call(addBoothCartItems, { itemIds: ['a1', 'b1'] });
    expect(res.statusCode).toBe(200);
    expect(res.body.accepted.map((a: any) => a.itemId)).toEqual(['a1', 'b1']);
    expect(item('a1')).toMatchObject({ status: 'RESERVED', vendorBoothId: 'boothA', boothCartTransactionId: 'cart1' });
    expect(cart.totalAmount).toBe(30);
    expect(cart.boothsRepresented.sort()).toEqual(['boothA', 'boothB']);
  });

  it('answers 409 with the item name when another cart took it after it was read, and changes nothing', async () => {
    const read = db.item.findMany;
    db.item.findMany = jest.fn(async (a: any) => {
      const rows = await read(a);
      Object.assign(item('b1'), { status: 'RESERVED', boothCartTransactionId: 'otherCart' });
      return rows;
    });
    const res = await call(addBoothCartItems, { itemIds: ['a1', 'b1'] });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('ITEMS_TAKEN');
    expect(res.body.error).toContain('"Chair"');
    expect(res.body.error).not.toContain('"Lamp"');
    expect(item('b1').boothCartTransactionId).toBe('otherCart');
    expect(item('a1').status).toBe('AVAILABLE');
    expect(cart.totalAmount).toBe(0);
  });

  it('gives the items back when checkout started meanwhile', async () => {
    const read = db.item.findMany;
    db.item.findMany = jest.fn(async (a: any) => {
      cart.status = 'IN_PROGRESS';
      return read(a);
    });
    const res = await call(addBoothCartItems, { itemIds: ['a1'] });
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toContain('IN_PROGRESS');
    expect(item('a1').status).toBe('AVAILABLE');
  });

  it('refuses auction items and items without a price in plain words, and still takes the others', async () => {
    item('a1').listingType = 'AUCTION';
    item('b1').price = 0;
    const auction = await call(addBoothCartItems, { itemIds: ['a1'] });
    expect(auction.statusCode).toBe(409);
    expect(auction.body.error).toContain('"Lamp" is an auction item');
    const free = await call(addBoothCartItems, { itemIds: ['b1'] });
    expect(free.body.error).toContain('"Chair" has no price');
    const mixed = await call(addBoothCartItems, { itemIds: ['a1', 'b1', 'b2'] });
    expect(mixed.statusCode).toBe(200);
    expect(mixed.body.accepted.map((a: any) => a.itemId)).toEqual(['b2']);
    expect(mixed.body.rejected.map((r: any) => r.reason)).toEqual(['AUCTION_ITEM', 'ITEM_HAS_NO_PRICE']);
    expect(item('b1').status).toBe('AVAILABLE');
  });
});

describe('a booth without a working Square sign-in (2026-12-30)', () => {
  // BOOTHS have the "onboarded" flag and an account id and no stored sign-in, like the booth that read "connected" on every page.
  it('is refused before the QR code is shown, and the cart stays open for cash', async () => {
    legs = [];
    cart.status = 'PENDING';
    const res = await call(beginBoothCartSquareCheckout);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'BOOTH_SQUARE_NOT_CONNECTED', vendorBoothId: 'boothA' });
    expect(res.body.error).toMatch(/"Alma" can't take cards right now.*Take cash/);
    expect(cart.status).toBe('PENDING');
  });

  it('is refused before the card is saved or used up', async () => {
    legs = [];
    cart.squarePendingSourceId = 'cnon:1';
    asMock(jest.requireMock('../services/restrictedItem/cardPaymentGate').gateCardCharge).mockResolvedValue({ ok: true });
    const res = await call(authorizeBoothCartSquareLegs);
    expect(res.body.code).toBe('BOOTH_SQUARE_NOT_CONNECTED');
    expect(cart.squarePendingSourceId).toBe('cnon:1');
    expect(square.createSquareSharedCardForCart).not.toHaveBeenCalled();
  });

  it('does not matter when nothing of that booth is left to pay', async () => {
    legs = [];
    cart.status = 'PENDING';
    items = [];
    expect((await call(beginBoothCartSquareCheckout)).statusCode).toBe(200);
    expect(cart.status).toBe('IN_PROGRESS');
  });
});
