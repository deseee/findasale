// 1.0.102: signed-out stop/resume, unrecorded publishes, and the full read of the Facebook selling page.
// Run: node --test extension/tests/fas-signin-and-title-read.test.js  (DOM and chrome.* are stubbed)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { atLeast } = require('./_version');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const jwt = (id) => 'h.' + Buffer.from(JSON.stringify({ id })).toString('base64url') + '.s';

function load() {
  const store = { fasQueueOwner: 'A' };
  const acct = { paused: [], pauseOk: true, items: [{ id: 'i1' }, { id: 'i2' }], permit: { granted: true }, asked: [], pace: { allowedNow: true } };
  const deep = () => new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : deep()), apply: () => undefined });
  const copy = (v) => JSON.parse(JSON.stringify(v));
  let listener = null;
  const own = {
    storage: { local: {
      get: async (k) => { const o = {}; (Array.isArray(k) ? k : [k]).forEach((x) => { if (x in store) o[x] = copy(store[x]); }); return o; },
      set: async (o) => { Object.assign(store, copy(o)); },
      remove: async (k) => { (Array.isArray(k) ? k : [k]).forEach((x) => delete store[x]); } }, session: undefined },
    cookies: { get: async () => ({ value: jwt('A') }), onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: 'test' }), onMessage: { addListener(f) { listener = f; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } }
  };
  const sb = { console, setTimeout: () => 0, clearTimeout() {}, Math, Date, JSON, URL, Promise, Set, Map, atob };
  sb.self = sb; sb.window = sb;
  sb.chrome = new Proxy(function () {}, { get: (t, k) => (k in own ? own[k] : deep()) });
  sb.importScripts = (...files) => files.forEach((f) => vm.runInContext(read(f), sb));
  vm.createContext(sb);
  vm.runInContext(read('background.js'), sb);
  const realApiFetch = sb.apiFetch;
  sb.apiFetch = async (u, o) => {
    if (u === '/extension/paused-marketplaces') {
      if (!acct.pauseOk) return { ok: false, status: 500 };
      if (o && o.method === 'PUT') acct.paused = copy(o.body.paused);
      return { ok: true, status: 200, data: { paused: acct.paused } };
    }
    if (u.endsWith('/facebook-permit')) { acct.asked.push(copy(o.body)); return acct.permit ? { ok: true, status: 200, data: acct.permit } : { ok: false, status: 0 }; }
    if (u.startsWith('/extension/facebook-pace')) return acct.pace ? { ok: true, status: 200, data: acct.pace } : { ok: false, status: 0 };
    if (u.endsWith('/publish-claim')) {
      if (acct.serverCap != null && (acct.claims = (acct.claims || 0) + 1) > acct.serverCap) return { ok: true, status: 200, data: { claimed: false, reason: 'daily_cap' } };
      if (acct.claimReply) return { ok: true, status: 200, data: acct.claimReply };
      return { ok: true, status: 200, data: { claimed: acct.claimed !== false } };
    }
    if (u.startsWith('/extension/autolist-queue')) return { ok: true, status: 200, data: { queues: acct.queues || {} } };
    if (u === '/extension/items') return { ok: true, status: 200, data: { items: acct.items } };
    return { ok: true, status: 200, data: {} };
  };
  sb.fasLog = () => {}; sb.fasT = () => {};
  sb.finishSilentRemoval = async () => {};
  const send = (msg, sender) => new Promise((resolve) => listener(msg, sender || {}, resolve));
  return { sb, store, acct, send, own, realApiFetch };
}

test('manifest is at least 1.0.102', () => assert.ok(atLeast(JSON.parse(read('manifest.json')).version, '1.0.102')));

