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
  const store = { fasQueueOwner: 'A', fasFbLiveSnapshot: { at: 9e15, cards: [] } }; // selling page read to the end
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
// A clock the test moves, so a whole day of listing runs at once.
function clocked() {
  const h = load();
  const clock = { now: new Date(2026, 11, 28, 0, 5).getTime() };
  h.sb.Date = class extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock.now); }
    static now() { return clock.now; }
  };
  return { h, clock };
}
test('160 new listings go out in one day at the queue pace; the server refuses the next and the browser says why', async () => {
  const { h, clock } = clocked();
  h.acct.items = Array.from({ length: 161 }, (_, i) => ({ id: 'n' + i }));
  h.acct.serverCap = 160;
  for (let i = 0; i < 160; i++) {
    assert.strictEqual((await publish(h, 'n' + i)).ok, true, 'listing ' + (i + 1));
    clock.now += 150 * 1000;
  }
  assert.strictEqual((await publish(h, 'n160')).error, 'daily_cap');
  assert.ok(h.store.fasFbDailyCapAt);
});
test('the browser backstop is 200 since midnight, and yesterday does not count', async () => {
  const { h, clock } = clocked();
  clock.now = new Date(2026, 11, 28, 20, 0).getTime();
  h.store.fasFbPublishLog = Array.from({ length: 200 }, (_, i) => clock.now - (i + 1) * 180000);
  assert.strictEqual((await publish(h, 'i1')).error, 'daily_cap');
  clock.now = new Date(2026, 11, 29, 0, 30).getTime();
  assert.strictEqual((await publish(h, 'i1')).ok, true);
});
function withTabs(h) {
  const tabs = { made: [], updated: [], open: {} };
  const real = h.sb.chrome;
  const api = {
    create: async (o) => { const t = { id: 100 + tabs.made.length, url: o.url }; tabs.made.push(t); tabs.open[t.id] = t; return t; },
    update: async (id, o) => { tabs.updated.push([id, o.url]); return Object.assign(tabs.open[id], o); },
    get: (id, cb) => (cb ? cb(tabs.open[id]) : Promise.resolve(tabs.open[id])),
    sendMessage: async () => {}
  };
  h.sb.chrome = new Proxy(function () {}, { get: (t, k) => (k === 'tabs' ? api : real[k]) });
  h.sb.tabsGet = async (id) => tabs.open[id] || null;
  return tabs;
}
const posting = (tabs) => tabs.made.filter((t) => !/fas_inventory/.test(t.url));
const queued = [{ id: 'q1', title: 'One', price: 5 }, { id: 'q2', title: 'Two', price: 6 }];
test('a filled auto queue opens its own tab when publishing automatically, and reuses it on the next refill', async () => {
  const h = load();
  const tabs = withTabs(h);
  h.acct.queues = { FACEBOOK: queued };
  assert.ok(String(await h.sb.checkAutoListQueue()).includes('FACEBOOK:queued_2'));
  assert.strictEqual(posting(tabs).length, 1);
  assert.strictEqual(h.store.fasQueueTabId, posting(tabs)[0].id);
  assert.strictEqual(h.store.fasQueueTabIdAdopted, false); // the run's own tab may publish
  h.store.fasIndex = 2;
  await h.sb.checkAutoListQueue();
  assert.strictEqual(posting(tabs).length, 1);
  assert.strictEqual(tabs.updated.length, 1);
});
test('no tab is opened with "Publish automatically" off, while paused, or for a fill-and-stop marketplace', async () => {
  for (const setup of [(h) => { h.store.fasAutoPublish = false; }, (h) => { h.acct.paused = ['FACEBOOK']; }]) {
    const h = load();
    const tabs = withTabs(h);
    setup(h);
    h.acct.queues = { FACEBOOK: queued, MERCARI: queued };
    await h.sb.checkAutoListQueue();
    assert.strictEqual(posting(tabs).length, 0);
  }
});
test('a clicked, unconfirmed publish stays held after the queue moves on, until the organizer says it is not live', async () => {
  const h = load();
  await h.send({ type: 'fbPublishAttempt', itemId: 'i1' });
  await h.sb.fasFbClearAttempt(null);
  assert.strictEqual((await publish(h, 'i1')).error, 'already_clicked');
  await h.send({ type: 'fbPublishAttemptResolved', itemId: 'i1' });
  assert.strictEqual((await publish(h, 'i1')).ok, true);
});
test('a checkpoint, a warning or being signed out pauses Facebook and drops the saved lists', async () => {
  for (const reason of ['checkpoint', 'login_wall', 'facebook_notice: your account has been restricted']) {
    const h = load();
    Object.assign(h.store, { fasQueue: [{ id: 'a' }], fasRenewalQueue: [{ id: 'b' }], fasRemovalQueue: [{ id: 'c' }] });
    await h.send({ type: 'facebookAccountUnavailable', reason });
    assert.strictEqual(h.acct.paused.includes('FACEBOOK'), true, reason);
    for (const k of ['fasQueue', 'fasRenewalQueue', 'fasRemovalQueue']) assert.strictEqual(k in h.store, false, k);
    assert.ok(h.store.fasPlatformUnavailable.FACEBOOK);
    // It stays paused until the organizer lifts it; lifting it clears the local notice.
    await h.sb.fasGetPausedPlatforms({ force: true });
    assert.ok(h.store.fasPlatformUnavailable.FACEBOOK);
    h.acct.paused = [];
    await h.sb.fasGetPausedPlatforms({ force: true });
    assert.ok(!h.store.fasPlatformUnavailable.FACEBOOK);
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
const click = (h, platform = 'FACEBOOK', id = 'i1') => h.send({ type: 'fasConfirmRemoval', platform, itemId: id });
const listed = () => { const h = load(); h.store.fasRemovalQueue = [{ id: 'i1' }]; h.store.fasRenewalQueue = [{ id: 'i1' }]; return h; };

test('no server permit, no click: each remove or renew click asks the server', async () => {
  const h = listed();
  h.acct.permit = { granted: true };
  assert.strictEqual((await click(h)).ok, true);
  assert.strictEqual((await click(h)).ok, true); // later clicks of the same removal
  assert.strictEqual((await click(h, 'RENEWAL')).ok, true);
  assert.deepStrictEqual(h.acct.asked.map((b) => [b.action, b.step]), [['REMOVE', 'begin'], ['REMOVE', 'continue'], ['RENEW', 'begin']]);
  assert.ok(h.acct.asked.every((b) => b.browserId));
});
test('an unreachable server stops the run without a click', async () => {
  const h = listed();
  h.acct.permit = null;
  assert.strictEqual((await click(h)).error, 'server_unreachable');
  assert.strictEqual('fasRemovalQueue' in h.store, false);
  assert.ok(!(h.store.fasFbClosedByUs || {}).i1);
});
test('a short gap waits and a claimed item is skipped, keeping the list; night or the daily number ends the run', async () => {
  for (const [permit, error, kept] of [
    [{ granted: false, reason: 'gap', retryAfterMs: 30000 }, 'wait', true],
    [{ granted: false, reason: 'claimed_elsewhere', retryAfterMs: 0 }, 'skip', true],
    [{ granted: false, reason: 'gap', retryAfterMs: 3600000 }, 'gap', false],
    [{ granted: false, reason: 'night', retryAfterMs: 3600000 }, 'night', false],
    [{ granted: false, reason: 'daily_cap', retryAfterMs: 3600000 }, 'daily_cap', false]
  ]) {
    const h = listed();
    h.acct.permit = permit;
    assert.strictEqual((await click(h)).error, error);
    assert.strictEqual('fasRemovalQueue' in h.store, kept, error);
  }
});
test('other marketplaces do not ask for a Facebook permit', async () => {
  const h = load();
  h.store.fasPoshmarkRemovalQueue = [{ id: 'i1' }];
  assert.strictEqual((await click(h, 'POSHMARK')).ok, true);
  assert.strictEqual(h.acct.asked.length, 0);
});
test('no tab is opened when the server says not now, or cannot be asked', async () => {
  for (const pace of [null, { allowedNow: false, reason: 'night', retryAfterMs: 3600000 }]) {
    const h = load();
    h.acct.pace = pace;
    assert.strictEqual((await h.sb.fasFbPaceOpen('REMOVE')).ok, false);
  }
});
test('a sold report from Facebook is not sent while paused', async () => {
  const h = load();
  h.acct.paused = ['FACEBOOK'];
  assert.strictEqual((await h.send({ type: 'markItemSoldFromFacebook', itemId: 'i1' })).error, 'platform_paused');
  assert.strictEqual((await h.send({ type: 'getFacebookSoldChecks' })).data.items.length, 0);
});
test('the renew screen list goes only to the tab the extension opened', async () => {
  const h = load();
  Object.assign(h.store, { fasRenewalQueue: [{ id: 'a', title: 'A' }], fasRemovalFetchedAt_RENEWAL: Date.now(), fasRemovalTabId: 7 });
  const ask = (tab) => h.send({ type: 'getRenewalDialogList' }, { tab: { id: tab } });
  assert.strictEqual((await ask(8)).items.length, 0);
  assert.strictEqual((await ask(7)).items.length, 1);
  await h.send({ type: 'renewDialogItemDone', itemId: 'a' });
  assert.strictEqual((await ask(7)).items.length, 0);
});

test('a second browser cannot publish an item another browser has claimed', async () => {
  const h = load();
  h.acct.claimed = false; h.acct.items = [{ id: 'x' }];
  assert.strictEqual((await h.sb.fasConfirmFacebookAction('publish', 'x')).error, 'other_browser');
});
test('a likely older-title listing stops the publish until the organizer says it is a different item', async () => {
  const h = load();
  h.acct.items = [{ id: 'lamp', title: 'Oberon Ale Mini Keg Table Lamp with Orange Shade, 2008' }];
  h.store.fasFbLiveSnapshot = { at: Date.now(), cards: [{ l: ['Oberon Ale Beer Bottle Table Lamp with Orange Shade, 2008', '$43'], t: Date.now() }] };
  const r = await publish(h, 'lamp');
  assert.strictEqual(r.error, 'similar_listing');
  assert.strictEqual(r.liveTitle, 'Oberon Ale Beer Bottle Table Lamp with Orange Shade, 2008');
  h.store.fasFbDifferent = ['lamp'];
  assert.strictEqual((await publish(h, 'lamp')).ok, true);
});
test('the queue waits out a batch break, keeps its items and resumes when the break is over', async () => {
  const { h, clock } = clocked();
  const tabs = withTabs(h);
  const alarms = [];
  const real = h.sb.chrome;
  h.sb.chrome = new Proxy(function () {}, { get: (t, k) => (k === 'alarms' ? { create: (name, o) => alarms.push([name, o]) } : real[k]) });
  h.acct.items = [{ id: 'a' }, { id: 'b' }];
  h.store.fasQueue = [{ id: 'a' }, { id: 'b' }]; h.store.fasIndex = 1; h.store.fasQueueSetAt = clock.now;
  const until = clock.now + 2 * 3600000;
  h.acct.claimReply = { claimed: false, reason: 'batch_break', waitUntil: new Date(until).toISOString() };
  const r = await publish(h, 'b');
  assert.strictEqual(r.error, 'batch_break');
  assert.strictEqual(JSON.stringify(alarms), JSON.stringify([['fasFbNextBatch', { when: until }]]));
  clock.now += 3600000; // longer than the 30 minute stale limit
  const waiting = await h.send({ type: 'getQueueItem' }, { tab: { id: 1 } });
  assert.strictEqual(waiting.breakUntil, until);
  assert.strictEqual(h.store.fasQueue.length, 2);
  await h.sb.fasFbResumeBatch();
  assert.strictEqual(tabs.made.length, 0); // not yet
  clock.now = until + 5 * 3600000; // the computer was off well past the time
  await h.sb.fasFbResumeBatch();
  assert.strictEqual(tabs.made.length, 1);
  assert.strictEqual(h.store.fasQueueSetAt, clock.now);
  assert.strictEqual(h.store.fasFbBatchUntil, undefined);
});

test('no publish off a partial or old read of the selling page', async () => {
  for (const snap of [undefined, { at: 0, cards: [] }, { at: 1, cards: [] }]) {
    const h = load();
    if (snap) h.store.fasFbLiveSnapshot = snap; else delete h.store.fasFbLiveSnapshot;
    h.store.fasFbInventory = { at: Date.now(), tabId: null, incomplete: true };
    const r = await publish(h, h.acct.items[0].id);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'titles_unread');
  }
});
