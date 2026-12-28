// 2026-12-28: a held Poshmark price change the organizer then made on Poshmark by hand (live: World Heroes cartridge, $80 -> $89) kept saying
// "Poshmark needs you to confirm this edit" for up to 30 days. The extension now reads the public listing page and drops the hold once the
// live price already is the wanted one. It never opens a tab, signs in, or saves anything on Poshmark for this.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../fas-edit-core.js');
const bg = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8').replace(/\r\n/g, '\n');
const NOW = 1_800_000_000_000, MIN = 60000, H = 60 * MIN, D = 24 * H;
const LID = '6ae7854f18ac608416d8fbf3';
// Same tags, order and quoting as the live page read on 2026-12-28.
const pageHtml = (o) => {
  o = Object.assign({ id: LID, price: '89.0', cur: 'USD', avail: 'instock' }, o);
  const m = (p, v) => (v == null ? '' : '<meta data-vue-meta="1" property="' + p + '" content="' + v + '">');
  return '<html><head>' + m('og:title', 'World Heroes Neo Geo MVS Arcade Cart') + m('product:availability', o.avail) + m('product:retailer_item_id', o.id) + m('product:price:amount', o.price) + m('product:price:currency', o.cur) + '</head><body><p>$12</p></body></html>';
};
const entry = (o) => C.normalizeEntry(Object.assign({ id: 'cmu5okhze000wrd9b65guedwn', title: 'World Heroes Neo Geo MVS Arcade Cartridge', price: 89.49, priceDrift: true, quantityDrift: false, quantity: 1, remoteListingId: LID }, o), 'POSHMARK');
const holdFor = (e, at) => C.poshHoldFor(e, { state: 'fail', code: 'poshmark_oversized_check', scratch: { apiFlagged: 'oversized' } }, at);

test('the listing page is read only when it states its own id, a USD price and stock plainly', () => {
  assert.deepStrictEqual(C.poshListingPageState(pageHtml()), { id: LID, price: 89, inStock: true });
  assert.strictEqual(C.poshListingPageState(pageHtml({ avail: 'out of stock' })).inStock, false);
  for (const bad of [{ id: null }, { id: 'abc' }, { price: null }, { price: '' }, { price: '89,00' }, { price: '$89' }, { cur: 'CAD' }, { cur: null }]) assert.strictEqual(C.poshListingPageState(pageHtml(bad)), null, JSON.stringify(bad));
  assert.strictEqual(C.poshListingPageState(pageHtml() + '<meta property="product:price:amount" content="80.0">'), null, 'two prices: not understood');
  for (const junk of ['', null, '<html>Are you a robot?</html>']) assert.strictEqual(C.poshListingPageState(junk), null);
  assert.strictEqual(C.poshListingPageState("<meta content='89.0' property='product:price:amount'><meta content='" + LID + "' property='product:retailer_item_id'><meta content='USD' property='product:price:currency'>").price, 89, 'attribute order and quotes do not matter');
});

test('done only for this listing, for sale, at the wanted price (Poshmark keeps whole dollars)', () => {
  const p = (o) => C.poshListingPageState(pageHtml(o));
  assert.ok(C.poshHeldDone(entry(), p()));
  assert.ok(!C.poshHeldDone(entry(), p({ price: '80.0' })), 'still the old price');
  assert.ok(!C.poshHeldDone(entry(), p({ id: '6ae7854f18ac608416d8fbf4' })), 'another listing');
  assert.ok(!C.poshHeldDone(entry(), p({ avail: 'out of stock' })), 'sold');
  assert.ok(!C.poshHeldDone(entry({ remoteListingId: '', remoteListingUrl: '' }), p()));
  assert.ok(!C.poshHeldDone(entry(), null));
});

test('which held items are looked at, and how often', () => {
  const e = entry(), hold = holdFor(e, NOW - H), holds = { [e.id]: hold };
  const ids = (h, list, c, now) => C.poshHeldToCheck(h, list, c, now == null ? NOW : now).map((x) => x.id);
  assert.deepStrictEqual(ids(holds, [e], {}), [e.id]);
  assert.deepStrictEqual(ids(holds, [e], { [e.id]: NOW - 30 * MIN }), [], 'at most hourly');
  assert.deepStrictEqual(ids(holds, [e], { [e.id]: NOW - H }), [e.id]);
  const old = { [e.id]: holdFor(e, NOW - 3 * D) };
  assert.deepStrictEqual(ids(old, [e], { [e.id]: NOW - 2 * H }), [], 'twice a day once the hold is old');
  assert.deepStrictEqual(ids(old, [e], { [e.id]: NOW - 12 * H }), [e.id]);
  assert.deepStrictEqual(ids(holds, [e], { [e.id]: NOW + D }), [e.id], 'a clock set back does not block it');
  assert.deepStrictEqual(ids({}, [e], {}), [], 'not held: the normal edit handles it');
  assert.deepStrictEqual(ids(holds, [entry({ price: 95 })], {}), [], 'the wanted price changed: no longer this hold');
  const q = entry({ quantity: 2, quantityDrift: true });
  assert.deepStrictEqual(ids({ [q.id]: holdFor(q, NOW - H) }, [q], {}), [], 'a held quantity cannot be read from the page');
  const n = entry({ remoteListingId: '', remoteListingUrl: '' });
  assert.deepStrictEqual(ids({ [n.id]: holdFor(n, NOW - H) }, [n], {}), [], 'no saved listing id');
  const many = [1, 2, 3, 4, 5].map((i) => entry({ id: 'item00000' + i })), hs = {}; many.forEach((m) => { hs[m.id] = holdFor(m, NOW - H); });
  assert.deepStrictEqual(ids(hs, many, { item000001: NOW - 2 * H, item000002: NOW - 5 * H }), ['item000003', 'item000004', 'item000005'], 'three per run, never looked at first');
});

