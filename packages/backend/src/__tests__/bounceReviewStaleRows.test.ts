/**
 * reclassifyBounces (2026-12-29): suppression rows whose bounce message no longer exists are marked reviewed, so the boot check
 * stops finding the same rows on every deploy. Only after the mailbox was really read, and without touching any field that
 * decides whether an address is blocked.
 */
const mockSearch = jest.fn();
const mockFetchOne = jest.fn();
const mockConnect = jest.fn();
jest.mock('googleapis', () => ({ google: {} }));
jest.mock('mailparser', () => ({ simpleParser: jest.fn(async (source: any) => source) }));
jest.mock('imapflow', () => ({
  ImapFlow: jest.fn(() => ({
    connect: () => mockConnect(),
    getMailboxLock: async () => ({ release: () => undefined }),
    list: async () => [],
    search: (...a: unknown[]) => mockSearch(...a),
    fetchOne: (...a: unknown[]) => mockFetchOne(...a),
    logout: async () => undefined,
    close: () => undefined,
  })),
}));
jest.mock('../lib/prisma', () => ({ prisma: { emailSuppression: { updateMany: jest.fn(), findUnique: jest.fn() } } }));

import { prisma } from '../lib/prisma';
import { bounceSuppressService } from '../services/bounceSuppressService';
import { suppressionService } from '../services/suppressionService';

const db = prisma as any;
const DAY = 24 * 60 * 60 * 1000;
const env = { ...process.env };
/** The "mark reviewed" writes; the per-message ones match on emailAddress. */
const reviewCalls = () => db.emailSuppression.updateMany.mock.calls.map((c: any[]) => c[0]).filter((a: any) => !a.where.emailAddress);
const bounceMessage = { source: { headerLines: [{ key: 'x-failed-recipients', line: 'X-Failed-Recipients: gone@shop.co' }], text: 'user unknown 5.1.1' } };

beforeEach(() => {
  process.env.GMAIL_BOUNCE_IMAP_USER = 'user';
  process.env.GMAIL_BOUNCE_IMAP_APP_PASSWORD = 'pass';
  mockConnect.mockReset().mockResolvedValue(undefined);
  mockSearch.mockReset().mockResolvedValue([]);
  mockFetchOne.mockReset().mockResolvedValue(bounceMessage);
  db.emailSuppression.updateMany.mockReset().mockResolvedValue({ count: 1 });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });

describe('reclassifyBounces marks rows with no message left as reviewed', () => {
  it('after a search that worked and found nothing: old unclassified rows only, keeping a reason that is already there', async () => {
    await bounceSuppressService.reclassifyBounces();
    const [unnamed, named] = reviewCalls();
    expect(unnamed.where).toMatchObject({ classifiedAt: null, suppressionReason: null });
    expect(unnamed.data).toEqual({ classifiedAt: expect.any(Date), suppressionReason: 'UNKNOWN' });
    expect(named.where.classifiedAt).toBeNull();
    expect(named.data).toEqual({ classifiedAt: expect.any(Date) });
    for (const call of [unnamed, named]) {
      expect(Date.now() - call.where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(30 * DAY);
      expect(Date.now() - call.where.suppressedAt.lt.getTime()).toBeGreaterThanOrEqual(30 * DAY);
    }
  });

  it('after a pass that read every message, once those are classified', async () => {
    mockSearch.mockResolvedValue([7]);
    const r = await bounceSuppressService.reclassifyBounces();
    expect(r.errors).toEqual([]);
    expect(db.emailSuppression.updateMany.mock.calls[0][0]).toMatchObject({ where: { emailAddress: 'gone@shop.co' }, data: { bounceCategory: 'DEAD_MAILBOX' } });
    expect(reviewCalls()).toHaveLength(2);
  });

  it.each([
    ['sign-in fails', () => mockConnect.mockRejectedValue(new Error('auth'))],
    ['the search throws', () => mockSearch.mockRejectedValue(new Error('closed'))],
    ['the server refuses the search (imapflow answers false)', () => mockSearch.mockResolvedValue(false)],
    ['a message cannot be read', () => { mockSearch.mockResolvedValue([7, 8]); mockFetchOne.mockResolvedValueOnce(bounceMessage).mockResolvedValueOnce(false); }],
  ])('never when %s', async (_name, arrange) => {
    arrange();
    const r = await bounceSuppressService.reclassifyBounces();
    expect(r.errors).toHaveLength(1);
    expect(reviewCalls()).toEqual([]);
  });

  it('never when the search hit the per-run cap, since more messages may exist', async () => {
    mockSearch.mockResolvedValue(Array.from({ length: 2500 }, (_, i) => i + 1));
    await bounceSuppressService.reclassifyBounces();
    expect(reviewCalls()).toEqual([]);
  });
});

describe('the two fields written cannot block or unblock an address', () => {
  const base = { bounceHard: false, complaintEmail: null, optedOut: null, retryAfter: null, bounceSoftCount: 0 };
  it.each([
    ['nothing set', base],
    ['hard bounce', { ...base, bounceHard: true }],
    ['complaint', { ...base, complaintEmail: new Date() }],
    ['opt-out', { ...base, optedOut: new Date() }],
    ['cooling down', { ...base, retryAfter: new Date(Date.now() + DAY) }],
    ['soft bounces', { ...base, bounceSoftCount: 5 }],
  ])('%s', async (_name, row) => {
    const verdict = async (r: unknown) => {
      db.emailSuppression.findUnique.mockResolvedValue(r);
      return [await suppressionService.isSuppressed('a@shop.co'), await suppressionService.isHardSuppressed('a@shop.co')];
    };
    const before = await verdict({ ...row, classifiedAt: null, suppressionReason: null });
    expect(await verdict({ ...row, classifiedAt: new Date(), suppressionReason: 'UNKNOWN' })).toEqual(before);
  });
});