// A selling page that adds 10 cards every 5th step (7.5s), slower than the old two-step give-up. Like Facebook it loads
// nothing while hidden. hiddenAt(step) says when the window is covered.
function loader(total, hiddenAt, stallAt, spinner) {
  let nudged = false;
  const page = { scrollTop: 0, scrollHeight: 1000 };
  let cards = 26, steps = 0, loads = 0, raised = false;
  const doc = { scrollingElement: page, documentElement: page, dispatchEvent() {},
    get visibilityState() { return !raised && hiddenAt && hiddenAt(steps) ? 'hidden' : 'visible'; },
    body: { get innerText() { return 'x'.repeat(cards); } },
    querySelectorAll: () => (spinner && spinner(cards) ? [{ offsetWidth: 36, getBoundingClientRect: () => ({ top: 990 }) }] : []) };
  const sb = { document: doc, window: { dispatchEvent() {} }, WheelEvent: class {}, Event: class {}, Date, Math, Promise,
    setTimeout: (f, ms) => { if (ms < 1000) { if (page.scrollTop < page.scrollHeight) nudged = true; return f(); } steps++; if (stallAt && cards >= stallAt && !nudged) return f(); if (doc.visibilityState === 'visible' && ++loads % 5 === 0) cards = Math.min(total, cards + 10); f(); } };
  vm.createContext(sb);
  const src = read('fas-selectors.js');
  const from = src.indexOf('async function loadAllListingCards');
  vm.runInContext(src.slice(from, src.indexOf('// 1.0.90 (wrong-listing fix)', from)), sb);
  return { run: (a, b) => sb.loadAllListingCards(a, b), count: () => cards, steps: () => steps, raise: () => { raised = true; } };
}
test('a slow lazy-loading list is read to the end', async () => {
  const p = loader(521);
  assert.strictEqual((await p.run()).complete, true);
  assert.strictEqual(p.count(), 521);
});
test('a window covered for a while does not end the read, and the finished read is complete', async () => {
  const p = loader(521, (s) => s > 20 && s < 60);
  assert.strictEqual((await p.run(400, { onHiddenStall: async () => {} })).complete, true);
  assert.strictEqual(p.count(), 521);
});
test('a covered window asks to be shown once, then finishes', async () => {
  const p = loader(521, (s) => s > 20);
  let asked = 0;
  const r = await p.run(400, { onHiddenStall: async () => { asked++; p.raise(); } });
  assert.deepStrictEqual([asked, r.complete, p.count()], [1, true, 521]);
});
test('a list stuck near the bottom is nudged and read to the end (live: 491 of 521)', async () => {
  const p = loader(521, null, 491);
  assert.strictEqual((await p.run()).complete, true);
  assert.strictEqual(p.count(), 521);
});
test('never visible: not complete; a caller that cannot raise the window gives up quickly', async () => {
  const stuck = loader(100, () => true);
  assert.strictEqual((await stuck.run(30, { onHiddenStall: async () => {} })).complete, false);
  assert.strictEqual(stuck.steps(), 30);
  const other = loader(100, () => true);
  assert.strictEqual((await other.run()).complete, false);
  assert.strictEqual(other.steps(), 8);
  assert.strictEqual((await loader(521).run(10)).complete, false);
});

test('stuck at 491 of 521 with Facebook still loading is never complete', async () => {
  const p = loader(491, null, null, () => true);
  assert.strictEqual((await p.run()).complete, false);
  assert.strictEqual(p.count(), 491);
});
test('the loading indicator gone at the last card means complete', async () => {
  const p = loader(521, null, null, (n) => n < 521);
  assert.strictEqual((await p.run()).complete, true);
  assert.strictEqual(p.count(), 521);
});

const snapshot = () => ({ at: 0, cards: [{ l: ['Old lamp'], t: Date.now() }] });
const titles = (h) => h.store.fasFbLiveSnapshot.cards.map((c) => c.l[0]).sort();
test('a partial read only adds; a complete read replaces and marks the list fresh', async () => {
  const h = load();
  h.sb.chrome.tabs = undefined;
  h.store.fasFbLiveSnapshot = snapshot();
  h.store.fasFbInventory = { at: Date.now(), tabId: 7 };
  await h.sb.fasSaveFbLiveTitles([['New chair']], 7, false);
  assert.deepStrictEqual(titles(h), ['New chair', 'Old lamp']);
  assert.strictEqual(h.store.fasFbLiveSnapshot.at, 0);
  assert.strictEqual(h.store.fasFbInventory.incomplete, true);
  h.store.fasFbInventory = { at: Date.now(), tabId: 8 };
  await h.sb.fasSaveFbLiveTitles([['New chair']], 8, true);
  assert.deepStrictEqual(titles(h), ['New chair']);
  assert.ok(h.store.fasFbLiveSnapshot.at > 0);
});
test('the selling page is read in an unfocused window of its own', async () => {
  const made = [];
  const h = load();
  h.own.windows = { create: async (o) => { made.push(o); return { tabs: [{ id: 5 }] }; }, onFocusChanged: { addListener() {} } };
  await h.sb.fasRefreshFbLiveTitles();
  assert.strictEqual(made[0].focused, false);
  assert.ok(made[0].url.includes('fas_inventory=1'));
  assert.strictEqual(h.store.fasFbInventory.tabId, 5);
});

