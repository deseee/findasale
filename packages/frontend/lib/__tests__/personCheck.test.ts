import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  deviceCanCheck,
  emptyNotices,
  fitPhoto,
  INPUT_SIZE,
  looksLikePerson,
  MIN_FACE,
  MIN_SCORE,
  personNotices,
  PersonNoticeAction,
  readFaces,
} from '../personCheck/decision';
import { CheckAnswer, CheckerDeps, CheckRequest, createPersonChecker, WorkerLike } from '../personCheck/client';
import { loadFaceModel, photoHasPerson } from '../personCheck/model';
import { inTurn, PhotoLedger, planTakeBack, removePhotoPath, takeBackPhoto, urlsByFile } from '../personCheck/takeBack';

/* ---------- decision ---------- */

test('a face counts only when the score and its size in the photo are both high enough', () => {
  assert.equal(looksLikePerson([]), false);
  assert.equal(looksLikePerson([{ score: MIN_SCORE, size: MIN_FACE }]), true);
  assert.equal(looksLikePerson([{ score: MIN_SCORE - 0.01, size: 0.5 }]), false);
  assert.equal(looksLikePerson([{ score: 0.99, size: MIN_FACE - 0.001 }]), false, 'too small to recognize anyone');
});

test('photos are fitted into the square without changing their shape', () => {
  assert.deepEqual(fitPhoto(1920, 1440), { x: 0, y: 32, width: 256, height: 192 });
  assert.deepEqual(fitPhoto(1440, 1920), { x: 32, y: 0, width: 192, height: 256 });
  assert.deepEqual(fitPhoto(0, 0), { x: 127, y: 127, width: 1, height: 1 });
});

const answer = (hit?: { grid: 0 | 1; index: number; logit: number; box: number[] }) => {
  const scores = [new Float32Array(512).fill(-10), new Float32Array(384).fill(-10)];
  const boxes = [new Float32Array(512 * 16), new Float32Array(384 * 16)];
  if (hit) {
    scores[hit.grid][hit.index] = hit.logit;
    boxes[hit.grid].set(hit.box, hit.index * 16);
  }
  return [scores, boxes] as const;
};

test('the model answer is read against the photo, not the padding around it', () => {
  const area = fitPhoto(1920, 1440);
  assert.deepEqual(readFaces(...answer(), area), []);
  // Coarse grid, 6 per cell: position 6 * (4 * 8 + 4) is the cell centered on (144, 144).
  const [face] = readFaces(...answer({ grid: 1, index: 216, logit: 3, box: [0, 0, 40, 48] }), area);
  assert.ok(Math.abs(face.score - 0.9526) < 0.001);
  assert.equal(face.size, 48 / 192);
  // The top row of cells is centered on y = 8, inside the black bar above a landscape photo.
  assert.deepEqual(readFaces(...answer({ grid: 0, index: 10, logit: 5, box: [0, 0, 40, 48] }), area), []);
  assert.deepEqual(readFaces(...answer({ grid: 1, index: 216, logit: NaN, box: [0, 0, 40, 48] }), area), []);
});

test('the check is skipped where it cannot run or would cost too much', () => {
  const phone = { hasWorker: true, hasWasm: true };
  assert.equal(deviceCanCheck(phone), true);
  assert.equal(deviceCanCheck({ ...phone, memoryGb: 4 }), true);
  assert.equal(deviceCanCheck({ ...phone, memoryGb: 1 }), false);
  assert.equal(deviceCanCheck({ ...phone, saveData: true }), false);
  assert.equal(deviceCanCheck({ ...phone, hasWorker: false }), false);
  assert.equal(deviceCanCheck({ ...phone, hasWasm: false }), false);
});

/* ---------- notices ---------- */

const run = (...actions: PersonNoticeAction[]) => actions.reduce(personNotices, emptyNotices);

