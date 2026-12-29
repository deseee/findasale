/**
 * GET /api/internal/pipeline-health: the `_24h` values cover 30 hours, so a check made just before a once-a-day job does not
 * read a false zero, every key the monitor reads is still there, and last_seen says how old each pipeline's newest write is.
 */
jest.mock('../lib/prisma', () => ({
  prisma: {
    sale: { groupBy: jest.fn(), count: jest.fn(), findFirst: jest.fn() },
    outreachAuditLog: { count: jest.fn(), findFirst: jest.fn() },
    organizer: { count: jest.fn(), findFirst: jest.fn() },
    emailSuppression: { count: jest.fn() },
  },
}));

import { prisma } from '../lib/prisma';
import { getPipelineHealth, toLastSeen } from '../controllers/pipelineHealthController';

const db = prisma as any;
const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-29T23:45:00Z').getTime();
const ago = (h: number) => new Date(NOW - h * HOUR);

async function read() {
  const res: any = { headersSent: false, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await getPipelineHealth({} as any, res);
  expect(res.status).toHaveBeenCalledWith(200);
  return res.json.mock.calls[0][0];
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  // One EstateSalesNet run, 26 hours ago: inside the window, outside a strict 24 hours.
  db.sale.groupBy.mockImplementation(async ({ where, _max }: any) => {
    if (_max) return [{ sourceName: 'EstateSalesNet', _max: { lastScrapedAt: ago(26) } }];
    return ago(26) >= where.createdAt.gte ? [{ sourceName: 'EstateSalesNet', _count: { _all: 40 } }] : [];
  });
  db.sale.count.mockResolvedValue(1);
  db.sale.findFirst.mockResolvedValue({ lastScrapedAt: ago(26) });
  db.outreachAuditLog.count.mockResolvedValue(2);
  db.outreachAuditLog.findFirst.mockResolvedValue({ createdAt: ago(3.25) });
  db.organizer.count.mockResolvedValue(3);
  db.organizer.findFirst.mockResolvedValue(null);
  db.emailSuppression.count.mockResolvedValue(4);
});
afterEach(() => jest.restoreAllMocks());

describe('pipeline health', () => {
  it('counts a daily run from 26 hours ago and says how wide the window is', async () => {
    const body = await read();
    expect(body.window_hours).toBe(30);
    expect(body.sales_by_source_24h).toEqual({ EstateSalesNet: 40 });
    expect(body.notes.some((n: string) => n.includes('30 hours'))).toBe(true);
  });

  it('keeps every key the daily monitor reads', async () => {
    const body = await read();
    expect(body).toMatchObject({
      generatedAt: new Date(NOW).toISOString(),
      sales_by_source_7d: { EstateSalesNet: 40 },
      geocoding: { geocoded_24h: 1, ungeocoded_backlog: 1 },
      outreach: { outreach_sent_24h: 2, outreach_sent_7d: 2 },
      email_discovery: { emails_discovered_24h: 3 },
      enrichment: { ai_enriched_24h: 1 },
      suppression: { suppressions_added_24h: 4 },
      organizer_backfill: { contact_filled_24h: 3 },
      lead_scoring: { lead_scores_updated_8d: 3 },
    });
  });

  it('reports last_seen and hours_since per source and per pipeline, null when there is nothing', async () => {
    const body = await read();
    expect(body.last_seen_by_source).toEqual({ EstateSalesNet: { last_seen: ago(26).toISOString(), hours_since: 26 } });
    expect(body.enrichment.hours_since).toBe(26);
    expect(body.outreach.hours_since).toBe(3.3);
    expect(body.lead_scoring).toEqual({ lead_scores_updated_8d: 3, last_seen: null, hours_since: null });
  });

  it('bounds the per-source lookup instead of reading every sale', async () => {
    await read();
    const call = db.sale.groupBy.mock.calls.map((c: any[]) => c[0]).find((a: any) => a._max);
    expect(call.where.lastScrapedAt.gte).toEqual(ago(30 * 24));
  });

  it('toLastSeen handles a missing date', () => {
    expect(toLastSeen(undefined, NOW)).toEqual({ last_seen: null, hours_since: null });
  });
});
