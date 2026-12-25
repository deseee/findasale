/**
 * Pacing for the extension's Facebook actions: server permits and item claims, daytime sittings and the daily number,
 * removals first, renewal failure back-off, the auto-reply daily cap, and the pause. In-memory fake database, synthetic
 * data, no network.
 */
type Row = Record<string, any>;
const mockPacing = new Map<string, Row>();
let mockLog: Row[] = [];
let mockOrganizer: Row;
let mockItems: Row[] = [];
let mockJobs: Row[] = [];
let mockSeq = 0;

const mockMatches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return (v as Row[]).some((w) => mockMatches(row, w));
  const x = row[k];
  if (v === null || typeof v !== 'object') return x === v;
  if (v instanceof Date) return !!x && x.getTime() === v.getTime();
  if ('in' in v) return v.in.includes(x);
  if ('gte' in v) return x >= v.gte;
  if ('not' in v) return x !== v.not;
  if ('lt' in v) return x < v.lt;
  return true;
});
const mockBlank = (organizerId: string): Row => ({ organizerId, dailyActionCap: null, dailyReplyCap: null, dailyPublishCap: null, publishBatchSize: null, publishBatchLeft: 0, publishBatchStartedAt: null, publishLastAt: null, publishNextAt: null, nextAllowedAt: null, groupLeft: 0, replyDay: null, replyCount: 0, removalsPendingAt: null });
const mockApply = (row: Row, data: Row) => Object.entries(data).forEach(([k, v]: [string, any]) => { row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v; });

jest.mock('../lib/prisma', () => ({
  prisma: {
    organizerFacebookPacing: {
      findUnique: async ({ where }: any) => mockPacing.get(where.organizerId) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const have = mockPacing.get(where.organizerId);
        if (have) { mockApply(have, update); return { ...have }; }
        const row = { ...mockBlank(where.organizerId), ...create };
        mockPacing.set(where.organizerId, row);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        const row = mockPacing.get(where.organizerId);
        if (!row || !mockMatches(row, where)) return { count: 0 };
        mockApply(row, data);
        return { count: 1 };
      },
    },
    facebookActionLog: {
      create: async ({ data }: any) => { mockLog.push({ id: 'l' + (mockSeq += 1), createdAt: new Date(), reason: null, browserId: null, ...data }); },
      count: async ({ where }: any) => mockLog.filter((r) => mockMatches(r, where)).length,
      findFirst: async ({ where }: any) => mockLog.filter((r) => mockMatches(r, where)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null,
      findMany: async ({ where }: any) => mockLog.filter((r) => mockMatches(r, where)),
      updateMany: async ({ where, data }: any) => { const rows = mockLog.filter((r) => mockMatches(r, where)); rows.forEach((r) => mockApply(r, data)); return { count: rows.length }; },
    },
    organizer: { findUnique: async () => mockOrganizer },
    item: {
      findMany: async () => mockItems,
      findFirst: async ({ where }: any) => mockItems.find((i) => i.id === where.id) ?? null,
    },
    marketplaceListingJob: { findMany: async () => mockJobs },
    pendingListingRemoval: { findFirst: async () => null },
  },
}));
jest.mock('../services/facebookNativeSaleService', () => ({ commitFacebookNativeSale: jest.fn() }));
jest.mock('../services/messageAutosendService', () => ({ decideMessageAutosend: jest.fn(async () => ({ category: 'availability', decision: 'AUTOSENT_AVAILABLE', autosend: true, replyText: 'Yes' })) }));
jest.mock('../services/itemKitListing', () => ({ ...jest.requireActual('../services/itemKitListing'), organizerListableScope: () => [] }));
jest.mock('../utils/cloudinaryWatermark', () => ({ getWatermarkedUrlWithQR: (u: string) => u, ensureQrCodeAsset: jest.fn() }));
jest.mock('../controllers/ebayController', () => ({ applyNeverShippableOverride: jest.fn(), computeEffectivePackageWeight: jest.fn() }));

import * as pacing from '../services/facebookPacing';
import { commitFacebookNativeSale } from '../services/facebookNativeSaleService';
import { getPendingRenewals, requestFacebookPermit, reportRenewalFailed, decideMessageAutosendForItem, markItemSoldOnFacebook } from '../controllers/extensionController';

