// An old sold Facebook listing must not take another unit once the item is listed again (2026-12-26).
const mockPrisma: any = {
  marketplaceListingJob: { findMany: jest.fn() },
  facebookActionLog: { findFirst: jest.fn() },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../services/facebookNativeSaleService', () => ({
  normalizeSaleOrderId: (r: any) => (/^[a-z0-9_-]{4,64}$/.test(String(r ?? '').toLowerCase()) ? String(r).toLowerCase() : null),
  parseSaleOrderId: (m: any) => /\|order:([a-z0-9_-]{4,64})(?:\||$)/.exec(String(m ?? ''))?.[1] ?? null,
}));
import { facebookSoldReportVerdict, parseFacebookSoldDetails } from '../services/facebookSoldReport';

const post = (at: string) => ({ action: 'POST', status: 'POSTED', createdAt: new Date(at), lastErrorMessage: null });
const sold = (at: string, tag = '') => ({ action: 'REMOVE', status: 'REMOVED', createdAt: new Date(at), lastErrorMessage: `sold_on_facebook${tag}` });
const removed = (at: string) => ({ action: 'REMOVE', status: 'REMOVED', createdAt: new Date(at), lastErrorMessage: null });
const verdict = (rows: any[], body: any = {}) => {
  mockPrisma.marketplaceListingJob.findMany.mockResolvedValue(rows);
  return facebookSoldReportVerdict('i1', parseFacebookSoldDetails(body));
};
const RELIST = [post('2026-12-27T16:00:00Z'), sold('2026-12-26T15:49:57Z'), post('2026-09-01T16:00:00Z')];

beforeEach(() => { jest.clearAllMocks(); mockPrisma.facebookActionLog.findFirst.mockResolvedValue(null); });

describe('sold report for an item that sold on Facebook and was listed again', () => {
  it('the old order card is not a new sale, with or without its details', async () => {
    expect(await verdict(RELIST, { orderId: '555501', listedOn: '2026-09-01' })).toBe('older_listing');
    expect(await verdict(RELIST, { listedOn: '2026-09-01' })).toBe('older_listing');
    expect(await verdict(RELIST)).toBe('maybe_older_listing');
  });
  it('a sale of the new listing counts, also on the day it went up', async () => {
    expect(await verdict(RELIST, { orderId: '555502', listedOn: '2026-12-27' })).toBe('count');
    // 9 PM Eastern on Dec 27 is already Dec 28 in UTC
    expect(await verdict([post('2026-12-28T02:00:00Z'), ...RELIST.slice(1)], { listedOn: '2026-12-27' })).toBe('count');
  });
  it('an order already recorded never counts twice, whatever its date', async () => {
    const rows = [post('2026-12-27T16:00:00Z'), sold('2026-12-26T15:49:57Z', '|order:555501'), post('2026-12-26T14:00:00Z')];
    expect(await verdict(rows, { orderId: '555501', listedOn: '2026-12-26' })).toBe('order_already_counted');
    expect(await verdict(rows, { orderId: '555502', listedOn: '2026-12-27' })).toBe('count');
  });
});

describe('other items', () => {
  it('a first sale counts as before, with or without details', async () => {
    expect(await verdict([post('2026-12-01T16:00:00Z')])).toBe('count');
    expect(await verdict([post('2026-12-01T16:00:00Z')], { orderId: '555501', listedOn: '2026-12-01' })).toBe('count');
  });
  it('a live listing that was only matched later may be older than its record', async () => {
    expect(await verdict([post('2026-12-20T16:00:00Z')], { listedOn: '2026-08-01' })).toBe('count');
    expect(await verdict([post('2026-12-20T16:00:00Z'), removed('2026-12-19T16:00:00Z')], { listedOn: '2026-08-01' })).toBe('count');
  });
  it('a listing the extension published itself is newer than an old sold card with the same title', async () => {
    mockPrisma.facebookActionLog.findFirst.mockResolvedValue({ id: 'p1' });
    expect(await verdict([post('2026-12-27T16:00:00Z')], { listedOn: '2026-08-01' })).toBe('older_listing');
    expect(await verdict([post('2026-12-27T16:00:00Z')], { listedOn: '2026-12-27' })).toBe('count');
  });
  it('several sold cards with one title count only for an item that sold here before', async () => {
    expect(await verdict([post('2026-12-01T16:00:00Z')], { listedOn: '2026-12-01', several: true })).toBe('maybe_older_listing');
    expect(await verdict(RELIST, { listedOn: '2026-12-27', several: true })).toBe('count');
  });
  it('without a live listing the sale helper decides', async () => {
    expect(await verdict([sold('2026-12-26T15:49:57Z'), post('2026-09-01T16:00:00Z')])).toBe('count');
    expect(await verdict([])).toBe('count');
  });
});

it('malformed details read as not sent', () => {
  expect(parseFacebookSoldDetails(undefined)).toEqual({ orderId: null, listedOn: null, several: false });
  expect(parseFacebookSoldDetails({ orderId: { a: 1 }, listedOn: '2026-02-31' })).toEqual({ orderId: null, listedOn: null, several: false });
  expect(parseFacebookSoldDetails({ orderId: 'x', listedOn: '9/1' })).toEqual({ orderId: null, listedOn: null, several: false });
});
