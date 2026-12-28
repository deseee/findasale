'use strict';
// The extension reloads itself when its folder holds a newer version: run with `node extension/tests/fas-self-update.test.js`.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..');
const U = require('../fas-self-update.js');
const src = fs.readFileSync(path.join(dir, 'background.js'), 'utf8').replace(/\r\n/g, '\n');
const NOW = 1_800_000_000_000, MIN = 60000;

// versions
assert.ok(U.isNewer('1.0.113', '1.0.112') && U.isNewer('1.1.0', '1.0.999') && U.isNewer('1.0.100', '1.0.99'));
assert.ok(!U.isNewer('1.0.112', '1.0.112') && !U.isNewer('1.0.111', '1.0.112') && !U.isNewer('', '1.0.1') && !U.isNewer('x.y', '1.0.1') && !U.isNewer(undefined, '1.0.1'));

// every file the real manifest and worker need exists
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const files = U.filesOf(manifest).concat(U.importsOf(src));
assert.ok(files.includes('background.js') && files.includes('popup.html') && files.includes('fas-content.js') && files.includes('fas-self-update.js') && files.includes('config.js'));
files.forEach((f) => assert.ok(fs.existsSync(path.join(dir, f)), f + ' exists'));

const start = src.indexOf("const FAS_SELF_UPDATE_ALARM = ");
const end = src.indexOf('// A batch that came due while Chrome was closed runs once, now');
assert.ok(start > 0 && end > start, 'block found');

function world(o) {
  o = Object.assign({ running: '1.0.113', disk: '1.0.114', store: {}, tabs: [], lockFree: true, pumping: false, removal: false, cross: null, missing: null, now: NOW }, o);
  o.reloads = 0; o.logs = [];
  const chrome = {
    alarms: { get: async () => o.alarm, create: (n, p) => { o.created = { n, p }; } },
    runtime: { onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (f) => 'chrome-extension://x/' + f, getManifest: () => ({ version: o.running }), reload: () => { o.reloads++; } },
    storage: { local: { get: async (k) => { const r = {}; k.forEach((x) => { if (x in o.store) r[x] = JSON.parse(JSON.stringify(o.store[x])); }); return r; }, set: async (v) => { Object.assign(o.store, JSON.parse(JSON.stringify(v))); } } },
    tabs: { query: async () => { if (o.tabsThrow) throw new Error('no tabs'); return o.tabs.map((url) => ({ url })); } },
  };
  const fetchFn = async (u) => {
    const f = u.replace('chrome-extension://x/', '');
    if (o.missing === f) return { ok: false, text: async () => '' };
    if (f === 'manifest.json') return { ok: true, text: async () => (o.half ? '{"version": "1.0' : JSON.stringify(Object.assign({}, manifest, { version: o.disk }))) };
    return { ok: true, text: async () => (o.empty === f ? '' : fs.readFileSync(path.join(dir, f), 'utf8')) };
  };
  const args = { chrome, fetch: fetchFn, self: { FAS_SELF_UPDATE: U, FAS_TRACE: { KEY: 'fasTrace' } }, Date: { now: () => o.now }, setTimeout: (f) => f(),
    fasEditPumping: o.pumping, fasPoshShipRunning: !!o.ship, fasEditRunLockFree: async () => o.lockFree, silentRemovalInProgress: async () => o.removal,
    FAS_CROSS_PLATFORM_REMOVAL_CONFIG: { POSHMARK: {}, MERCARI: {} }, silentCrossPlatformRemovalInProgress: async (p) => p === o.cross, fasLog: (...a) => o.logs.push(a) };
  const api = new Function(...Object.keys(args), src.slice(start, end) + '\nreturn { check: fasSelfUpdateCheck, ensure: ensureSelfUpdateAlarm };')(...Object.values(args));
  return Object.assign(o, api);
}
const settled = (extra) => world(Object.assign({ store: { fasSelfUpdate: { version: '1.0.114', since: NOW - 10 * MIN, tried: null } } }, extra));

