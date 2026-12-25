// New Facebook listings go out in batches with breaks, spread over the whole day and night. Pure: no clock, no database.
export const DEFAULT_PUBLISH_BATCH_SIZE = 20;
export const MAX_PUBLISH_BATCH_SIZE = 50;
const SIZE_SPREAD = 0.15;                  // a batch is the set size, give or take 15%
const CYCLE_SPREAD = 0.2;                  // batch start to batch start, give or take 20%
const MIN_BREAK_MS = 45 * 60 * 1000;       // also: idle this long means the batch in progress is over
const DAY_MS = 24 * 60 * 60 * 1000;

export type BatchState = {
  publishBatchLeft: number;
  publishBatchStartedAt: Date | null;
  publishLastAt: Date | null;
  publishNextAt: Date | null;
};

export type BatchSlot =
  | { ok: true; state: BatchState; breakUntil: Date | null }
  | { ok: false; waitUntil: Date };

/**
 * One new listing from the current batch, starting the next batch when its break is over. Only the batch in progress is
 * remembered, so batches missed while the computer was off are never stacked: one runs, then the usual break.
 */
export function takeBatchSlot(state: BatchState, now: Date, batchSize: number, dailyCap: number, random: () => number = Math.random): BatchSlot {
  const at = now.getTime();
  let { publishBatchLeft: left, publishBatchStartedAt: startedAt, publishNextAt: nextAt } = state;
  // A long silence in the middle of a batch (computer or Chrome off) already was the break: start a fresh one.
  if (left > 0 && state.publishLastAt && at - state.publishLastAt.getTime() > MIN_BREAK_MS) { left = 0; nextAt = null; }
  if (left <= 0) {
    if (nextAt && at < nextAt.getTime()) return { ok: false, waitUntil: nextAt };
    left = Math.max(1, Math.round(batchSize * (1 - SIZE_SPREAD + 2 * SIZE_SPREAD * random())));
    startedAt = now;
    nextAt = null;
  }
  left -= 1;
  let breakUntil: Date | null = null;
  if (left === 0) {
    const cycle = DAY_MS / Math.max(1, Math.ceil(dailyCap / batchSize));
    const next = (startedAt ?? now).getTime() + cycle * (1 - CYCLE_SPREAD + 2 * CYCLE_SPREAD * random());
    breakUntil = new Date(Math.max(next, at + Math.min(MIN_BREAK_MS, cycle / 3)));
    nextAt = breakUntil;
  }
  return { ok: true, state: { publishBatchLeft: left, publishBatchStartedAt: startedAt, publishLastAt: now, publishNextAt: nextAt }, breakUntil };
}