// 10:00 in Detroit (UTC-5 in December).
const MORNING = new Date('2026-12-28T15:00:00Z');
const later = (ms: number, from: Date = MORNING) => new Date(from.getTime() + ms);
const permit = (itemId: string, now: Date, extra: Partial<Parameters<typeof pacing.requestPermit>[0]> = {}) =>
  pacing.requestPermit({ organizerId: 'o1', timezone: null, itemId, action: 'REMOVE', browserId: 'b1', now, ...extra });
const mkRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
};
const call = async (fn: any, id: string, body: Row = {}) => {
  const res = mkRes();
  await fn({ user: { id: 'u1' }, params: { id }, body, query: {} }, res);
  return res.body;
};
const listed = (id: string, postedDaysAgo = 20) => {
  mockItems.push({ id, title: 'Item ' + id, saleId: 's1', category: 'Home', ebayCategoryName: null, ebayCategoryId: null, price: 5 });
  mockJobs.push({ itemId: id, platform: 'FACEBOOK', action: 'POST', status: 'POSTED', remoteListingId: null, syncedQuantity: null,
    createdAt: new Date(Date.now() - postedDaysAgo * 86400000), renewDueAt: new Date(Date.now() - 86400000), lastAttemptAt: null, lastErrorMessage: null });
};

beforeEach(() => {
  mockPacing.clear(); mockLog = []; mockItems = []; mockJobs = [];
  mockOrganizer = { id: 'o1', userId: 'u1', timezone: null, pausedMarketplaces: [], autosendPriceAvailabilityEnabled: true };
  (commitFacebookNativeSale as jest.Mock).mockReset();
});

describe('server permits', () => {
  it('refuses overnight and allows daytime in the organizer time zone', async () => {
    expect(await permit('a', new Date('2026-12-28T04:00:00Z'))).toMatchObject({ granted: false, reason: 'night', retryAfterMs: 10 * 3600000 });
    expect((await permit('a', MORNING)).granted).toBe(true);
    mockPacing.clear(); mockLog = [];
    expect((await permit('a', MORNING, { timezone: 'America/Los_Angeles' }))).toMatchObject({ granted: false, reason: 'night' });
  });

  it('spaces permits unevenly, takes a long break after a sitting of 25 to 30', async () => {
    let now = MORNING;
    const gaps: number[] = [];
    for (let i = 0; i < 80; i++) {
      expect((await permit('i' + i, now)).granted).toBe(true);
      expect(await permit('x' + i, now)).toMatchObject({ granted: false, reason: 'gap' }); // no burst
      const next = mockPacing.get('o1')!.nextAllowedAt as Date;
      gaps.push(next.getTime() - now.getTime());
      now = next;
    }
    const breaks = gaps.map((g, i) => (g >= pacing.BREAK_MS[0] ? i : -1)).filter((i) => i >= 0);
    expect(breaks.length).toBeGreaterThanOrEqual(2);
    expect(breaks[0] + 1).toBeGreaterThanOrEqual(25);
    expect(breaks[0] + 1).toBeLessThanOrEqual(30);
    const inside = gaps.filter((g) => g < pacing.BREAK_MS[0]);
    expect(Math.min(...inside)).toBeGreaterThanOrEqual(pacing.GAP_MS[0]);
    expect(Math.max(...inside)).toBeLessThanOrEqual(pacing.GAP_MS[1]);
    expect(new Set(inside).size).toBeGreaterThan(20);
  });

  it('clears 153 actions within one day, never past the daily number or 9pm', async () => {
    let now = new Date('2026-12-28T14:00:00Z'); // 09:00 Detroit
    let done = 0;
    for (let guard = 0; guard < 2000 && done < 153; guard++) {
      const r = await permit('i' + done, now);
      if (r.granted === true) { done += 1; now = later(20000, now); continue; }
      // short waits happen on the page, longer ones on the next-sitting alarm (30s slack)
      now = later(r.retryAfterMs + 30000, now);
    }
    expect(done).toBe(153);
    expect(now.getTime()).toBeLessThan(new Date('2026-12-29T02:00:00Z').getTime()); // 21:00 Detroit
    mockPacing.get('o1')!.dailyActionCap = 153;
    mockPacing.get('o1')!.nextAllowedAt = null;
    expect(await permit('z', now)).toMatchObject({ granted: false, reason: 'daily_cap' });
  });

  it('claims the item for one browser, and lets that browser finish its removal', async () => {
    expect((await permit('a', MORNING)).granted).toBe(true);
    expect(await permit('a', later(120000), { browserId: 'b2' })).toMatchObject({ granted: false, reason: 'claimed_elsewhere' });
    expect(await permit('a', later(120000))).toMatchObject({ granted: false, reason: 'recently_tried' });
    expect((await permit('a', later(1000), { step: 'continue' })).granted).toBe(true);
    expect((await permit('a', later(1000), { step: 'continue', browserId: 'b2' })).granted).toBe(false);
    expect(mockLog).toHaveLength(1);
  });

  it('puts removals before renewals', async () => {
    await pacing.noteRemovalsPending('o1', true, MORNING);
    expect(await permit('a', MORNING, { action: 'RENEW' })).toMatchObject({ granted: false, reason: 'removals_first' });
    expect((await permit('b', MORNING)).granted).toBe(true);
    await pacing.noteRemovalsPending('o1', false, MORNING);
    expect((await permit('a', later(3600000), { action: 'RENEW' })).granted).toBe(true);
  });

  it('endpoint: nothing while paused, not for another account, renewals only for due items', async () => {
    listed('a');
    expect(await call(requestFacebookPermit, 'nope', { action: 'REMOVE', browserId: 'b1' })).toEqual({ message: 'Item not found' });
    mockItems.push({ id: 'undue', title: 'U', saleId: 's1' });
    expect(await call(requestFacebookPermit, 'undue', { action: 'RENEW', browserId: 'b1' })).toMatchObject({ granted: false, reason: 'not_due' });
    mockOrganizer.pausedMarketplaces = ['FACEBOOK'];
    expect(await call(requestFacebookPermit, 'a', { action: 'RENEW', browserId: 'b1' })).toMatchObject({ granted: false, reason: 'paused' });
    expect(mockLog).toHaveLength(0);
  });
});

