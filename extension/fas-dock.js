/* FindA.Sale panel placement (extension 1.0.106, floating windows 1.0.107).
 *
 * Every FindA.Sale box drawn on a marketplace page (the progress panel from fas-trace.js and the action bars the content
 * scripts draw) is placed by this one module, so none of them can sit on a control the organizer needs. The panel used to be
 * pinned bottom left, exactly where Facebook puts Next / Publish / Update, and it still covered them when collapsed.
 *
 *   - A box goes to the free spot nearest its preferred corner, or nearest to where the organizer dragged it.
 *   - "Free" is measured on the live page: buttons, fields, checkboxes and links that are on screen now, and anything the page
 *     floats over itself, like an open chat window (all of it, the messages too). It is measured again
 *     when the page changes, scrolls, is resized or zoomed, and when the box itself grows.
 *   - No room at full size: the progress panel shrinks to its title line, then any box shrinks to a small "FindA.Sale" tab.
 *     It opens again by itself when there is room, or when the organizer clicks the tab.
 *   - Any box can be dragged (the panel by its title line, a bar by any plain part of it) and hidden with its – button.
 *
 * Placement only: nothing here clicks, fills or reads values from the page, and an error here never reaches the caller.
 */
(function (root) {
  'use strict';
  if (root.FAS_DOCK && root.FAS_DOCK.__v) return;

  var EDGE = 12;        // distance kept from the window edge
  var PAD = 6;          // distance kept from a page control
  var STEP = 12;        // search grid
  var KEY = 'fasDock';  // chrome.storage.local: { name: { x, y } } as fractions of the window, set by dragging

  // ---- geometry (pure, unit tested) ------------------------------------------------------------------------------------
  function hits(a, b, pad) { return a.x < b.x + b.w + pad && a.x + a.w > b.x - pad && a.y < b.y + b.h + pad && a.y + a.h > b.y - pad; }
  function hitsAny(r, list, pad) { for (var i = 0; i < list.length; i++) if (hits(r, list[i], pad)) return true; return false; }
  function covered(a, b) { var w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y); return w > 0 && h > 0 ? w * h : 0; }
  function clampSpot(p, size, vp) {
    return { x: Math.max(0, Math.min(p.x, vp.w - size.w - Math.min(EDGE, Math.max(0, vp.w - size.w)))), y: Math.max(0, Math.min(p.y, vp.h - size.h - Math.min(EDGE, Math.max(0, vp.h - size.h)))) };
  }
  function eachSpot(size, vp, fn) {
    var maxX = vp.w - size.w - EDGE, maxY = vp.h - size.h - EDGE;
    if (maxX < EDGE) { if (size.w > vp.w) return; maxX = Math.max(0, (vp.w - size.w) / 2); }
    if (maxY < EDGE) { if (size.h > vp.h) return; maxY = Math.max(0, (vp.h - size.h) / 2); }
    var minX = Math.min(EDGE, maxX), minY = Math.min(EDGE, maxY);
    for (var x = maxX; ; x -= STEP) {
      if (x < minX) x = minX;
      for (var y = maxY; ; y -= STEP) { if (y < minY) y = minY; fn(x, y); if (y <= minY) break; }
      if (x <= minX) break;
    }
  }
  // Nearest spot to `near` (top left of the box) that touches nothing in `avoid`; null when there is none.
  function findSpot(size, vp, avoid, near) {
    var first = clampSpot(near, size, vp);
    if (size.w <= vp.w && size.h <= vp.h && !hitsAny({ x: first.x, y: first.y, w: size.w, h: size.h }, avoid, PAD)) return first;
    var best = null, bestD = Infinity;
    eachSpot(size, vp, function (x, y) {
      var d = (x - near.x) * (x - near.x) + (y - near.y) * (y - near.y);
      if (d >= bestD || hitsAny({ x: x, y: y, w: size.w, h: size.h }, avoid, PAD)) return;
      best = { x: x, y: y }; bestD = d;
    });
    return best;
  }
  // Last resort: the spot that covers least, with a key button (Next, Publish, Save...) counted far above anything else.
  function leastBad(size, vp, ctl, near) {
    var best = clampSpot(near, size, vp), bestS = Infinity;
    eachSpot(size, vp, function (x, y) {
      var r = { x: x, y: y, w: size.w, h: size.h }, s = Math.sqrt((x - near.x) * (x - near.x) + (y - near.y) * (y - near.y)) / 1000;
      ctl.key.forEach(function (k) { s += covered(r, k) * 1000; });
      ctl.hard.forEach(function (k) { s += covered(r, k) * 10; });
      ctl.soft.forEach(function (k) { s += covered(r, k); });
      if (s < bestS) { bestS = s; best = { x: x, y: y }; }
    });
    return best;
  }
  // Which shape fits, and where. sizes: [{ level, w, h }] from largest to smallest. Links are given up before a size is, controls never.
  function choose(sizes, vp, ctl, taken, near) {
    var hard = ctl.key.concat(ctl.hard, taken), all = hard.concat(ctl.soft);
    for (var i = 0; i < sizes.length; i++) {
      var spot = findSpot(sizes[i], vp, all, near(sizes[i])) || findSpot(sizes[i], vp, hard, near(sizes[i]));
      if (spot) return { level: sizes[i].level, x: spot.x, y: spot.y };
    }
    return null;
  }
  var KEY_BUTTON = /^(next|back|previous|publish|publish now|update|save|save changes|save draft|save as draft|save and finish later|post|post now|list|list now|list item|list this item|upload|submit|continue|done|done with images|done with location|preview|finish|confirm|review|share listing|cancel|close|delete|ok|agree)( listing| item)?$/i;
  function isKeyLabel(t) { t = String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); return t.length > 0 && t.length < 32 && KEY_BUTTON.test(t); }

  var PURE = { hits: hits, floating: floating, findSpot: findSpot, leastBad: leastBad, choose: choose, isKeyLabel: isKeyLabel };
  var IS_PAGE = typeof document !== 'undefined' && typeof document.createElement === 'function' && !!document.documentElement &&
    typeof document.documentElement.getBoundingClientRect === 'function' && typeof root.MutationObserver === 'function' && typeof root.addEventListener === 'function';
  if (!IS_PAGE) { root.FAS_DOCK = { __v: 1, layout: function () {}, redraw: function () {}, justDragged: function () { return false; }, _pure: PURE }; return; }

  // ---- what is on the page now -----------------------------------------------------------------------------------------
  var CONTROLS = 'button,[role="button"],input:not([type="hidden"]),select,textarea,[contenteditable="true"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="listbox"],[role="textbox"],[role="menuitem"],[role="option"],[role="tab"],[role="slider"],label,summary,[data-test="dropdown"],[aria-haspopup]';
  var LINKS = 'a[href],[role="link"]';
  function viewport() { var d = document.documentElement; return { w: d.clientWidth || root.innerWidth, h: root.innerHeight || d.clientHeight }; }
  function shown(el) { try { if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true }); var cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden'; } catch (e) { return true; } }
  function ours(el) { try { return !!(el.closest && el.closest('[id^="fas-"]')); } catch (e) { return false; } }
  function onScreen(vp) {
    var out = { key: [], hard: [], soft: [] }, limit = vp.w * vp.h * 0.35;
    function take(el, soft) {
      var b = el.getBoundingClientRect();
      if (b.width < 4 || b.height < 4 || b.bottom <= 0 || b.right <= 0 || b.top >= vp.h || b.left >= vp.w) return;
      var isKey = !soft && isKeyLabel(el.getAttribute('aria-label') || el.value || el.textContent);
      if (!isKey && b.width * b.height > limit) return;   // a whole clickable page or photo is not a control to steer around
      if (ours(el) || !shown(el)) return;
      (isKey ? out.key : soft ? out.soft : out.hard).push({ x: b.left, y: b.top, w: b.width, h: b.height });
    }
    // A page dialog that is not the whole page: its text matters too, so the box stays off all of it.
    Array.prototype.forEach.call(document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"]'), function (d) {
      var b = d.getBoundingClientRect();
      if (b.width < 80 || b.height < 60 || b.width * b.height > vp.w * vp.h * 0.6 || ours(d) || !shown(d)) return;
      out.hard.push({ x: b.left, y: b.top, w: b.width, h: b.height });
    });
    var c = document.querySelectorAll(CONTROLS), l = document.querySelectorAll(LINKS), i;
    for (i = 0; i < c.length && i < 4000; i++) take(c[i], false);
    for (i = 0; i < l.length && i < 4000; i++) if (isKeyLabel(l[i].textContent)) take(l[i], false); else take(l[i], true);
    return out;
  }

  // 1.0.107: an open chat window is mostly plain text, so the free space inside it looked free and the panel sat on a buyer's last
  // lines. Whatever the page floats over itself (outermost position:fixed box, not one that spans most of the window) is taken whole.
  function floating(el, limit) {
    var got = null;
    for (var n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      if (getComputedStyle(n).position !== 'fixed') continue;
      var b = n.getBoundingClientRect();
      if (b.width >= 40 && b.height >= 40 && b.width * b.height <= limit) got = { x: b.left, y: b.top, w: b.width, h: b.height };
    }
    return got;
  }
  // Marketplaces also draw controls as plain boxes (Poshmark's photo tiles) that no selector finds. The page itself gives them
  // away: the pointer turns into a hand over them. Looks through our own boxes at what lies under this spot.
  function takenUnder(r, vp) {
    var found = [], limit = vp.w * vp.h * 0.35, nx = Math.max(2, Math.ceil(r.w / 60)), ny = Math.max(2, Math.ceil(r.h / 36));
    if (typeof document.elementsFromPoint !== 'function') return found;
    for (var i = 0; i <= nx; i++) for (var j = 0; j <= ny; j++) {
      var x = r.x + 1 + (r.w - 2) * i / nx, y = r.y + 1 + (r.h - 2) * j / ny;
      if (x < 0 || y < 0 || x >= vp.w || y >= vp.h || hitsAny({ x: x, y: y, w: 0, h: 0 }, found, 1)) continue;
      var under = document.elementsFromPoint(x, y).filter(function (e) { return !ours(e); })[0];
      if (!under) continue;
      var win = floating(under, limit); if (win) { found.push(win); continue; }
      if (getComputedStyle(under).cursor !== 'pointer' || (under.closest && under.closest('a[href]'))) continue;
      while (under.parentElement && under.parentElement !== document.body && getComputedStyle(under.parentElement).cursor === 'pointer') under = under.parentElement;
      var b = under.getBoundingClientRect();
      if (b.width * b.height <= limit) found.push({ x: b.left, y: b.top, w: b.width, h: b.height });
    }
    return found;
  }

  // ---- the boxes --------------------------------------------------------------------------------------------------------
  // name -> { el, near, pos, level, hidden (by the organizer), open (reopened by the organizer), acts (the bar's button names) }
  var boxes = {}, saved = {}, drag = null, draggedAt = 0, host = null, timer = null, lastRun = 0, busy = false;
  function entry(name) { return boxes[name] || (boxes[name] = { name: name, el: null, pos: null, level: 'full', hidden: false, open: false, acts: '' }); }
  function find() {
    var list = [], seen = {}, th = document.getElementById('fas-trace-host');
    [document.documentElement, document.body].forEach(function (parent) {
      if (!parent) return;
      for (var n = parent.firstElementChild; n; n = n.nextElementSibling) {
        var id = n.id || '';
        if (!/^fas-.*(bar|overlay)$/.test(id) || seen[id]) continue;
        seen[id] = 1; list.push({ name: id, el: n, left: id === 'fas-messages-bar' });
      }
    });
    var p = th && th.style.display !== 'none' && th.__fasRoot && th.__fasRoot.querySelector('.p');
    if (p) list.push({ name: 'fas-trace', el: p, panel: true });
    return list;
  }
  function ui() {
    if (host && host.isConnected) return host.__root;
    host = document.createElement('div'); host.id = 'fas-dock-host';
    var sr = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host, st = document.createElement('style');
    st.textContent = ':host{all:initial}button{position:fixed;z-index:2147483647;margin:0;border:1px solid #3c8c5a;cursor:pointer;color:#eef3ef;background:#1d3327;font:600 12px/1 -apple-system,Segoe UI,Roboto,sans-serif;touch-action:none}' +
      '.tab{height:28px;padding:0 10px;border-radius:14px;box-shadow:0 3px 12px rgba(0,0,0,.4);white-space:nowrap}.hide{width:22px;height:22px;padding:0;border-radius:11px;font-size:15px}button:focus-visible{outline:2px solid #ffd37a;outline-offset:1px}';
    sr.appendChild(st); host.__root = sr; document.documentElement.appendChild(host);
    return sr;
  }
  function piece(b, cls, make) {
    if (b[cls] && b[cls].isConnected) return b[cls];
    var x = document.createElement('button'); x.type = 'button'; x.className = cls; make(x); ui().appendChild(x); b[cls] = x; return x;
  }
  function drop(b, cls) { if (b[cls]) { b[cls].remove(); b[cls] = null; } }
  function css(el, k, v) { if (el.style.getPropertyValue(k) !== v) el.style.setProperty(k, v, 'important'); }
  function put(el, x, y) { css(el, 'left', Math.round(x) + 'px'); css(el, 'top', Math.round(y) + 'px'); css(el, 'right', 'auto'); css(el, 'bottom', 'auto'); }
  // full: as drawn. line: the progress panel's title line only. tab: replaced by the small tab.
  function shape(b, level) {
    if (b.level === 'tab' && level !== 'tab') b.el.style.removeProperty('display');
    if (b.panel) b.el.classList.toggle('line', level !== 'full');
    if (level === 'tab') css(b.el, 'display', 'none'); else if (b.el.style.getPropertyValue('display') === 'none') b.el.style.removeProperty('display');
    b.level = level;
  }
  function near(b, vp) {
    var u = saved[b.name];
    return function (size) {
      if (drag && drag.b === b && drag.moved) return { x: drag.x, y: drag.y };
      if (u) return { x: u.x * vp.w, y: u.y * vp.h };
      return { x: b.left ? EDGE : vp.w - size.w - EDGE, y: vp.h - size.h - EDGE };
    };
  }
  function stillGood(b, size, vp, avoid) {
    var p = b.pos;
    return !!p && p.x >= 0 && p.y >= 0 && p.x + size.w <= vp.w && p.y + size.h <= vp.h && !hitsAny({ x: p.x, y: p.y, w: size.w, h: size.h }, avoid, 0);
  }
  // Measured from the left edge: an auto-width bar near the right edge would be squeezed into a narrow column.
  function measure(el) { css(el, 'left', '0px'); css(el, 'right', 'auto'); var r = el.getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) }; }
  function tabFor(b) {
    return piece(b, 'tab', function (x) {
      x.textContent = 'FindA.Sale ▴'; x.title = 'Show the FindA.Sale panel'; x.setAttribute('aria-label', 'Show the FindA.Sale panel');
      x.addEventListener('pointerdown', function (e) { startDrag(e, b, x); });
      x.addEventListener('click', function () { if (justDragged()) return; b.hidden = false; b.open = true; b.pos = null; layout(); });
    });
  }
  function hideFor(b) {
    return piece(b, 'hide', function (x) {
      x.textContent = '–'; x.title = 'Hide this panel'; x.setAttribute('aria-label', 'Hide the FindA.Sale panel');
      x.addEventListener('click', function () { b.hidden = true; b.open = false; b.pos = null; layout(); });
    });
  }
  function place(b, vp, ctl, taken) {
    var hard = ctl.key.concat(ctl.hard, taken), levels = b.hidden ? ['tab'] : b.panel ? ['full', 'line', 'tab'] : ['full', 'tab'], got = null, size, el, i;
    for (i = 0; i < levels.length && !got; i++) {
      shape(b, levels[i]);
      if (levels[i] !== 'tab') drop(b, 'tab');
      el = levels[i] === 'tab' ? tabFor(b) : b.el; size = measure(el); size.level = levels[i];
      var keep = !(drag && drag.b === b) && b.at === levels[i], more = [], tries = 0;
      do {
        ctl.hard.push.apply(ctl.hard, more); hard.push.apply(hard, more);
        got = keep && stillGood(b, size, vp, hard) ? b.pos : choose([size], vp, ctl, taken, near(b, vp));
        more = got ? takenUnder({ x: got.x, y: got.y, w: size.w, h: size.h }, vp) : [];
      } while (more.length && ++tries < 25);
      if (more.length) got = null;
      // Opened by hand, or nothing smaller left to try: cover as little as possible, never a key button if there is any way round it.
      if (!got && (levels[i] === 'tab' || (b.open && levels[i] === levels[levels.length - 2]))) got = leastBad(size, vp, { key: ctl.key.concat(taken), hard: ctl.hard, soft: ctl.soft }, near(b, vp)(size));
    }
    b.at = b.level; b.pos = { x: got.x, y: got.y };
    put(el, got.x, got.y);
    taken.push({ x: got.x, y: got.y, w: size.w, h: size.h });
    if (b.level === 'tab') { drop(b, 'hide'); return; }
    var h = hideFor(b); put(h, got.x + size.w - 28, got.y + (b.panel ? 8 : 7));
  }
  function layout() {
    if (busy) return;
    busy = true; lastRun = Date.now();
    try {
      var found = find(), names = {}, vp = viewport();
      found.forEach(function (f) {
        var b = entry(f.name); names[f.name] = 1; b.panel = !!f.panel; b.left = !!f.left;
        if (b.el !== f.el) {
          if (b.el && sizes) try { sizes.unobserve(b.el); } catch (e) { /* ignore */ }
          b.el = f.el; if (b.panel) b.el.classList.toggle('line', b.level !== 'full'); if (sizes) sizes.observe(f.el); if (!f.panel) grab(b, f.el);
        }
        // A bar the organizer hid comes back when it has a new button for them to press, not on every countdown tick.
        if (!b.panel) { var acts = Array.prototype.map.call(b.el.querySelectorAll('button'), function (x) { return x.textContent.trim(); }).join('|'); if (acts && acts !== b.acts) b.hidden = false; b.acts = acts; }
      });
      Object.keys(boxes).forEach(function (n) { if (!names[n]) { drop(boxes[n], 'tab'); drop(boxes[n], 'hide'); delete boxes[n]; } });
      watch(found.length > 0);
      if (!found.length || vp.w < 1 || vp.h < 1) return;
      var ctl = onScreen(vp), taken = [];
      found.forEach(function (f) { place(boxes[f.name], vp, ctl, taken); });
    } catch (e) { try { console.warn('[FAS dock]', e && e.message || e); } catch (e2) { /* ignore */ } } finally { busy = false; }
  }
  // The progress panel is drawn anew on every step: put the new one where the old one was at once, look at the page again shortly.
  function redraw() {
    var b = boxes['fas-trace'], f = find().filter(function (x) { return x.panel; })[0];
    if (busy || !b || !b.pos || !f || (b.at === 'tab' && !(b.tab && b.tab.isConnected))) { layout(); return; }
    try {
      if (b.el !== f.el) { if (sizes) { sizes.unobserve(b.el); sizes.observe(f.el); } b.el = f.el; }
      shape(b, b.at);
      if (b.at !== 'tab') {
        var size = measure(b.el), vp = viewport();
        b.pos = { x: b.pos.x, y: Math.max(0, Math.min(b.pos.y, vp.h - size.h - EDGE)) };
        put(b.el, b.pos.x, b.pos.y); put(hideFor(b), b.pos.x + size.w - 28, b.pos.y + 8);
      }
    } catch (e) { /* the next look settles it */ }
    soon(0);
  }
  function soon(ms) { if (timer) return; timer = setTimeout(function () { timer = null; layout(); }, Math.max(ms, 700 - (Date.now() - lastRun))); }

  // ---- dragging ---------------------------------------------------------------------------------------------------------
  function justDragged() { return Date.now() - draggedAt < 250; }
  function startDrag(e, b, el) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    var r = el.getBoundingClientRect();
    drag = { b: b, el: el, dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY, moved: false, x: r.left, y: r.top };
  }
  function grab(b, bar) {
    if (bar.__fasGrab) return; bar.__fasGrab = true;
    bar.addEventListener('pointerdown', function (e) {
      var t = e.target; if (!t || (t.closest && t.closest('button,a,input,textarea,select,label'))) return;
      try { if (getComputedStyle(t).cursor === 'pointer') return; } catch (err) { /* ignore */ }
      startDrag(e, boxes[bar.id] || b, bar);
    });
  }
  root.addEventListener('pointermove', function (e) {
    if (!drag) return;
    if (e.buttons === 0) { endDrag(); return; }
    if (!drag.moved && Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 6) return;
    drag.moved = true; drag.x = e.clientX - drag.dx; drag.y = e.clientY - drag.dy;
    var el = drag.b.level === 'tab' ? drag.b.tab : drag.b.el; if (el) put(el, drag.x, drag.y);
    drop(drag.b, 'hide'); e.preventDefault();
  }, true);
  function endDrag() {
    if (!drag) return;
    var d = drag, vp = viewport();
    if (d.moved) {
      draggedAt = Date.now(); saved[d.b.name] = { x: Math.max(0, d.x) / vp.w, y: Math.max(0, d.y) / vp.h }; d.b.pos = null;
      try { var o = {}; o[KEY] = saved; chrome.storage.local.set(o); } catch (e) { /* ignore */ }
    }
    drag = null; if (d.moved) layout();
  }
  root.addEventListener('pointerup', endDrag, true);
  root.addEventListener('pointercancel', endDrag, true);
  root.addEventListener('selectstart', function (e) { if (drag) e.preventDefault(); }, true);   // dragging must not select page text

  // ---- when to look again -----------------------------------------------------------------------------------------------
  var sizes = typeof root.ResizeObserver === 'function' ? new root.ResizeObserver(function () { if (!busy && !drag) soon(0); }) : null;
  var deep = new root.MutationObserver(function () { if (!drag) soon(250); }), watching = false, beat = null;
  function watch(on) {
    if (on === watching) return; watching = on;
    if (on) { deep.observe(document.body || document.documentElement, { childList: true, subtree: true }); beat = setInterval(function () { if (!drag) soon(0); }, 1500); }
    else { deep.disconnect(); clearInterval(beat); }
  }
  var top = new root.MutationObserver(function (list) {
    for (var i = 0; i < list.length; i++) for (var j = 0; j < list[i].addedNodes.length; j++) if (/^fas-(?!dock-)/.test(list[i].addedNodes[j].id || '')) { layout(); return; }
    if (watching) soon(0);
  });
  top.observe(document.documentElement, { childList: true });
  if (document.body) top.observe(document.body, { childList: true });
  root.addEventListener('resize', function () { soon(0); });
  root.addEventListener('scroll', function () { if (watching) soon(200); }, true);
  try { chrome.storage.local.get([KEY], function (st) { if (st && st[KEY] && typeof st[KEY] === 'object') { saved = st[KEY]; if (watching) layout(); } }); } catch (e) { /* ignore */ }

  root.FAS_DOCK = {
    __v: 1, layout: layout, redraw: redraw, justDragged: justDragged, _pure: PURE,
    // fas-trace.js redraws its panel on every step, so its title line hands the drag over here.
    grabPanel: function (e, p) { var b = boxes['fas-trace']; if (b) startDrag(e, b, p); }
  };
  layout();
})(typeof self !== 'undefined' ? self : this);