test('an answered photo is never asked about again', () => {
  const kept = run({ type: 'found', key: 'a' }, { type: 'keep', key: 'a' }, { type: 'found', key: 'a' });
  assert.deepEqual(kept.waiting, []);
  const removedFirst = run({ type: 'forget', key: 'a' }, { type: 'found', key: 'a' });
  assert.deepEqual(removedFirst.waiting, [], 'a late answer about a deleted photo shows nothing');
});

test('two "Keep it" in a row stop the questions until the camera opens again', () => {
  const quiet = run(
    { type: 'found', key: 'sleeve1' },
    { type: 'found', key: 'sleeve2' },
    { type: 'found', key: 'sleeve3' },
    { type: 'keep', key: 'sleeve1' },
    { type: 'keep', key: 'sleeve2' }
  );
  assert.equal(quiet.quiet, true);
  assert.deepEqual(quiet.waiting, []);
  assert.deepEqual(personNotices(quiet, { type: 'found', key: 'sleeve4' }).waiting, []);
  const again = personNotices(quiet, { type: 'newSession' });
  assert.deepEqual(personNotices(again, { type: 'found', key: 'sleeve5' }).waiting, ['sleeve5']);
  assert.deepEqual(personNotices(again, { type: 'found', key: 'sleeve3' }).waiting, []);
});

test('a retake shows the check is useful and starts the count over; a deleted photo is no answer', () => {
  const s = run(
    { type: 'found', key: 'a' },
    { type: 'found', key: 'b' },
    { type: 'found', key: 'c' },
    { type: 'found', key: 'd' },
    { type: 'keep', key: 'a' },
    { type: 'retake', key: 'b' },
    { type: 'keep', key: 'c' },
    { type: 'forget', key: 'd' }
  );
  assert.equal(s.quiet, false);
  assert.equal(s.keepsInARow, 1);
});

/* ---------- failure path ---------- */

const area = fitPhoto(4, 3);
const settings = (over: Partial<CheckerDeps> & { reply?: (r: CheckRequest) => CheckAnswer | null } = {}) => {
  const seen = { started: 0, stopped: 0, gaveUp: [] as string[] };
  const deps: CheckerDeps = {
    canRun: () => true,
    isOffline: () => false,
    sample: async () => ({ rgba: new Uint8ClampedArray(4), area }),
    onGaveUp: (r) => seen.gaveUp.push(r),
    startWorker: () => {
      seen.started++;
      const w: WorkerLike = {
        onmessage: null,
        onerror: null,
        terminate: () => void seen.stopped++,
        postMessage: (m) => {
          const a = over.reply ? over.reply(m) : { id: m.id, person: true };
          if (a) queueMicrotask(() => w.onmessage?.({ data: a } as MessageEvent<CheckAnswer>));
        },
      };
      return w;
    },
    timeoutMs: 20,
    idleMs: 20,
    ...over,
  };
  return { checker: createPersonChecker(deps), seen };
};
const photo = new Blob(['x']);

test('answers come back in order from one worker, which is closed when idle', async () => {
  const { checker, seen } = settings({ reply: (m) => ({ id: m.id, person: m.id === 2 }) });
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => checker.check(photo, false))), [false, true, false]);
  assert.equal(seen.started, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(seen.stopped, 1);
  await checker.check(photo, false);
  assert.equal(seen.started, 2, 'and started again for the next photo');
});

test('any failure answers "no person", gives up once and reports it once', async () => {
  for (const over of [
    { reply: (m: CheckRequest) => ({ id: m.id, error: '404 for /model.bin' }) },
    { reply: () => null }, // never answers
    {
      startWorker: () => {
        throw new Error('no worker for you');
      },
    },
  ]) {
    const { checker, seen } = settings(over);
    checker.warm();
    assert.equal(await checker.check(photo, false), false);
    assert.equal(await checker.check(photo, false), false);
    assert.equal(seen.gaveUp.length, 1);
    assert.ok(seen.started <= 1);
  }
});

