'use strict';
// Sold prices from the seller's own order pages (extension 1.0.117): run with `node extension/tests/fas-sale-orders.test.js`.
// The page snippets keep the structure seen live on 2026-12-28. Titles, ids and buyers are made up.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..');
const S = require('../fas-sale-orders.js');
const NOW = 1_800_000_000_000, MIN = 60000, HOUR = 60 * MIN;

// money and days: exactly the shapes these pages print, nothing else
assert.strictEqual(S.money('$1,234.50'), 1234.5); assert.strictEqual(S.money(' $7 '), 7);
['7', '€7.00', '$0', '$5 off', '', null, '$12.345'].forEach((v) => assert.strictEqual(S.money(v), null, String(v)));
assert.strictEqual(S.day('Dec 01, 2026'), '2026-12-01'); assert.strictEqual(S.day('Nov 8, 2026'), '2026-11-08'); assert.strictEqual(S.day('yesterday'), undefined);

// one order once; a row without an id, title or price is not an order
assert.deepStrictEqual(S.finish([{ orderId: 'a', title: 'T', price: 5 }, { orderId: 'a', title: 'T', price: 5 }, { orderId: 'b', title: 'T', price: null }, null, { orderId: '', title: 'T', price: 1 }]).length, 1);

// A tiny element: just what the readers use.
function el(o) {
  o = o || {};
  return { textContent: o.text || '', innerText: o.lines ? o.lines.join('\n') : o.text || '', getAttribute: (n) => (n === 'href' ? o.href || null : null),
    querySelector: (s) => (o.q && o.q[s]) || null, querySelectorAll: (s) => (o.qa && o.qa[s]) || [], click() { if (o.click) o.click(); } };
}
const doc = (qa) => el({ qa });

// Facebook
const fb = (id, lines) => el({ href: '/marketplace/you/shipping_orders/' + id + '/?ref=x', lines });
const fbOrders = S.finish(S.READERS.FACEBOOK(doc({ 'a[href*="/marketplace/you/shipping_orders/"]': [
  fb('10170000000000001', ['Unread', 'Your order must be shipped by Fri, Jan 1']),
  el({ href: '/marketplace/you/shipping_orders/?x=1', lines: ['Shipping orders'] }),
  fb('10170000000000001', ['Blue Vase 1972', 'Total: $14.00', 'Ship by Fri, Jan 1', '·', 'USPS Ground Advantage']),
  fb('10170000000000002', ['Red Vase 1975', 'Total: $1,216.00', 'Delivered']),
  fb('10170000000000003', ['Green Vase', 'Total: $9.00', 'Canceled']),
] })));
assert.deepStrictEqual(fbOrders, [{ orderId: '10170000000000001', title: 'Blue Vase 1972', price: 14 }, { orderId: '10170000000000002', title: 'Red Vase 1975', price: 1216 },
  { orderId: '10170000000000003', title: 'Green Vase', price: 9, canceled: true }], 'Facebook does not say whether a canceled order was shipped');
// An order's own page: the day its label was made. Two copies have one price for both, so they are left to the list.
const NOW_DAY = new Date('2026-12-28T12:00:00');
const fbPage = (count, made) => S.READERS.FACEBOOK(Object.assign(doc({}), { body: el({ lines: ['Order details', 'Order #10170000000000009 Copy', 'Patch Cable', '$6.00', '· Quantity: ' + count, 'Order status', 'Delivered',
  'Shipping label created', made, 'In transit', 'Aug 28 at 2:13 AM'] }) }), NOW_DAY);
assert.deepStrictEqual(fbPage(1, 'Aug 24 at 7:49 AM'), [{ orderId: '10170000000000009', title: 'Patch Cable', price: 6, soldOn: '2026-08-24' }]);
assert.deepStrictEqual(fbPage(1, 'Dec 30 at 7:49 AM')[0].soldOn, '2025-12-30');
assert.deepStrictEqual(fbPage(2, 'Aug 24 at 7:49 AM'), []); assert.deepStrictEqual(fbPage(1, 'Print label'), []);

