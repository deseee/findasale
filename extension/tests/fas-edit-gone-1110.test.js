// 1.0.110 (2026-12-27): price edits that could never work were retried for weeks. Live causes:
//  - Craigslist: the posts were there. Its dashboard pages shift between loads, so a page-by-page read missed a posting ("not found") or saw
//    it twice ("2 active postings share this title", the same id twice).
//  - Mercari m44368407781 (removed by Mercari) and Grailed 104003051 (deleted): the listing page answers HTTP 410, but the edit page opens.
//  - Grailed 105000124: "Price cannot be increased after a price drop".
//  - Poshmark 6ae7854f18ac608416d8fbf3: the Listing Price window did not open, the price went into a box Poshmark ignores, Update saved the old one.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const G = require('../fas-cl-guard.js');
const C = require('../fas-edit-core.js');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const bg = read('background.js');

// ------------------------------------------------------------------------------------------------ tiny DOM
function mk(sels, props) {
  return Object.assign({ sels, kids: [], parent: null, shown: true, clicks: 0, innerText: '', textContent: '', disabled: false, value: undefined, tagName: 'DIV', type: '', name: '', id: '',
    getAttribute(n) { return this.attrs && n in this.attrs ? this.attrs[n] : null; },
    getBoundingClientRect() { let n = this; while (n) { if (!n.shown) return { left: 0, top: 0, width: 0, height: 0 }; n = n.parent; } return { left: 0, top: 0, width: 10, height: 10 }; },
    closest(sel) { const p = sel.split(',').map((x) => x.trim()); let n = this; while (n) { if (p.some((x) => n.sels.includes(x))) return n; n = n.parent; } return null; },
    dispatchEvent() { return true; }, scrollIntoView() {}, focus() {}, select() {}, blur() {},
    click() { this.clicks++; if (this.onClick) this.onClick(); },
  }, props || {});
}
function add(p, c) { c.parent = p; p.kids.push(c); return c; }
function all(r) { const out = []; (function w(n) { n.kids.forEach((k) => { out.push(k); w(k); }); })(r); return out; }
function attach(e) { e.querySelectorAll = (s) => { const p = s.split(',').map((x) => x.trim()); return all(e).filter((x) => p.some((y) => x.sels.includes(y))); }; e.querySelector = (s) => e.querySelectorAll(s)[0] || null; e.kids.forEach(attach); return e; }
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

function load(doc, loc, opts) {
  opts = opts || {};
  let clock = 1e12;
  class FakeDate extends Date { static now() { return clock; } }
  const calls = [];
  const sb = { console, Math, JSON, Promise, Date: FakeDate, clearTimeout, URL, URLSearchParams, calls };
  sb.setTimeout = (f, ms) => { clock += ms || 0; return setImmediate(f); };
  sb.self = sb; sb.window = sb;
  sb.document = Object.assign(doc, { title: opts.title || '', body: { innerText: opts.body || 'Edit your listing', textContent: opts.body || '' } });
  sb.location = Object.assign({ search: '' }, loc);
  sb.requestAnimationFrame = (f) => f();
  sb.getComputedStyle = () => ({});
  ['Event', 'PointerEvent', 'MouseEvent', 'FocusEvent', 'KeyboardEvent'].forEach((n) => { sb[n] = function (t) { this.type = t; }; });
  sb.HTMLInputElement = function () {};
  sb.fetch = async (url, init) => { calls.push({ url: String(url), init: init || {} }); return opts.fetch(String(url), init || {}); };
  sb.FormData = class { constructor() { this.m = new Map(); } set(k, v) { this.m.set(k, v); } has(k) { return this.m.has(k); } forEach(f) { this.m.forEach((v, k) => f(v, k)); } [Symbol.iterator]() { return this.m[Symbol.iterator](); } };
  sb.DOMParser = class { parseFromString(t) { return dashDoc(JSON.parse(t)); } };
  vm.createContext(sb);
  for (const f of ['fas-edit-core.js', 'fas-cl-guard.js', 'fas-edit-engine.js']) vm.runInContext(read(f), sb);
  return { E: sb.FAS_EDIT_ENGINE._test, calls };
}