test('one unreadable photo does not switch the check off, and neither does lost signal', async () => {
  let bad = true;
  const first = settings({
    sample: async () => {
      if (bad) throw new Error('unreadable photo');
      return { rgba: new Uint8ClampedArray(4), area };
    },
  });
  assert.equal(await first.checker.check(photo, false), false);
  bad = false;
  assert.equal(await first.checker.check(photo, false), true);

  let offline = true;
  const second = settings({
    isOffline: () => offline,
    reply: (m) => (offline ? { id: m.id, error: 'Failed to fetch' } : { id: m.id, person: true }),
  });
  assert.equal(await second.checker.check(photo, false), false);
  offline = false;
  assert.equal(await second.checker.check(photo, false), true);
  assert.deepEqual(second.seen.gaveUp, []);
});

test('nothing is downloaded on a device that should not run it', async () => {
  const { checker, seen } = settings({ canRun: () => false });
  checker.warm();
  assert.equal(await checker.check(photo, false), false);
  assert.equal(seen.started, 0);
});

/* ---------- Retake ---------- */

test('Retake deletes the item only when it is an untouched draft made by that photo', () => {
  const draft = { photoUrls: ['a'], draftStatus: 'DRAFT', lastEditedAt: null };
  assert.deepEqual(planTakeBack(draft, 'a', true), { do: 'deleteItem' });
  assert.deepEqual(planTakeBack(draft, 'a', false), { do: 'removePhoto', index: 0 });
  assert.deepEqual(planTakeBack({ ...draft, lastEditedAt: '2026-12-29' }, 'a', true), { do: 'removePhoto', index: 0 });
  assert.deepEqual(planTakeBack({ ...draft, lastEditedAt: undefined }, 'a', true), { do: 'removePhoto', index: 0 });
  assert.deepEqual(planTakeBack({ ...draft, draftStatus: 'PUBLISHED' }, 'a', true), { do: 'removePhoto', index: 0 });
  assert.deepEqual(planTakeBack({ ...draft, photoUrls: ['b', 'a'] }, 'a', true), { do: 'removePhoto', index: 1 });
  assert.deepEqual(planTakeBack(draft, 'gone', true), { do: 'nothing' });
});

test('Retake on an item that is already gone does nothing; other refusals reach the caller', async () => {
  const api = (status: number) => ({ get: () => Promise.reject({ response: { status } }), delete: async () => assert.fail() });
  assert.deepEqual(await takeBackPhoto(api(404), 'i', 'a', () => true), { do: 'nothing' });
  await assert.rejects(takeBackPhoto(api(500), 'i', 'a', () => true));
  const calls: string[] = [];
  const ok = { get: async () => ({ data: { photoUrls: ['x', 'a'] } }), delete: async (p: string) => calls.push(p) };
  await takeBackPhoto(ok, 'i', 'a', () => true);
  assert.deepEqual(calls, ['/items/i/photos/1?url=a']);
});

test('two photos taken back at once are both the right ones', async () => {
  let photoUrls = ['a', 'b', 'c'];
  const soon = () => new Promise((r) => setTimeout(r, 5));
  const api = {
    get: async () => (await soon(), { data: { photoUrls } }),
    delete: async (p: string) => {
      await soon();
      photoUrls = photoUrls.filter((_, i) => i !== parseInt(p.split('/').pop()!, 10));
    },
  };
  await Promise.all(['a', 'b'].map((url) => takeBackPhoto(api, 'i', url, () => false)));
  assert.deepEqual(photoUrls, ['c']);
});

test('changes to one item wait for each other, and one that fails does not hold up the next', async () => {
  const order: string[] = [];
  const step = (name: string, ms: number) => async () => {
    await new Promise((r) => setTimeout(r, ms));
    order.push(name);
  };
  const failed = inTurn('i', async () => {
    throw new Error('no');
  });
  const all = [inTurn('i', step('slow', 15)), inTurn('i', step('next', 0)), inTurn('other', step('other item', 0))];
  await assert.rejects(failed);
  await Promise.all(all);
  assert.deepEqual(order, ['other item', 'slow', 'next']);
});