// Vinted: bundles have one price for several items, so they are left out
const vt = (id, title, lines) => el({ href: 'https://www.vinted.com/inbox/' + id, q: { '[data-testid="my-orders-item--title"]': el({ text: title }), '[data-testid="my-orders-item--content"]': el({ lines }) } });
const vtDoc = doc({ '[data-testid="my-orders-item"]': [
  vt('a1b2c3d4-0000-4000-8000-000000000001', 'Pick Holder, Series 5005', ['$5.99', 'Order completed successfully. The buyer accepted the item.']),
  vt('a1b2c3d4-0000-4000-8000-000000000002', 'Bundle 4 items', ['$13.92', 'Order completed successfully.']),
  vt('a1b2c3d4-0000-4000-8000-000000000003', 'Old Lamp', ['$9.00', 'Order cancelled. The buyer was refunded.']),
] });
assert.deepStrictEqual(S.finish(S.READERS.VINTED(vtDoc)), [{ orderId: 'a1b2c3d4-0000-4000-8000-000000000001', title: 'Pick Holder, Series 5005', price: 5.99 }]);

// Mercari: a cancelled order is not a sale
const mc = (id, first, title, price) => el({ lines: [first, title], q: { 'a[href*="/transaction/order_status/"]': el({ href: '/transaction/order_status/' + id + '/' }), '[data-testid="ItemPrice"]': el({ text: price }) },
  qa: { 'a[href*="/item/"]': [el({ text: '' }), el({ text: title })] } });
assert.deepStrictEqual(S.finish(S.READERS.MERCARI(doc({ '[data-testid="ListingRow"]': [mc('m55500000001', 'SOLD', 'Game Cart', '$61.60'), mc('m55500000002', 'Canceled', 'Game Box', '$5.00')] }))),
  [{ orderId: 'm55500000001', remoteListingId: 'm55500000001', title: 'Game Cart', price: 61.6 }]);

// Mercari's narrow layout has no price cell: the one amount in the row is the price, two are not guessed between
const narrow = (id, lines) => el({ lines, q: { 'a[href*="/transaction/order_status/"]': el({ href: '/transaction/order_status/' + id + '/' }) }, qa: { 'a[href*="/item/"]': [el({ text: lines[0] })] } });
assert.deepStrictEqual(S.finish(S.READERS.MERCARI(doc({ '[data-testid="ListingRow"]': [narrow('m55500000003', ['Golf Hat', '1', '91', '1.1K', '2d ago', '$40.00', 'View order', 'Relist']), narrow('m55500000004', ['Mug', '$8.00', '$9.00'])] }))),
  [{ orderId: 'm55500000003', remoteListingId: 'm55500000003', title: 'Golf Hat', price: 40 }]);

// Poshmark: columns by their heading, bundles out, cancelled orders marked
const HEAD = ['', 'Order', 'Item(s)', 'Order Date', 'Price', 'Earnings', 'Status'];
const ps = (id, title, count, date, price, status) => { const link = el({ href: '/order/sales/' + id, text: title }); return el({ qa: { td: ['', title, count, date, price, '$1', status].map((t) => el({ text: t })), 'a[href*="/order/sales/"]': [el({ href: '/order/sales/' + id }), link] } }); };
const table = el({ qa: { th: HEAD.map((t) => el({ text: t })), 'tbody tr': [
  ps('aaaaaaaaaaaaaaaaaaaaaaa1', 'Vinyl LP Record', '1', 'Dec 17, 2026', '$10', 'Order Complete'),
  ps('aaaaaaaaaaaaaaaaaaaaaaa2', 'Two things', '2', 'Dec 01, 2026', '$20', 'Order Complete'),
  ps('aaaaaaaaaaaaaaaaaaaaaaa3', 'Bag', '1', 'Dec 01, 2026', '$20', 'Order Cancelled'),
] } });
assert.deepStrictEqual(S.finish(S.READERS.POSHMARK(doc({ table: [table] }))), [{ orderId: 'aaaaaaaaaaaaaaaaaaaaaaa1', title: 'Vinyl LP Record', price: 10, soldOn: '2026-12-17' },
  { orderId: 'aaaaaaaaaaaaaaaaaaaaaaa3', title: 'Bag', price: 20, soldOn: '2026-12-01', canceled: true, undone: { state: 'CANCELED' } }]);

