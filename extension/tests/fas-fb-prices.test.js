// 1.0.109: a full read of the selling page also reports the price of every active listing.
// Run: node --test extension/tests/fas-fb-prices.test.js  (DOM and chrome.* are stubbed)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { atLeast } = require('./_version');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('manifest is at least 1.0.109', () => assert.ok(atLeast(JSON.parse(read('manifest.json')).version, '1.0.109')));

// Card texts as Facebook shows them (Dec 26 2026).
function selectors(cards) {
  const buttons = cards.map((card) => {
    const [text, ...hrefs] = [].concat(card);
    const button = { textContent: 'Mark as sold' };
    const links = hrefs.map((h) => ({ getAttribute: () => h }));
    button.parentElement = { textContent: text.replace(/\n/g, ''), innerText: text, querySelectorAll: (q) => (q.indexOf('ad_center') !== -1 ? links : [button]), parentElement: null };
    return button;
  });
  const src = read('fas-selectors.js');
  const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
  const sb = { document: { querySelectorAll: () => buttons } };
  vm.createContext(sb);
  vm.runInContext(cut('function norm(', '\n') + cut('function cardAdListingId', 'function cardTitleLines') + cut('function countMarkAsSold', '// Every ACTIVE card') + cut('function activeCards()', "// Facebook's own \"rejected"), sb);
  return { prices: JSON.parse(JSON.stringify(sb.activeCardPrices())), lines: JSON.parse(JSON.stringify(sb.activeCardLines())) };
}
const TAIL = '\nActive\n \n \u00b7 Listed on 7/31\nListed on Marketplace\n \u00b7 41 clicks on listing\nMark as sold\nPromote now\nShare';

test('title and price are read from each card', () => {
  const r = selectors([
    'Tip: Renew your listing?\nJones Smoke Shop Outdoor Sign 1882 Bath\n$1,800' + TAIL,
    'Steam Link, Valve Model 1003\n$22' + TAIL,
    'Borosilicate Glass Rod, Clear 12mm\n$2$12' + TAIL,
    'Free couch, must go today please\nFree\n$ see below' + TAIL
  ]);
  assert.deepStrictEqual(r.prices, [
    { title: 'Jones Smoke Shop Outdoor Sign 1882 Bath', price: 1800 },
    { title: 'Steam Link, Valve Model 1003', price: 22 },
    { title: 'Borosilicate Glass Rod, Clear 12mm', price: 2 }
  ]);
});
test('the listing id comes from the card\'s own Boost link, only when there is exactly one', () => {
  const ad = (id) => '/ad_center/create/listingad/?entry_point=x&target_id=' + id + '&y=1';
  const r = selectors([
    ['Steam Link, Valve Model 1003\n$22' + TAIL, ad('1234567890123456')],
    ['Wii Balance Board, white, tested\n$20' + TAIL, ad('111111111'), ad('222222222')],
    ['Brass Lamp with a cream shade\n$65' + TAIL, '/ad_center/create/listingad/?entry_point=x']
  ]);
  assert.deepStrictEqual(r.prices.map((p) => p.listingId), ['1234567890123456', undefined, undefined]);
});
test('the title lines used to spot older titles still leave the price out', () => {
  const r = selectors(['Steam Link, Valve Model 1003\n$22' + TAIL]);
  assert.strictEqual(r.lines[0][0], 'Steam Link, Valve Model 1003');
  assert.ok(!r.lines[0].some((l) => l.startsWith('$')));
});

function worker() {
  const calls = [];
  let listener = null;
  const deep = () => new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : deep()), apply: () => undefined });
  const store = {};
  const own = {
    storage: { local: { get: async () => ({}), set: async (o) => { Object.assign(store, o); }, remove: async () => {} }, session: undefined },
    runtime: { getManifest: () => ({ version: 'test' }), onMessage: { addListener(f) { listener = f; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } }
  };
  const sb = { console, setTimeout: () => 0, clearTimeout() {}, Math, Date, JSON, URL, Promise, Set, Map, atob };
  sb.self = sb; sb.window = sb;
  sb.chrome = new Proxy(function () {}, { get: (t, k) => (k in own ? own[k] : deep()) });
  sb.importScripts = (...files) => files.forEach((f) => vm.runInContext(read(f), sb));
  vm.createContext(sb);
  vm.runInContext(read('background.js'), sb);
  sb.fasLog = () => {};
  sb.apiFetch = async (u, o) => { calls.push([u, o && o.body && JSON.parse(JSON.stringify(o.body))]); return { ok: true, status: 200, data: {} }; };
  return { calls: () => calls.filter((c) => c[0] === '/extension/facebook-prices'), send: (msg) => new Promise((r) => listener(msg, { tab: { id: 1 } }, r)) };
}
test('only a read that reached the end is reported', async () => {
  const h = worker();
  const prices = [{ title: 'Steam Link', price: 22 }];
  await h.send({ type: 'fbLiveTitles', cards: [['Steam Link']], prices, complete: false });
  assert.deepStrictEqual(h.calls(), []);
  await h.send({ type: 'fbLiveTitles', cards: [['Steam Link']], prices, complete: true });
  assert.deepStrictEqual(h.calls(), [['/extension/facebook-prices', { listings: prices }]]);
  await h.send({ type: 'fbLiveTitles', cards: [['Steam Link']], complete: true });
  assert.strictEqual(h.calls().length, 1);
});

test('however many listings are behind, one run edits at most 5 and one hour at most 8', () => {
  const C = require('../fas-edit-core.js');
  const now = Date.now();
  assert.strictEqual(C.allowance('FACEBOOK', [], now), 5);
  assert.strictEqual(C.allowance('FACEBOOK', Array(5).fill(now - 60000), now), 3);
  assert.strictEqual(C.allowance('FACEBOOK', Array(8).fill(now - 60000), now), 0);
});