// ------------------------------------------------------------------------------------------------ Craigslist
function dashRow(r) {
  const tr = mk(['tr.posting-row']);
  add(tr, mk(['td.status[data-postingid]'], { textContent: r.status, attrs: { 'data-postingid': r.id }, classList: { contains: (c) => c === r.status } }));
  add(tr, mk(['td.title a'], { textContent: r.title, href: '' }));
  tr.edit = add(tr, mk(['input[type="submit"]', 'input.managebtn', 'button'], { tagName: 'INPUT', value: 'edit' }));
  return tr;
}
function dashDoc(o) {
  const doc = mk(['#document']);
  const form = mk(['form'], { method: 'post', action: 'https://accounts.craigslist.org/login/home', submitted: 0, requestSubmit() { this.submitted++; } });
  add(doc, form);
  doc.terms = add(form, mk(['input[name="terms"]'], { tagName: 'INPUT', name: 'terms', value: '', form }));
  doc.form = form;
  const table = add(doc, mk(['table.accthp_postings']));
  o.rows.forEach((r) => add(table, dashRow(r)));
  attach(doc);
  doc.body = { textContent: 'Showing 1 - 50 of ' + o.total + ' total', innerText: '' };
  return doc;
}
const TOTAL = 120;
const posts = Array.from({ length: TOTAL }, (_, i) => ({ id: String(7960000000 + i), status: 'active', title: 'Thing number ' + i + ' - $10' }));
const BORDER = Object.assign(posts[50], { title: 'Hall and Oates poster - $20' });
// pages(shift): one full read of the dashboard. shift 1 = the list moved by one row between page 1 and page 2 (a post is missed, another is seen twice).
function server(o) {
  let scans = 0;
  return (url, init) => {
    const reply = (rows) => ({ ok: true, status: 200, text: async () => JSON.stringify({ rows, total: TOTAL }) });
    if (init.method === 'POST') {
      const w = (/terms=([^&]*)/.exec(init.body) || [])[1];
      if (o.searchFails) return { ok: false, status: 500, text: async () => '' };
      return reply(posts.filter((p) => p.id === w || new RegExp('\\b' + w + '\\b', 'i').test(p.title)));
    }
    const n = Number(/filter_page=(\d+)/.exec(url)[1]);
    if (n === 1) scans++;
    const shift = n > 1 ? o.shift(scans) : 0;
    return reply(posts.slice((n - 1) * 50 + shift, n * 50 + shift));
  };
}
const dashLoc = { href: 'https://accounts.craigslist.org/login/home?filter_page=1&show_tab=postings&filter_active=all', hostname: 'accounts.craigslist.org', pathname: '/login/home', search: '?filter_page=1&show_tab=postings&filter_active=all', origin: 'https://accounts.craigslist.org' };
const clItem = (o) => Object.assign({ id: 'i1', title: 'Hall and Oates poster', priceDrift: true, price: 25 }, o);
const page1 = () => dashDoc({ rows: posts.slice(0, 50), total: TOTAL });