// ---- background: when it opens a page, and that it always closes it ----
const src = fs.readFileSync(path.join(dir, 'background.js'), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf("const FAS_SALE_ORDERS_KEY = "), end = src.indexOf('// A batch that came due while Chrome was closed runs once, now');
assert.ok(start > 0 && end > start, 'block found');
function world(o) {
  o = Object.assign({ store: {}, wanted: [], busy: '', paused: [], open: [], now: NOW, orders: [{ orderId: 'x1234', title: 'T', price: 5 }], created: [], updated: [], removed: [], posts: [], reads: [], logs: [], alarms: [] }, o);
  const chrome = {
    alarms: { create: (name, when) => { o.alarms.push([name, when.delayInMinutes]); } },
    storage: { local: { get: async (k) => { const r = {}; k.forEach((x) => { if (x in o.store) r[x] = JSON.parse(JSON.stringify(o.store[x])); }); return r; }, set: async (v) => { Object.assign(o.store, JSON.parse(JSON.stringify(v))); } } },
    tabs: { create: async (t) => { o.created.push(t); return { id: 77 }; }, update: async (id, t) => { o.updated.push(t); return { id }; }, remove: async (id) => { o.removed.push(id); }, get: async () => ({ status: 'complete' }), query: async () => o.open },
    scripting: { executeScript: async (a) => { if (a.files) return [{}]; if (o.boom) throw new Error('no page'); o.reads.push(a.args); if (Array.isArray(a.args[0])) return [{ result: a.args[0] }]; return [{ result: { ok: true, orders: o.orders } }]; } },
  };
  const apiFetch = async (p, opts) => {
    if (opts) { o.posts.push(opts.body); return { ok: true, data: { summary: { filled: 1 }, lookUp: o.lookUp } }; }
    o.asked = (o.asked || 0) + 1;
    return o.apiDown ? { ok: false } : { ok: true, data: { wanted: o.wanted } };
  };
  const args = { chrome, apiFetch, self: { FAS_SALE_ORDERS: S }, Date: { now: () => o.now }, setTimeout: (f) => f(), fasSelfUpdateBusy: async () => o.busy, fasIsPlatformPaused: async (p) => o.paused.includes(p), fasLog: (...a) => o.logs.push(a) };
  o.run = new Function(...Object.keys(args), src.slice(start, end) + '\nreturn fasReadSaleOrders;')(...Object.values(args));
  return o;
}
const V = { platform: 'VINTED', sales: 3, key: 'k1' };
(async () => {
  let w = world({ wanted: [V] });
  assert.strictEqual(await w.run(), 'VINTED');
  assert.deepStrictEqual(w.created, [{ url: S.PAGES.VINTED[0], active: false }], 'in the background, never over his work');
  assert.deepStrictEqual(w.posts, [{ platform: 'VINTED', orders: w.orders }]); assert.deepStrictEqual(w.removed, [77]); assert.strictEqual(w.store.fasSaleOrders.tab, null);

  // asked at most hourly; the same sales three times, a day apart; then only when the sales change
  assert.strictEqual(await w.run(), 'asked_recently');
  w.now += 2 * HOUR; assert.strictEqual(await w.run(), 'nothing_due');
  w.now += 21 * HOUR; assert.strictEqual(await w.run(), 'VINTED'); w.now += 21 * HOUR; assert.strictEqual(await w.run(), 'VINTED');
  w.now += 48 * HOUR; assert.strictEqual(await w.run(), 'nothing_due', 'three looks are enough');
  w.wanted = [Object.assign({}, V, { key: 'k2' })]; w.now += 2 * HOUR; assert.strictEqual(await w.run(), 'VINTED');
  assert.strictEqual(w.created.length, 4);

  // nothing is opened while something runs, a marketplace is paused, nothing is wanted or the site does not answer
  for (const o of [{ busy: 'edit' }, { paused: ['VINTED'] }, { wanted: [] }, { apiDown: true }, { wanted: [{ platform: 'ETSY', key: 'k' }] }]) {
    w = world(Object.assign({ wanted: [V] }, o)); await w.run(); assert.strictEqual(w.created.length, 0, JSON.stringify(o));
  }
  // while something else runs it asks again in two minutes, and never before the hour is over
  w = world({ wanted: [V], busy: 'recent_work' }); assert.strictEqual(await w.run(), 'busy'); assert.deepStrictEqual(w.alarms, [['fasSaleOrdersRetry', 2]]);
  w.busy = ''; assert.strictEqual(await w.run(), 'VINTED'); w.busy = 'edit'; assert.strictEqual(await w.run(), 'asked_recently'); assert.strictEqual(w.alarms.length, 1);
  // Facebook: only a page that is already open, only looked at, and never closed
  const F = { platform: 'FACEBOOK', sales: 1, key: 'f' };
  w = world({ wanted: [F] }); assert.strictEqual(await w.run(), 'nothing_due'); assert.strictEqual(w.created.length, 0);
  w = world({ wanted: [F], open: [{ id: 5 }] }); assert.strictEqual(await w.run(), 'FACEBOOK');
  assert.deepStrictEqual([w.created.length, w.removed.length, w.reads], [0, 0, [['FACEBOOK', true]]]);
  // asleep, or with nothing on it yet: not a try, so it is read as soon as it is there
  w = world({ wanted: [F], open: [{ id: 5, discarded: true }] }); assert.strictEqual(await w.run(), 'nothing_due'); assert.strictEqual(w.reads.length, 0);
  w = world({ wanted: [F], open: [{ id: 5 }], orders: [] }); assert.strictEqual(await w.run(), 'nothing_due');
  w.orders = [{ orderId: 'x1234', title: 'T', price: 5 }]; w.now += 2 * HOUR; assert.strictEqual(await w.run(), 'FACEBOOK');
  // the open page does not wait behind marketplaces that ask again every day
  w = world({ wanted: [V, { platform: 'MERCARI', key: 'm' }, F], open: [{ id: 5 }] }); assert.strictEqual(await w.run(), 'FACEBOOK, VINTED');
  assert.deepStrictEqual([w.posts.map((x) => x.platform), w.created.length, w.removed], [['FACEBOOK', 'VINTED'], 1, [77]]);
  // Mercari has two pages and one tab
  w = world({ wanted: [{ platform: 'MERCARI', key: 'm' }] }); await w.run(); assert.deepStrictEqual([w.created.length, w.updated.length, w.removed.length, w.posts[0].orders.length], [1, 1, 1, 1]);
  // a page that cannot be read still closes, sends nothing and says why; a tab left by a reload is closed first
  w = world({ wanted: [V], boom: true }); await w.run(); assert.deepStrictEqual([w.posts.length, w.removed, w.logs[0][0]], [0, [77], 'warn']);
  w = world({ store: { fasSaleOrders: { tab: 99, askedAt: NOW } } }); await w.run(); assert.deepStrictEqual(w.removed, [99]);

  // looking at his own open page presses and scrolls nothing
  let pressed = 0; const mine = doc({ '[data-testid="my-orders-item"]': vtDoc.querySelectorAll('[data-testid="my-orders-item"]') });
  mine.querySelector = () => ({ click() { pressed++; } });
  assert.strictEqual((await S.read('VINTED', mine, { look: true })).orders.length, 1); assert.strictEqual(pressed, 0);

  // Vinted's own order list: exact times, canceled orders, what was in a bundle, and which listing an order was for
  const usd = (amount) => ({ amount, currency_code: 'USD' });
  const row = (id, title, amount, tx) => ({ conversation_id: id, date: '2026-11-01T10:00:00-04:00', title, price: usd(amount), transaction_id: tx });
  const pages = {
    'completed|1': { my_orders: [row(11, 'Old Lamp', '9.0', 501)], pagination: { total_pages: 2 } },
    'completed|2': { my_orders: [row(12, 'Bundle 2 items', '13.0', 502), row(13, 'Bundle 3 items', '5.0', 503)], pagination: { total_pages: 2 } },
    'in_progress|1': { my_orders: [], pagination: { total_pages: 0 } },
    'canceled|1': { my_orders: [row(14, 'Neon Sign', '27.99', 504), row(15, 'Coin Tube', '1.25', 505), row(16, 'Old Radio', '8.0', 506)], pagination: { total_pages: 1 } },
  };
  const things = { 501: [{ id: 901, title: 'Lamp', price: usd('9.0') }], 502: [{ id: 902, title: 'Vase', price: usd('10.0') }, { id: 903, title: 'Cup', price: usd('5.0') }] };
  // 504 came back broken, 505 was canceled while its first label was still unused, 506 cannot be read
  const ends = { 504: { status_updated_at: '2026-11-22', suspending_complaint_id: 71, shipment: { status: 400 } }, 505: { status_updated_at: '2026-11-02', suspending_complaint_id: null, shipment: { status: 500 } } };
  const asked = [];
  globalThis.fetch = async (url, o) => {
    asked.push(url); assert.strictEqual(o.method, undefined, 'only reads');
    const t = /transactions\/(\d+)$/.exec(url), l = /status=(\w+)&page=(\d+)$/.exec(url);
    if (/complaints\/71$/.test(url)) return { ok: true, json: async () => ({ message: ' Arrived  broken ', buyer_id: 5 }) };
    if (t && ends[t[1]]) return { ok: true, json: async () => ({ transaction: ends[t[1]] }) };
    if (t && !things[t[1]]) return { ok: false, status: 404 };
    return { ok: true, json: async () => (t ? { transaction: { order: { items: things[t[1]] } } } : pages[l[1] + '|' + l[2]]) };
  };
  const realTimeout = globalThis.setTimeout; globalThis.setTimeout = (f) => realTimeout(f, 0);
  const listed = await S.read('VINTED', vtDoc);
  assert.deepStrictEqual(listed.orders, [
    { orderId: '11', title: 'Old Lamp', price: 9, soldOn: '2026-11-01T10:00:00-04:00' },
    { orderId: '12', title: 'Bundle 2 items', price: 13, soldOn: '2026-11-01T10:00:00-04:00', items: [{ title: 'Vase', price: 10, remoteListingId: '902' }, { title: 'Cup', price: 5, remoteListingId: '903' }] },
    { orderId: '14', title: 'Neon Sign', price: 27.99, soldOn: '2026-11-01T10:00:00-04:00', canceled: true, undone: { on: '2026-11-22', state: 'RETURNED', note: 'Arrived broken' } },
    { orderId: '15', title: 'Coin Tube', price: 1.25, soldOn: '2026-11-01T10:00:00-04:00', canceled: true, undone: { on: '2026-11-02', state: 'CANCELED' } },
    { orderId: '16', title: 'Old Radio', price: 8, soldOn: '2026-11-01T10:00:00-04:00', canceled: true },
  ], 'a bundle whose items cannot be read is left out');
  assert.deepStrictEqual(await S.lookUp([listed.orders[0], listed.orders[1], { orderId: 'zz' }]), [Object.assign({}, listed.orders[0], { remoteListingId: '901' })]);
  // the list does not answer: the rows on the page are read
  globalThis.fetch = async () => ({ ok: false, status: 401 });
  pressed = 0; assert.strictEqual((await S.read('VINTED', mine, { limitMs: 50 })).orders.length, 1); assert.strictEqual(pressed, 2);
  globalThis.setTimeout = realTimeout;

  // orders no title fits are looked up by their listing and sent once more, from the same tab, before it closes
  w = world({ wanted: [V], lookUp: ['x1234'] }); await w.run();
  assert.deepStrictEqual(w.posts.map((x) => x.orders), [w.orders, w.orders]); assert.deepStrictEqual([w.reads.length, w.removed], [2, [77]]);
  console.log('fas-sale-orders: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
