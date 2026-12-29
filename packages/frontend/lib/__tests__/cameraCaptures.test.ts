/**
 * cameraCaptures: what happens to the photos of the in-page camera when uploads fail, answers get lost, photos are taken
 * back and items are deleted. `server` keeps the backend's rules (uploadController uploadRapidfire and
 * takeBackRapidfire, itemController addItemPhoto).
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CameraCaptures, CapturesIo, StripEntry } from '../cameraCaptures';
import { planTakeBack } from '../personCheck/takeBack';

type Item = { photoUrls: string[]; draftStatus: string; lastEditedAt: string | null };
type Fault = 'offline' | 'lost' | 'refused';

const answer = (status: number, data: object = {}) => ({ response: { status, data } });
const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};

function setup(limit = 10) {
  const items = new Map<string, Item>();
  const deleted = new Set<string>();
  const takenBack = new Set<string>();
  const calls: string[] = [];
  let faults: { step: string; fault: Fault; times: number }[] = [];
  let names = new WeakMap<Blob, string>();
  let uploads = 0;
  let gate: Promise<void> | null = null;
  let asking = false;
  let addingTo: string | null = null;

  /** Runs one step on the "server": offline never gets there, lost gets there but the answer doesn't come back. */
  const step = async <T>(name: string, work: () => T): Promise<T> => {
    calls.push(name);
    if (gate) await gate;
    const at = faults.find((f) => f.times > 0 && name.startsWith(f.step));
    if (at) at.times--;
    if (at?.fault === 'offline') throw new Error('Network Error');
    if (at?.fault === 'refused') throw answer(500);
    const result = work();
    if (at?.fault === 'lost') throw new Error('Network Error');
    return result;
  };
  const item = (id: string) => {
    const found = items.get(id);
    if (!found) throw answer(404);
    return found;
  };
  const io: CapturesIo = {
    prepare: async (blob) => ({ blob, enhanced: false, tier: names.get(blob)!.includes('dim') ? 2 : 1 }),
    canAsk: () => asking,
    isAddingTo: (i) => addingTo !== null && addingTo === (i.itemId ?? i.id),
    makeItem: (shot) =>
      step('make', () => {
        const id = `item-${shot.id}`;
        if (deleted.has(id) || takenBack.has(id)) throw answer(410);
        if (!items.has(id)) items.set(id, { photoUrls: [names.get(shot.blob!)!], draftStatus: 'DRAFT', lastEditedAt: null });
        return { itemId: id, photoUrl: items.get(id)!.photoUrls[0] };
      }),
    upload: (shot) => step('upload', () => `${names.get(shot.blob!)}#${++uploads}`),
    addToItem: (id, url) =>
      step(`add`, () => {
        const it = item(id);
        if (it.photoUrls.includes(url)) return;
        if (it.photoUrls.length >= limit) throw answer(403, { upgradeRequired: true });
        it.photoUrls.push(url);
        it.lastEditedAt = 'now';
      }),
    findMade: (shot) =>
      step('find', () => {
        const id = `item-${shot.id}`;
        takenBack.add(id);
        return items.has(id) ? { itemId: id, photoUrl: items.get(id)!.photoUrls[0] } : null;
      }),
    takeBack: (id, url, mayDelete) =>
      step('takeBack', () => {
        const it = items.get(id);
        if (!it) return { do: 'nothing' } as const;
        const plan = planTakeBack(it, url, mayDelete());
        if (plan.do === 'deleteItem') items.delete(id);
        if (plan.do === 'removePhoto') it.photoUrls.splice(plan.index, 1);
        return plan;
      }),
    deleteItem: async (id) => void items.delete(id),
    explain: (err) => (err?.response ? `error ${err.response.status}` : 'no signal'),
  };
  const told: string[] = [];
  const captures = new CameraCaptures(io, {
    changed: () => {},
    itemMade: () => {},
    photoAdded: () => {},
    photoGone: (key) => told.push(`gone ${key}`),
    failed: (shots, reason, kept) => told.push(`${shots.length} failed: ${reason}${kept ? '' : ', not kept'}`),
    error: () => {},
    itemWasDeleted: (n) => told.push(`${n} went with a deleted item`),
    leftBehind: () => told.push('left behind'),
  });
  return {
    captures,
    calls,
    told,
    items,
    fault: (stepName: string, fault: Fault, times = 1) => (faults = [{ step: stepName, fault, times }]),
    fine: () => (faults = []),
    ask: (yes: boolean) => (asking = yes),
    addingTo: (id: string | null) => (addingTo = id),
    hold: () => {
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      return () => {
        gate = null;
        open();
      };
    },
    has: (id: string, ...photoUrls: string[]) => items.set(id, { photoUrls, draftStatus: 'PUBLISHED', lastEditedAt: 'e' }),
    /** The organizer deletes an item in the list. */
    remove: (id: string) => {
      items.delete(id);
      deleted.add(id);
      captures.itemsDeleted([id]);
    },
    shoot: (shots: string, to: string | null = null) =>
      captures.add(
        shots.split(' ').map((name) => {
          const blob = new Blob([name]);
          names.set(blob, name);
          return { blob, previewUrl: name };
        }),
        to
      ).item,
    /** Every item's photos, without the number each upload gets. */
    saved: () => Array.from(items.values(), (i) => i.photoUrls.map((u) => u.split('#')[0]).join(' ')),
  };
}

