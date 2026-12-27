/**
 * POST /api/points/track-visit: page-visit XP is awarded for a live sale, once per member and sale, within the daily and
 * monthly visit limits that POST /api/sales/:id/visit uses. Prisma and the XP service are mocks.
 */
jest.mock('../lib/prisma', () => ({
  prisma: {
    sale: { findFirst: jest.fn() },
    pointsTransaction: { findFirst: jest.fn(), count: jest.fn(), aggregate: jest.fn() },
  },
}));
jest.mock('../services/xpService', () => ({
  awardXp: jest.fn(),
  XP_AWARDS: { VISIT: 5 },
  VISIT_XP_LIMITS: { salesPerDay: 2, xpPerMonth: 100 },
}));
jest.mock('../services/referralTrancheService', () => ({ referralTrancheService: { recordSaleVisit: jest.fn().mockResolvedValue(undefined) } }));

import { prisma } from '../lib/prisma';
import { awardXp } from '../services/xpService';
import { trackSaleVisit } from '../controllers/pointsController';

const db: any = prisma;
const award = awardXp as unknown as jest.Mock;

async function visit(user: { id: string } | undefined = { id: 'u1' }, body: Record<string, unknown> = { saleId: 'sale_1' }) {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await trackSaleVisit({ user, body } as any, res);
  return { code: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
}

beforeEach(() => {
  jest.clearAllMocks();
  db.sale.findFirst.mockResolvedValue({ id: 'sale_1' });
  db.pointsTransaction.findFirst.mockResolvedValue(null);
  db.pointsTransaction.count.mockResolvedValue(0);
  db.pointsTransaction.aggregate.mockResolvedValue({ _sum: { points: null } });
  award.mockResolvedValue({ xpAwarded: 5, newXp: 5, newRank: 'INITIATE', rankIncreased: false });
});

describe('trackSaleVisit', () => {
  it('awards XP for a first visit to a published sale, keyed to the member and the sale', async () => {
    const out = await visit();
    expect(out).toEqual({ code: 200, body: expect.objectContaining({ xpAwarded: 5 }) });
    expect(db.sale.findFirst.mock.calls[0][0].where).toEqual({ id: 'sale_1', status: 'PUBLISHED', deletedAt: null });
    expect(award).toHaveBeenCalledWith('u1', 'VISIT', 5, expect.objectContaining({ saleId: 'sale_1', idempotencyKey: 'VISIT:u1:sale_1' }));
  });

  it('awards nothing for a sale that does not exist or is not published', async () => {
    db.sale.findFirst.mockResolvedValue(null);
    expect(await visit()).toEqual({ code: 200, body: expect.objectContaining({ xpAwarded: 0 }) });
    expect(award).not.toHaveBeenCalled();
  });

  it('awards nothing for a second visit to the same sale', async () => {
    db.pointsTransaction.findFirst.mockResolvedValue({ id: 'pt_1' });
    expect((await visit()).body).toEqual(expect.objectContaining({ xpAwarded: 0, alreadyVisited: true }));
    expect(award).not.toHaveBeenCalled();
  });

  it('stops at the daily and the monthly limit', async () => {
    db.pointsTransaction.count.mockResolvedValue(2);
    expect((await visit()).body.xpAwarded).toBe(0);
    db.pointsTransaction.count.mockResolvedValue(0);
    db.pointsTransaction.aggregate.mockResolvedValue({ _sum: { points: 100 } });
    expect((await visit()).body.xpAwarded).toBe(0);
    expect(award).not.toHaveBeenCalled();
  });

  it('answers a signed-out visitor without awarding, and 400 without a sale id', async () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    await trackSaleVisit({ body: { saleId: 'sale_1' } } as any, res);
    expect(res.json.mock.calls[0][0]).toEqual(expect.objectContaining({ xpAwarded: 0, authenticated: false }));
    expect((await visit({ id: 'u1' }, {})).code).toBe(400);
    expect(award).not.toHaveBeenCalled();
  });
});
