/** GET /api/pickup/slots/:saleId is public: counts and the viewer's own flag, never the bookings or who made them. */
const mockFindMany = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { pickupSlot: { findMany: (...a: any[]) => mockFindMany(...a) } } }));
jest.mock('../middleware/auth', () => ({}));

import { getSlots } from '../controllers/pickupController';

const call = async (user?: any) => {
  mockFindMany.mockResolvedValue([{ id: 'slot1', saleId: 's1', capacity: 3, bookings: [{ userId: 'u1' }, { userId: 'u2' }] }]);
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  await getSlots({ params: { saleId: 's1' }, user } as any, res);
  return res.json.mock.calls[0][0][0];
};

describe('getSlots', () => {
  it('answers an anonymous visitor with counts only', async () => {
    expect(await call()).toEqual({ id: 'slot1', saleId: 's1', capacity: 3, bookingCount: 2, available: true, remaining: 1, userHasBooked: false });
  });

  it('tells a signed-in shopper whether they booked, still without the bookings', async () => {
    const mine = await call({ id: 'u1' });
    expect(mine.userHasBooked).toBe(true);
    expect(mine).not.toHaveProperty('bookings');
    expect((await call({ id: 'u9' })).userHasBooked).toBe(false);
  });
});
