/**
 * GET /api/reservations/:id/invoice answers the buyer as well as the organizer, so it reads items through the same
 * explicit select as GET /reservations/my-invoices. Access is unchanged: the invoiced shopper or the issuing organizer.
 */
var mockPrisma: any = {
  holdInvoice: { findUnique: jest.fn(), findFirst: jest.fn() },
  item: { findMany: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/rateLimitShared', () => ({
  redisIncrWithWindow: jest.fn().mockResolvedValue(null),
  redisGetValue: jest.fn().mockResolvedValue(null),
  redisSetValue: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/loyaltyService', () => ({ awardStamp: jest.fn() }));
jest.mock('../services/crewInvasionService', () => ({ checkCrewInvasion: jest.fn() }));
jest.mock('../lib/socket', () => ({ getIO: jest.fn(() => ({ to: jest.fn().mockReturnValue({ emit: jest.fn() }) })) }));

import { getInvoiceDetails, INVOICE_ITEM_SELECT } from '../controllers/reservationController';

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const invoice = {
  id: 'inv1', status: 'PENDING', shopperUserId: 'shopper', organizerUserId: 'seller', totalAmount: 1000, itemIds: ['i1'], reservation: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.holdInvoice.findUnique.mockResolvedValue(invoice);
  mockPrisma.item.findMany.mockResolvedValue([{ id: 'i1', title: 'Lamp' }]);
});

const call = async (userId: string) => {
  const res = makeRes();
  await getInvoiceDetails({ params: { invoiceIdOrReservationId: 'inv1' }, user: { id: userId } } as any, res);
  return res;
};

describe('getInvoiceDetails', () => {
  it('reads items through the explicit select, without organizer pricing or settlement columns', async () => {
    const res = await call('shopper');
    expect(res.json.mock.calls[0][0]).toMatchObject({ id: 'inv1', itemCount: 1, items: [{ id: 'i1' }], item: { id: 'i1' } });
    expect(mockPrisma.item.findMany.mock.calls[0][0]).toEqual({ where: { id: { in: ['i1'] } }, select: INVOICE_ITEM_SELECT });
    const query = mockPrisma.holdInvoice.findUnique.mock.calls[0][0];
    expect(query.include).toBeUndefined();
    expect(query.select.reservation).toEqual({ select: { item: { select: INVOICE_ITEM_SELECT } } });
    expect(INVOICE_ITEM_SELECT.sale).toEqual({ select: { id: true, title: true } });
    for (const column of ['auctionReservePrice', 'reverseFloorPrice', 'costBasis', 'consignmentSplitPct']) {
      expect(INVOICE_ITEM_SELECT).not.toHaveProperty(column);
    }
  });

  it('uses the same select when the id is a reservation id', async () => {
    mockPrisma.holdInvoice.findUnique.mockResolvedValue(null);
    mockPrisma.holdInvoice.findFirst.mockResolvedValue(invoice);
    const res = await call('seller');
    expect(res.json.mock.calls[0][0].id).toBe('inv1');
    expect(mockPrisma.holdInvoice.findFirst.mock.calls[0][0].include).toBeUndefined();
  });

  it('refuses anyone else', async () => {
    const res = await call('someone');
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.item.findMany).not.toHaveBeenCalled();
  });
});