describe('failed renewals', () => {
  const due = async () => {
    const res = mkRes();
    await getPendingRenewals({ user: { id: 'u1' }, query: {} } as any, res);
    return res.body;
  };

  it('backs a failed item off 7 days without holding up the others, and stops after 3', async () => {
    listed('a'); listed('b');
    await call(reportRenewalFailed, 'a', { reason: 'No Renew button' });
    await call(reportRenewalFailed, 'a', { reason: 'No Renew button' }); // same attempt reported twice
    expect(mockLog).toHaveLength(1);
    expect((await due()).items.map((i: any) => i.id)).toEqual(['b']);

    mockLog[0].createdAt = new Date(Date.now() - 8 * 86400000);
    expect((await due()).items.map((i: any) => i.id)).toEqual(['b', 'a']); // retried, behind the ones that have not failed

    for (const days of [15, 9]) mockLog.push({ id: 'x' + days, organizerId: 'o1', itemId: 'a', action: 'RENEW', permitted: true, outcome: 'FAILED', reason: 'ambiguous title', createdAt: new Date(Date.now() - days * 86400000) });
    const out = await due();
    expect(out.items.map((i: any) => i.id)).toEqual(['b']);
    expect(out.needsManualReview).toEqual([expect.objectContaining({ id: 'a', failures: 3 })]);

    await pacing.clearRenewalFailures('o1', 'a');
    expect((await due()).items.map((i: any) => i.id)).toContain('a');
  });

  it('returns an item due on Craigslist and Facebook once for each, even when Craigslist is due first', async () => {
    listed('a');
    mockJobs.push({ ...mockJobs[0], platform: 'CRAIGSLIST', renewDueAt: new Date(Date.now() - 2 * 86400000) });
    expect((await due()).items.map((i: any) => i.platform)).toEqual(['CRAIGSLIST', 'FACEBOOK']);
  });

  it('counts a permit that never reported a result, and a success resets the count', () => {
    const row = (outcome: string, ago: number) => ({ id: outcome + ago, itemId: 'a', action: 'RENEW', browserId: 'b1', permitted: true, outcome, reason: null, createdAt: new Date(Date.now() - ago) });
    expect(pacing.renewalFailureState([row('PERMITTED', 3600000)], null)).toMatchObject({ failures: 1, reason: 'no_result' });
    expect(pacing.renewalFailureState([row('PERMITTED', 1000)], null).failures).toBe(0);
    expect(pacing.renewalFailureState([row('FAILED', 9000000), row('OK', 5000000)], null).failures).toBe(0);
  });
});

