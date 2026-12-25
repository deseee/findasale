// The page scripts for Facebook warnings and the renew screen, run against a minimal fake DOM.
// Run: node --test extension/tests/fas-facebook-pages.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

function safety({ pathname = '/marketplace/you/selling', body = '', notices = [] }) {
  const sent = [];
  const document = {
    body: { innerText: body }, documentElement: {},
    querySelector: () => null,
    querySelectorAll: () => notices.map((n) => ({ innerText: n.text, querySelector: () => (n.chat ? {} : null) }))
  };
  const window = { location: { hostname: 'www.facebook.com', pathname } };
  vm.runInNewContext(read('fas-fb-safety.js'), { window, document, chrome: { runtime: { sendMessage: (m) => sent.push(m) } },
    MutationObserver: class { observe() {} }, setTimeout });
  return { api: window.__FAS_FB_SAFETY__, sent };
}

test('a restriction notice, rejection or checkpoint is reported', () => {
  assert.strictEqual(safety({ notices: [{ text: 'Your account has been restricted' }] }).sent.length, 1);
  assert.strictEqual(safety({ body: 'Your listing was rejected.' }).sent.length, 1);
  assert.strictEqual(safety({ pathname: '/checkpoint/123' }).sent[0].reason, 'checkpoint');
});
test('listing titles and buyer chat messages do not trigger it', () => {
  assert.strictEqual(safety({ body: 'Blocked drain tool. Restricted edition print. Rejected stamp. Mark as sold' }).sent.length, 0);
  assert.strictEqual(safety({ pathname: '/marketplace/inbox/', body: "your account has been restricted" }).sent.length, 0);
  assert.strictEqual(safety({ pathname: '/marketplace/inbox/', notices: [{ text: 'we removed your listing', chat: true }] }).sent.length, 0);
});

const el = (tag, text, children = []) => {
  const node = { tag, children, parentElement: null, isConnected: true, scrollHeight: 0, clientHeight: 0,
    getAttribute: (n) => (n === 'role' && tag === 'button' ? 'button' : null) };
  Object.defineProperty(node, 'textContent', { get: () => (children.length ? children.map((c) => c.textContent).join(' ') : text), set: (v) => { text = v; } });
  node.all = () => children.reduce((a, c) => a.concat([c], c.all()), []);
  node.querySelectorAll = (sel) => node.all().filter((x) => sel === '*' || x.tag === 'button');
  children.forEach((c) => { c.parentElement = node; });
  return node;
};

async function renewScreen(rowTitles, due, opts = {}) {
  const sent = []; const clicked = [];
  const rows = rowTitles.map((t) => el('div', '', [el('span', t), el('span', '$5'), el('button', 'Renew')]));
  const dialog = el('div', '', [el('h2', 'Renew listings'), el('div', '', rows), el('div', 'Done')]);
  const document = { querySelectorAll: (sel) => (sel === '*' ? dialog.all() : (opts.noDialog ? [] : [dialog])) };
  let finished;
  const done = new Promise((r) => { finished = r; });
  const chrome = { runtime: { sendMessage: async (m) => {
    sent.push(m);
    if (m.type === 'getPausedMarketplaces') return { ok: true, paused: opts.paused || [] };
    if (m.type === 'getRenewalDialogList') return { ok: true, own: true, items: due };
    if (m.type === 'fasConfirmRemoval') return opts.permit || { ok: true };
    if (m.type === 'renewDialogFinished') finished();
    return { ok: true };
  } } };
  const window = { location: { pathname: '/marketplace/selling/renew_listings' }, __FAS_SEL__: {
    norm, titleIs: (a, b) => norm(a) === norm(b) || (norm(b).length >= 75 && norm(a).indexOf(norm(b)) === 0), realClick: async (b) => { clicked.push(b.parentElement.children[0].textContent); b.textContent = 'Renewed'; } } };
  vm.runInNewContext(read('fas-renew-dialog.js'), { window, document, chrome, console: { log() {} }, Date, Math, Map, setTimeout: (f) => setImmediate(f) });
  await Promise.race([done, new Promise((r) => setTimeout(r, opts.wait || 2000))]);
  return { sent, clicked, types: sent.map((m) => m.type) };
}

test('only the due row with exactly that title is pressed, after a permit; rows for other items are left alone', async () => {
  const r = await renewScreen(['Lamp', 'Sold chair', 'Vase', 'Vase'], [{ id: 'a', title: 'Lamp' }, { id: 'v', title: 'Vase' }, { id: 'm', title: 'Missing' }]);
  assert.deepStrictEqual(r.clicked, ['Lamp']);
  assert.ok(r.types.indexOf('fasConfirmRemoval') < r.types.indexOf('markListed'));
  assert.deepStrictEqual(r.sent.filter((m) => m.type === 'reportRenewalFailed').map((m) => m.itemId), ['v']);
  assert.deepStrictEqual(r.sent.filter((m) => m.type === 'renewDialogItemDone').map((m) => m.itemId), ['a', 'v']);
  assert.ok(r.types.includes('renewDialogFinished')); // "Missing" stays queued for the selling page
});
test('a title cut at 80 characters matches the longer title on the screen; a short one does not', async () => {
  const cut = 'Peace on Earth, Loy Norrix High School Choirs & Orchestra Vinyl Records, Delta R';
  const full = cut + 'ecords';
  const r = await renewScreen([full, 'Lamp shade'], [{ id: 'p', title: cut }, { id: 'l', title: 'Lamp' }]);
  assert.deepStrictEqual(r.clicked, [full]);
});
test('nothing is pressed without a permit, while paused, or when the screen is not there', async () => {
  const due = [{ id: 'a', title: 'Lamp' }];
  assert.strictEqual((await renewScreen(['Lamp'], due, { permit: { ok: false, error: 'night' }, wait: 200 })).clicked.length, 0);
  assert.strictEqual((await renewScreen(['Lamp'], due, { paused: ['FACEBOOK'], wait: 200 })).clicked.length, 0);
  const gone = await renewScreen(['Lamp'], due, { noDialog: true, wait: 20000 });
  assert.strictEqual(gone.clicked.length, 0);
  assert.ok(gone.types.includes('renewDialogFinished') && !gone.types.includes('renewDialogItemDone'));
});
