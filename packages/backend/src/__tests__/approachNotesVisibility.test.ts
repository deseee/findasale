/**
 * GET /api/sales/:saleId/approach-notes: a sale that is not published answers like a missing one, except to its owner,
 * their team and admin. For a published sale the saved-sale rule and the address window are unchanged.
 */
const mockPrisma: any = {
  sale: { findUnique: jest.fn() },
  saleSubscriber: { findUnique: jest.fn() },
  organizer: { findUnique: jest.fn() },
  workspaceMember: { findFirst: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../index', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({ optionalAuthenticate: (_req: any, _res: any, next: any) => next() }));
jest.mock('../utils/webpush', () => ({ sendPushNotification: jest.fn() }));

import { getApproachNotes } from '../controllers/arrivalController';

const sale = (over: Record<string, unknown> = {}) => ({
  id: 's1', status: 'PUBLISHED', deletedAt: null, entranceNote: 'Use the side gate', address: '1 Example St', city: 'Springfield', state: 'MI', zip: '49001',
  startDate: new Date(Date.now() - 3600_000), endDate: new Date(Date.now() + 3600_000),
  organizerId: 'org1', organizer: { userId: 'owner', timezone: 'America/Detroit' }, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.organizer.findUnique.mockResolvedValue(null);
  mockPrisma.saleSubscriber.findUnique.mockResolvedValue({ id: 'sub1' });
  mockPrisma.workspaceMember.findFirst.mockImplementation(async ({ where }: any) =>
    where.OR.some((c: any) => c.userId === 'team') ? { id: 'wm1' } : null);
});

const call = async (row: any, user?: any) => {
  mockPrisma.sale.findUnique.mockResolvedValue(row);
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  await getApproachNotes({ params: { saleId: 's1' }, user } as any, res);
  return res;
};

describe('getApproachNotes', () => {
  it('a published sale: a shopper who saved it gets the notes', async () => {
    const res = await call(sale(), { id: 'shopper', role: 'USER' });
    expect(res.json.mock.calls[0][0].entranceNote).toBe('Use the side gate');
  });

  it('a draft or deleted sale: the same 404 as a missing one, signed in or not', async () => {
    const missing = await call(null);
    for (const row of [sale({ status: 'DRAFT' }), sale({ deletedAt: new Date() })]) {
      for (const user of [undefined, { id: 'shopper', role: 'USER' }]) {
        const res = await call(row, user);
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json.mock.calls[0][0]).toEqual(missing.json.mock.calls[0][0]);
      }
    }
  });

  it('a draft sale: the owner, their team and admin see it', async () => {
    for (const user of [{ id: 'owner', role: 'ORGANIZER' }, { id: 'team', role: 'USER' }, { id: 'admin', role: 'ADMIN' }]) {
      const res = await call(sale({ status: 'DRAFT' }), user);
      expect(res.json.mock.calls[0][0].entranceNote).toBe('Use the side gate');
    }
    expect(mockPrisma.saleSubscriber.findUnique).not.toHaveBeenCalled();
  });
});