test('photos of one item go up in order and the first one makes it', async () => {
  const t = setup();
  t.shoot('a b c');
  t.shoot('d');
  assert.equal(t.captures.busy(), true);
  await settle();
  assert.deepEqual(t.saved(), ['a b c', 'd']);
  assert.equal(t.captures.busy(), false);
});

test('a photo added with + makes the item after the first one failed and was taken back', async () => {
  for (const when of ['before it failed', 'after it failed']) {
    const t = setup();
    t.fault('make', 'refused');
    const open = t.hold();
    const item = t.shoot('a');
    await settle();
    t.shoot('b', item.id);
    const early = when === 'before it failed' ? t.captures.retake('a') : null;
    open();
    await settle();
    await (early ?? t.captures.retake('a'));
    assert.equal(t.captures.unsent().waiting, early ? 0 : 1);
    t.captures.retry();
    await settle();
    assert.deepEqual(t.saved(), ['b'], when);
    assert.equal(t.captures.busy(), false);
  }
});

test('leaving the page saves such a photo too', async () => {
  const t = setup();
  t.fault('make', 'offline', 9);
  const item = t.shoot('a');
  t.shoot('b', item.id);
  await settle();
  await t.captures.retake('a');
  t.fine();
  t.captures.leave();
  await settle();
  assert.deepEqual(t.saved(), ['b']);
});

test('a lost answer never makes a second item, on Try again or on leaving', async () => {
  for (const again of ['retry', 'leave'] as const) {
    const t = setup();
    t.fault('make', 'lost');
    t.shoot('a b');
    await settle();
    assert.equal(t.captures.unsent().waiting, 2, 'b waits for a, which may be an item already');
    t.captures[again]();
    await settle();
    assert.deepEqual(t.saved(), ['a b']);
  }
});

test('a lost answer never adds a photo twice, and Retake takes it off', async () => {
  const t = setup();
  t.has('x', '1');
  t.fault('add', 'lost');
  t.shoot('a', 'x');
  await settle();
  t.captures.retry();
  await settle();
  assert.deepEqual(t.saved(), ['1 a']);
  assert.equal(t.calls.filter((c) => c === 'upload').length, 1, 'the same address goes out again');
  assert.equal((await t.captures.retake('a'))?.do, 'removePhoto');
  assert.deepEqual(t.saved(), ['1']);
});

test('Retake or Delete on a photo whose answer was lost looks for it on the server', async () => {
  for (const undo of ['retake', 'delete']) {
    const t = setup();
    t.has('x', '1');
    t.fault('make', 'lost');
    const item = t.shoot('a');
    await settle();
    assert.equal(t.items.size, 2);
    if (undo === 'retake') assert.deepEqual(await t.captures.retake('a'), { do: 'stopped', later: false });
    else t.captures.deleteEntry(item.id);
    t.fault('add', 'lost');
    t.shoot('b', 'x');
    await settle();
    await t.captures.retake('b');
    await settle();
    assert.deepEqual(t.saved(), ['1'], undo);
  }
});

