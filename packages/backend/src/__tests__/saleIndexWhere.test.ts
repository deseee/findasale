jest.mock('../lib/prisma', () => ({ prisma: { sale: { groupBy: jest.fn() } } }));
jest.mock('../lib/redis', () => ({ redis: { get: jest.fn(), setex: jest.fn() } }));

import { prisma } from '../lib/prisma';
import { redis } from '../lib/redis';
import { buildIndexSaleWhere, getMetroIndex } from '../controllers/indexController';
import { gsfEndOfSaleDay } from '../services/scraper/sources/garageSaleFinder';

describe('Weekend Sale Index filter', () => {
  const now = new Date('2026-12-05T20:51:00Z'); // a Saturday, sales already under way

  it('counts sales that have not ended, including ones in progress, and skips venues', () => {
    const where = buildIndexSaleWhere(now);
    expect(where.endDate).toEqual({ gte: now });
    expect(where).not.toHaveProperty('startDate');
    expect(where.isOngoing).toBe(false);
    expect(where.saleType).toEqual({ notIn: ['RETAIL'] });
  });

  it('getMetroIndex queries with that filter and buckets the rows', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);
    (prisma.sale.groupBy as unknown as jest.Mock).mockResolvedValue([
      { city: 'Tucson', state: 'AZ', saleType: 'YARD', _count: { _all: 2 } },
      { city: 'Toronto', state: 'ON', saleType: 'ESTATE', _count: { _all: 5 } },
    ]);
    const res: any = { setHeader: jest.fn(), type: jest.fn().mockReturnThis(), send: jest.fn() };

    await getMetroIndex({} as any, res);

    const arg = (prisma.sale.groupBy as unknown as jest.Mock).mock.calls[0][0];
    expect(arg.where.endDate.gte).toBeInstanceOf(Date);
    expect(arg.where.startDate).toBeUndefined();
    const body = JSON.parse(res.send.mock.calls[0][0]);
    expect(body).toMatchObject({ metroCount: 1, totalSales: 2 });
    expect(body.metros[0].breakdown.yard).toBe(2);
  });
});

describe('gsfEndOfSaleDay', () => {
  it('moves a date-only end date to the end of that day', () => {
    expect(gsfEndOfSaleDay(new Date('2026-12-05T00:00:00Z')).toISOString()).toBe('2026-12-05T23:59:59.000Z');
  });

  it('keeps an end date that has a time', () => {
    const end = new Date('2026-12-05T21:00:00Z');
    expect(gsfEndOfSaleDay(end)).toBe(end);
  });
});