(async () => {
  let w = world({ disk: '1.0.113' });
  assert.strictEqual(await w.check(), 'current'); assert.strictEqual(w.reloads, 0);
  w = world({ disk: '1.0.112' });
  assert.strictEqual(await w.check(), 'current'); assert.strictEqual(w.reloads, 0, 'never goes back to an older version');

  // the whole path: seen, settling, reloaded once, then current
  w = world({});
  assert.strictEqual(await w.check(), 'new_version_seen');
  w.now += 2 * MIN; assert.strictEqual(await w.check(), 'settling');
  w.now += 8 * MIN; assert.strictEqual(await w.check(), 'reloading');
  assert.strictEqual(w.reloads, 1); assert.strictEqual(w.logs.length, 1);
  // Chrome came back on the old version anyway: no loop, one more try a day later
  w.now += 10 * MIN; assert.strictEqual(await w.check(), 'already_tried'); assert.strictEqual(w.reloads, 1);
  w.now += 25 * 60 * MIN; assert.strictEqual(await w.check(), 'reloading'); assert.strictEqual(w.reloads, 2);
  // a newer version than the tried one settles again, then loads
  w.disk = '1.0.115'; w.now += 10 * MIN; assert.strictEqual(await w.check(), 'new_version_seen');
  w.now += 10 * MIN; assert.strictEqual(await w.check(), 'reloading'); assert.strictEqual(w.reloads, 3);

  // never while something runs
  const cases = [
    [{ pumping: true }, 'busy_edit'], [{ ship: true }, 'busy_edit'], [{ lockFree: false }, 'busy_edit'], [{ removal: true }, 'busy_removal'], [{ cross: 'MERCARI' }, 'busy_removal'], [{ tabsThrow: true }, 'busy_unknown'],
  ];
  for (const url of ['https://www.facebook.com/marketplace/create/item', 'https://www.facebook.com/marketplace/edit/?listing_id=1', 'https://post.craigslist.org/k/abc', 'https://poshmark.com/create-listing', 'https://poshmark.com/edit-listing/6ae', 'https://www.mercari.com/sell/', 'https://www.mercari.com/sell/edit/m1/', 'https://www.vinted.com/items/new', 'https://www.vinted.com/items/12/edit', 'https://www.grailed.com/sell', 'https://www.grailed.com/listings/5/edit']) cases.push([{ tabs: ['https://example.com/', url] }, 'busy_form_open']);
  for (const [extra, reason] of cases) { w = settled(extra); assert.strictEqual(await w.check(), reason, JSON.stringify(extra)); assert.strictEqual(w.reloads, 0); }
  w = settled({}); w.store.fasTrace = [{ t: NOW - 60000 }];
  assert.strictEqual(await w.check(), 'busy_recent_work');
  w.now += 5 * MIN; assert.strictEqual(await w.check(), 'reloading', 'goes ahead once it is quiet');
  // ordinary marketplace and mail tabs do not hold it back
  w = settled({ tabs: ['https://www.facebook.com/marketplace/you/selling', 'https://poshmark.com/closet/a', 'https://mail.google.com/', 'https://finda.sale/organizer/dashboard'] });
  assert.strictEqual(await w.check(), 'reloading');

  // half-copied folder: nothing happens and nothing is remembered as tried
  for (const extra of [{ missing: 'fas-poshmark.js' }, { empty: 'background.js' }, { missing: 'fas-self-update.js' }, { half: true }]) {
    w = settled(extra); await assert.rejects(w.check()); assert.strictEqual(w.reloads, 0); assert.strictEqual(w.store.fasSelfUpdate.tried, null);
  }
  // a clock set back starts the wait again instead of sticking
  w = settled({}); w.now = NOW - 60 * MIN; assert.strictEqual(await w.check(), 'new_version_seen');

  w = world({ alarm: undefined }); await w.ensure(); assert.strictEqual(w.created.p.periodInMinutes, 10);
  w = world({ alarm: { name: 'x' } }); await w.ensure(); assert.strictEqual(w.created, undefined);
  // the alarm handler runs it before anything that touches queues
  const h = src.slice(src.indexOf('chrome.alarms.onAlarm.addListener(async (alarm) => {'));
  assert.ok(h.indexOf('FAS_SELF_UPDATE_ALARM') > 0 && h.indexOf('FAS_SELF_UPDATE_ALARM') < h.indexOf('fasGuardQueueOwner()'));
  console.log('fas-self-update: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
