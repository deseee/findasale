/**
 * Disputes: a buyer files one about their own purchase only (orderId is the purchase id, and the sale and item must be
 * that purchase's), buyer-side answers leave out the organizer's email address, and filing is limited per account.
 */
const mockPrisma: any = {
  purchase: { findUnique: jest.fn() },
  sale: { findUnique: jest.fn() },
  organizer: { findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
  dispute: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), count: jest.fn() },
};
const mockNotify = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/refundService', () => ({ executeVerifiedRefund: jest.fn(), RefundError: class extends Error {}, sendRefundConfirmationEmail: jest.fn() }));
jest.mock('../services/squareRefundService', () => ({ executeVerifiedSquareRefund: jest.fn() }));
jest.mock('../lib/notificationService', () => ({ createNotification: (...a: any[]) => mockNotify(...a) }));

import { createDispute, getDisputeById, getMyDisputes } from '../controllers/disputeController';

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const body = {
  orderId: 'p1',
  saleId: 's1',
  itemId: 'i1',
  reason: 'wrong_item',
  description: 'The lamp I received is a different model from the one in the listing photos.',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockNotify.mockResolvedValue(undefined);
  mockPrisma.purchase.findUnique.mockResolvedValue({ userId: 'buyer', saleId: 's1', itemId: 'i1' });
  mockPrisma.sale.findUnique.mockResolvedValue({ organizerId: 'org1' });
  mockPrisma.organizer.findUnique.mockResolvedValue({ userId: 'seller' });
  mockPrisma.dispute.create.mockResolvedValue({ id: 'd1' });
});

const file = async (over: Record<string, unknown> = {}) => {
  const res = makeRes();
  await createDispute({ user: { id: 'buyer' }, body: { ...body, ...over } } as any, res);
  return res;
};

describe('createDispute', () => {
  it('files a dispute about the caller own purchase and notifies the organizer', async () => {
    const res = await file();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockPrisma.dispute.create.mock.calls[0][0].data).toMatchObject({ orderId: 'p1', buyerId: 'buyer', sellerId: 'seller' });
    expect(mockPrisma.dispute.create.mock.calls[0][0].include.seller.select).toEqual({ id: true, name: true });
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no such purchase', null],
    ['someone else bought it', { userId: 'other', saleId: 's1', itemId: 'i1' }],
    ['a purchase without an account', { userId: null, saleId: 's1', itemId: 'i1' }],
    ['another sale', { userId: 'buyer', saleId: 's2', itemId: 'i1' }],
    ['another item', { userId: 'buyer', saleId: 's1', itemId: 'i2' }],
  ])('refuses when %s: same 404, nothing written, nobody notified', async (_label, purchase) => {
    mockPrisma.purchase.findUnique.mockResolvedValue(purchase);
    const res = await file();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockPrisma.dispute.create).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('refuses a value that is not text before reading anything', async () => {
    const res = await file({ orderId: { not: 'x' } });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.purchase.findUnique).not.toHaveBeenCalled();
  });
});

describe('what a buyer sees of the organizer', () => {
  it('GET /disputes/my does not ask for the email', async () => {
    mockPrisma.dispute.findMany.mockResolvedValue([]);
    mockPrisma.dispute.count.mockResolvedValue(0);
    await getMyDisputes({ user: { id: 'buyer' }, query: {} } as any, makeRes());
    expect(mockPrisma.dispute.findMany.mock.calls[0][0].include.seller.select).toEqual({ id: true, name: true });
  });

  const read = async (id: string, role = 'USER') => {
    mockPrisma.dispute.findUnique.mockResolvedValue({
      id: 'd1', buyerId: 'buyer', sellerId: 'seller',
      buyer: { id: 'buyer', name: 'Jane', email: 'jane@example.com' },
      seller: { id: 'seller', name: 'Maple Co', email: 'owner@example.com' },
    });
    mockPrisma.user.findUnique.mockResolvedValue({ role });
    const res = makeRes();
    await getDisputeById({ user: { id }, params: { id: 'd1' } } as any, res);
    return res;
  };

  it('GET /disputes/:id leaves it out for the buyer and keeps it for the organizer and admin', async () => {
    expect((await read('buyer')).json.mock.calls[0][0].seller).toEqual({ id: 'seller', name: 'Maple Co' });
    expect((await read('seller')).json.mock.calls[0][0].seller.email).toBe('owner@example.com');
    expect((await read('admin', 'ADMIN')).json.mock.calls[0][0].seller.email).toBe('owner@example.com');
  });

  it('a third party is refused', async () => {
    expect((await read('someone')).status).toHaveBeenCalledWith(403);
  });
});

describe('route wiring', () => {
  it('filing runs authenticate, then the per-account limiter', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../routes/disputes.ts'), 'utf8');
    expect(src).toMatch(/router\.post\('\/', authenticate, disputeCreateLimiter, createDispute\)/);
    expect(src).toContain("createRateLimitStore('rl:disputeCreate:')");
  });
});
