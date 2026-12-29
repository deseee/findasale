/**
 * Reminders for a footage batch that waits on an admin (2026-12-29). They went out every day for as long as the batch sat
 * there (~100 days for one); now: first at the stall threshold, then at most weekly, and none after 30 untouched days.
 */
jest.mock('node-cron', () => ({ __esModule: true, default: { schedule: jest.fn() }, schedule: jest.fn() }));
jest.mock('../utils/cronGuard', () => ({ cronGuard: (_o: unknown, fn: () => Promise<void>) => fn }));
jest.mock('../lib/prisma', () => ({
  prisma: { footageBatch: { findMany: jest.fn() }, notification: { findFirst: jest.fn() }, user: { findMany: jest.fn() } },
}));
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../services/video/footageClassifyService', () => ({ classifyBatch: jest.fn() }));

import { prisma } from '../lib/prisma';
import { createNotification } from '../services/notificationService';
import { nagStalledHumanBlockedBatches, shouldSendStallReminder } from '../jobs/footageStalledBatchCron';

const db = prisma as any;
const notify = createNotification as unknown as jest.Mock;
const DAY = 24 * 60 * 60 * 1000;
const START = new Date('2026-09-01T00:00:00Z');
const day = (n: number) => new Date(START.getTime() + n * DAY);

describe('shouldSendStallReminder', () => {
  const rule = (untouchedDays: number, lastReminderDaysAgo: number | null) =>
    shouldSendStallReminder({
      updatedAt: START,
      now: day(untouchedDays),
      lastReminderAt: lastReminderDaysAgo === null ? null : day(untouchedDays - lastReminderDaysAgo),
      nagDays: 2,
    });

  it('waits for the stall threshold, then sends the first reminder', () => {
    expect(rule(1.9, null)).toBe(false);
    expect(rule(2, null)).toBe(false);
    expect(rule(2.1, null)).toBe(true);
  });

  it('sends at most one per 7 days after that', () => {
    expect(rule(3, 1)).toBe(false);
    expect(rule(9, 6.9)).toBe(false);
    expect(rule(9, 7)).toBe(true);
  });

  it('stops once the batch has been untouched for more than 30 days', () => {
    expect(rule(30, 8)).toBe(true);
    expect(rule(30.1, 8)).toBe(false);
    expect(rule(100, null)).toBe(false);
  });
});

describe('nagStalledHumanBlockedBatches', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    db.user.findMany.mockResolvedValue([{ id: 'admin1' }]);
    db.footageBatch.findMany.mockImplementation(async ({ where }: any) =>
      [{ id: 'batch1', status: 'NEEDS_INPUT', openQuestion: 'Which format?', updatedAt: START }].filter((b) => b.updatedAt < where.updatedAt.lt)
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('over 120 daily sweeps, sends a handful of reminders instead of one a day', async () => {
    const sentOn: number[] = [];
    db.notification.findFirst.mockImplementation(async ({ where }: any) => {
      expect(where.type).toBe('video_batch_stall_nag');
      expect(where.body).toEqual({ contains: 'batch1' });
      const last = sentOn.map(day).filter((d) => d >= where.createdAt.gte).pop();
      return last ? { createdAt: last } : null;
    });
    for (let n = 1; n <= 120; n++) {
      if ((await nagStalledHumanBlockedBatches(2, day(n))) === 1) sentOn.push(n);
    }
    expect(sentOn).toEqual([3, 10, 17, 24]);
    expect(notify).toHaveBeenCalledTimes(4);
    expect(notify.mock.calls[0][1]).toBe('video_batch_stall_nag');
    expect(notify.mock.calls[0][3]).toContain('batch1');
  });
});
