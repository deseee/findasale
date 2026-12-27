/**
 * markdownCycleCron tier filter (2026-09-29, Patrick D1/D2). NOT EXECUTED when written (jest
 * cannot run on the authoring device); CI is the first real run.
 *
 * Markdown CYCLES are a paid feature: only cycles whose organizer is currently PRO/TEAMS run.
 * There is no grace clause (organizers keep paid features until the subscription runs out).
 */
const mockCycleFindMany = jest.fn();
const mockItemFindMany = jest.fn();
const mockItemUpdate = jest.fn();
const mockItemUpdateMany = jest.fn();
const mockHistoryCreate = jest.fn();

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
jest.mock('../../index', () => ({
  prisma: {
    markdownCycle: { findMany: (...a: any[]) => mockCycleFindMany(...a) },
    item: {
      findMany: (...a: any[]) => mockItemFindMany(...a),
      update: (...a: any[]) => mockItemUpdate(...a),
      updateMany: (...a: any[]) => mockItemUpdateMany(...a),
    },
    itemPriceHistory: { create: (...a: any[]) => mockHistoryCreate(...a) },
  },
}));
jest.mock('../../services/priceDropService', () => ({ notifyPriceDropAlerts: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/markdownPricePropagationService', () => ({
  classifyPropagationFailure: jest.fn(),
  resolveSyncStateAfterFailure: jest.fn(),
  formatPropagationFailureReason: jest.fn(),
  propagateMarkdownPriceToMarketplaces: jest.fn().mockResolvedValue([]),
}));

import cron from 'node-cron';
import { markdownStartDate, scheduleMarkdownCycleCron } from '../markdownCycleCron';

async function runCron() {
  (cron.schedule as jest.Mock).mockClear();
  scheduleMarkdownCycleCron();
  const cb = (cron.schedule as jest.Mock).mock.calls[0][1];
  await cb();
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockItemUpdate.mockResolvedValue({});
  mockItemUpdateMany.mockResolvedValue({ count: 1 });
  mockHistoryCreate.mockResolvedValue({});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('markdownCycleCron tier filter', () => {
  it('only loads active cycles whose organizer is PRO or TEAMS', async () => {
    mockCycleFindMany.mockResolvedValue([]);
    await runCron();
    expect(mockCycleFindMany).toHaveBeenCalledTimes(1);
    const where = mockCycleFindMany.mock.calls[0][0].where;
    expect(where.isActive).toBe(true);
    expect(where.organizer).toEqual({ subscriptionTier: { in: ['PRO', 'TEAMS'] } });
  });

  it('has no grace-period clause', async () => {
    mockCycleFindMany.mockResolvedValue([]);
    await runCron();
    const where = mockCycleFindMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).not.toMatch(/grace/i);
  });

  it('touches no items when the tier filter leaves no cycles (a SIMPLE organizer keeps prices as they are)', async () => {
    mockCycleFindMany.mockResolvedValue([]);
    await runCron();
    expect(mockItemFindMany).not.toHaveBeenCalled();
    expect(mockItemUpdate).not.toHaveBeenCalled();
  });
});

