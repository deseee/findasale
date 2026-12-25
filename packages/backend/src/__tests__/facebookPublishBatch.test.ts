import { takeBatchSlot, BatchState } from '../services/facebookPublishBatch';

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 28);
const EMPTY: BatchState = { publishBatchLeft: 0, publishBatchStartedAt: null, publishLastAt: null, publishNextAt: null };
const rng = (seed: number) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

/** A day of the extension asking at its own gap (150-210 s) and waiting out each break, up to the daily number. */
function day(seed: number) {
  const random = rng(seed);
  let state = EMPTY, at = START, count = 0;
  const batches: { start: number; end: number; size: number }[] = [];
  let open = false;
  while (at < START + 24 * HOUR && count < 160) {
    const slot = takeBatchSlot(state, new Date(at), 20, 160, random);
    if (!slot.ok) { at = slot.waitUntil.getTime(); continue; }
    state = slot.state;
    count += 1;
    if (!open) batches.push({ start: at, end: at, size: 0 });
    batches[batches.length - 1].size += 1;
    batches[batches.length - 1].end = at;
    open = !slot.breakUntil;
    at = slot.breakUntil ? slot.breakUntil.getTime() : at + 150000 + random() * 60000;
  }
  return { count, batches };
}

it('spreads a day of new listings over 8 or so batches with real breaks, at night too', () => {
  const { count, batches } = day(7);
  console.log(batches.map((b) => new Date(b.start).toISOString().slice(11, 16) + ' x' + b.size).join(', '));
  expect(count).toBeGreaterThanOrEqual(147);
  expect(batches.length).toBeGreaterThanOrEqual(8);
  expect(batches.length).toBeLessThanOrEqual(9);
  expect(new Set(batches.map((b) => b.size)).size).toBeGreaterThan(1);
  batches.slice(1).forEach((b, i) => expect(b.start - batches[i].end).toBeGreaterThanOrEqual(45 * 60 * 1000));
  expect(batches[0].start).toBe(START); // midnight: no daytime window
});

it('after the computer was off, runs one batch and then its usual break, never the missed ones', () => {
  const late = new Date(START + 20 * HOUR);
  const before: BatchState = { publishBatchLeft: 0, publishBatchStartedAt: new Date(START), publishLastAt: new Date(START + HOUR), publishNextAt: new Date(START + 3 * HOUR) };
  let state = before, at = late.getTime(), count = 0, breakUntil: Date | null = null;
  while (!breakUntil) {
    const slot = takeBatchSlot(state, new Date(at), 20, 160, () => 0.5);
    if (!slot.ok) throw new Error('should start at once');
    state = slot.state; breakUntil = slot.breakUntil; count += 1; at += 180000;
  }
  expect(count).toBe(20);
  expect(breakUntil.getTime()).toBe(late.getTime() + 3 * HOUR);
  expect(takeBatchSlot(state, new Date(at), 20, 160).ok).toBe(false);
});

it('a batch cut off part way is not finished later on top of the next one', () => {
  const half: BatchState = { publishBatchLeft: 12, publishBatchStartedAt: new Date(START), publishLastAt: new Date(START + HOUR / 4), publishNextAt: null };
  const slot = takeBatchSlot(half, new Date(START + 10 * HOUR), 20, 160, () => 0.5);
  expect(slot.ok && slot.state.publishBatchLeft).toBe(19);
});
