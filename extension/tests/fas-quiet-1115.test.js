// 1.0.115: what filled Chrome's error page without being a fault, and the Shipping Terms wait that ended every day.
// Run: node --test extension/tests/fas-quiet-1115.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('../fas-edit-core.js');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('a new version keeps a price that waits on Facebook\'s Shipping Terms', () => {
  const st = { retryVer: '1.0.114', items: { 'FACEBOOK:a': C.recordTermsWait({ price: 9 }, 1), 'FACEBOOK:b': { attempts: 3 } } };
  assert.deepStrictEqual(Object.keys(C.freshRetriesFor(st, '1.0.115').items), ['FACEBOOK:a']);
});
test('a wait saved by an older version gets the long wait without another try', () => {
  const now = 1.8e12, old = { attempts: 0, lastAt: now - 9e7, nextAt: now - 1, parkedUntil: now - 1, termsWait: true };
  const st = { items: { 'FACEBOOK:a': old, 'FACEBOOK:c': { attempts: 1 } } }, e = { id: 'a', price: 9.49, priceDrift: true };
  assert.strictEqual(C.shouldAttempt(old, now, e), true);
  assert.strictEqual(C.adoptTermsWaits(st, 'FACEBOOK', [e, { id: 'c', price: 1, priceDrift: true }, { id: 'none', price: 1 }], now), 1);
  assert.strictEqual(C.shouldAttempt(st.items['FACEBOOK:a'], now, e), false);
  assert.strictEqual(st.items['FACEBOOK:a'].termsPrice, 949);
  assert.deepStrictEqual(st.items['FACEBOOK:c'], { attempts: 1 });
  assert.strictEqual(C.adoptTermsWaits(st, 'FACEBOOK', [e], now), 0);
});
test('the pump adopts old waits only while the switch is off', () => {
  const bg = read('background.js');
  assert.match(bg, /fasFbShipTermsOnEdits\(\)\)\) Core\.clearTermsWaits\(state\);\s+else if \(platform === 'FACEBOOK' && Core\.adoptTermsWaits\(state, platform, all, now\)\) await fasEditSaveState\(state\);/);
});

// ---- Facebook sales the extension itself does not pass on
async function soldScan(answer) {
  const REM = read('fas-remove.js'), logs = [], bars = [];
  const src = REM.slice(REM.indexOf('  async function runSoldDetectionScan('));
  let depth = 0, end = 0;
  for (let i = src.indexOf('{'); i < src.length; i++) { if (src[i] === '{') depth++; if (src[i] === '}' && --depth === 0) { end = i + 1; break; } }
  const chrome = { runtime: { sendMessage: async (m) => (m.type === 'getFacebookSoldChecks' ? { ok: true, data: { items: [{ id: 'i1', title: 'Lamp' }] } } : answer) } };
  const f = new Function('chrome', 'SEL', 'T', 'matchSoldCardForTitle', 'overlay', 'escapeHtml', 'setTimeout', 'bar', src.slice(0, end) + '\nreturn runSoldDetectionScan;');
  await f(chrome, { fbTitleRejected: () => false, allSoldListingCards: () => [{}] }, (...a) => logs.push(a), () => ({}), (h) => bars.push(h), (x) => x, () => 0, null)();
  return { logs, bars, codes: logs.filter((l) => l[0] === 'warn' || l[0] === 'info').map((l) => l[0] + ':' + l[1]) };
}
test('a listing the extension closed itself, or a paused Facebook, is not a refused sale', async () => {
  for (const error of ['closed_by_extension', 'platform_paused']) {
    const r = await soldScan({ ok: false, error });
    assert.ok(r.codes.includes('info:fb_sold_not_a_sale') && !r.codes.some((c) => c.startsWith('warn:')), error);
    assert.strictEqual(r.bars.length, 0, 'not shown as synced');
  }
});
test('a real refusal is still a warning, and is not shown as synced', async () => {
  const r = await soldScan({ ok: false, status: 500, error: 'request_failed' });
  assert.ok(r.codes.includes('warn:fb_sold_sync_rejected')); assert.strictEqual(r.bars.length, 0);
  assert.strictEqual((await soldScan({ ok: true, data: { ok: true } })).bars.length, 1);
});

// ---- tracking reminder
function tracking(pathname, headings) {
  const logs = [], timers = [], clock = { t: 1e6 };
  const node = () => ({ style: {}, querySelector: () => ({}), remove() {}, addEventListener() {} });
  const window = { location: { pathname }, __FAS_SEL__: { norm: (s) => String(s || '').toLowerCase().trim() }, FAS_TRACE: { warn: (...a) => logs.push(['warn', ...a]), info: (...a) => logs.push(['info', ...a]), error() {} } };
  const document = { body: { appendChild() {} }, documentElement: { appendChild() {} }, createElement: node, getElementById: () => null, querySelector: () => null, querySelectorAll: () => headings.map((t) => ({ textContent: t })) };
  const ctx = { window, document, console: { log() {}, warn: () => logs.push(['console']), error() {} }, MutationObserver: class { observe() {} }, setInterval: () => 0, setTimeout: (f, ms) => timers.push([f, ms]), Date: { now: () => clock.t } };
  vm.runInNewContext(read('fas-tracking.js'), ctx);
  return { logs, run: (ms) => { clock.t += ms; timers.splice(0).filter(([, w]) => w <= ms).forEach(([f]) => f()); } };
}
test('a message thread in the inbox never warns about the orders layout', () => {
  const t = tracking('/marketplace/inbox/123', []); t.run(60000);
  assert.deepStrictEqual(t.logs, []);
});
test('the orders page warns only when its heading has not appeared after 15 seconds, once', () => {
  const heads = [], t = tracking('/marketplace/you/shipping_orders/1/', heads);
  assert.deepStrictEqual(t.logs, []);
  t.run(20000); t.run(20000);
  assert.deepStrictEqual(t.logs.map((l) => l.slice(0, 2)), [['warn', 'fb_tracking_markers_missing']]);
  const late = [], ok = tracking('/marketplace/you/shipping_orders', late); late.push('Your orders'); ok.run(20000);
  assert.ok(!ok.logs.some((l) => l[0] === 'warn'));
});
test('only the old copy\'s own error is kept off the error page after a reload', () => {
  const on = {}, root = { addEventListener: (t, f) => { on[t] = f; }, document: { createElement() {} } };
  root.self = root; root.window = root; root.globalThis = root; root.location = { host: 'x', pathname: '/' };
  vm.runInNewContext(read('fas-trace.js'), root);
  const fire = (t, e) => { let hit = false; on[t](Object.assign({ preventDefault: () => { hit = true; } }, e)); return hit; };
  assert.strictEqual(fire('unhandledrejection', { reason: new Error('Extension context invalidated.') }), true);
  assert.strictEqual(fire('error', { message: 'Uncaught Error: Extension context invalidated.' }), true);
  assert.strictEqual(fire('unhandledrejection', { reason: new Error('x is not a function') }), false);
  assert.strictEqual(fire('unhandledrejection', {}), false);
});
test('what is not a fault is logged as information', () => {
  const c = read('fas-content.js');
  for (const code of ['fb_category_guess', 'fb_manual_skip', 'fb_delivery_fb_pickup_only']) assert.ok(c.includes("T('info', '" + code + "'") && !c.includes("T('warn', '" + code + "'"), code);
  assert.match(read('fas-edit-engine.js'), /poshToForm = !!errP && !S\.formFallback/);
});
