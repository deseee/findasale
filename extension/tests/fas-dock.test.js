// 1.0.106 (2026-12-26, Patrick, live on Facebook's "List in more places" step): the progress panel sat bottom left on top of Facebook's
// own Publish button, open and collapsed, while telling him to press Publish. fas-dock.js now places every FindA.Sale box on a free spot.
// The Facebook numbers below were read from that very page (100% zoom, 2399 x 1141) and from the edit form in smaller windows.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function pure() { const sb = {}; sb.self = sb; vm.createContext(sb); vm.runInContext(rd('fas-dock.js'), sb); return sb.FAS_DOCK._pure; }
const P = pure();
const box = (s) => { const [x, y, w, h] = s.split(',').map(Number); return { x, y, w, h }; };
const corner = (vp) => (s) => ({ x: vp.w - s.w - 12, y: vp.h - s.h - 12 });
const FULL = { level: 'full', w: 341, h: 395 }, LINE = { level: 'line', w: 341, h: 38 }, TAB = { level: 'tab', w: 92, h: 28 };
const touches = (r, list) => list.filter((k) => P.hits(r, k, 0)).length;

const fbKey = ['16,1085,156,40', '188,1085,156,40'].map(box); // Previous, Publish
const fbHard = ['16,8,40,40', '92,8,32,40', '859,0,130,56', '1135,0,130,56', '2247,8,40,40', '2343,8,40,40', '16,345,328,77'].map(box);

test('control: the old spot (left 16, bottom 16) covers Previous and Publish, open and collapsed', () => {
  assert.strictEqual(touches(box('16,1088,341,38'), fbKey), 2);
  assert.strictEqual(touches({ x: 16, y: 1141 - 16 - 395, w: 341, h: 395 }, fbKey), 2);
});

test('Facebook publish step: panel and action bar both fit at full size and touch no control or each other', () => {
  const vp = { w: 2399, h: 1141 }, ctl = { key: fbKey, hard: fbHard, soft: [] }, taken = [];
  const bar = P.choose([{ level: 'full', w: 373, h: 219 }, TAB], vp, ctl, taken, corner(vp));
  assert.strictEqual(bar.level, 'full');
  taken.push({ x: bar.x, y: bar.y, w: 373, h: 219 });
  const panel = P.choose([FULL, LINE, TAB], vp, ctl, taken, corner(vp));
  assert.strictEqual(panel.level, 'full');
  assert.strictEqual(touches({ x: panel.x, y: panel.y, w: 341, h: 395 }, fbKey.concat(fbHard, taken)), 0);
});

test('every window from 500 to 2400 wide: whatever size is chosen, no control is covered', () => {
  for (const w of [500, 600, 800, 1000, 1280, 1600, 1931, 2400]) for (const h of [560, 700, 958, 1197]) {
    const vp = { w, h }, col = w < 900 ? w - 32 : 328, half = (col - 16) / 2;
    const key = [{ x: 16, y: h - 56, w: half, h: 40 }, { x: 32 + half, y: h - 56, w: half, h: 40 }];
    const hard = []; for (let y = 120; y < h - 80; y += 74) hard.push({ x: 16, y, w: col, h: 56 });
    const got = P.choose([FULL, LINE, TAB], vp, { key, hard, soft: [] }, [], corner(vp));
    const size = got && { full: FULL, line: LINE, tab: TAB }[got.level];
    if (got) assert.strictEqual(touches({ x: got.x, y: got.y, w: size.w, h: size.h }, key.concat(hard)), 0, w + 'x' + h);
    else { // nothing free at all: the small tab still stays off the key buttons
      const s = P.leastBad(TAB, vp, { key, hard, soft: [] }, corner(vp)(TAB));
      assert.strictEqual(touches({ x: s.x, y: s.y, w: TAB.w, h: TAB.h }, key), 0, w + 'x' + h + ' tab');
    }
  }
});

test('a dropped box slides to the nearest free spot beside the control it was dropped on', () => {
  const s = P.findSpot({ w: 341, h: 276 }, { w: 2399, h: 1141 }, fbKey.concat(fbHard), { x: 60, y: 850 });
  assert.ok(s, 'found');
  assert.strictEqual(touches({ x: s.x, y: s.y, w: 341, h: 276 }, fbKey.concat(fbHard)), 0);
  assert.ok(s.x < 500, 'stays near where it was dropped');
});

test('key buttons are recognised by name; item titles and sentences are not', () => {
  for (const t of ['Next', 'Publish', 'Update', 'Save draft', 'Save', 'List', 'Upload', 'Previous', 'continue', 'done with images', 'List this item', ' Next ']) assert.ok(P.isKeyLabel(t), t);
  for (const t of ['', null, 'Nextel phone', 'Publish everything to all of your groups now', 'Vintage list of items']) assert.ok(!P.isKeyLabel(t), String(t));
});

