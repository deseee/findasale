// 1.0.107: an unfinished posting run nobody has touched for 6 hours is dropped when a new-listing page asks for its item,
// so opening Mercari, Poshmark or Craigslist's new-listing page by hand never starts filling an old item.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const bg = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
const H = 3600 * 1000;

function extract(name, prefix) {
  const i = bg.indexOf((prefix || 'function ') + name + '(');
  assert.ok(i >= 0, name);
  let depth = 0;
  for (let k = bg.indexOf('{', i); k < bg.length; k++) {
    if (bg[k] === '{') depth++;
    else if (bg[k] === '}') { depth--; if (depth === 0) return bg.slice(i, k + 1); }
  }
  throw new Error('unterminated ' + name);
}
const cfgStart = bg.indexOf('const FAS_AUTOLIST_QUEUE_CFG = {');
const cfgSrc = bg.slice(cfgStart, bg.indexOf('};', cfgStart) + 2);

function make(store, now) {
  const logs = [];
  const chrome = { storage: { local: {
    get: async (keys) => { const o = {}; for (const k of [].concat(keys)) if (k in store) o[k] = JSON.parse(JSON.stringify(store[k])); return o; },
    set: async (o) => { Object.assign(store, o); },
  } } };
  // eslint-disable-next-line no-new-func
  const fns = new Function('chrome', 'fasLog', 'fasT', 'Date',
    cfgSrc + "\nconst FAS_QUEUE_TOUCHED_KEY = 'fasQueueTouchedAt';\nconst FAS_AUTOLIST_ABANDON_MS = 6 * 60 * 60 * 1000;\n" +
    extract('fasAutoQueueRunState') + '\n' + ['fasAutoQueueSweepStale', 'fasClearLeftoverQueue', 'fasTouchQueue'].map((n) => extract(n, 'async function ')).join('\n') +
    '\nreturn { clear: fasClearLeftoverQueue, touch: fasTouchQueue };')(chrome, (...a) => logs.push(a), () => {}, { now: () => now });
  return Object.assign(fns, { logs });
}
const NOW = 500 * H;
const CASES = [['MERCARI', 'fasMercari'], ['POSHMARK', 'fasPoshmark'], ['CRAIGSLIST', 'fasCraigslist']];

for (const [platform, key] of CASES) {
  test(platform + ': an old unfinished run is cleared and logged, a recent one is kept', async () => {
    const store = { [key + 'Queue']: [{ id: 'a' }, { id: 'b' }], [key + 'Index']: 1, fasQueueTouchedAt: { [platform]: NOW - 7 * H } };
    const old = make(store, NOW);
    assert.strictEqual(await old.clear(platform), true);
    assert.deepStrictEqual(store[key + 'Queue'], []);
    assert.strictEqual(old.logs.length, 1);
    const live = { [key + 'Queue']: [{ id: 'a' }, { id: 'b' }], [key + 'Index']: 1, fasQueueTouchedAt: { [platform]: NOW - 5 * H } };
    assert.strictEqual(await make(live, NOW).clear(platform), false);
    assert.strictEqual(live[key + 'Queue'].length, 2);
  });

  test(platform + ': the check runs before the item is read', () => {
    const type = { MERCARI: 'getMercariQueueItem', POSHMARK: 'getPoshmarkQueueItem', CRAIGSLIST: 'getCraigslistQueueItem' }[platform];
    const h = bg.slice(bg.indexOf("msg.type === '" + type + "'"));
    const clear = h.indexOf("await fasClearLeftoverQueue('" + platform + "')");
    assert.ok(clear > 0 && clear < h.indexOf('chrome.storage.local.get('));
  });
}

test('nothing queued, a finished run, and Facebook (its own 30-minute rule) are left alone', async () => {
  assert.strictEqual(await make({}, NOW).clear('MERCARI'), false);
  assert.strictEqual(await make({ fasMercariQueue: [{ id: 'a' }], fasMercariIndex: 1, fasQueueTouchedAt: { MERCARI: 1 } }, NOW).clear('MERCARI'), false);
  const fb = { fasQueue: [{ id: 'a' }], fasIndex: 0, fasQueueTouchedAt: { FACEBOOK: 1 } };
  assert.strictEqual(await make(fb, NOW).clear('FACEBOOK'), false);
  assert.strictEqual(fb.fasQueue.length, 1);
});

test('opening the tab from the popup restarts the clock, so a waiting auto queue still posts', async () => {
  const store = { fasMercariQueue: [{ id: 'a' }], fasMercariIndex: 0, fasQueueTouchedAt: { MERCARI: NOW - 20 * H, POSHMARK: 5 } };
  const f = make(store, NOW);
  assert.strictEqual(await f.touch('MERCARI'), true);
  assert.deepStrictEqual(store.fasQueueTouchedAt, { MERCARI: NOW, POSHMARK: 5 });
  assert.strictEqual(await f.clear('MERCARI'), false);
  assert.strictEqual(await f.touch('VINTED'), false);
  const open = popup.slice(popup.indexOf('async function openQueueTabFor('));
  assert.ok(open.indexOf("type: 'touchQueue'") > 0 && open.indexOf("type: 'touchQueue'") < open.indexOf('chrome.tabs.create('));
});