test('Craigslist: a saved id is found by one search, with no page-by-page read', async () => {
  const L = load(page1(), dashLoc, { fetch: server({ shift: () => 1 }) });
  const r = await L.E.clLookup(clItem({ remoteListingId: BORDER.id }), 'locate');
  assert.strictEqual(r.target.id, BORDER.id);
  assert.strictEqual(L.calls.length, 1);
  assert.match(L.calls[0].init.body, new RegExp('terms=' + BORDER.id));
});
test('Craigslist: a post missed at a page border by the first read is found by the second', async () => {
  const L = load(page1(), dashLoc, { fetch: server({ searchFails: true, shift: (s) => (s === 1 ? 1 : 0) }) });
  const r = await L.E.clLookup(clItem({ remoteListingId: BORDER.id }), 'locate');
  assert.ok(r.target, JSON.stringify(r.fail && r.fail.code));
  assert.strictEqual(r.target.id, BORDER.id);
});
test('Craigslist: reads that never cover every post say "could not read", never "not found"', async () => {
  const L = load(page1(), dashLoc, { fetch: server({ searchFails: true, shift: () => 1 }) });
  const r = await L.E.clLookup(clItem({ remoteListingId: BORDER.id }), 'locate');
  assert.strictEqual(r.fail.code, 'dashboard_scan_failed');
  assert.match(r.fail.reason, /incomplete_119_of_120/);
});
test('Craigslist: a post that really is not there is still reported not found, after one complete read', async () => {
  const L = load(page1(), dashLoc, { fetch: server({ shift: () => 0 }) });
  const r = await L.E.clLookup(clItem({ title: 'Zebra lamp', remoteListingId: '7999999999' }), 'locate');
  assert.strictEqual(r.fail.code, 'listing_not_found_on_dashboard');
  assert.strictEqual(L.calls.filter((c) => /filter_page=1&/.test(c.url)).length, 1);
});
test('Craigslist: the same posting id twice is one post; two different ids are still ambiguous', () => {
  const row = (id) => ({ postingId: id, status: 'active', titleRaw: 'Twins Sons - $5' });
  const m = (a, b) => a.indexOf(b) === 0;
  assert.strictEqual(G.classifyLookup([row('7968474651'), row('7968474651')], { title: 'Twins Sons', matcher: m }).kind, 'found');
  assert.strictEqual(G.classifyLookup([row('7968474651'), row('7968474652')], { title: 'Twins Sons', matcher: m }).kind, 'ambiguous');
});
test('Craigslist reconcile: a repeated row cannot stand in for a missed one', () => {
  const r = (id) => ({ postingId: id, status: 'active', titleRaw: 'T' + id });
  const d = G.reconcileDecide({ scan: { loggedIn: true, accountOk: true, complete: true, total: 3, rows: [r('1111111'), r('2222222'), r('2222222')] }, items: [{ id: 'A', title: 'Missed one', remoteId: '3333333' }], state: { A: { firstAt: 1, lastAt: 1, count: 1 } }, now: 9e9 });
  assert.deepStrictEqual([d.ok, d.skip, d.toReport.length], [false, 'row_count_mismatch', 0]);
});
test('Craigslist: the post is opened through the search box, and a row that moved is looked up once more, then given up', async () => {
  const doc = page1();
  const L = load(doc, dashLoc, { fetch: server({ shift: () => 0 }) });
  const ctx = (scratch) => ({ platform: 'CRAIGSLIST', cfg: {}, scratch, item: clItem({ remoteListingId: BORDER.id }) });
  const r = await L.E.clStep(ctx({}));
  await flush();
  assert.strictEqual(r.state, 'continue');
  assert.strictEqual(r.scratch.targetId, BORDER.id);
  assert.strictEqual(doc.terms.value, BORDER.id);
  assert.strictEqual(doc.form.submitted, 1);
  const again = await L.E.clStep(ctx({ targetId: BORDER.id }));
  assert.deepStrictEqual([again.state, again.scratch.targetId, again.scratch.hopRetried], ['goto', '', true]);
  assert.match(again.url, /filter_active=all/);
  assert.strictEqual((await L.E.clStep(ctx({ targetId: BORDER.id, hopRetried: true }))).code, 'listing_not_found_on_dashboard');
});
test('Craigslist: reading the saved price back searches for the post first, then reads pages', async () => {
  const doc = page1();
  const L = load(doc, dashLoc, { fetch: server({ shift: () => 0 }) });
  const ctx = (s) => ({ platform: 'CRAIGSLIST', cfg: {}, scratch: Object.assign({ phase: 'verify', postingId: BORDER.id, priceSet: true }, s), item: clItem({ price: 20 }) });
  const a = await L.E.clStep(ctx({}));
  await flush();
  assert.deepStrictEqual([a.state, a.scratch.verifySearched, doc.form.submitted], ['continue', true, 1]);
  const found = load(dashDoc({ rows: [BORDER], total: 1 }), dashLoc, { fetch: server({ shift: () => 0 }) });
  assert.strictEqual((await found.E.clStep(ctx({ verifySearched: true }))).state, 'done');
  const b = await L.E.clStep(ctx({ verifySearched: true }));
  assert.deepStrictEqual([b.state, b.scratch.verifyPaged], ['goto', true]);
  const c = await L.E.clStep(ctx({ verifySearched: true, verifyPaged: true }));
  assert.match(c.url, /filter_page=2&/);
});

