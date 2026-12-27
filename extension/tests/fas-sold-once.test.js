// 1.0.105: an old sold card is told apart from a new sale of the same title by its order number and "Listed on" date.
// Card text is built the way Facebook shows it (seen live 2026-12-26): "$14" and "Pending" run together.
// Run: node --test extension/tests/fas-sold-once.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const REM = read('fas-remove.js');
const TITLE = 'J. Geils Band Live Full House Vinyl LP, 1972';

const el = (tag, text, children = [], attrs = {}) => {
  const node = { tagName: tag.toUpperCase(), children, parentElement: null, getAttribute: (k) => attrs[k] || null };
  const all = () => children.flatMap((c) => [c, ...c.all()]);
  node.all = all;
  Object.defineProperty(node, 'textContent', { get: () => (children.length ? children.map((c) => c.textContent).join('') : text) });
  Object.defineProperty(node, 'innerText', { get: () => (children.length ? children.map((c) => c.innerText).join('\n') : text) });
  node.querySelectorAll = (sel) => {
    const parts = sel.split(',').map((s) => s.trim());
    return all().filter((n) => parts.some((p) => {
      const m = /^([a-z0-9]*)(?:\[([a-z-]+)(\*?)="([^"]*)"\])?$/.exec(p);
      if (!m || (m[1] && m[1].toUpperCase() !== n.tagName)) return false;
      if (!m[2]) return true;
      const v = n.getAttribute(m[2]);
      return m[3] ? !!v && v.includes(m[4]) : v === m[4];
    }));
  };
  children.forEach((c) => { c.parentElement = node; });
  return node;
};
const card = (o) => el('div', '', [
  el('span', o.title || TITLE), el('span', '$14'), el('span', o.status + ' \u00b7 Listed on ' + o.on), el('span', 'Listed on Marketplace \u00b7 21 clicks on listing'),
  ...(o.order ? [el('a', '', [el('span', 'View order')], { role: 'link', href: 'https://www.facebook.com/marketplace/you/shipping_orders/' + o.order + '/' })] : []),
  ...(o.buttons || []).map((b) => el('div', b, [], { role: 'button' })),
]);
function load(cards) {
  const root = el('body', '', cards);
  const window = { addEventListener() {} };
  const ctx = { window, document: { querySelectorAll: root.querySelectorAll, body: root }, console: { log() {}, warn() {} }, location: { href: '' }, setTimeout };
  ctx.self = window;
  vm.runInNewContext(read('fas-selectors.js'), ctx);
  return window.__FAS_SEL__;
}
function match(cards, title = TITLE) {
  const SEL = load(cards);
  const src = REM.slice(REM.indexOf('  function matchSoldCardForTitle('), REM.indexOf('  async function runSoldDetectionScan('));
  const m = new Function('SEL', 'fbItemSavedId', src + '\nreturn matchSoldCardForTitle;')(SEL, () => '')({ id: '1', title }, SEL.allSoldListingCards());
  return m && { orderId: m.orderId, listedOn: m.listedOn, several: m.several };
}
const thisYear = (md) => { const [m, d] = md.split('/').map(Number); const n = new Date(); const y = n.getFullYear() - (new Date(n.getFullYear(), m - 1, d) > n ? 1 : 0); return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0'); };

test('a paid order is reported with its order number and listing date', () => {
  assert.deepStrictEqual(match([card({ status: 'Pending', on: '9/1', order: '12345678901234567' })]), { orderId: '12345678901234567', listedOn: thisYear('9/1'), several: undefined });
});
test('dates without a year are the last time that date came around', () => {
  const d = (on, now) => load([]).soldCardDetails(card({ status: 'Sold', on }), now).listedOn;
  assert.strictEqual(d('9/1', new Date(2026, 11, 26)), '2026-09-01');
  assert.strictEqual(d('12/27', new Date(2027, 0, 3)), '2026-12-27');
  assert.strictEqual(d('1/3', new Date(2027, 0, 3)), '2027-01-03');
  assert.strictEqual(d('9/1/2025', new Date(2026, 11, 26)), '2025-09-01');
  assert.strictEqual(d('9/1/25', new Date(2026, 11, 26)), '2025-09-01');
  assert.strictEqual(d('2/30', new Date(2026, 11, 26)), undefined);
});
test('the old sold card is not reported while a new listing of the item is live', () => {
  assert.strictEqual(match([card({ status: 'Pending', on: '9/1', order: '12345678901234567' }), card({ status: 'Active', on: '9/20', buttons: ['Mark as sold'] })]), null);
});
test('the newest of several sold cards is reported, and none when the newest is not clear', () => {
  const old = card({ status: 'Sold', on: '9/1/2025', order: '11111111111111111' });
  assert.deepStrictEqual(match([old, card({ status: 'Pending', on: '9/20/2025', order: '22222222222222222' })]), { orderId: '22222222222222222', listedOn: '2025-09-20', several: true });
  assert.strictEqual(match([old, card({ status: 'Pending', on: '9/1/2025', order: '33333333333333333' })]), null);
});
test('the details reach the server, and a full read also looks for sales before it closes', () => {
  assert.ok(read('background.js').includes("body: { orderId: msg.orderId, listedOn: msg.listedOn, several: msg.several }"));
  const inv = REM.slice(REM.indexOf('fas_inventory=1\\b'), REM.indexOf('if (!onTitleSearchPage && !onSoldFilterPage)'));
  assert.ok(inv.indexOf('read.complete) { try { await runSoldDetectionScan(true)') > -1);
  assert.ok(inv.indexOf('runSoldDetectionScan') < inv.indexOf("type: 'fbLiveTitles', cards"));
});
