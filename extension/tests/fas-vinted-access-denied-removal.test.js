// 1.0.92 (2026-12-22): Vinted's /api/v2/items/<id>/details answers 403 { code: 106, message_code: 'access_denied' } for deleted listings
// AND for live own ones (read live in Patrick's signed-in Chrome: deleted 10411754041 / 10310947256 and live 10263143209 / 10411741042 /
// 10411733064 all got it). So access_denied is never 'removed' by itself; the member's own wardrobe list settles it: absent from a
// COMPLETE read -> removed; present or unreadable -> falls back to the existing flow (a live listing is never reported gone).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vint = fs.readFileSync(path.join(__dirname, '..', 'fas-vinted.js'), 'utf8');

function extract(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name);
  let depth = 0;
  const j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(i, k + 1); }
  }
  throw new Error('unterminated ' + name);
}
const ASYNC = new Set(['vintLookupItemById', 'vintRemoveByListingId', 'vintRemWardrobeHasListingId']);
const NAMES = ['vintRemovalListingId', 'vintClassifyItemLookup', 'vintLookupItemById', 'vintRemSendVerify', 'vintRemWardrobeHasListingId', 'vintRemoveByListingId', 'vintRemSignalBackground', 'vintRemItemIdFromHref'];
const body = NAMES.map((n) => (ASYNC.has(n) ? 'async ' : '') + extract(vint, n)).join('\n');

const DELETED = '10411754041';
const LIVE = '10263143209';
const ME = 98765;
const DENIED = { code: 106, message_code: 'access_denied', message: 'Access denied' };

// wardrobe: array of pages (each an array of ids), or { status } for a failing read.
function harness(opts) {
  opts = opts || {};
  const sent = [];
  const fetchCalls = [];
  const storage = {};
  const loc = { origin: 'https://www.vinted.com', pathname: '/member/123', href: 'https://www.vinted.com/member/123' };
  const deps = {
    fetch: async (url, o) => {
      fetchCalls.push(url);
      if (/\/api\/v2\/users\/current$/.test(url)) return { ok: true, status: 200, json: async () => ({ code: 0, user: { id: ME } }) };
      if (/\/details$/.test(url)) return { ok: false, status: 403, json: async () => DENIED };
      const m = /\/wardrobe\/(\d+)\/items\?page=(\d+)/.exec(url);
      assert.ok(m, 'unexpected url ' + url);
      assert.strictEqual(m[1], String(ME), 'wardrobe read is for the signed-in member');
      if (opts.wardrobeStatus) return { ok: false, status: opts.wardrobeStatus, json: async () => ({}) };
      const pages = opts.pages || [[]];
      const pg = Number(m[2]);
      const ids = pages[pg - 1] || [];
      return { ok: true, status: 200, json: async () => ({ items: ids.map((id) => ({ id: Number(id), title: 't' })), pagination: { total_pages: pages.length } }) };
    },
    location: loc,
    chrome: { runtime: { sendMessage: (m) => { sent.push(m); }, lastError: null } },
    overlay: () => {}, overlayWarn: () => {}, button: () => '', escapeHtml: (s) => String(s), closeBtnHandler: () => {},
    vintRemStorageGet: async (k) => (k in storage ? storage[k] : null),
    vintRemStorageSet: async (k, v) => { storage[k] = v; },
    console: { log: () => {} },
    sleep: async () => {},
  };
  const pre = "const VINTED_REMOVAL_TARGET_STORAGE_KEY = 'fasVintedRemovalTarget'; const VINT_REM_ID_NAV_MS = 600000; const VINT_REM_API_PER_PAGE = 20; const VINT_REM_API_MAX_PAGES = 25;\n";
  const fns = new Function('deps', 'const { fetch, location, chrome, overlay, overlayWarn, button, escapeHtml, closeBtnHandler, vintRemStorageGet, vintRemStorageSet, console, sleep } = deps;\n' + pre + body + '\nreturn { ' + NAMES.join(', ') + ' };')(deps);
  return { fns, sent, fetchCalls, loc };
}
const item = (id) => ({ id: 'cmv1', title: 'Derek Jeter 1995 Pinnacle Zenith Edition Rookie Card', reason: 'SOLD_ELSEWHERE', listingRefs: { VINTED: id } });

test('classify: 403 access_denied is unknown/access_denied, never removed', () => {
  const { fns } = harness();
  assert.deepStrictEqual(fns.vintClassifyItemLookup(403, DENIED, ME), { kind: 'unknown', detail: 'access_denied' });
  assert.deepStrictEqual(fns.vintClassifyItemLookup(403, DENIED, null), { kind: 'unknown', detail: 'access_denied' });
  assert.strictEqual(fns.vintClassifyItemLookup(404, { code: 104, message_code: 'not_found' }, ME).kind, 'removed', '404 still means removed');
  assert.strictEqual(fns.vintClassifyItemLookup(403, { code: 1 }, ME).detail, 'http_403', 'an unrelated 403 stays a plain http_403');
});

test('access_denied + id absent from a complete multi-page wardrobe read -> reported REMOVED', async () => {
  const h = harness({ pages: [[LIVE, '1', '2'], ['3', '4']] });
  assert.strictEqual(await h.fns.vintRemoveByListingId(item(DELETED)), 'handled');
  assert.deepStrictEqual(h.sent.map((m) => [m.type, m.platform, m.itemId]), [['crossPlatformRemovalDeleted', 'VINTED', 'cmv1']]);
  assert.ok(h.fetchCalls.filter((u) => /wardrobe/.test(u)).length === 2, 'read both wardrobe pages');
});

test('access_denied + id PRESENT in the wardrobe (live listing) -> nothing reported, falls back', async () => {
  const h = harness({ pages: [['1', '2'], ['3', LIVE]] });
  assert.strictEqual(await h.fns.vintRemoveByListingId(item(LIVE)), false);
  assert.strictEqual(h.sent.length, 0);
});

test('access_denied + wardrobe read fails (non-200) -> nothing reported, falls back', async () => {
  const h = harness({ wardrobeStatus: 500 });
  assert.strictEqual(await h.fns.vintRemoveByListingId(item(DELETED)), false);
  assert.strictEqual(h.sent.length, 0);
});

test('access_denied + wardrobe hits the page cap (incomplete) -> never inferred absent', async () => {
  const pages = Array.from({ length: 30 }, (_, p) => Array.from({ length: 20 }, (_, i) => String(1000 + p * 20 + i)));
  const h = harness({ pages });
  assert.strictEqual(await h.fns.vintRemoveByListingId(item(DELETED)), false);
  assert.strictEqual(h.sent.length, 0);
});

test('RESYNC_VERIFY run: access_denied + absent reports listing_not_found verify-only', async () => {
  const h = harness({ pages: [['1']] });
  const it = Object.assign(item(DELETED), { reason: 'RESYNC_VERIFY' });
  assert.strictEqual(await h.fns.vintRemoveByListingId(it), 'handled');
  assert.deepStrictEqual(h.sent.map((m) => [m.type, m.reason, m.verifyOnly]), [['crossPlatformRemovalSkipped', 'listing_not_found', true]]);
});