// ------------------------------------------------------------------------------------------------ Mercari / Grailed: gone
function formPage(name, sels, value, label) {
  const doc = mk(['#document']);
  doc.price = add(doc, mk(sels.concat(['input']), { tagName: 'INPUT', type: 'tel', name, value, attrs: { name, type: 'tel', 'data-testid': 'Price' } }));
  doc.save = add(doc, mk(['button', 'button[type="submit"]', 'button[data-testid="ListButton"]'], { tagName: 'BUTTON', innerText: label, textContent: label, attrs: { type: 'submit', 'data-testid': 'ListButton' } }));
  return attach(doc);
}
const mercDoc = () => formPage('sellPrice', ['input#Price[name="sellPrice"][data-testid="Price"]', 'input[name="sellPrice"]'], '0', 'Update');
const grDoc = () => formPage('price', ['input[type="tel"][name="price"]', 'input[name="price"]'], '225', 'PUBLISH');
const mercLoc = (id) => ({ href: 'https://www.mercari.com/sell/edit/' + id + '/', hostname: 'www.mercari.com', pathname: '/sell/edit/' + id + '/', origin: 'https://www.mercari.com' });
const grLoc = (id) => ({ href: 'https://www.grailed.com/listings/' + id + '/edit', hostname: 'www.grailed.com', pathname: '/listings/' + id + '/edit', origin: 'https://www.grailed.com' });
const ctxOf = (platform, id, o) => ({ platform, cfg: {}, scratch: { phase: 'locate' }, item: Object.assign({ id: 'i1', title: 'Marlboro sign', priceDrift: true, price: 250, remoteListingId: id }, o) });

test('Mercari: a listing Mercari took down (410) is reported gone before anything is typed', async () => {
  const doc = mercDoc();
  const L = load(doc, mercLoc('m44368407781'), { fetch: async () => ({ ok: false, status: 410 }) });
  const r = await L.E.mercStep(ctxOf('MERCARI', 'm44368407781'));
  await flush();
  assert.strictEqual(r.code, 'listing_gone_on_marketplace');
  assert.strictEqual(r.details.goneId, 'm44368407781');
  assert.deepStrictEqual([doc.price.value, doc.save.clicks], ['0', 0]);
  assert.strictEqual(L.calls[0].url, 'https://www.mercari.com/us/item/m44368407781/');
});
test('Grailed: deleted:true, or a 410, is gone; PUBLISH is never pressed', async () => {
  for (const res of [{ ok: true, status: 200, json: async () => ({ data: { id: 104003051, deleted: true } }) }, { ok: false, status: 410 }]) {
    const doc = grDoc();
    const L = load(doc, grLoc('104003051'), { fetch: async () => res });
    const r = await L.E.grStep(ctxOf('GRAILED', '104003051'));
    await flush();
    assert.strictEqual(r.code, 'listing_gone_on_marketplace');
    assert.deepStrictEqual([doc.price.value, doc.save.clicks], ['225', 0]);
  }
});
test('Nothing but that proof counts: 200, 404, 403, 500, a network error, another listing\'s record, a bad answer', async () => {
  const answers = [{ ok: true, status: 200, json: async () => ({ data: { id: 104003051, deleted: false } }) }, { ok: false, status: 404 }, { ok: false, status: 403 }, { ok: false, status: 500 },
    { ok: true, status: 200, json: async () => ({ data: { id: 999, deleted: true } }) }, { ok: true, status: 200, json: async () => { throw new Error('html'); } }];
  for (const a of answers) {
    assert.strictEqual(await load(grDoc(), grLoc('104003051'), { fetch: async () => a }).E.savedListingGone('GRAILED', '104003051'), '');
    assert.strictEqual(await load(mercDoc(), mercLoc('m1'), { fetch: async () => a }).E.savedListingGone('MERCARI', 'm1'), '');
  }
  assert.strictEqual(await load(grDoc(), grLoc('1'), { fetch: async () => { throw new Error('offline'); } }).E.savedListingGone('GRAILED', '1'), '');
});
test('An item with no saved id is never declared gone', async () => {
  const L = load(grDoc(), grLoc('104003051'), { fetch: async () => ({ ok: false, status: 410 }) });
  const r = await L.E.grStep(ctxOf('GRAILED', '', {}));
  assert.notStrictEqual(r.code, 'listing_gone_on_marketplace');
  assert.strictEqual(L.calls.length, 0);
});

