// A paid Facebook order that still has to be shipped shows as "Pending" with "View order" (seen live 2026-12-26).
// Run: node --test extension/tests/fas-paid-order-pending.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const el = (tag, text, children = []) => {
  const node = { tag, children, parentElement: null, getAttribute: () => null, querySelectorAll: () => [] };
  Object.defineProperty(node, 'textContent', { get: () => (children.length ? children.map((c) => c.textContent).join(' ') : text) });
  node.innerText = text;
  children.forEach((c) => { c.parentElement = node; });
  return node;
};
function soldCards(cards) {
  const controls = [];
  cards.forEach((c) => {
    const btns = c.controls.map((t) => el('a', t));
    controls.push(...btns);
    el('div', '', [el('span', c.text), ...btns]);
  });
  const document = { querySelectorAll: () => controls };
  const window = { addEventListener() {} };
  const ctx = { window, document, console: { log() {}, warn() {} }, location: { href: '' }, setTimeout };
  ctx.self = window;
  vm.runInNewContext(read('fas-selectors.js'), ctx);
  return window.__FAS_SEL__.allSoldListingCards().map((c) => c.cardText);
}
const TITLE = 'J. Geils Band Live Full House Vinyl LP, 1972 $14';

test('a paid order waiting to be shipped counts as sold', () => {
  assert.strictEqual(soldCards([{ text: TITLE + ' Pending · Listed on 9/1', controls: ['View order', 'Share'] }]).length, 1);
});
test('a listing only marked Pending is not sold', () => {
  assert.strictEqual(soldCards([{ text: TITLE + ' Pending · Listed on 9/1', controls: ['Mark as available', 'Mark as sold'] }]).length, 0);
  assert.strictEqual(soldCards([{ text: TITLE + ' Pending · Listed on 9/1', controls: ['Mark as available'] }]).length, 0);
});
test('a card that can still be marked sold is not taken for an order', () => {
  assert.strictEqual(soldCards([{ text: TITLE + ' Active · Listed on 9/1', controls: ['View order', 'Mark as sold'] }]).length, 0);
});
test('sold listings are still found', () => {
  assert.strictEqual(soldCards([{ text: TITLE + ' Sold · Listed on 9/1', controls: ['Mark as available'] }]).length, 1);
  assert.strictEqual(soldCards([{ text: TITLE + ' Sold · Listed on 9/1', controls: ['Relist this item'] }]).length, 1);
});
test('the sold view asks Facebook for Sold and Pending listings, in both places that open it', () => {
  for (const f of ['background.js', 'fas-remove.js']) assert.ok(read(f).includes('status[0]=OUT_OF_STOCK&status[1]=PENDING'), f);
});
