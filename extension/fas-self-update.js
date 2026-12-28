// fas-self-update.js -- pure decisions for the extension reloading itself (extension 1.0.113).
// FindA.Sale's extension is loaded from a folder on the organizer's PC. Chrome keeps running the version it loaded until someone presses
// Reload on chrome://extensions, even after the folder has newer files. background.js reads the folder's manifest.json every few minutes and
// asks decide() whether to reload. A Chrome Web Store copy never differs from its own folder, so nothing happens there.
// No chrome.* access. Loaded by background.js and Node (tests).
(function (root) {
  'use strict';
  var SETTLE_MS = 5 * 60 * 1000;       // the same newer version must still be there this much later, so a copy in progress is never loaded
  var RETRY_MS = 24 * 60 * 60 * 1000;  // a version that did not take after a reload is tried again at most daily, never in a loop

  function parts(v) { return /^\d+(\.\d+){0,3}$/.test(String(v)) ? String(v).split('.').map(Number) : null; }
  function isNewer(a, b) {
    var x = parts(a), y = parts(b);
    if (!x || !y) return false;
    for (var i = 0; i < 4; i++) { var p = x[i] || 0, q = y[i] || 0; if (p !== q) return p > q; }
    return false;
  }
  // Every script and page the folder's manifest names: all of them must be readable before the version is trusted.
  function filesOf(manifest) {
    var m = manifest || {}, out = [];
    function add(f) { f = String(f || '').replace(/^\//, ''); if (f && f.indexOf('*') === -1 && out.indexOf(f) === -1) out.push(f); }
    if (m.background) add(m.background.service_worker);
    if (m.action) add(m.action.default_popup);
    (m.content_scripts || []).forEach(function (c) { (c.js || []).forEach(add); (c.css || []).forEach(add); });
    return out;
  }
  // The scripts background.js pulls in itself (importScripts) are not in the manifest.
  function importsOf(source) {
    var out = [], re = /^\s*importScripts\(([^)]*)\)/gm, m;
    while ((m = re.exec(String(source || '')))) (m[1].match(/['"][^'"]+['"]/g) || []).forEach(function (q) { out.push(q.slice(1, -1)); });
    return out;
  }
  // state: { version, since, tried: { version, at } }. Returns { action: 'none' | 'wait' | 'reload', reason, state }.
  function decide(o) {
    var st = o.state || {}, now = o.now;
    var tried = st.tried || null;
    if (!isNewer(o.disk, o.running)) return { action: 'none', reason: 'current', state: tried ? { tried: tried } : {} };
    if (st.version !== o.disk || !(st.since <= now)) return { action: 'wait', reason: 'new_version_seen', state: { version: o.disk, since: now, tried: tried } };
    if (now - st.since < SETTLE_MS) return { action: 'wait', reason: 'settling', state: st };
    if (tried && tried.version === o.disk && now - tried.at < RETRY_MS && tried.at <= now) return { action: 'wait', reason: 'already_tried', state: st };
    if (o.busy) return { action: 'wait', reason: 'busy_' + o.busy, state: st };
    return { action: 'reload', reason: 'ready', state: { version: o.disk, since: st.since, tried: { version: o.disk, at: now } } };
  }
  var api = { SETTLE_MS: SETTLE_MS, RETRY_MS: RETRY_MS, isNewer: isNewer, filesOf: filesOf, importsOf: importsOf, decide: decide };
  root.FAS_SELF_UPDATE = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