describe('markdownCycleCron vs markdownCron (2026-10-30: one mechanism per item)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const cycle = {
    id: 'cyc_1', organizerId: 'org_1', saleId: 'sale_1', sale: { id: 'sale_1', organizerId: 'org_1', saleType: 'ESTATE', moveOutDate: null },
    steps: [{ stepOrder: 1, dayThreshold: 10, pctOff: 10 }, { stepOrder: 2, dayThreshold: 20, pctOff: 20 }],
  };
  const item = (over: Record<string, unknown> = {}) => ({
    id: 'item_1', price: 18.49, createdAt: new Date(Date.now() - 25 * DAY), priceBeforeMarkdown: 20, markdownStepIndexApplied: 1,
    ebayOfferId: null, ebayListingId: null, discogsListingId: null, reverbListingId: null, ebaySyncAttempts: 0, ...over,
  });

  it('never selects an item the free Day-2/Day-3 cron has tiered', async () => {
    mockCycleFindMany.mockResolvedValue([cycle]);
    mockItemFindMany.mockResolvedValue([]);
    await runCron();
    const where = mockItemFindMany.mock.calls[0][0].where;
    expect(where.markdownTierApplied).toBe(0);
    expect(where.excludeFromMarkdown).toBe(false);
  });

  it('a step is computed off the original price and written conditionally (untiered, same step, same price)', async () => {
    mockCycleFindMany.mockResolvedValue([cycle]);
    mockItemFindMany.mockResolvedValue([item()]);
    await runCron();
    expect(mockItemUpdateMany).toHaveBeenCalledTimes(1);
    const { where, data } = mockItemUpdateMany.mock.calls[0][0];
    expect(where).toMatchObject({ id: 'item_1', markdownTierApplied: 0, markdownStepIndexApplied: 1, price: 18.49, excludeFromMarkdown: false });
    expect(data.price).toBe(15.99); // 20 * 0.8 = 16.00 -> keystone 15.99
    expect(data.priceBeforeMarkdown).toBe(20);
    expect(data.markdownStepIndexApplied).toBe(2);
    expect(mockHistoryCreate).toHaveBeenCalledTimes(1);
    expect(mockHistoryCreate.mock.calls[0][0].data).toMatchObject({ itemId: 'item_1', price: 15.99, changedBy: 'markdown' });
  });

  it('a lost race (markdownCron got there first) records no history', async () => {
    mockCycleFindMany.mockResolvedValue([cycle]);
    mockItemFindMany.mockResolvedValue([item()]);
    mockItemUpdateMany.mockResolvedValue({ count: 0 });
    await runCron();
    expect(mockHistoryCreate).not.toHaveBeenCalled();
  });
});

