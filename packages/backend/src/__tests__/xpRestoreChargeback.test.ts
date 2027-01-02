/**
 * xpService.restoreChargebackXp (2026-09-30): reverses a chargeback XP claw-back after a WON dispute, through the
 * existing PointsTransaction ledger. Prisma is a jest mock with an in-memory ledger.
 */
const ledger: Array<{ userId: string; type: string; points: number; purchaseId: string | null; description?: string }> = [];
const guildXp: Record<string, number> = { u1: 100 };
const lifetime: Record<string, number> = { u1: 100 };
let mockInTransaction = false;
const mockWrites: Array<{ what: string; inTransaction: boolean }> = [];
jest.mock('../lib/prisma', () => {
  const prisma: any = {
    $transaction: jest.fn(async (fn: any) => {
      mockInTransaction = true;
      try { return await fn(prisma); } finally { mockInTransaction = false; }
    }),
    $executeRaw: jest.fn(),
    pointsTransaction: {
      findMany: jest.fn(async ({ where }: any) =>
        ledger.filter((l) => l.userId === where.userId && l.purchaseId === where.purchaseId && (!where.type || where.type.in.includes(l.type)))),
      create: jest.fn(async ({ data }: any) => {
        mockWrites.push({ what: 'ledger', inTransaction: mockInTransaction });
        ledger.push(data);
        return data;
      }),
      aggregate: jest.fn(async () => ({ _sum: { points: 0 } })), // what the member earned, for their rank
    },
    user: {
      update: jest.fn(async ({ where, data }: any) => {
        const move = (change: any) => (change?.increment ?? 0) - (change?.decrement ?? 0);
        guildXp[where.id] += move(data.guildXp);
        lifetime[where.id] += move(data.lifetimeXpEarned);
        mockWrites.push({ what: 'user', inTransaction: mockInTransaction });
        return { lifetimeXpEarned: lifetime[where.id] };
      }),
      updateMany: jest.fn(),
    },
  };
  return { prisma };
});

import { prisma } from '../lib/prisma';
import { clawBackChargebackXp, restoreChargebackXp } from '../services/xpService';

const db: any = prisma;

beforeEach(() => {
  ledger.length = 0;
  guildXp.u1 = 100;
  lifetime.u1 = 100;
  mockWrites.length = 0;
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

describe('restoreChargebackXp', () => {
  it('adds back exactly the clawed-back XP and writes a CHARGEBACK_XP_RESTORE ledger row tagged with the dispute', async () => {
    ledger.push({ userId: 'u1', type: 'CHARGEBACK_XP_CLAWBACK', points: -30, purchaseId: 'p1' });
    const restored = await restoreChargebackXp('p1', 'u1', 'disp_9');
    expect(restored).toBe(30);
    expect(guildXp.u1).toBe(130);
    const row = ledger[ledger.length - 1];
    expect(row).toMatchObject({ userId: 'u1', type: 'CHARGEBACK_XP_RESTORE', points: 30, purchaseId: 'p1' });
    expect(row.description).toContain('disp_9');
    // In one transaction, or a retry after a failed ledger row would restore the XP twice
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(mockWrites).toEqual([{ what: 'user', inTransaction: true }, { what: 'ledger', inTransaction: true }]);
  });

  it('fails when the ledger row cannot be written, so the transaction gives no XP back and the webhook retries', async () => {
    ledger.push({ userId: 'u1', type: 'CHARGEBACK_XP_CLAWBACK', points: -30, purchaseId: 'p1' });
    db.pointsTransaction.create.mockRejectedValueOnce(new Error('ledger is down'));
    await expect(restoreChargebackXp('p1', 'u1', 'disp_9')).rejects.toThrow('ledger is down');
  });

  it('is idempotent: a second call finds nothing left to restore', async () => {
    ledger.push({ userId: 'u1', type: 'CHARGEBACK_XP_CLAWBACK', points: -30, purchaseId: 'p1' });
    await restoreChargebackXp('p1', 'u1', 'disp_9');
    expect(await restoreChargebackXp('p1', 'u1', 'disp_9')).toBe(0);
    expect(guildXp.u1).toBe(130);
    expect(ledger.filter((l) => l.type === 'CHARGEBACK_XP_RESTORE')).toHaveLength(1);
  });

  it('restores nothing when no XP was clawed back for the purchase', async () => {
    expect(await restoreChargebackXp('p2', 'u1', 'disp_9')).toBe(0);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(ledger).toHaveLength(0);
  });

  it('only counts the clawback rows of this purchase and user', async () => {
    ledger.push({ userId: 'u1', type: 'CHARGEBACK_XP_CLAWBACK', points: -30, purchaseId: 'other' });
    ledger.push({ userId: 'u2', type: 'CHARGEBACK_XP_CLAWBACK', points: -99, purchaseId: 'p1' });
    expect(await restoreChargebackXp('p1', 'u1', 'disp_9')).toBe(0);
  });
});

describe('claw-back and lifetime XP', () => {
  const award = (points: number) => ledger.push({ userId: 'u1', type: 'PURCHASE_COMPLETED', points, purchaseId: 'p1' });

  it('takes the disputed XP out of the balance and the lifetime total, and a won dispute puts exactly that back', async () => {
    award(30);
    expect(await clawBackChargebackXp('p1', 'u1')).toBe(30);
    expect([guildXp.u1, lifetime.u1]).toEqual([70, 70]);
    expect(await restoreChargebackXp('p1', 'u1', 'disp_9')).toBe(30);
    expect([guildXp.u1, lifetime.u1]).toEqual([100, 100]);
  });

  it('never takes the lifetime total below 0, and restores only what it took', async () => {
    award(30);
    lifetime.u1 = 12;
    await clawBackChargebackXp('p1', 'u1');
    expect([guildXp.u1, lifetime.u1]).toEqual([70, 0]);
    await restoreChargebackXp('p1', 'u1', 'disp_9');
    expect([guildXp.u1, lifetime.u1]).toEqual([100, 12]);
  });

  it('adds no lifetime XP for an older claw-back that never took any', async () => {
    ledger.push({ userId: 'u1', type: 'CHARGEBACK_XP_CLAWBACK', points: -30, purchaseId: 'p1', description: 'Chargeback dispute: XP reversed from purchase p1' });
    expect(await restoreChargebackXp('p1', 'u1', 'disp_9')).toBe(30);
    expect([guildXp.u1, lifetime.u1]).toEqual([130, 100]);
  });

  it('a second claw-back finds nothing left, and never touches the rank', async () => {
    award(30);
    lifetime.u1 = 50000;
    await clawBackChargebackXp('p1', 'u1');
    expect(await clawBackChargebackXp('p1', 'u1')).toBe(0);
    expect(guildXp.u1).toBe(70);
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.user.update.mock.calls.every((c: any[]) => !('explorerRank' in c[0].data))).toBe(true);
  });
});