test('without a connection it is taken back later', async () => {
  const t = setup();
  t.fault('make', 'lost');
  t.shoot('a');
  await settle();
  t.fault('find', 'offline');
  assert.deepEqual(await t.captures.retake('a'), { do: 'stopped', later: true });
  assert.deepEqual(t.saved(), ['a']);
  t.shoot('b'); // the next upload that works shows that there is a connection
  await settle();
  assert.deepEqual(t.saved(), ['b']);
  assert.deepEqual(t.told.filter((m) => m === 'left behind'), []);

  t.fault('make', 'lost');
  t.shoot('c');
  await settle();
  t.fault('find', 'offline', 99);
  await t.captures.retake('c');
  for (let i = 0; i < 5; i++) await t.captures.cleanUp();
  assert.deepEqual(t.told.filter((m) => m === 'left behind'), ['left behind'], 'and says so when it gives up');
});

test('a deleted item does not come back from a photo that failed', async () => {
  const t = setup();
  t.fault('upload', 'refused');
  t.shoot('a b');
  await settle();
  assert.equal(t.captures.unsent().waiting, 1);
  t.remove(Array.from(t.items.keys())[0]);
  assert.equal(t.captures.unsent().waiting, 0);
  assert.equal(t.captures.busy(), false);
  t.captures.leave();
  await settle();
  assert.deepEqual(t.saved(), []);
  assert.deepEqual(t.told.slice(-2), ['gone a', 'gone b'], 'nothing is asked about its photos either');
});

test('nor from a photo whose answer was lost, when its item was found and deleted in the list', async () => {
  const t = setup();
  t.fault('make', 'lost');
  t.shoot('a');
  await settle();
  t.remove(Array.from(t.items.keys())[0]);
  t.captures.leave();
  await settle();
  assert.deepEqual(t.saved(), []);
  assert.equal(t.told.at(-1), '1 went with a deleted item');
});

test('deleting an item while its photos are on their way leaves nothing behind', async () => {
  for (const after of [0, 1, 2, 3, 4, 6, 8]) {
    const t = setup();
    const item = t.shoot('a b c');
    for (let i = 0; i < after; i++) await new Promise((r) => setImmediate(r));
    if (item.itemId) t.remove(item.itemId);
    else t.captures.deleteEntry(item.id);
    await settle();
    assert.deepEqual(t.saved(), [], `after ${after} turns`);
    assert.equal(t.captures.busy(), false);
  }
});

test('an item deleted somewhere else takes its waiting photos along and says so', async () => {
  const t = setup();
  t.has('x', '1');
  t.shoot('a b', 'x');
  t.items.delete('x');
  await settle();
  assert.deepEqual(t.told, ['gone b', 'gone a', '2 went with a deleted item']);
  assert.equal(t.captures.busy(), false);
});

test('Retake at any moment removes exactly that photo', async () => {
  for (const key of ['a', 'b', 'c'])
    for (let after = 0; after < 12; after++) {
      const t = setup();
      t.shoot('a b c');
      for (let i = 0; i < after; i++) await new Promise((r) => setImmediate(r));
      await t.captures.retake(key);
      await settle();
      assert.deepEqual(t.saved(), [['a', 'b', 'c'].filter((k) => k !== key).join(' ')], `${key} after ${after} turns`);
      assert.equal(await t.captures.retake(key), null, 'once is enough');
    }
});

test('Retake deletes the item only if the photo made it and nothing else is there or on its way', async () => {
  const t = setup();
  const item = t.shoot('a');
  await settle();
  t.addingTo(item.itemId);
  assert.equal((await t.captures.retake('a'))?.do, 'removePhoto', 'photos are being added to it');
  t.addingTo(null);
  t.items.clear();
  t.shoot('b');
  await settle();
  assert.equal((await t.captures.retake('b'))?.do, 'deleteItem');
  assert.deepEqual(t.saved(), []);
});

