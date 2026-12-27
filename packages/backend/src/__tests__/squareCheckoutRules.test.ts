/**
 * Online Square checkout (single item and cart): who can buy what, what it costs, and what happens to stock.
 *
 *   - only items the shopper could open are sold: drafts, hidden items and early-access items are refused before a charge
 *   - a priced item charges `price`; an auction listing, open or closed, is never sold through this checkout
 *   - only the request that created the Purchase row takes a unit from stock; a retry of a recorded payment does not
 *   - a buyer whose item was gone by the time the payment was recorded gets the money back and a plain answer
 *
 * The DB, the processor and every side-effect service are mocked; fee math is the real feeCalculator.
 */

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
// Restricted-item card gate (2026-11-06): this suite tests the controller's own money flow, so the gate (which has its own
// suites under services/restrictedItem/__tests__) is stubbed to "card allowed". The real module is kept for the error class.
jest.mock('../services/restrictedItem/cardPaymentGate', () => ({
  ...jest.requireActual('../services/restrictedItem/cardPaymentGate'),
  gateCardCharge: jest.fn(async () => ({ ok: true, decision: { allCardAllowed: true } })),
  linesFromItemPrices: jest.fn(async () => []),
}));
jest.mock('../lib/prisma', () => ({
  prisma: {
    item: { findUnique: jest.fn(), findMany: jest.fn() },
    coupon: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    purchase: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    user: { findUnique: jest.fn() },
  },
}));
jest.mock('../services/bulkLot/bulkLotConfig', () => ({ isBulkLotsEnabled: () => false }));
jest.mock('../services/bulkLot/bulkLotService', () => ({ BULK_LOT_MESSAGES: {}, bulkChannelRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock('../services/bulkLot/bulkLotPackService', () => ({ loadLotPackSizes: jest.fn() }));
jest.mock('../controllers/bulkLotPackPaymentController', () => ({ tryHandleBulkPackPayment: jest.fn().mockResolvedValue(false) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/receiptService', () => ({ generateReceipt: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/paymentDeduplicationService', () => ({
  checkPaymentDuplicate: jest.fn().mockResolvedValue({ isDuplicate: false }),
  storePaymentFingerprint: jest.fn().mockResolvedValue(undefined),
  logPaymentDuplicateWarning: jest.fn(),
}));
jest.mock('../services/itemStockService', () => {
  class InsufficientStockError extends Error {}
  return { sellItemUnits: jest.fn().mockResolvedValue({ fullySoldOut: true, remainingStock: 0 }), InsufficientStockError };
});
jest.mock('../services/soldFanOutService', () => ({ fanOutItemSoldWithdrawals: jest.fn() }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/checkoutGuard', () => {
  class CheckoutGuardError extends Error {}
  return {
    assertCheckoutAllowed: jest.fn().mockResolvedValue(undefined),
    assertGuestCheckoutAllowed: jest.fn().mockResolvedValue(undefined),
    recordConfirmedSignal: jest.fn(),
    CheckoutGuardError,
  };
});
jest.mock('../services/squarePaymentEligibilityService', () => ({ assertSaleCanAcceptSquarePayment: jest.fn().mockResolvedValue({ blocked: false }) }));
jest.mock('../services/squareErrorReasons', () => ({ describeSquareError: jest.fn() }));
jest.mock('../services/guestCheckoutVelocityGuard', () => ({
  checkGuestCheckoutVelocity: jest.fn(),
  recordGuestCheckoutFailure: jest.fn(),
  hashForVelocity: jest.fn(),
}));
jest.mock('../services/nativeShippingSuggestionService', () => ({ repriceNativeShippingForDestination: jest.fn(), ShippingHardBlockError: class extends Error {} }));
jest.mock('../services/squarePaymentService', () => ({
  resolveOrganizerSquareAccessToken: jest.fn().mockResolvedValue('sq_token'),
  SquareOnboardingIncompleteError: class extends Error {},
  buildSquareIdempotencyKey: jest.fn().mockReturnValue('idem_key'),
  createSquareCharge: jest.fn(),
  toSquareMoney: jest.fn(),
}));
jest.mock('../services/cashFeeService', () => ({
  applyCashDebtToAppFee: jest.fn().mockResolvedValue({ appFeeCents: 100, debtAppliedCents: 0 }),
  settleCashDebtCollection: jest.fn().mockResolvedValue(undefined),
  releaseCashDebtClaim: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/addressService', () => ({ saveOrUpdateDefaultAddress: jest.fn() }));
jest.mock('../services/creatorAffiliateService', () => ({
  recordAffiliateConversion: jest.fn(),
  resolveAffiliateAttribution: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/unfulfilledPurchaseRefundService', () => ({ refundUnfulfilledPurchases: jest.fn() }));
jest.mock('../utils/square', () => ({ getSquarePlatformClient: jest.fn(), getPlatformSquareLocationId: jest.fn() }));
jest.mock('../services/squarePurchaseEngagementService', () => ({ fireSquarePurchaseEngagement: jest.fn() }));

import { prisma } from '../lib/prisma';
import { createSquarePayment, createSquareCartPayment } from '../controllers/squarePaymentController';
import { createSquareCharge } from '../services/squarePaymentService';
import { sellItemUnits, InsufficientStockError } from '../services/itemStockService';
import { refundUnfulfilledPurchases } from '../services/unfulfilledPurchaseRefundService';
import { generateReceipt } from '../services/receiptService';
import { createNotification } from '../lib/notificationService';

const db: any = prisma;
const charge = createSquareCharge as jest.Mock;
const sell = sellItemUnits as unknown as jest.Mock;
const refund = refundUnfulfilledPurchases as unknown as jest.Mock;

const SALE = {
  id: 'sale_1',
  title: 'Maple Street sale',
  status: 'PUBLISHED',
  deletedAt: null,
  paymentsHeldAt: null,
  zip: '49079',
  organizerId: 'org_1',
  coversFee: false,
  organizer: {
    id: 'org_1',
    squareMerchantId: 'm_1',
    squareOnboarded: true,
    squareLocationId: 'loc_1',
    userId: 'org_user',
    referralDiscountExpiry: null,
    subscriptionTier: 'SIMPLE',
    lat: null,
    lng: null,
  },
};

const makeItem = (over: Record<string, unknown> = {}) => ({
  id: 'item_1',
  title: 'Lamp',
  status: 'AVAILABLE',
  isActive: true,
  draftStatus: 'PUBLISHED',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  rarity: null,
  earlyAccessUntil: null,
  isLegendary: false,
  legendaryVisibleAt: null,
  price: 20,
  listingType: 'FIXED',
  auctionStartPrice: null,
  currentBid: null,
  auctionClosed: false,
  auctionEndTime: null,
  auctionReservePrice: null,
  organizerDiscountAmount: null,
  shippingAvailable: false,
  shippingPrice: null,
  saleId: 'sale_1',
  sale: SALE,
  ...over,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const codeOf = (res: any) => res.status.mock.calls[0]?.[0] ?? 200;
const bodyOf = (res: any) => res.json.mock.calls[0]?.[0];

const SHOPPER = { id: 'shopper_1', email: 's@example.com', name: 'Shopper' };
async function buy(item: Record<string, unknown>, body: Record<string, unknown> = {}) {
  db.item.findUnique.mockResolvedValue(item);
  const res = makeRes();
  await createSquarePayment({ body: { itemId: 'item_1', sourceId: 'cnon_ok', ...body }, user: SHOPPER, headers: {} } as any, res);
  return res;
}
async function buyCart(items: Array<Record<string, unknown>>) {
  db.item.findMany.mockResolvedValue(items);
  const res = makeRes();
  await createSquareCartPayment({ body: { itemIds: items.map((i) => i.id), sourceId: 'cnon_ok' }, user: SHOPPER, headers: {} } as any, res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  let n = 0;
  db.coupon.updateMany.mockResolvedValue({ count: 1 });
  db.purchase.findFirst.mockResolvedValue(null);
  db.purchase.create.mockImplementation(async ({ data }: any) => ({ id: `pur_${++n}`, refundInitiatedBy: null, ...data, status: 'PAID' }));
  charge.mockResolvedValue({ ok: true, paymentId: 'sqp_1', cardFingerprint: null });
  sell.mockResolvedValue({ fullySoldOut: true, remainingStock: 0 });
  refund.mockResolvedValue({ refundedCents: 2000, pendingCents: 0 });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});

const TOMORROW = new Date(Date.now() + 86_400_000);
const NOT_FOR_SALE: Array<[string, Record<string, unknown>]> = [
  ['a draft', { draftStatus: 'DRAFT' }],
  ['a hidden item', { isActive: false }],
  ['an item in early access', { earlyAccessUntil: TOMORROW, rarity: 'RARE' }],
  ['a register-only price tag', { listingType: 'CONSIGNOR_TAG' }],
  ['an item of a deleted sale', { sale: { ...SALE, deletedAt: new Date() } }],
];

describe('only items the shopper can open are sold online', () => {
  it('sells a published item at its price', async () => {
    const res = await buy(makeItem());
    expect(codeOf(res)).toBe(200);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(sell).toHaveBeenCalledTimes(1);
  });

  it.each(NOT_FOR_SALE)('single item: %s is refused before any charge', async (_label, over) => {
    const res = await buy(makeItem(over));
    expect(codeOf(res)).toBe(404);
    expect(charge).not.toHaveBeenCalled();
    expect(db.purchase.create).not.toHaveBeenCalled();
  });

  it.each(NOT_FOR_SALE)('cart: %s stops the whole cart and is named', async (_label, over) => {
    const res = await buyCart([makeItem(), makeItem({ id: 'item_2', ...over })]);
    expect(codeOf(res)).toBe(409);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ code: 'CART_ITEMS_UNAVAILABLE', itemIds: ['item_2'] }));
    expect(charge).not.toHaveBeenCalled();
  });
});

describe('what an item costs', () => {
  const chargedCents = () => {
    const arg = charge.mock.calls[0][0];
    return arg.amountCents ?? arg.totalCents;
  };

  it('charges price even when an old starting bid is still on the item', async () => {
    const res = await buy(makeItem({ price: 40, auctionStartPrice: 5, currentBid: 6 }));
    expect(codeOf(res)).toBe(200);
    expect(db.purchase.create.mock.calls[0][0].data.amount).toBe(40);
    expect(chargedCents()).toBe(4000);
  });

  it('charges the current price of a daily-drop item', async () => {
    const res = await buy(makeItem({ listingType: 'REVERSE_AUCTION', price: 32, auctionStartPrice: 50 }));
    expect(codeOf(res)).toBe(200);
    expect(db.purchase.create.mock.calls[0][0].data.amount).toBe(32);
  });

  it('does not sell a closed auction, sold or not', async () => {
    const ended = { listingType: 'AUCTION', auctionClosed: true, auctionEndTime: new Date(Date.now() - 86_400_000), auctionStartPrice: 5 };
    for (const over of [{ currentBid: null }, { currentBid: 20, auctionReservePrice: 100 }]) {
      const res = await buy(makeItem({ ...ended, ...over }));
      expect(codeOf(res)).toBe(409);
      expect(bodyOf(res).code).toBe('AUCTION_CLOSED');
    }
    expect(charge).not.toHaveBeenCalled();
  });

  it('does not sell an auction that is still open', async () => {
    const res = await buy(makeItem({ listingType: 'AUCTION', auctionEndTime: TOMORROW, auctionStartPrice: 5 }));
    expect(codeOf(res)).toBe(403);
    expect(charge).not.toHaveBeenCalled();
  });
});

describe('stock is reduced once per purchase', () => {
  const recorded = { id: 'pur_old', status: 'PAID', amount: 20, itemId: 'item_1', refundInitiatedBy: null, platformFeeAmount: 2 };

  it('single item: a retry of a recorded payment takes no second unit', async () => {
    db.purchase.findFirst.mockResolvedValue(recorded);
    const res = await buy(makeItem());
    expect(codeOf(res)).toBe(200);
    expect(sell).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('single item: the row another request wrote at the same moment takes no second unit', async () => {
    db.purchase.create.mockRejectedValue({ code: 'P2002', meta: { modelName: 'Purchase', target: 'Purchase_squarePaymentId_itemId_unique' } });
    db.purchase.findFirst.mockResolvedValueOnce(null).mockResolvedValue(recorded);
    await buy(makeItem());
    expect(sell).not.toHaveBeenCalled();
  });

  it('cart: a retry takes no second unit; a new cart takes one each', async () => {
    db.purchase.findFirst.mockImplementation(async ({ where }: any) => ({ ...recorded, id: `old_${where.itemId}`, itemId: where.itemId }));
    expect(codeOf(await buyCart([makeItem(), makeItem({ id: 'item_2' })]))).toBe(200);
    expect(sell).not.toHaveBeenCalled();

    db.purchase.findFirst.mockResolvedValue(null);
    expect(codeOf(await buyCart([makeItem(), makeItem({ id: 'item_2' })]))).toBe(200);
    expect(sell).toHaveBeenCalledTimes(2);
  });
});

describe('the item was gone by the time the payment was recorded', () => {
  const soldOut = () => new (InsufficientStockError as any)('sold out');

  it('single item: the payment is refunded in full and the shopper is told', async () => {
    sell.mockRejectedValue(soldOut());
    const res = await buy(makeItem());
    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund.mock.calls[0][0]).toEqual(expect.objectContaining({
      rows: [{ id: 'pur_1', amount: 20, itemTitle: 'Lamp' }], partiallyFulfilled: false, organizerUserId: 'org_user',
    }));
    expect(codeOf(res)).toBe(409);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ code: 'SOLD_OUT_AFTER_PAYMENT', refunded: true }));
    expect(generateReceipt).not.toHaveBeenCalled();
  });

  it('single item: says the refund is on its way when it has not gone through yet', async () => {
    sell.mockRejectedValue(soldOut());
    refund.mockResolvedValue({ refundedCents: 0, pendingCents: 2000 });
    const res = await buy(makeItem());
    expect(bodyOf(res).refunded).toBe(false);
    expect(bodyOf(res).message).toContain('is being refunded');
  });

  it('cart: refunds only the item that was gone and confirms the rest', async () => {
    sell.mockImplementation(async (...args: unknown[]) => {
      if (args.includes('item_2')) throw soldOut();
      return { fullySoldOut: true, remainingStock: 0 };
    });
    refund.mockResolvedValue({ refundedCents: 1500, pendingCents: 0 });
    const res = await buyCart([makeItem(), makeItem({ id: 'item_2', title: 'Chair', price: 15 })]);
    expect(refund.mock.calls[0][0]).toEqual(expect.objectContaining({
      rows: [{ id: 'pur_2', amount: 15, itemTitle: 'Chair' }], partiallyFulfilled: true,
    }));
    expect(codeOf(res)).toBe(200);
    expect(bodyOf(res)).toEqual(expect.objectContaining({ status: 'PARTIALLY_REFUNDED', unavailableItems: [{ id: 'item_2', title: 'Chair' }] }));
  });

  it('a retry of that payment gives the same answer and refunds nothing again', async () => {
    db.purchase.findFirst.mockResolvedValue({ id: 'pur_old', status: 'REFUNDED', amount: 20, itemId: 'item_1', refundInitiatedBy: 'stock_unavailable' });
    const res = await buy(makeItem());
    expect(codeOf(res)).toBe(409);
    expect(bodyOf(res).refunded).toBe(true);
    expect(refund).not.toHaveBeenCalled();
    expect(sell).not.toHaveBeenCalled();
  });
});
