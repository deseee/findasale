/**
 * A repeat QR scan by someone already checked in today still puts them in the line if they have no place
 * (2026-12-29). Source-level wiring check plus the shared rule, with no database.
 */
import fs from 'fs';
import path from 'path';

const mockPrisma: any = {};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));

import { ensureInLine, lineDay } from '../lib/lineQueue';

const sale = { startDate: new Date('2026-09-30T14:00:00Z'), endDate: new Date('2026-10-02T22:00:00Z') };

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
    expect(repeat).toContain('joinLineOnCheckin(saleId, userId, sale)');
    expect(repeat).toContain('queuePosition');
  });
});

describe('ensureInLine', () => {
  const day = lineDay(sale, 'America/Chicago', new Date('2026-09-30T18:00:00Z'));
  it('adds a missing shopper at the end and leaves an existing place alone', async () => {
    const rows = [{ id: '1', userId: 'a', position: 4, status: 'WAITING' }];
    expect((await ensureInLine(tx(rows), 's1', 'b', day)).entry.position).toBe(5);
    const again = await ensureInLine(tx(rows), 's1', 'a', day);
    expect(again).toMatchObject({ added: false, entry: { position: 4 } });
  });
  it('keeps NOTIFIED and same-day ENTERED; a shopper who left goes to the end', async () => {
    const rows = [
      { id: '1', userId: 'a', position: 1, status: 'NOTIFIED', updatedAt: new Date('2026-09-30T15:00:00Z') },
      { id: '2', userId: 'b', position: 2, status: 'ENTERED', updatedAt: new Date('2026-09-30T15:00:00Z') },
      { id: '3', userId: 'c', position: 3, status: 'CANCELLED', updatedAt: new Date('2026-09-30T15:00:00Z') },
    ];
    expect((await ensureInLine(tx(rows), 's1', 'a', day)).added).toBe(false);
    expect((await ensureInLine(tx(rows), 's1', 'b', day)).added).toBe(false);
    expect((await ensureInLine(tx(rows), 's1', 'c', day)).entry).toMatchObject({ position: 4, status: 'WAITING' });
  });
  it('reads the day in the sale zone and treats day-only dates as calendar days', () => {
    const dayOnly = { startDate: '2026-09-30T00:00:00Z', endDate: '2026-10-02T23:59:59Z' };
    const firstMorning = lineDay(dayOnly, 'America/Chicago', new Date('2026-09-30T15:00:00Z'));
    expect(firstMorning.isFromEarlierDay(new Date('2026-09-29T15:00:00Z'))).toBe(false);
    const secondDay = lineDay(dayOnly, 'America/Chicago', new Date('2026-10-01T15:00:00Z'));
    expect(secondDay.isFromEarlierDay(new Date('2026-09-30T15:00:00Z'))).toBe(true);
    expect(secondDay.isToday(new Date('2026-10-02T03:00:00Z'))).toBe(true); // 10 PM CDT on Oct 1
  });
});