// ------------------------------------------------------------------------------------------------ Grailed: no price increase
test('Grailed: "Price cannot be increased after a price drop" gets its own code', async () => {
  const L = load(grDoc(), grLoc('105000124'), { body: 'Edit your listing ' + 'x'.repeat(6000) + ' Price cannot be increased after a price drop', fetch: async () => ({ ok: false, status: 404 }) });
  const r = await L.E.grStep(Object.assign(ctxOf('GRAILED', '105000124'), { scratch: { phase: 'saved', raising: true, editUrl: 'https://www.grailed.com/listings/105000124/edit' } }));
  assert.strictEqual(r.code, 'price_increase_refused');
});
test('A refused price waits until the wanted price changes', () => {
  const e = C.normalizeEntry({ id: 'i1', title: 'Rebecca Stone tee', newPrice: 115 }, 'GRAILED');
  const res = { state: 'fail', code: 'price_increase_refused' };
  assert.ok(C.isPriceRefused(res, e));
  assert.ok(!C.isPriceRefused({ state: 'fail', code: 'verify_mismatch' }, e));
  const now = 1.8e12, day = 864e5, st = C.recordPriceRefused(e, now, 'x');
  assert.strictEqual(C.shouldAttempt(st, now + day, e), false);
  assert.strictEqual(C.shouldAttempt(st, now + 29 * day, e), false);
  assert.strictEqual(C.shouldAttempt(st, now + 31 * day, e), true);
  assert.strictEqual(C.shouldAttempt(st, now + day, Object.assign({}, e, { price: 70 })), true);
});

// ------------------------------------------------------------------------------------------------ Poshmark: price window
function poshPage(opensOn) {
  const doc = mk(['#document']);
  const modal = add(doc, mk(['.modal', '.listing-price-suggestion-modal'], { shown: false }));
  const mi = add(modal, mk(['#listing-price-modal-listing-price-input', 'input'], { value: '', attrs: { 'aria-label': 'Listing Price' } }));
  const done = add(modal, mk(['button'], { innerText: 'Done', textContent: 'Done' }));
  const main = add(doc, mk(['input[data-vv-name="listingPrice"]', 'input'], { value: '80', attrs: { 'data-vv-name': 'listingPrice' } }));
  main.onClick = () => { if (main.clicks >= opensOn) { modal.shown = true; mi.value = main.value; } };
  done.onClick = () => { main.value = mi.value; modal.shown = false; };
  attach(doc);
  return { doc, main, done, mi };
}
const poshLoc = { href: 'https://poshmark.com/edit-listing/x', hostname: 'poshmark.com', pathname: '/edit-listing/x', origin: 'https://poshmark.com' };
test('Poshmark: the price window is tried again when the first click does nothing', async () => {
  const P = poshPage(2);
  const d = await load(P.doc, poshLoc, {}).E.poshSetPriceViaModal('89');
  assert.deepStrictEqual([d.ok, d.opens, P.main.value], [true, 2, '89']);
});
test('Poshmark: the window opens on the focus event when Chrome is not the program in front (a click sends none)', async () => {
  const P = poshPage(99);
  P.main.dispatchEvent = (e) => { if (e.type === 'focus') { P.doc.querySelector('.listing-price-suggestion-modal').shown = true; P.mi.value = P.main.value; } return true; };
  const d = await load(P.doc, poshLoc, {}).E.poshSetPriceViaModal('89');
  assert.deepStrictEqual([d.ok, d.opens, P.main.value], [true, 1, '89']);
});
test('Poshmark: a window that never opens is a failure, and nothing is typed into the box Poshmark ignores', async () => {
  const P = poshPage(99);
  const d = await load(P.doc, poshLoc, {}).E.poshSetPriceViaModal('89');
  assert.deepStrictEqual([d.ok, d.via, P.main.value, P.main.clicks], [false, 'price_window_did_not_open', '80', 3]);
});
test('Poshmark: a hold left by the old typing fault is dropped; a new one, or any other code, stays', () => {
  const e = C.normalizeEntry({ id: 'i1', title: 'World Heroes', newPrice: 89 }, 'POSHMARK'), now = 1.8e12;
  const hold = C.poshHoldFor(e, { code: 'verify_mismatch', scratch: { apiFlagged: 'fragile' } }, now);
  assert.ok(C.isPoshEditHeld(hold, e, now + 1));
  const old = Object.assign({}, hold); delete old.rev;
  assert.ok(!C.isPoshEditHeld(old, e, now + 1));
  assert.ok(C.isPoshEditHeld(Object.assign({}, old, { code: 'poshmark_flagged' }), e, now + 1));
  assert.ok(!C.poshHoldEligible('POSHMARK', { state: 'fail', code: 'price_window_did_not_open', scratch: { apiFlagged: 'fragile' } }), 'our own failed click is retried, not held');
});