test('a photo added while Retake is deleting the item makes a new one', async () => {
  for (let after = 0; after < 8; after++) {
    const t = setup();
    const item = t.shoot('a');
    await settle();
    const open = t.hold();
    const retake = t.captures.retake('a');
    await settle();
    open();
    for (let i = 0; i < after; i++) await Promise.resolve();
    t.shoot('b', item.itemId);
    await retake;
    await settle();
    assert.deepEqual(t.saved(), ['b'], `after ${after} turns`);
  }
});

test('a full item: Try again leaves its photos alone until there is room, and they can be removed', async () => {
  const t = setup(2);
  t.has('x', '1', '2');
  t.captures.photosOnItem('x', 2);
  t.shoot('a', 'x');
  await settle();
  assert.deepEqual(t.captures.unsent(), { waiting: 0, full: 1, fullReason: 'error 403' });
  assert.equal(t.captures.retry(), 0);
  t.captures.photosOnItem('x', 2);
  assert.equal(t.captures.retry(), 0);

  t.items.get('x')!.photoUrls.pop();
  t.captures.photosOnItem('x', 1);
  assert.equal(t.captures.unsent().waiting, 1);
  assert.equal(t.captures.retry(), 1);
  await settle();
  assert.deepEqual(t.saved(), ['1 a']);

  t.shoot('b', 'x');
  await settle();
  t.captures.removeFull();
  assert.equal(t.captures.busy(), false);
  assert.deepEqual(t.saved(), ['1 a']);
});

/* ---------- the lighting question ---------- */

test('the lighting question is about one photo at a time, the oldest first', async () => {
  const t = setup();
  t.ask(true);
  t.shoot('dim-a');
  t.shoot('dim-b');
  await settle();
  assert.equal(t.captures.question()?.key, 'dim-a');
  assert.equal(t.captures.answer('dim-a', 'use'), 1);
  assert.equal(t.captures.answer('dim-a', 'use'), null, 'answered already');
  assert.equal(t.captures.question()?.key, 'dim-b');
  t.captures.answer('dim-b', 'retake');
  await settle();
  assert.equal(t.captures.question(), null);
  assert.deepEqual(t.saved(), ['dim-a']);
});

test('photos of the item wait for the answer, which decides about the dim one alone', async () => {
  for (const [answered, want] of [
    ['use', ['dim b c d']],
    ['retake', ['b c d']],
    ['skip', []],
  ] as const) {
    const t = setup();
    t.ask(true);
    const item = t.shoot('dim b c');
    t.shoot('d', item.id);
    await settle();
    assert.deepEqual(t.calls, []);
    assert.equal(t.captures.busy(), true);
    t.captures.answer('dim', answered);
    await settle();
    assert.deepEqual(t.saved(), want, answered);
  }
});

test('no answer means use it: the camera closed, or the page is gone', async () => {
  for (const end of ['useAllHeld', 'leave'] as const) {
    const t = setup();
    t.ask(true);
    t.shoot('dim b');
    await settle();
    t.captures[end]();
    await settle();
    assert.deepEqual(t.saved(), ['dim b']);
  }
  const late = setup();
  late.ask(true);
  late.captures.leave();
  late.shoot('dim'); // the unsaved tray comes in after the page has gone
  await settle();
  assert.deepEqual(late.saved(), ['dim']);
});

/* ---------- the strip ---------- */

test('the strip shows an unsaved item as its first photo and the others beside it', async () => {
  const t = setup();
  t.fault('make', 'offline', 9);
  const item = t.shoot('a');
  t.shoot('b', item.id);
  const strip = () => t.captures.strip<StripEntry>([{ id: item.id, draftStatus: 'DRAFT' }]).map((e) => [e.id === item.id, e.aiError]);
  assert.deepEqual(strip(), [[true, undefined], [false, undefined]]);
  await settle();
  assert.deepEqual(strip(), [[true, 'no signal'], [false, 'no signal']]);
  await t.captures.retake('a');
  assert.deepEqual(strip(), [[true, 'no signal']]);
  assert.equal(t.captures.strip([]).length, 1, 'a photo is never without a place in the strip');
  assert.deepEqual(t.captures.failed(item.id), { full: false });
  await t.captures.retake('b');
  assert.deepEqual(strip(), []);
});