describe('auto-replies and sold reports', () => {
  beforeEach(() => listed('a'));
  const decide = () => call(decideMessageAutosendForItem, 'a', { messageText: 'Is this available?' });

  it('gives no suggestion and no send while paused', async () => {
    mockOrganizer.pausedMarketplaces = ['FACEBOOK'];
    expect(await decide()).toMatchObject({ autosend: false, replyText: null, paused: true });
  });

  it('stops sending at the daily cap (default 20) and counts again the next day', async () => {
    for (let i = 0; i < 20; i++) expect((await decide()).autosend).toBe(true);
    expect(await decide()).toMatchObject({ autosend: false, capped: true, replyText: 'Yes' });
    mockPacing.get('o1')!.replyDay = '2000-01-01';
    expect((await decide()).autosend).toBe(true);
    mockPacing.get('o1')!.dailyReplyCap = 0;
    expect((await decide()).autosend).toBe(false);
  });

  it('ignores a sold-on-Facebook report while paused', async () => {
    mockOrganizer.pausedMarketplaces = ['FACEBOOK'];
    expect(await call(markItemSoldOnFacebook, 'a')).toEqual({ ok: true, ignored: 'paused' });
    expect(commitFacebookNativeSale).not.toHaveBeenCalled();
  });
});

describe('settings input', () => {
  it('accepts only the two limits, within range', () => {
    expect(pacing.parsePacingPatch({ dailyActionCap: 100 })).toEqual({ ok: true, data: { dailyActionCap: 100 } });
    expect(pacing.parsePacingPatch({ dailyReplyCap: 0 }).ok).toBe(true);
    for (const bad of [{ dailyActionCap: 0 }, { dailyActionCap: 5000 }, { dailyActionCap: '9' }, { organizerId: 'o2' }, {}, null]) {
      expect(pacing.parsePacingPatch(bad).ok).toBe(false);
    }
  });
});

describe('new listings per day', () => {
  const tz = 'America/Detroit';
  const list = async (itemId: string, now: Date, browserId = 'b1') => {
    const slot = await pacing.takePublishSlot('o1', tz, itemId, now);
    if (slot.ok) await pacing.recordPublish('o1', itemId, browserId, now);
    return slot;
  };

  it('allows 160 in a day across browsers, then stops until the next day, without using up removals or renewals', async () => {
    mockLog = [];
    mockPacing.clear();
    let now = MORNING, count = 0;
    while (count < 160) {
      const slot = await list('pub' + count, now, count % 2 ? 'b1' : 'b2');
      if (slot.ok) { count += 1; now = later(1000, now); } else now = slot.waitUntil ?? later(60000, now);
      if (now.getTime() > later(48 * 60 * 60 * 1000).getTime()) throw new Error('stalled');
    }
    const day = new Date(now.getTime());
    mockLog.forEach((r) => { r.createdAt = day; }); // count them all on one local day
    expect((await list('one-more', day)).ok).toBe(false);
    expect((await list('pub0', day)).ok).toBe(true); // a retry of a granted item is not a new listing
    expect(await pacing.publishesToday('o1', day, tz)).toBe(160);
    expect(await pacing.permitsToday('o1', day, tz)).toBe(0);
  });

  it("follows the organizer's own numbers, holds between batches and validates the settings", async () => {
    mockLog = [];
    mockPacing.clear();
    await pacing.savePacingSettings('o1', { dailyPublishCap: 4, publishBatchSize: 2 });
    expect((await list('a', MORNING)).ok).toBe(true);
    const second = await list('b', later(180000));
    expect(second.ok && !!second.breakUntil).toBe(true);
    expect(await list('c', later(360000))).toMatchObject({ ok: false, reason: 'batch_break' });
    expect(pacing.parsePacingPatch({ publishBatchSize: 50 }).ok).toBe(true);
    expect(pacing.parsePacingPatch({ publishBatchSize: 51 }).ok).toBe(false);
    expect(pacing.parsePacingPatch({ dailyPublishCap: 201 }).ok).toBe(false);
    expect(pacing.parsePacingPatch({ dailyPublishCap: 0 }).ok).toBe(false);
  });
});