const start = bg.indexOf("const FAS_POSH_HELD_CHECK_KEY = "), end = bg.indexOf('async function fasEditCloseKeptTab()');
function world(o) {
  const w = Object.assign({ store: {}, status: 200, html: pageHtml(), confirm: { ok: true }, fetched: [], confirmed: [], cleared: [], log: [] }, o);
  const args = {
    FAS_EDIT_CORE: C, FAS_POSH_EDIT_HOLD_KEY: 'fasPoshEditHold',
    chrome: { storage: { local: { get: async () => JSON.parse(JSON.stringify(w.store)), set: async (v) => { Object.assign(w.store, JSON.parse(JSON.stringify(v))); } } } },
    fetch: async (u, opts) => { w.fetched.push([u, opts]); if (w.throws) throw new Error('offline'); return { ok: w.status === 200, status: w.status, text: async () => w.html }; },
    AbortSignal: { timeout: () => undefined },
    fasEditConfirm: async (p, e) => { w.confirmed.push([p, e.id]); return w.confirm; },
    fasPoshEditHoldClear: async (id) => { w.cleared.push(id); }, fasEditLogEntry: async (...a) => { w.log.push(a[3]); },
  };
  w.settle = new Function(...Object.keys(args), bg.slice(start, end) + '\nreturn fasPoshHeldSettle;')(...Object.values(args));
  return w;
}
const e = entry(), heldStore = () => ({ fasPoshEditHold: { [e.id]: holdFor(e, NOW - 20 * H) } });

test('the live price already matches: reported, hold dropped, one plain read and nothing else', async () => {
  const w = world({ store: heldStore() });
  assert.deepStrictEqual(await w.settle([e], NOW), [e.id]);
  assert.strictEqual(w.fetched.length, 1);
  assert.strictEqual(w.fetched[0][0], 'https://poshmark.com/listing/' + LID);
  assert.strictEqual(w.fetched[0][1].credentials, 'omit');
  assert.ok(!w.fetched[0][1].method && !w.fetched[0][1].body, 'a GET');
  assert.deepStrictEqual([w.confirmed, w.cleared, w.log], [[['POSHMARK', e.id]], [e.id], ['posh_hold_already_changed']]);
});

test('anything else leaves the hold exactly as it was', async () => {
  for (const o of [{ html: pageHtml({ price: '80.0' }) }, { html: 'verify you are human' }, { html: pageHtml({ avail: 'sold' }) }, { status: 404 }, { status: 403 }, { throws: true }]) {
    const w = world(Object.assign({ store: heldStore() }, o));
    assert.deepStrictEqual(await w.settle([e], NOW), []);
    assert.deepStrictEqual([w.confirmed, w.cleared], [[], []], JSON.stringify(o).slice(0, 60));
    assert.deepStrictEqual(w.store.fasPoshEditHold, heldStore().fasPoshEditHold);
    await w.settle([e], NOW + 20 * MIN);
    assert.strictEqual(w.fetched.length, 1, 'not asked again on the next check');
  }
  const w = world({ store: heldStore(), confirm: { ok: false } });
  assert.deepStrictEqual(await w.settle([e], NOW), []);
  assert.deepStrictEqual(w.cleared, [], 'FindA.Sale did not take the report: still held, tried again later');
});

test('a refusal from Poshmark ends the round, and looks for gone holds are forgotten', async () => {
  const many = [1, 2, 3].map((i) => entry({ id: 'item00000' + i })), hs = {}; many.forEach((m) => { hs[m.id] = holdFor(m, NOW - H); });
  const w = world({ store: { fasPoshEditHold: hs, fasPoshHeldChecked: { gone0000001: NOW - D } }, status: 429 });
  await w.settle(many, NOW);
  assert.strictEqual(w.fetched.length, 1);
  assert.deepStrictEqual(Object.keys(w.store.fasPoshHeldChecked).sort(), ['item000001', 'item000002', 'item000003']);
});

test('nothing held: no storage write and no request', async () => {
  const w = world({ store: {} });
  assert.deepStrictEqual(await w.settle([e], NOW), []);
  assert.strictEqual(w.fetched.length, 0); assert.deepStrictEqual(w.store, {});
});

test('the edit run settles held items after the pause check and still never retries them', () => {
  const run = bg.slice(bg.indexOf('async function fasEditRunPlatform'));
  const at = run.indexOf('fasPoshHeldSettle(all.filter((e) => poshHeldIds.has(e.id)), now)');
  assert.ok(at > 0 && run.indexOf('fasIsPlatformPaused(platform)') < at && at < run.indexOf('filter((e) => !poshHeldIds.has(e.id))'));
});
