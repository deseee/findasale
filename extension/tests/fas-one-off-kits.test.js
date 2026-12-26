// 1.0.108: kits made for one buyer (oneOffKit) are hidden in the popup behind "Show one-off kits", named with how many can be
// made, and can still be picked. render() is run from popup.js against small stubs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const popup = rd('popup.js');

function topFn(name) {
  const i = popup.indexOf('\nfunction ' + name + '(');
  assert.ok(i >= 0, name + ' not found');
  const line = popup.slice(i + 1, popup.indexOf('\n', i + 1));
  if (/\}\s*$/.test(line) && line.split('{').length === line.split('}').length) return line;
  return popup.slice(i + 1, popup.indexOf('\n}\n', i + 1) + 2);
}

const ITEMS = [
  { id: 'plain', title: 'Turntable', saleTitle: 'Shop', price: 40 },
  { id: 'regular', title: 'Penny Tube 10 Ct', saleTitle: 'Shop', price: 10.99, isKit: true, stockRemaining: 6 },
  { id: 'oneoff', title: 'Nickel Tubes x 4', saleTitle: 'Shop', price: 4.49, isKit: true, oneOffKit: true, stockRemaining: 20 },
];

function run(items, checks) {
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, checked: false, hidden: false, innerHTML: '', textContent: '', children: [], appendChild(c) { this.children.push(c); } });
  el('hideListed').checked = true;
  Object.keys(checks || {}).forEach((k) => { el(k).checked = checks[k]; });
  const selected = new Set(items.map((it) => it.id));
  const shown = [];
  const self = {};
  new Function('self', rd('config.js'))(self);
  const env = {
    $: el, ITEMS: items, self, selected, searchQuery: '',
    document: { createElement: () => ({ appendChild() {} }) },
    currentListedFlag: () => false, isPickupOnlyBlockedOnCurrentChannel: () => false, isIneligibleOnCurrentChannel: () => false,
    currentChannel: () => 'facebook', vintedLiveOnVinted: () => false, categoryLabel: () => 'Other', poshLabelAmountText: () => null,
    PLATFORM_ELIGIBILITY_KEY: {}, channelName: () => 'Facebook', searchInputValue: () => '', updateCount: () => {},
    row: (it) => { shown.push(it.id); return {}; },
    chrome: { runtime: {}, storage: { local: {} } },
  };
  const body = 'let visibleSelectableIds = [], renderedIds = new Set();\n' + ['esc', 'hiddenSummary', 'renderHiddenSummary', 'render'].map(topFn).join('\n') +
    '\nrender(); return visibleSelectableIds;';
  const selectable = new Function(...Object.keys(env), body)(...Object.values(env));
  return { els, shown, selected, selectable };
}

test('a one-off kit is hidden, never in Select all, and named with its count', () => {
  const r = run(ITEMS);
  assert.deepStrictEqual(r.shown, ['plain', 'regular']);
  assert.deepStrictEqual(r.selectable, ['plain', 'regular']);
  assert.ok(!r.selected.has('oneoff'), 'a leftover tick is dropped');
  assert.strictEqual(r.els.hiddenSummaryLine.textContent, '1 hidden: 1 one-off kit.');
  assert.match(r.els.hiddenSummaryWhy.innerHTML, /Nickel Tubes x 4 \(20 can be made\)/);
  assert.strictEqual(r.els.showOneOffKitsRow.hidden, false);
});

test('"Show one-off kits" brings it back, selectable', () => {
  const r = run(ITEMS, { showOneOffKits: true });
  assert.deepStrictEqual(r.shown, ['plain', 'regular', 'oneoff']);
  assert.ok(r.selectable.includes('oneoff'));
  assert.strictEqual(r.els.hiddenSummary.hidden, true);
});

test('the checkbox is not shown to an organizer without one-off kits', () => {
  assert.strictEqual(run(ITEMS.slice(0, 2)).els.showOneOffKitsRow.hidden, true);
});

test('only one-off kits left: the empty list says so', () => {
  assert.match(run([ITEMS[2]]).els.list.innerHTML, /Only one-off kits are left/);
});

test('the item list is always asked for with one-off kits, so a run on one picked by hand can find it', () => {
  const bg = rd('background.js');
  const fn = bg.slice(bg.indexOf('async function apiFetch('));
  assert.match(fn.slice(0, 600), /if \(path === '\/extension\/items'\) path = '\/extension\/items\?oneOffKits=1';/);
});