test('fas-dock.js loads right before fas-trace.js everywhere the panel can be drawn', () => {
  const groups = JSON.parse(rd('manifest.json')).content_scripts.filter((c) => c.js.includes('fas-trace.js'));
  assert.ok(groups.length >= 11);
  for (const c of groups) assert.strictEqual(c.js.indexOf('fas-dock.js'), c.js.indexOf('fas-trace.js') - 1, c.matches.join());
  assert.match(rd('background.js'), /files: \['fas-dock\.js', 'fas-trace\.js', 'fas-edit-core\.js'/);
});

test('every bar a content script draws has an id fas-dock.js looks for, and is attached where it looks', () => {
  const dir = path.join(__dirname, '..');
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((x) => /^(fas-.*|background)\.js$/.test(x) && !/fas-(dock|trace)\.js/.test(x))) {
    const src = rd(f);
    for (const m of src.matchAll(/(?:bar|el)\.style\.cssText = 'position:fixed;/g)) {
      const near = src.slice(Math.max(0, m.index - 260), m.index);
      const id = (near.match(/bar\.id = '([^']+)'/) || near.match(/const ID = '([^']+)'/) || [])[1];
      assert.ok(id && /^fas-.*(bar|overlay)$/.test(id), f + ': ' + id); n++;
      assert.match(src.slice(m.index, m.index + 600), /document\.(documentElement|body)\.appendChild\((bar|el)\)/, f);
    }
  }
  assert.ok(n >= 12, 'found ' + n);
});

test('the panel no longer starts bottom left, and hands placement and dragging to fas-dock.js', () => {
  const t = rd('fas-trace.js');
  assert.ok(!/\.p\{position:fixed;left:16px/.test(t));
  assert.match(t, /dock\.redraw\(\)/);
  assert.match(t, /dock\.grabPanel\(e, p\)/);
  assert.match(t, /\.p\.line \.b\{display:none\}/);
});

test('outside a page (service worker, popup without the DOM pieces) the module is inert', () => {
  const sb = {}; sb.self = sb; vm.createContext(sb); vm.runInContext(rd('fas-dock.js'), sb);
  sb.FAS_DOCK.layout(); sb.FAS_DOCK.redraw(); assert.strictEqual(sb.FAS_DOCK.justDragged(), false);
});

// ---- 1.0.107: an open chat window on Facebook (coordinates read live at 2414 x 1197, panel seen across a buyer's messages)
function pageWith(els) {
  const sb = { document: { body: { id: 'body' }, documentElement: {} }, getComputedStyle: (e) => ({ position: e.pos || 'static' }) };
  sb.self = sb; vm.createContext(sb); vm.runInContext(rd('fas-dock.js'), sb);
  const mk = (list, i) => i >= list.length ? sb.document.body : { pos: list[i][0], parentElement: mk(list, i + 1), getBoundingClientRect: () => { const [left, top, width, height] = list[i][1]; return { left, top, width, height }; } };
  return sb.FAS_DOCK._pure.floating(mk(els, 0), 2414 * 1197 * 0.35);
}
test('plain text inside an open chat window counts as the whole window; ordinary page text and page-wide layers do not', () => {
  const chat = pageWith([['relative', [1993, 1001, 309, 115]], ['static', [1981, 742, 338, 455]], ['fixed', [1981, 742, 338, 455]], ['fixed', [2399, 1197, 0, 0]]]);
  assert.deepStrictEqual({ ...chat }, { x: 1981, y: 742, w: 338, h: 455 });
  assert.strictEqual(pageWith([['relative', [887, 543, 984, 219]], ['relative', [360, 56, 2039, 1460]]]), null);
  assert.strictEqual(pageWith([['static', [900, 300, 400, 200]], ['fixed', [0, 0, 2414, 1197]]]), null);
  const vp = { w: 2414, h: 1197 }, bubbles = ['2335,1017,48,48', '2335,1133,48,48'].map(box);
  for (const size of [FULL, LINE, TAB]) {
    assert.ok(P.findSpot(size, vp, bubbles, { x: 1981, y: 742 }), 'control: without the window the spot looks free');
    const s = P.choose([size], vp, { key: [], hard: bubbles.concat([{ ...chat }]), soft: [] }, [], corner(vp));
    assert.strictEqual(touches({ x: s.x, y: s.y, w: size.w, h: size.h }, bubbles.concat([{ ...chat }])), 0, size.level);
  }
});
test('no panel for a stray warning when nothing is running; a run still shows one', () => {
  const t = rd('fas-trace.js');
  const render = t.slice(t.indexOf('function render() {'), t.indexOf('function startTick()'));
  const guard = render.indexOf('if (!state.runId && !state.steps.length) return;');
  assert.ok(guard > 0 && guard < render.indexOf('ensureHost()'));
  const begin = t.slice(t.indexOf('begin: function (o) {'), t.indexOf('step: function ('));
  assert.ok(begin.indexOf('state.runId = rid()') > 0 && begin.indexOf('state.runId = rid()') < begin.indexOf('render()'));
  const step = t.slice(t.indexOf('step: function ('), t.indexOf('ok: function ('));
  assert.ok(step.indexOf('state.steps.push') < step.indexOf('render()'));
});
