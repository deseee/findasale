/**
 * A repeat QR scan by someone already checked in today still puts them in the line if they have no place
 * (2026-12-29). Source-level wiring check plus the shared rule, with no database.
 */
import fs from 'fs';
import path from 'path';

const mockPrisma: any = {};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));

import { ensureInLine, lineWindows, LineSession } from '../lib/lineQueue';

const tx = (rows: any[]) =>
  ({
    lineEntry: {
      findUnique: async ({ where }: any) => rows.find((r) => r.userId === where.saleId_userId.userId) ?? null,
      findMany: async () => [...rows],
      create: async ({ data }: any) => (rows.push({ id: `n${rows.length}`, ...data }), data),
      update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data),
    },
  }) as any;

describe('checkInToSale line wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '../controllers/saleController.ts'), 'utf8');
  const body = src.slice(src.indexOf('export const checkInToSale'));
  it('joins the line on the already-checked-in path too', () => {
    const repeat = body.slice(body.indexOf('if (todayCheckin)'), body.indexOf("message: 'Already checked in today'"));
    expect(repeat).toContain('joinLineOnCheckin(saleId, userId, sale, ');
    expect(repeat).toContain('queuePosition');
  });
  it('puts nobody in line unless the sale may have one and the organizer opened it', () => {
    const helper = src.slice(src.indexOf('const joinLineOnCheckin'), src.indexOf('export const checkInToSale'));
    expect(helper).toContain('lineJoinBlock(sale, sale.organizer)');
    expect(helper).toContain('joinOpenLine(sale, sale.organizer?.timezone, userId, mayJoin)');
    expect(helper).toContain('isSaleLocked(sale.publishedAt');
  });
});

describe('ensureInLine', () => {
  const openedAt = new Date('2026-09-30T14:00:00Z');
  const line = {
    isCurrent: (e: any) => !e.updatedAt || e.updatedAt >= openedAt,
    current: <T extends { updatedAt?: any }>(rows: T[]) => rows.filter((e) => !e.updatedAt || e.updatedAt >= openedAt),
  } as LineSession;
  it('adds a missing shopper at the end and leaves an existing place alone', async () => {
    const rows = [{ id: '1', userId: 'a', position: 4, status: 'WAITING' }];
    expect((await ensureInLine(tx(rows), 's1', 'b', line)).entry.position).toBe(5);
    const again = await ensureInLine(tx(rows), 's1', 'a', line);
    expect(again).toMatchObject({ added: false, entry: { position: 4 } });
  });
  it('keeps NOTIFIED and ENTERED from this line; a shopper who left goes to the end', async () => {
    const rows = [
      { id: '1', userId: 'a', position: 1, status: 'NOTIFIED', updatedAt: new Date('2026-09-30T15:00:00Z') },
      { id: '2', userId: 'b', position: 2, status: 'ENTERED', updatedAt: new Date('2026-09-30T15:00:00Z') },
      { id: '3', userId: 'c', position: 3, status: 'CANCELLED', updatedAt: new Date('2026-09-30T15:00:00Z') },
    ];
    expect((await ensureInLine(tx(rows), 's1', 'a', line)).added).toBe(false);
    expect((await ensureInLine(tx(rows), 's1', 'b', line)).added).toBe(false);
    expect((await ensureInLine(tx(rows), 's1', 'c', line)).entry).toMatchObject({ position: 4, status: 'WAITING' });
  });
});

describe('lineWindows', () => {
  const ends = (sale: any) =>
    lineWindows(sale, 'America/Chicago', new Date('2026-09-30T18:00:00Z')).map((w) => w.endsAt.toISOString());
  it('uses daily hours, keeps overnight days whole and treats day-only dates as calendar days', () => {
    expect(ends({ startDate: '2026-09-30T14:00:00Z', endDate: '2026-10-01T22:00:00Z' })).toEqual([
      '2026-09-30T22:00:00.000Z',
      '2026-10-01T22:00:00.000Z',
    ]);
    // 6 PM to 2 AM, two nights.
    expect(ends({ startDate: '2026-09-30T23:00:00Z', endDate: '2026-10-02T07:00:00Z' })).toEqual([
      '2026-10-01T07:00:00.000Z',
      '2026-10-02T07:00:00.000Z',
    ]);
    expect(ends({ startDate: '2026-09-30T00:00:00Z', endDate: '2026-09-30T23:59:59Z' })).toEqual([
      '2026-10-01T05:00:00.000Z',
    ]);
  });
});
