// Facebook safety stops: pause drops saved lists, publish is paced and re-checked, held items are not re-offered.
// Run: node --test extension/tests/fas-facebook-safety.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const jwt = (id) => 'h.' + Buffer.from(JSON.stringify({ id })).toString('base64url') + '.s';

function load() {
  const store = { fasQueueOwner: 'A' };
  const acct = { paused: [], pauseOk: true, items: [{ id: 'i1' }, { id: 'i2' }] };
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
  sb.apiFetch = async (u, o) => {
    if (u === '/extension/paused-marketplaces') {
      if (!acct.pauseOk) return { ok: false, status: 500 };
      if (o && o.method === 'PUT') acct.paused = copy(o.body.paused);
      return { ok: true, status: 200, data: { paused: acct.paused } };
    }
    if (u.endsWith('/publish-claim')) return { ok: true, status: 200, data: { claimed: acct.claimed !== false } };
    if (u === '/extension/items') return { ok: true, status: 200, data: { items: acct.items } };
    return { ok: true, status: 200, data: {} };
  };
  sb.fasLog = () => {}; sb.fasT = () => {};
  sb.finishSilentRemoval = async () => {};
  const send = (msg) => new Promise((resolve) => listener(msg, {}, resolve));
  return { sb, store, acct, send };
}
const publish = (h, id) => h.send({ type: 'fbConfirmAction', kind: 'publish', itemId: id });

test('publish is refused while paused, when the pause cannot be read, and too soon after the last one', async () => {
  const h = load();
  h.acct.paused = ['FACEBOOK'];
  assert.strictEqual((await publish(h, 'i1')).error, 'platform_paused');
  h.acct.paused = []; h.acct.pauseOk = false; delete h.store.fasPausedMarketplaces;
  assert.strictEqual((await publish(h, 'i1')).error, 'pause_unverified');
  h.acct.pauseOk = true;
  assert.strictEqual((await publish(h, 'i1')).ok, true);
  const next = await publish(h, 'i2');
  assert.strictEqual(next.error, 'too_soon');
  assert.ok(next.waitMs > 140000);
});
test('publish is refused for an item that is sold, restricted or already listed', async () => {
  const h = load();
  h.acct.items = [{ id: 'r', facebookRestricted: true }, { id: 'l', marketplaceListedFacebook: true }];
  assert.strictEqual((await publish(h, 'r')).error, 'item_restricted');
  assert.strictEqual((await publish(h, 'l')).error, 'already_listed');
  assert.strictEqual((await publish(h, 'sold')).error, 'item_unavailable');
});
test('no more than 12 publishes in 24 hours', async () => {
  const h = load();
  h.store.fasFbPublishLog = Array.from({ length: 12 }, (_, i) => Date.now() - (i + 1) * 600000);
  assert.strictEqual((await publish(h, 'i1')).error, 'daily_cap');
});
test('a clicked, unconfirmed publish stays held after the queue moves on, until the organizer says it is not live', async () => {
  const h = load();
  await h.send({ type: 'fbPublishAttempt', itemId: 'i1' });
  await h.sb.fasFbClearAttempt(null);
  assert.strictEqual((await publish(h, 'i1')).error, 'already_clicked');
  await h.send({ type: 'fbPublishAttemptResolved', itemId: 'i1' });
  assert.strictEqual((await publish(h, 'i1')).ok, true);
});
test('a checkpoint pauses Facebook and drops the saved lists; being signed out does not pause', async () => {
  for (const [reason, pauses] of [['checkpoint', true], ['login_wall', false]]) {
    const h = load();
    Object.assign(h.store, { fasQueue: [{ id: 'a' }], fasRenewalQueue: [{ id: 'b' }], fasRemovalQueue: [{ id: 'c' }] });
    await h.send({ type: 'facebookAccountUnavailable', reason });
    assert.strictEqual(h.acct.paused.includes('FACEBOOK'), pauses);
    for (const k of ['fasQueue', 'fasRenewalQueue', 'fasRemovalQueue']) assert.strictEqual(k in h.store, !pauses, k);
  }
});
test('a renewal list with no time on it, or older than 2 hours, is not served', async () => {
  for (const at of [undefined, Date.now() - 3 * 3600000]) {
    const h = load();
    h.store.fasRenewalQueue = [{ id: 'a' }];
    if (at) h.store.fasRemovalFetchedAt_RENEWAL = at;
    assert.strictEqual((await h.send({ type: 'getRenewalQueueItem' })).item, null);
  }
});
test('no more than 20 removals and renewals in 24 hours', async () => {
  const h = load();
  h.store.fasRemovalQueue = [{ id: 'i1' }];
  const click = () => h.send({ type: 'fasConfirmRemoval', platform: 'FACEBOOK', itemId: 'i1' });
  assert.strictEqual((await click()).ok, true);
  assert.strictEqual(h.store.fasFbRemoveLog.length, 1);
  h.store.fasFbRemoveLog = Array.from({ length: 20 }, () => Date.now() - 1000);
  assert.strictEqual((await click()).error, 'daily_cap');
  assert.strictEqual(await h.sb.fasFbRemoveRoom(), 0);
});

test('a second browser cannot publish an item another browser has claimed', async () => {
  const h = load();
  h.acct.claimed = false; h.acct.items = [{ id: 'x' }];
  assert.strictEqual((await h.sb.fasConfirmFacebookAction('publish', 'x')).error, 'other_browser');
});