test('a photo held for a question and started again still answers whoever waits for it', async () => {
  const ledger = new PhotoLedger();
  ledger.start('p', 'temp-1');
  const waiting = ledger.whereIs('p');
  ledger.start('p', null);
  assert.deepEqual(ledger.pendingTargets(), []);
  const where = { itemId: 'i', url: 'u', madeItem: true };
  ledger.settle('p', where);
  assert.deepEqual(await waiting, where);
});

test('the ledger waits for the upload and knows what is still on its way', async () => {
  const ledger = new PhotoLedger();
  ledger.start('p1', null);
  ledger.start('p2', 'temp-1');
  assert.deepEqual(ledger.pendingTargets(), ['temp-1']);
  const later = ledger.whereIs('p2');
  const where = { itemId: 'i', url: 'u', madeItem: false };
  assert.equal(ledger.settle('p2', where), true);
  assert.equal(ledger.settle('p2', null), false, 'the first word is final');
  assert.deepEqual(await later, where);
  assert.deepEqual(ledger.keysOn('i'), ['p2']);
  assert.deepEqual(ledger.pendingTargets(), []);
  assert.equal(await ledger.whereIs('unknown'), null);
});

test('the removal names the photo itself, not only its place in a list that may have changed', () => {
  assert.equal(
    removePhotoPath('i', 2, 'https://x.test/a.jpg?v=1&w=2'),
    '/items/i/photos/2?url=https%3A%2F%2Fx.test%2Fa.jpg%3Fv%3D1%26w%3D2'
  );
});

test('Retake on a photo still waiting its turn stops it, and whoever asked hears that it is over', async () => {
  const ledger = new PhotoLedger();
  assert.equal(ledger.busy(), false);
  ['p1', 'p2', 'p3'].forEach((key) => ledger.start(key, 'i')); // the whole batch, before the first upload
  ledger.askBack('p3');
  const answer = ledger.whereIs('p3');
  ledger.start('p3', 'i'); // its turn comes
  assert.equal(ledger.isAskedBack('p3'), true);
  assert.equal(ledger.isAskedBack('p1'), false);
  ledger.settle('p3', null);
  assert.equal(await answer, null);
  ledger.settle('p1', { itemId: 'i', url: 'u', madeItem: false });
  assert.equal(ledger.isOver('p1'), true);
  assert.equal(ledger.busy(), true, 'p2 is still on its way');
  ledger.settle('p2', null);
  assert.equal(ledger.busy(), false);
});

test('picked files are matched to their URLs even when one failed', () => {
  assert.deepEqual(urlsByFile(2, ['a', 'b']), ['a', 'b']);
  assert.deepEqual(urlsByFile(3, ['a', 'c'], ['File 2: upload failed']), ['a', null, 'c']);
  assert.deepEqual(urlsByFile(2, ['a', 'b', 'c']), [null, null], 'no guessing when the lists do not add up');
});

/* ---------- the real model ---------- */

test('the shipped model finds the person and passes the item', async () => {
  const at = (...p: string[]) => readFileSync(join(__dirname, ...p));
  const weights = at('../personCheck/model/blazeface-back.bin');
  const model = await loadFaceModel({
    topology: JSON.parse(at('../personCheck/model/blazeface-back.json').toString('utf8')),
    weights: weights.buffer.slice(weights.byteOffset, weights.byteOffset + weights.length) as ArrayBuffer,
  });
  const sees = (file: string, width: number, height: number) => {
    const rgb = gunzipSync(at('fixtures', file));
    const rgba = new Uint8ClampedArray(INPUT_SIZE * INPUT_SIZE * 4);
    for (let i = 0; i < INPUT_SIZE * INPUT_SIZE; i++) rgba.set([rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], 255], i * 4);
    return photoHasPerson(model, rgba, fitPhoto(width, height));
  };
  assert.equal(sees('person-astronaut.rgb.gz', 512, 512), true);
  assert.equal(sees('item-coffee.rgb.gz', 600, 400), false);
  assert.throws(() => photoHasPerson(model, new Uint8ClampedArray(4), area));
});
