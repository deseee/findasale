/**
 * Refund of a paid item that was already out of stock (services/squareRefundService.ts and
 * services/unfulfilledPurchaseRefundService.ts).
 *
 *   - the buyer's money goes back through the ordinary purchase refund, and no unit is given back to stock
 *   - a row that is owed the money is never put back to PAID: the reconcile sweep sends the refund again
 *   - a refund this app issued for one item of a cart never marks the cart's other items as refunded
 *
 * Prisma, Square and every notification are mocks.
 */
jest.mock('../lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
    purchase: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    organizer: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    itemReservation: { updateMany: jest.fn() },
    item: { updateMany: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    vendorBooth: { findUnique: jest.fn() },
    pOSPaymentRequest: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    pOSPaymentLink: { findFirst: jest.fn() },
    holdInvoice: { findFirst: jest.fn() },
    cashFeeAccrual: { findFirst: jest.fn(), findMany: jest.fn(), createMany: jest.fn() },
  },
}));
jest.mock('@sentry/node', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));
jest.mock('../services/inventoryStockSync', () => ({ syncItemStock: jest.fn(async () => ({ outcomes: [] })) }));

const mockRefundPayment = jest.fn();
const mockRefundGet = jest.fn();
const mockPaymentGet = jest.fn();
jest.mock('square', () => ({
  SquareClient: jest.fn().mockImplementation(() => ({
    refunds: { refundPayment: (...a: unknown[]) => mockRefundPayment(...a), get: (...a: unknown[]) => mockRefundGet(...a) },
    payments: { get: (...a: unknown[]) => mockPaymentGet(...a) },
  })),
  SquareEnvironment: { Production: 'production', Sandbox: 'sandbox' },
}));
jest.mock('../services/refundService', () => {
  class RefundError extends Error {
    constructor(message: string, public statusCode = 400, public details?: Record<string, unknown>) {
      super(message);
    }
  }
  return { RefundError };
});
jest.mock('../services/vendorBoothSaleNotificationService', () => ({ notifyVendorBoothSaleRefunded: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/oversoldPaymentRefundService', () => ({
  describeItems: (titles: string[]) => titles.map((t) => `"${t}"`).join(', '),
  notifyOversoldSettlement: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/squarePaymentService', () => {
  class SquareOnboardingIncompleteError extends Error {}
  return { resolveOrganizerSquareAccessToken: jest.fn().mockResolvedValue('tok'), SquareOnboardingIncompleteError };
});
jest.mock('../services/squareVendorBoothCartService', () => {
  class SquareBoothOnboardingIncompleteError extends Error {}
  return { resolveVendorBoothSquareAccessToken: jest.fn(), SquareBoothOnboardingIncompleteError };
});
jest.mock('../services/cashFeeRefundReversalService', () => {
  const actual = jest.requireActual('../services/cashFeeRefundReversalService');
  return { ...actual, reverseSplitCashCommissionForRefund: jest.fn().mockResolvedValue({ status: 'REVERSED', reversedCents: 0, appliedCents: 0, shortfallCents: 0 }) };
});

import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { notifyOversoldSettlement } from '../services/oversoldPaymentRefundService';
import { executeVerifiedSquareRefund, reconcileStuckSquareRefunds, STOCK_UNAVAILABLE_REFUND } from '../services/squareRefundService';
import { refundUnfulfilledPurchases } from '../services/unfulfilledPurchaseRefundService';

const db: any = prisma;
const ID = 'clx9abcd0000abcdefghijklm';
const makePurchase = (over: Record<string, unknown> = {}) => ({
  id: ID,
  processor: 'SQUARE',
  status: 'PAID',
  squarePaymentId: 'sq_pay_1',
  amount: 100,
  cashLegAmount: null,
  cnpSurchargeCents: 0,
  createdAt: new Date(),
  updatedAt: new Date(Date.now() - 3_600_000),
  userId: null,
  itemId: 'item_1',
  boothCartTransactionId: null,
  platformFeeAmount: 8,
  cashDebtCollectedAmount: null,
  refundedAmount: null,
  refundCashPortion: null,
  refundInitiatedBy: null,
  user: null,
  item: { id: 'item_1', title: 'Lamp' },
  sale: { id: 'sale_1', organizer: { id: 'org_1', userId: 'user_1', businessName: 'Maple Co', squareMerchantId: 'm1' } },
  ...over,
});
const statusesWritten = () => db.purchase.updateMany.mock.calls.map((c: any[]) => c[0].data?.status).filter(Boolean);
const OLD_SWITCH = process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED;

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED;
  mockRefundPayment.mockResolvedValue({ refund: { id: 'rf_1', status: 'PENDING' } });
  mockPaymentGet.mockResolvedValue({ payment: { id: 'sq_pay_1', refundIds: [], amountMoney: { amount: BigInt(10000) }, refundedMoney: null } });
  db.purchase.findUnique.mockResolvedValue(makePurchase());
  db.purchase.findMany.mockResolvedValue([]);
  db.purchase.updateMany.mockResolvedValue({ count: 1 });
  db.purchase.update.mockResolvedValue({});
  db.organizer.findUnique.mockResolvedValue({ id: 'org_1', squareMerchantId: 'm1', squareOnboarded: true });
  db.organizer.updateMany.mockResolvedValue({ count: 1 });
  db.itemReservation.updateMany.mockResolvedValue({ count: 0 });
  db.item.updateMany.mockResolvedValue({ count: 0 });
  db.holdInvoice.findFirst.mockResolvedValue(null);
  db.$executeRaw.mockResolvedValue(0);
  db.$transaction.mockImplementation(async (cb: any) => cb(db));
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterAll(() => {
  if (OLD_SWITCH === undefined) delete process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED;
  else process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED = OLD_SWITCH;
});

describe('executeVerifiedSquareRefund for an item that was already out of stock', () => {
  it('refunds the card and gives no unit back; an ordinary refund does give it back', async () => {
    await executeVerifiedSquareRefund(ID, 100, STOCK_UNAVAILABLE_REFUND);
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(Number(mockRefundPayment.mock.calls[0][0].amountMoney.amount)).toBe(10000);
    expect(db.item.updateMany).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(statusesWritten()).toContain('REFUNDED');

    jest.clearAllMocks();
    await executeVerifiedSquareRefund(ID, 100, 'organizer');
    expect(db.item.updateMany.mock.calls.length + db.$executeRaw.mock.calls.length).toBeGreaterThan(0);
  });

  it('stays owed when Square refuses; an ordinary refund goes back to PAID', async () => {
    mockRefundPayment.mockRejectedValue(Object.assign(new Error('declined'), { statusCode: 400 }));
    await expect(executeVerifiedSquareRefund(ID, 100, STOCK_UNAVAILABLE_REFUND)).rejects.toThrow();
    expect(statusesWritten()).toEqual(['REFUNDING']);

    jest.clearAllMocks();
    await expect(executeVerifiedSquareRefund(ID, 100, 'organizer')).rejects.toThrow();
    expect(statusesWritten()).toEqual(['REFUNDING', 'PAID']);
  });

  it('resumes its own unfinished refund with the same key, and never one that belongs to someone else', async () => {
    db.purchase.findUnique.mockResolvedValue(makePurchase({ status: 'REFUNDING', refundInitiatedBy: STOCK_UNAVAILABLE_REFUND }));
    await executeVerifiedSquareRefund(ID, 100, STOCK_UNAVAILABLE_REFUND);
    await executeVerifiedSquareRefund(ID, 100, STOCK_UNAVAILABLE_REFUND);
    expect(mockRefundPayment.mock.calls[0][0].idempotencyKey).toBe(mockRefundPayment.mock.calls[1][0].idempotencyKey);

    mockRefundPayment.mockClear();
    db.purchase.findUnique.mockResolvedValue(makePurchase({ status: 'REFUNDING', refundInitiatedBy: null }));
    await expect(executeVerifiedSquareRefund(ID, 100, STOCK_UNAVAILABLE_REFUND)).rejects.toThrow();
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });
});

describe('reconcileStuckSquareRefunds', () => {
  const stuck = (over: Record<string, unknown> = {}) => {
    const row = makePurchase({ status: 'REFUNDING', refundInitiatedBy: STOCK_UNAVAILABLE_REFUND, ...over });
    db.purchase.findMany.mockResolvedValue([row]);
    db.purchase.findUnique.mockResolvedValue(row);
  };

  it('sends the refund a sold-out purchase is owed instead of calling it paid', async () => {
    stuck();
    await reconcileStuckSquareRefunds();
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(statusesWritten()).not.toContain('PAID');
    expect(statusesWritten()).toContain('REFUNDED');
  });

  it('still puts an ordinary refund that never reached Square back to PAID', async () => {
    stuck({ refundInitiatedBy: null });
    await reconcileStuckSquareRefunds();
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(statusesWritten()).toContain('PAID');
  });

  it('sends nothing when the payment was already refunded by hand', async () => {
    stuck();
    mockPaymentGet.mockResolvedValue({ payment: { id: 'sq_pay_1', refundIds: ['rf_hand'], amountMoney: { amount: BigInt(10000) }, refundedMoney: { amount: BigInt(10000) } } });
    mockRefundGet.mockResolvedValue({ refund: { id: 'rf_hand', status: 'COMPLETED', reason: 'refunded in person', amountMoney: { amount: BigInt(10000) } } });
    await reconcileStuckSquareRefunds();
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(statusesWritten()).toContain('REFUNDED');
  });

  it('sends nothing while automatic refunds are switched off', async () => {
    process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED = '1';
    stuck();
    await reconcileStuckSquareRefunds();
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(statusesWritten()).not.toContain('PAID');
  });
});

describe('refundUnfulfilledPurchases', () => {
  const input = {
    rows: [{ id: ID, amount: 100, itemTitle: 'Lamp' }],
    saleId: 'sale_1',
    organizerUserId: 'user_1',
    shopper: { userId: 'shopper_1', email: 's@example.com', name: 'Shopper' },
    partiallyFulfilled: false,
  };

  it('marks the row as owed first, refunds it, and tells both sides', async () => {
    db.purchase.findUnique.mockResolvedValue(makePurchase({ status: 'REFUNDING', refundInitiatedBy: STOCK_UNAVAILABLE_REFUND }));
    await expect(refundUnfulfilledPurchases(input)).resolves.toEqual({ refundedCents: 10000, pendingCents: 0 });
    expect(db.purchase.updateMany.mock.calls[0][0]).toEqual({
      where: { id: ID, status: 'PAID' }, data: { status: 'REFUNDING', refundInitiatedBy: STOCK_UNAVAILABLE_REFUND },
    });
    expect(notifyOversoldSettlement).toHaveBeenCalledTimes(1);
  });

  it('reports a refund that did not go through as pending and says it is on its way', async () => {
    db.purchase.findUnique.mockResolvedValue(makePurchase({ status: 'REFUNDING', refundInitiatedBy: STOCK_UNAVAILABLE_REFUND }));
    mockRefundPayment.mockRejectedValue(Object.assign(new Error('timeout'), { statusCode: 503 }));
    await expect(refundUnfulfilledPurchases(input)).resolves.toEqual({ refundedCents: 0, pendingCents: 10000 });
    expect((createNotification as jest.Mock).mock.calls.map((c) => c[0].userId).sort()).toEqual(['shopper_1', 'user_1']);
  });

  it('sends no money while automatic refunds are switched off', async () => {
    process.env.SQUARE_DEAD_INVOICE_AUTO_REFUND_DISABLED = '1';
    await expect(refundUnfulfilledPurchases(input)).resolves.toEqual({ refundedCents: 0, pendingCents: 10000 });
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });
});