describe('fresh start for the whole shop on 2026-12-26', () => {
  const SHOP = 'cmnxueoas0005tfv8brnc0kky';
  // The shop's real schedule: 10% at 30 days, 20% at 60, 30% at 90.
  const cycle = (organizerId: string) => ({
    id: 'cyc_shop', organizerId, saleId: null, sale: null,
    steps: [
      { stepOrder: 1, dayThreshold: 30, pctOff: 10 }, { stepOrder: 2, dayThreshold: 60, pctOff: 20 }, { stepOrder: 3, dayThreshold: 90, pctOff: 30 },
    ],
  });
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, price: 100, createdAt: new Date('2026-04-17T21:18:00.000Z'), priceBeforeMarkdown: null, markdownStepIndexApplied: null,
    ebayOfferId: null, ebayListingId: null, discogsListingId: null, reverbListingId: null, ebaySyncAttempts: 0, ...over,
  });
  const RAISED = 'cmo3ess3f000xjqsuf2l5pt3g'; // Jones sign, one of the ten raised by hand that day
  const SEPTEMBER = 'cmo3etpx2005hjqsuvzlkt8qz'; // in the September set
  const RESTORED = 'cmt0d4ptc094umx6arrz462av'; // Primera printer, put back to its original price
  const OLD_ITEMS = [RAISED, SEPTEMBER, RESTORED];

  afterEach(() => { jest.useRealTimers(); });

  // The job runs at 03:08 UTC, which is 10:08 PM Eastern the evening before (11:08 PM once daylight time starts).
  async function runAt(iso: string, items: unknown[], organizerId = SHOP) {
    jest.useFakeTimers().setSystemTime(new Date(iso));
    mockCycleFindMany.mockResolvedValue([cycle(organizerId)]);
    mockItemFindMany.mockResolvedValue(items);
    mockItemUpdateMany.mockClear();
    await runCron();
    return mockItemUpdateMany.mock.calls.map((c) => [c[0].where.id, c[0].data.price, c[0].data.markdownStepIndexApplied]);
  }

  it.each([
    ['the evening of Dec 26', '2026-12-27T03:08:00.000Z'],
    ['the evening of Dec 27', '2026-12-28T03:08:00.000Z'],
    ['the evening of Jan 24', '2027-01-25T03:08:00.000Z'],
  ])('cuts nothing the shop already had on %s', async (_label, iso) => {
    expect(await runAt(iso, OLD_ITEMS.map((id) => item(id)))).toEqual([]);
  });

  it('takes the first 10% off on the evening of Jan 25, not 30%', async () => {
    const cuts = await runAt('2027-01-26T03:08:00.000Z', OLD_ITEMS.map((id) => item(id)));
    expect(cuts).toEqual(OLD_ITEMS.map((id) => [id, 89.99, 1]));
  });

  it('goes on to 20% and 30% at the normal pace', async () => {
    const at = (step: number, price: number) => [item(RESTORED, { price, priceBeforeMarkdown: 100, markdownStepIndexApplied: step })];
    expect(await runAt('2027-02-24T03:08:00.000Z', at(1, 89.99))).toEqual([]);
    expect(await runAt('2027-02-25T03:08:00.000Z', at(1, 89.99))).toEqual([[RESTORED, 79.99, 2]]);
    expect(await runAt('2027-03-27T03:08:00.000Z', at(2, 79.99))).toEqual([[RESTORED, 69.99, 3]]);
  });

  it('ignores a step left over from before the fresh start on an item put back to full price', async () => {
    const back = (step: number) => item(RAISED, { markdownStepIndexApplied: step, markdownApplied: false, priceBeforeMarkdown: null });
    for (const step of [2, 3]) {
      expect(await runAt('2026-12-28T03:08:00.000Z', [back(step)])).toEqual([]);
      expect(await runAt('2027-01-26T03:08:00.000Z', [back(step)])).toEqual([[RAISED, 89.99, 1]]);
    }
    // The query lets items at the last step through for this shop only.
    const or = () => mockItemFindMany.mock.calls[mockItemFindMany.mock.calls.length - 1][0].where.OR;
    expect(or()).toContainEqual({ markdownApplied: false });
    await runAt('2027-01-26T03:08:00.000Z', [], 'org_1');
    expect(or()).not.toContainEqual({ markdownApplied: false });
  });

  it('keeps a step taken after the fresh start, and never cuts a hand-set price twice for the same step', async () => {
    const handSet = item(RESTORED, { price: 95, markdownStepIndexApplied: 1, markdownApplied: false, priceBeforeMarkdown: null });
    expect(await runAt('2027-02-10T03:08:00.000Z', [handSet])).toEqual([]);
    const marked = item(RESTORED, { price: 89.99, priceBeforeMarkdown: 100, markdownStepIndexApplied: 1, markdownApplied: true });
    expect(await runAt('2027-02-10T03:08:00.000Z', [marked])).toEqual([]);
  });

  it('counts items the shop adds later from their own date', async () => {
    const added = item('new_item', { createdAt: new Date('2027-01-05T15:00:00.000Z') });
    expect(markdownStartDate(added as any, SHOP).toISOString()).toBe('2027-01-05T15:00:00.000Z');
    expect(await runAt('2027-01-26T03:08:00.000Z', [added])).toEqual([]);
    expect(await runAt('2027-02-05T03:08:00.000Z', [added])).toEqual([['new_item', 89.99, 1]]);
    const sameEvening = item('dec_26_evening', { createdAt: new Date('2026-12-27T01:00:00.000Z') });
    expect(markdownStartDate(sameEvening as any, SHOP).toISOString()).toBe('2026-12-27T01:00:00.000Z');
  });

  it('leaves every other organizer on the item\'s own schedule', async () => {
    expect(markdownStartDate(item(SEPTEMBER) as any, 'org_1').toISOString()).toBe('2026-09-28T00:00:00.000Z');
    expect(markdownStartDate(item('any_other_item') as any, 'org_1').toISOString()).toBe('2026-04-17T21:18:00.000Z');
    expect(await runAt('2026-12-27T03:08:00.000Z', [item('any_other_item')], 'org_1')).toEqual([['any_other_item', 69.99, 3]]);
  });
});