test('only the pending read window is raised, once, and focus is handed back after it closes', async () => {
  const h = load();
  const focused = [];
  h.sb.chrome.tabs = undefined;
  h.own.windows = { onFocusChanged: { addListener() {} }, getLastFocused: async () => ({ id: 1, focused: true }),
    get: async () => ({ focused: true }), update: async (id) => { focused.push(id); } };
  h.store.fasFbInventory = { at: Date.now(), tabId: 5, windowId: 9 };
  await h.send({ type: 'fbLiveTitlesHidden' }, { tab: { id: 6 } });
  assert.deepStrictEqual(focused, []);
  await h.send({ type: 'fbLiveTitlesHidden' }, { tab: { id: 5 } });
  await h.send({ type: 'fbLiveTitlesHidden' }, { tab: { id: 5 } });
  assert.deepStrictEqual(focused, [9]);
  await h.send({ type: 'fbLiveTitles', cards: [['Chair']], complete: true }, { tab: { id: 5 } });
  assert.deepStrictEqual(focused, [9, 1]);
});

test('401 after publishing: the record is kept, the owner is told now, and it is not offered again', async () => {
  const h = load();
  const real = h.sb.apiFetch;
  h.sb.apiFetch = async (u, o) => (u.endsWith('/listed') ? { ok: false, status: 401 } : real(u, o));
  await h.sb.reportItemListedOnce('p1', 'POSHMARK', null, null);
  assert.strictEqual(h.store.fasPendingListedReports.length, 1);
  assert.ok(h.store.fasSignedOut.notifiedAt);
  h.acct.queues = { POSHMARK: [{ id: 'p1', title: 'One', price: 5 }, { id: 'p2', title: 'Two', price: 6 }] };
  await h.sb.checkAutoListQueue();
  assert.deepStrictEqual((h.store.fasPoshmarkQueue || []).map((q) => q.id), ['p2']);
});
test('429 keeps a pending report, and a later report adds the listing id', async () => {
  const h = load();
  h.sb.apiFetch = async () => ({ ok: false, status: 429 });
  await h.sb.reportItemListedOnce('p1', 'MERCARI', null, null);
  await h.sb.queuePendingListedReport('p1', 'MERCARI', 'abc123', 'https://x/abc123');
  await h.sb.flushPendingListedReports();
  assert.strictEqual(h.store.fasPendingListedReports.length, 1);
  assert.strictEqual(h.store.fasPendingListedReports[0].remoteListingId, 'abc123');
});

test('signed out: the next item is filled but not published, and the tab resumes after sign-in', async () => {
  const h = load();
  const reloaded = [];
  h.sb.chrome.tabs = undefined;
  h.own.tabs = { get: async (id) => ({ id, url: 'https://poshmark.com/create-listing' }), reload: async (id) => { reloaded.push(id); },
    onUpdated: { addListener() {} }, onRemoved: { addListener() {} } };
  h.store.fasPoshmarkQueue = [{ id: 'p2', title: 'Two', price: 6 }];
  h.store.fasSignedOut = { since: Date.now() };
  const sender = { tab: { id: 3, url: 'https://poshmark.com/create-listing' } };
  const held = await h.send({ type: 'getPoshmarkQueueItem' }, sender);
  assert.strictEqual(held.ok, true);
  assert.strictEqual(held.item.id, 'p2');
  assert.strictEqual(held.autoPublish, false);
  await h.sb.fasNoteAuthState(true);
  assert.deepStrictEqual(reloaded, [3]);
  assert.strictEqual(h.store.fasSignedOut, undefined);
  assert.strictEqual((await h.send({ type: 'getPoshmarkQueueItem' }, sender)).autoPublish, true);
});
test('a refused session refresh marks the browser signed out', async () => {
  const h = load();
  h.sb.fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' });
  h.sb.refreshAccessToken = async () => { vm.runInContext("fasLastRefreshFailure = 'refresh_http_401:x'", h.sb); return null; };
  await h.realApiFetch('/extension/items');
  await new Promise((r) => setImmediate(r));
  assert.ok(h.store.fasSignedOut);
});