// ------------------------------------------------------------------------------------------------ background: what a gone listing does
function extract(name) {
  const i = bg.indexOf('async function ' + name + '(');
  let d = 0;
  for (let k = bg.indexOf(') {', i) + 2; k < bg.length; k++) { if (bg[k] === '{') d++; else if (bg[k] === '}' && --d === 0) return bg.slice(i, k + 1); }
  throw new Error('unbalanced');
}
async function runPump(platform, result, server, startState, termsOn) {
  const posted = [], logged = [], notified = [];
  const state = Object.assign({ items: {}, hourly: {}, platformBackoff: {}, idCache: {} }, startState || {});
  const noop = () => {}, anoop = async () => {};
  const chrome = { runtime: {}, tabs: { query: async () => [], create: async () => ({ id: 5 }), update: (a, b, cb) => cb && cb(), remove: (a, cb) => cb && cb() },
    storage: { local: { get: async () => ({}), set: anoop, remove: anoop } }, notifications: { create: noop } };
  const known = { console, Date, Math, JSON, Promise, Number, String, Object, Set, Array, RegExp, Error, encodeURIComponent, isFinite, parseInt, chrome, FAS_EDIT_CORE: C, FAS_EDIT_RUN_KEY: 'r', FAS_EDIT_KEPT_TAB_KEY: 'k', FAS_EDIT_NEEDS_USER_CODES: [], FAS_EDIT_TARGET_REFUSED_CODES: [],
    apiFetch: async (u, o) => { posted.push([u, o && o.body]); return server; }, sleep: anoop, fasT: noop, fasTOnce: noop,
    fasEditGetState: async () => state, fasEditApplyItem: async () => result, fasEditLogEntry: async (l, p, e, code) => { logged.push(code); }, fasEditNotifyFailures: noop, fasEditNotifyTermsWaits: (t) => { notified.push(...t); }, fasFbShipTermsOnEdits: async () => termsOn, getPlatformUnavailable: async () => null, fasEditConfirm: async () => ({ ok: true }) };
  known.self = known;
  const box = vm.createContext(new Proxy(known, { has: () => true, get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && /^fas[A-Z]/.test(k) ? anoop : undefined)) }));
  const fn = vm.runInContext('(' + extract('fasEditRunPlatform') + ')', box);
  const out = await fn(platform, [{ id: 'i1', title: 'Marlboro sign', newPrice: 250, remoteListingId: 'm44368407781' }]);
  return { out, posted, logged, state, notified };
}
const goneRes = (id) => ({ state: 'fail', code: 'listing_gone_on_marketplace', reason: 'gone', scratch: {}, details: { goneId: id, proof: 'HTTP 410 on its item page' } });
test('background: a gone listing is recorded as a verified "not found" (so it is not posted again by itself) and leaves the retry list', async () => {
  const r = await runPump('MERCARI', goneRes('m44368407781'), { ok: true }, { items: { 'MERCARI:i1': { attempts: 0, nextAt: 1, parkedUntil: 1 } } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.posted)), [['/extension/items/i1/removal-skipped', { reason: 'listing_not_found', platform: 'MERCARI', confirmedGone: true, verifyOnly: true }]]);
  assert.strictEqual(r.state.items['MERCARI:i1'], undefined);
  assert.deepStrictEqual(r.logged, ['listing_gone']);
});
test('background: when FindA.Sale does not take the report, or the id is not the saved one, it stays an ordinary failure', async () => {
  const a = await runPump('MERCARI', goneRes('m44368407781'), { ok: false, status: 500 });
  assert.strictEqual(a.state.items['MERCARI:i1'].attempts, 1);
  const b = await runPump('MERCARI', goneRes('m1'), { ok: true });
  assert.strictEqual(b.posted.length, 0);
  assert.strictEqual(b.state.items['MERCARI:i1'].attempts, 1);
});
test('background: a price change stopped at Facebook\'s Shipping Terms waits for the organizer and says so once; the switch lets it run', async () => {
  const stop = { state: 'fail', code: 'shipping_terms_needs_you', reason: 'x', scratch: {} };
  const a = await runPump('FACEBOOK', stop, { ok: true });
  assert.strictEqual(a.state.items['FACEBOOK:i1'].termsWait, true); assert.deepStrictEqual(a.logged, ['shipping_terms_needs_you']); assert.strictEqual(a.notified.length, 1);
  const wait = () => ({ items: { 'FACEBOOK:i1': C.recordTermsWait({ price: 250 }, Date.now()) } });
  const b = await runPump('FACEBOOK', stop, { ok: true }, wait(), false);
  assert.strictEqual(b.out, 'nothing_due'); assert.strictEqual(b.logged.length, 0);
  const c = await runPump('FACEBOOK', { state: 'done', details: {}, scratch: { fbTermsAccepted: true } }, { ok: true }, wait(), true);
  assert.ok(c.logged.length >= 1 && !c.state.items['FACEBOOK:i1']);
});
test('background: a refused price increase is held, not backed off', async () => {
  const r = await runPump('GRAILED', { state: 'fail', code: 'price_increase_refused', reason: 'no', scratch: {} }, { ok: true });
  assert.strictEqual(r.state.items['GRAILED:i1'].refusedPrice, 25000);
  assert.strictEqual(r.posted.length, 0);
});
test('background: the plain /removed call is never used for a gone Mercari or Grailed listing (the auto queue would post it again)', () => {
  const i = bg.indexOf("res.code === 'listing_gone_on_marketplace'");
  assert.ok(i > 0 && !/\/removed'/.test(bg.slice(i, bg.indexOf('let poshHoldNew', i))));
});
test('a new version gives failed items one fresh start, and keeps a refused price, the hourly caps and a platform backoff', () => {
  const C = require('../fas-edit-core.js');
  const st = { retryVer: '1.0.110', items: { 'FACEBOOK:a': { attempts: 0, parkedUntil: 9e15, nextAt: 9e15 }, 'GRAILED:b': { refusedPrice: 11500, parkedUntil: 9e15 } }, hourly: { CRAIGSLIST: [1] }, platformBackoff: { FACEBOOK: { until: 5 } } };
  const n = C.freshRetriesFor(st, '1.0.111');
  assert.deepStrictEqual(Object.keys(n.items), ['GRAILED:b']);
  assert.deepStrictEqual([n.retryVer, n.hourly, n.platformBackoff], ['1.0.111', { CRAIGSLIST: [1] }, { FACEBOOK: { until: 5 } }]);
  n.items['FACEBOOK:a'] = { attempts: 1, nextAt: 9e15 };
  assert.ok(C.freshRetriesFor(n, '1.0.111').items['FACEBOOK:a'], 'only once per version');
  assert.ok(/return \{ retryVer: s\.retryVer,/.test(bg), 'the version is saved with the state');
});
test('manifest is at least 1.0.110', () => {
  const v = JSON.parse(read('manifest.json')).version.split('.').map(Number);
  assert.ok(v[0] > 1 || v[1] > 0 || v[2] >= 110);
});
