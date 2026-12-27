// A saved list belongs to the account that wrote it; every remove click is re-confirmed. Run: node --test extension/tests/fas-queue-owner.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const jwt = (id) => 'h.' + Buffer.from(JSON.stringify({ id })).toString('base64url') + '.s';

function load() {
  const store = {};
  const acct = { id: 'A', paused: [], pauseOk: true, removedStatus: 200 };
  const deep = () => new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : deep()), apply: () => undefined });
  const copy = (v) => JSON.parse(JSON.stringify(v));
  let listener = null;
  const own = {
    storage: { local: {
      get: async (k) => { const o = {}; (Array.isArray(k) ? k : [k]).forEach((x) => { if (x in store) o[x] = copy(store[x]); }); return o; },
      set: async (o) => { Object.assign(store, copy(o)); },
      remove: async (k) => { (Array.isArray(k) ? k : [k]).forEach((x) => delete store[x]); } }, session: undefined },
    cookies: { get: async () => ({ value: jwt(acct.id) }), onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: 'test' }), onMessage: { addListener(f) { listener = f; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } }
  };
  const sb = { console, setTimeout: () => 0, clearTimeout() {}, Math, Date, JSON, URL, Promise, Set, Map, atob };
  sb.self = sb; sb.window = sb;
  sb.chrome = new Proxy(function () {}, { get: (t, k) => (k in own ? own[k] : deep()) });
  sb.importScripts = (...files) => files.forEach((f) => vm.runInContext(read(f), sb));
  vm.createContext(sb);
  vm.runInContext(read('background.js'), sb);
  sb.apiFetch = async (u) => {
    if (u === '/extension/paused-marketplaces') return acct.pauseOk ? { ok: true, status: 200, data: { paused: acct.paused } } : { ok: false, status: 500 };
    if (/\/facebook-permit$/.test(u)) return { ok: true, status: 200, data: { granted: true } };
    if (/\/removed$/.test(u)) return { ok: acct.removedStatus === 200, status: acct.removedStatus, data: {} };
    return { ok: true, status: 200, data: {} };
  };
  sb.fasLog = () => {}; sb.fasT = () => {};
  sb.finishSilentRemoval = async () => {}; sb.finishSilentCrossPlatformRemoval = async () => {};
  const send = (msg) => new Promise((resolve) => listener(msg, {}, resolve));
  return { sb, store, acct, send };
}
const LIST = () => ({ fasQueueOwner: 'A', fasRemovalQueue: [{ id: 'i1', title: 'x' }, { id: 'i2', title: 'y' }], fasRemovalIndex: 0 });
const QUEUES = ['fasQueue', 'fasCraigslistQueue', 'fasGumtreeAuQueue', 'fasPoshmarkQueue', 'fasMercariQueue', 'fasVintedQueue', 'fasGrailedQueue',
  'fasRemovalQueue', 'fasRenewalQueue', 'fasPoshmarkRemovalQueue', 'fasMercariRemovalQueue', 'fasVintedRemovalQueue', 'fasGrailedRemovalQueue',
  'fasGumtreeAuRemovalQueue', 'fasCraigslistRemovalQueue', 'fasMercariPricePushQueue', 'fasEditPending'];

test('switching accounts drops every saved list, and so does a list with no recorded owner', async () => {
  for (const owner of ['A', undefined]) {
    const h = load();
    QUEUES.forEach((k) => { h.store[k] = [{ id: 'i1' }]; });
    if (owner) h.store.fasQueueOwner = owner;
    h.acct.id = 'B';
    const r = await h.send({ type: 'getRemovalQueueItem' });
    assert.strictEqual(r.item, null);
    QUEUES.forEach((k) => assert.ok(!(k in h.store), k));
    assert.strictEqual(h.store.fasQueueOwner, 'B');
  }
});
test('the same account keeps its list; a removal list older than 2 hours is not served', async () => {
  const h = load();
  Object.assign(h.store, LIST());
  assert.strictEqual((await h.send({ type: 'getRemovalQueueItem' })).item.id, 'i1');
  h.store.fasRemovalFetchedAt_FACEBOOK = Date.now() - 3 * 60 * 60 * 1000;
  assert.strictEqual((await h.send({ type: 'getRemovalQueueItem' })).item, null);
});
test('click confirmation: yes for the owner, no when paused, unverifiable, not listed, or on another account', async () => {
  const ask = { type: 'fasConfirmRemoval', platform: 'FACEBOOK', itemId: 'i1' };
  let h = load(); Object.assign(h.store, LIST());
  assert.strictEqual((await h.send(ask)).ok, true);
  h.acct.paused = ['FACEBOOK']; // paused after the last read: asked again, so the click is refused
  assert.deepStrictEqual(JSON.parse(JSON.stringify(await h.send(ask))), { ok: false, error: 'platform_paused' });
  assert.ok(!('fasRemovalQueue' in h.store));
  h = load(); Object.assign(h.store, LIST()); h.acct.pauseOk = false;
  assert.strictEqual((await h.send(ask)).error, 'pause_unverified');
  h = load(); Object.assign(h.store, LIST());
  assert.strictEqual((await h.send(Object.assign({}, ask, { itemId: 'zz' }))).error, 'not_in_list');
  h = load(); Object.assign(h.store, LIST()); h.acct.id = 'B';
  assert.strictEqual((await h.send(ask)).ok, false);
});
test('a "removed" report answered 404 drops the list, so only one is ever processed', async () => {
  const h = load();
  Object.assign(h.store, LIST());
  h.acct.removedStatus = 404;
  await h.send({ type: 'markItemRemovedByRemoval', itemId: 'i1' });
  assert.strictEqual((await h.send({ type: 'advanceRemovalQueue' })).item, null);
});
test('every remove click in the content scripts is preceded by a confirmation', () => {
  const pins = { 'fas-remove.js': 4, 'fas-poshmark.js': 2, 'fas-mercari.js': 2, 'fas-grailed.js': 4, 'fas-vinted.js': 4, 'fas-craigslist-removal-frame.js': 1 };
  for (const [f, n] of Object.entries(pins)) assert.strictEqual((read(f).match(/await fasMayRemove\('/g) || []).length, n, f);
});
