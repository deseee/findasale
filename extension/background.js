/* FindA.Sale extension — background service worker.
 * Roles: (1) read the organizer's finda.sale auth cookie and call the API with a
 * Bearer token; (2) fetch item photos cross-origin (Cloudinary + eBay hosts) and
 * hand them to the content script as data URLs; (3) hold the listing queue.
 */
importScripts('config.js', 'fas-trace.js', 'fas-edit-core.js', 'fas-cl-guard.js', 'fas-listing-ref.js', 'fas-removal-reason.js', 'fas-fb-live.js', 'fas-self-update.js', 'fas-sale-orders.js');
const CFG = self.FAS_CONFIG;

// 1.0.90: the Vinted page-to-extension debug bridge (S-EXT-VINTED-DEBUG-BRIDGE) is removed. Its shared token was in the shipped
// source, so any script on vinted.com could read extension storage, reload the extension or overwrite the Vinted queue. Nothing
// replaces it; the 'debugSetVintedQueueForThisTab' message below is refused.

// (2026-08-09, ADR-100) The "you/selling" management tab now lands directly on Facebook's own
// OUT_OF_STOCK status filter instead of the bare unfiltered grid -- fas-remove.js's sold-
// detection scan runs against this small, pre-filtered view (confirmed live it exists and
// works), so opening it here means the common case (silent poll, or organizer's own click)
// needs no extra in-tab navigation before the scan can run. See fas-remove.js's matching
// SOLD_STATUS_FILTER_URL constant and start() -- both must point at the same URL.
const FAS_YOU_SELLING_SOLD_FILTER_URL = 'https://www.facebook.com/marketplace/you/selling/?referral_surface=seller_hub&status[0]=OUT_OF_STOCK&status[1]=PENDING';
const FAS_FB_RENEW_DIALOG_URL = 'https://www.facebook.com/marketplace/selling/renew_listings';

async function getToken() {
  const cookie = await chrome.cookies.get({ url: CFG.COOKIE_URL, name: CFG.COOKIE_NAME });
  return cookie ? cookie.value : null;
}

// ADR-088: obtain a fresh access token when a Bearer call 401s. Reads the HttpOnly
// refreshToken cookie VALUE (the chrome.cookies API can read HttpOnly values;
// document.cookie cannot) and sends it in an explicit X-Refresh-Token header to the
// existing /auth/refresh, which accepts it as a fallback behind the cookie. A RAW fetch
// is used (NOT apiFetch) so a refresh can never recurse into another refresh.
// SECURITY (ADR-088 §4): the refresh-token value must live ONLY inside this service
// worker for the duration of this call — it is NEVER put in a sendMessage/sendResponse
// payload, chrome.storage, the page DOM, or console.*. Returns the fresh ACCESS token
// from the response body (data.token) — never the refresh token.
// DIAGNOSTIC 2026-10-02: why a refresh produced no token (Patrick: Vinted markListed 401
// not_signed_in even while signed in to finda.sale in the same Chrome). Never contains token values.
let fasLastRefreshFailure = null;
async function refreshAccessToken() {
  fasLastRefreshFailure = null;
  let cookie = null;
  try { cookie = await chrome.cookies.get({ url: CFG.COOKIE_URL, name: CFG.REFRESH_COOKIE_NAME }); } catch (e) { fasLastRefreshFailure = 'cookie_read_threw:' + (e && e.message); return null; }
  if (!cookie || !cookie.value) { fasLastRefreshFailure = 'no_refreshToken_cookie_visible_to_extension'; return null; }
  try {
    // FIX 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE, refresh_http_403:ORIGIN_NOT_ALLOWED): the
    // extension has host_permissions for https://finda.sale/*, so without an explicit credentials
    // mode Chrome can attach the finda.sale cookies (refreshToken / accessToken) to this
    // service-worker request. Backend requireSameSiteOrigin (2026-09-30, by design) refuses any
    // chrome-extension:// origin request that carries a session cookie and accepts only the
    // X-Refresh-Token header. 'omit' guarantees no cookie rides along. Verified against the live
    // backend 2026-10-04: same request with the header and no cookie reaches the handler.
    const res = await fetch(CFG.API_BASE + '/auth/refresh', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'X-Refresh-Token': cookie.value }
    });
    if (!res.ok) {
      let code = '';
      try { const b = await res.json(); code = (b && (b.code || b.error || b.message)) || ''; } catch (e) {}
      fasLastRefreshFailure = 'refresh_http_' + res.status + (code ? ':' + String(code).slice(0, 60) : '');
      return null;
    }
    const data = await res.json().catch(() => null);
    if (!(data && data.token)) fasLastRefreshFailure = 'refresh_ok_but_no_token_in_body';
    return data && data.token ? data.token : null;
  } catch (e) {
    fasLastRefreshFailure = 'refresh_fetch_threw:' + (e && e.message);
    return null;
  }
}

// 2026-10-19: queue items are copied from FindA.Sale when a run is started and then sit in storage, so anything saved afterwards never
// reached the run (the Jones sign stopped on "no confirmed weight" twice after the weight was saved; a John Guest fitting kept the Mercari
// category computed before its rule was fixed). Each time a posting tab asks for its current item, re-read that one item from FindA.Sale
// and overlay the fields below. Best-effort: any failure returns the stored item untouched.
// Deliberately NOT overlaid: id, title, price, photoUrls and the price-derived best-offer amounts, because the content scripts match the
// item on title/price while they work and a value that moves between two steps of one run would read as a mismatch.
const FAS_FRESHEN_FIELDS = [
  'packageWeightOz', 'aiPackageWeightOz', 'packageLengthIn', 'packageWidthIn', 'packageHeightIn', 'packageType',
  'poshmarkLabel', // 1.0.71: Poshmark label deduction, recomputed by the server from the current package data
  'category', 'categoryBreadcrumb',
  'vintedCategoryId', 'vintedCategoryPath', 'vintedCategorySource', 'poshmarkCategoryId', 'poshmarkCategoryPath', 'poshmarkCategorySource',
  'mercariCategoryId', 'mercariCategoryPath', 'mercariCategorySource', 'grailedCategoryId', 'grailedCategoryPath', 'grailedCategorySource',
  'craigslistCategoryId', 'craigslistCategoryPath', 'craigslistCategorySource',
  'conditionRaw', 'conditionGrade', 'brand', 'size', 'color', 'material', 'shippingOverride',
  'vintedDomesticShippingUsd', 'vintedShippingNote', 'localPickupOnly'
];
async function freshenQueueItem(item) {
  try {
    if (!item || !item.id) return item;
    const r = await apiFetch('/extension/items');
    const list = r && r.ok && r.data && Array.isArray(r.data.items) ? r.data.items : null;
    const fresh = list ? list.find((x) => x && x.id === item.id) : null;
    if (!fresh) return item;
    const out = Object.assign({}, item);
    FAS_FRESHEN_FIELDS.forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(fresh, k)) out[k] = fresh[k];
    });
    // description, quantity and kit fields come from the same helper the queue was built with, so a kit keeps its "Includes:" list and the
    // quantity is the item's current stock (the raw description alone would drop the kit list).
    if (self.FAS_KIT && typeof self.FAS_KIT.queueFields === 'function') Object.assign(out, self.FAS_KIT.queueFields(fresh));
    else if (Object.prototype.hasOwnProperty.call(fresh, 'description')) out.description = fresh.description;
    return out;
  } catch (e) { return item; }
}

async function apiFetch(path, opts = {}, _retried = false, _token = null) {
  // 1.0.108: every item read includes one-off kits (flagged oneOffKit); the popup hides them, the server's auto queue never has them.
  if (path === '/extension/items') path = '/extension/items?oneOffKits=1';
  let token = _token || await getToken();
  // (2026-08-09 fix, ADR-100 root-cause finding) The 1h accessToken is routinely already
  // EXPIRED (and purged from the cookie store entirely -- Chrome doesn't return expired
  // cookies) by the time an unattended call fires, especially the 24h renewal alarm. The
  // refresh-on-401 retry below only ever handled "cookie present, server rejected it" --
  // it never ran for "cookie already gone", which just fell straight through to the
  // not_signed_in return with no refresh attempt at all. Confirmed live 2026-08-09: three
  // real renewal clicks (Celestion, Star Raiders, Yamaha F-325) all showed a successful
  // "Renewed" toast on Facebook's side while this exact gap silently discarded the
  // corresponding markListed call every time -- renewDueAt never actually advanced for any
  // of them. Mirrors the existing _retried-guarded refresh pattern below, just entered from
  // the missing-cookie path instead of the live-401 path.
  if (!token && !_retried) {
    const fresh = await refreshAccessToken();
    if (fresh) return apiFetch(path, opts, true, fresh);
  }
  if (!token) {
    fasNoteAuthState(false);
    return { ok: false, status: 401, error: 'not_signed_in', detail: fasLastRefreshFailure || 'no_accessToken_cookie_and_no_refresh_attempted' };
  }
  // FIX 2026-10-04: this call authenticates with the Bearer header only, so ambient finda.sale
  // cookies are never wanted. Backend csrf.ts skips the double-submit check for a Bearer request
  // ONLY when no accessToken/refreshToken cookie is present; if Chrome attached the refreshToken
  // cookie (host_permissions), every POST (e.g. /extension/items/:id/listed) would 403 on CSRF
  // right after a successful refresh. 'omit' keeps the request Bearer-only.
  const res = await fetch(CFG.API_BASE + path, {
    method: opts.method || 'GET',
    credentials: 'omit',
    headers: Object.assign(
      { 'Authorization': 'Bearer ' + token },
      opts.body ? { 'Content-Type': 'application/json' } : {}
    ),
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  // ADR-088: the 1h accessToken routinely expires mid-flow (multi-minute FB publish,
  // ~20-min removal alarm), silently 401-ing /listed & /removed so no
  // MarketplaceListingJob row is written. On a Bearer 401, refresh ONCE and retry the
  // original request ONCE with the fresh token passed directly (not relying on
  // cookie-jar propagation timing). _retried guarantees at most one refresh + one retry;
  // a second 401 falls through and returns the failure — no loop.
  if (res.status === 401 && !_retried) {
    const fresh = await refreshAccessToken();
    if (fresh) return apiFetch(path, opts, true, fresh);
    // The session itself was refused (not a network or server problem): signed out, even though an access cookie is still there.
    if (/^(refresh_http_40[13]|no_refreshToken)/.test(fasLastRefreshFailure || '')) fasNoteAuthState(false);
  }
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (res.ok) fasNoteAuthState(true);
  else if (res.status === 401 && _retried) fasNoteAuthState(false); // refreshed and still refused: really signed out
  return { ok: res.ok, status: res.status, data, error: res.ok ? null : (data && data.message) || 'request_failed' };
}

// ---- Signed-out warning (1.0.65, 2026-10-26) ----
// The extension authenticates with the finda.sale cookies in this Chrome profile. When that session expires every poll
// returns not_signed_in, and before 1.0.65 nothing said so: the auto queue, removals and price syncs all just stopped
// (live: silent from 2026-10-25 15:58). Now: the toolbar icon shows a red "!" badge and a "Sign in to FindA.Sale" tooltip
// the moment a call fails signed-out, and after FAS_SIGNIN_NOTIFY_AFTER_MS of continuous signed-out state a desktop
// notification (clicking it opens the sign-in page), repeated at most every FAS_SIGNIN_RENOTIFY_MS. The first successful
// call clears all of it. The server side has its own signal (no heartbeat for 24h -> in-app notice; backend
// services/extensionHeartbeat.ts). Never throws; never blocks the caller.
const FAS_SIGNIN_NOTIFY_AFTER_MS = 30 * 60 * 1000;
const FAS_SIGNIN_RENOTIFY_MS = 12 * 60 * 60 * 1000;
const FAS_SIGNIN_URL = 'https://finda.sale/login';
const FAS_SIGNED_OUT_NOTIF = 'fasSignedOut';
let fasAuthStateMem = null; // 'in' | 'out' | null (unknown since worker start)
function fasSignedOutShouldNotify(state, now) {
  if (!state || typeof state.since !== 'number') return false;
  if (now - state.since < FAS_SIGNIN_NOTIFY_AFTER_MS) return false;
  return !state.notifiedAt || now - state.notifiedAt >= FAS_SIGNIN_RENOTIFY_MS;
}
async function fasNoteAuthState(signedIn, urgent) {
  try {
    if (signedIn && fasAuthStateMem === 'in') return;
    const now = Date.now();
    const st = (await chrome.storage.local.get('fasSignedOut')).fasSignedOut || null;
    if (signedIn) {
      fasAuthStateMem = 'in';
      if (!st) return;
      await chrome.storage.local.remove('fasSignedOut');
      try { chrome.action.setBadgeText({ text: '' }); chrome.action.setTitle({ title: 'FindA.Sale Marketplace Autofill' }); } catch (e) { /* best-effort */ }
      try { chrome.notifications.clear(FAS_SIGNED_OUT_NOTIF); } catch (e) { /* best-effort */ }
      await fasResumeHeldRuns();
      return;
    }
    fasAuthStateMem = 'out';
    const next = st && typeof st.since === 'number' ? st : { since: now, notifiedAt: 0 };
    try {
      chrome.action.setBadgeBackgroundColor({ color: '#B91C1C' });
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setTitle({ title: 'Sign in to FindA.Sale: the extension is signed out, so nothing is being queued, posted or updated.' });
    } catch (e) { /* best-effort */ }
    // urgent: a publishing run is affected right now, so do not wait out the quiet period (still once per sign-out).
    if (fasSignedOutShouldNotify(next, now) || (urgent && !next.notifiedAt)) {
      try {
        chrome.notifications.create(FAS_SIGNED_OUT_NOTIF, {
          type: 'basic', iconUrl: 'icon128.png', title: 'Sign in to FindA.Sale',
          message: 'The extension is signed out of finda.sale, so your auto queue, removals and price updates are paused. Click here to sign in; it picks up again on its own.',
          priority: 2,
        });
      } catch (e) { /* best-effort */ }
      next.notifiedAt = now;
    }
    await chrome.storage.local.set({ fasSignedOut: next });
  } catch (e) { /* the warning must never break an API call */ }
}

// A posting run that reaches its next item while signed out fills the form but does not publish: nothing it published could be
// recorded. The tab is remembered and reloaded once sign-in is back, so the run carries on from the same item.
const FAS_SIGNIN_HELD_KEY = 'fasSignInHeldTabs';
async function fasHoldForSignIn(platform, tab) {
  try {
    if (!(await chrome.storage.local.get('fasSignedOut')).fasSignedOut) return false;
    if (tab && tab.id != null) {
      const held = (await chrome.storage.local.get(FAS_SIGNIN_HELD_KEY))[FAS_SIGNIN_HELD_KEY] || {};
      held[tab.id] = { platform: platform, url: tab.url || '' };
      await chrome.storage.local.set({ [FAS_SIGNIN_HELD_KEY]: held });
    }
    await fasNoteAuthState(false, true);
    return true;
  } catch (e) { return false; }
}
async function fasResumeHeldRuns() {
  try {
    const held = (await chrome.storage.local.get(FAS_SIGNIN_HELD_KEY))[FAS_SIGNIN_HELD_KEY];
    if (!held) return;
    await chrome.storage.local.remove(FAS_SIGNIN_HELD_KEY);
    for (const id of Object.keys(held)) {
      try {
        const tab = await chrome.tabs.get(Number(id));
        // Only a tab still on the page that was held; anything else means the organizer moved on.
        if (tab && (tab.url || '') === held[id].url) await chrome.tabs.reload(Number(id));
      } catch (e) { /* tab closed */ }
    }
  } catch (e) { /* best-effort */ }
}

// Extension Runtime Log (2026-09-28): fire-and-forget shipping of background-worker activity
// to POST /api/extension/logs, so classes of problem that leave no other server-side trace
// (e.g. Craigslist Renew-All, which finishes entirely inside this service worker -- see the
// craigslistRenewAllFinished handler below) are queryable later instead of requiring a live
// console attached at the exact moment. Deliberately best-effort: never throws, never retries,
// never blocks the caller -- a dropped log line is acceptable, a stalled removal/renewal flow
// because logging failed is not. Uses apiFetch (existing Bearer/refresh handling) but does not
// await its result on the caller's behalf.
function fasLog(level, source, message, context, extra) {
  try {
    apiFetch('/extension/logs', {
      method: 'POST',
      body: { logs: [{ level: level, source: source, message: String(message), context: context || undefined,
        platform: extra && extra.platform ? extra.platform : undefined, itemId: extra && extra.itemId ? extra.itemId : undefined }] }
    }).catch(() => {});
  } catch (e) {
    // swallow -- logging must never break the calling flow
  }
}

// Worker-side trace record (fas-trace.js ring buffer shown in the popup's Activity log). o: { platform, flow, itemId, title, ctx }.
// warn/error are also shipped to the backend runtime log, exactly like records sent from pages. Never throws; no-op without FAS_TRACE.
function fasT(level, code, msg, o) {
  try {
    const T = self.FAS_TRACE;
    if (!T || typeof T.ingest !== 'function') return;
    o = o || {};
    const rec = { t: Date.now(), lvl: level, plat: o.platform || '', flow: o.flow || '', run: '', item: String(o.title || '').slice(0, 70), itemId: o.itemId ? String(o.itemId) : '', step: '', code: code, msg: String(msg || ''), page: 'service-worker', ctx: o.ctx };
    const worth = T.ingest(rec);
    if (worth) fasLog(level === 'error' ? 'error' : 'warn', 'fasTrace', code + ': ' + String(msg || '').slice(0, 400), o.ctx || null, { platform: o.platform, itemId: o.itemId });
  } catch (e) { /* tracing must never break the worker */ }
}
// Same, but at most once per `ms` per key (for skip decisions that would otherwise repeat on every poll tick).
const fasTOnceAt = {};
function fasTOnce(key, ms, level, code, msg, o) {
  try {
    const now = Date.now();
    if (fasTOnceAt[key] && now - fasTOnceAt[key] < ms) return;
    fasTOnceAt[key] = now;
  } catch (e) { return; }
  fasT(level, code, msg, o);
}

// Fetch one image and return a data URL (base64). Runs in the worker so cross-origin
// image hosts (Cloudinary, i.ebayimg.com) are reachable via host_permissions.
// FIX 2026-09-27 (S-EXT-VINTED-64MB-MESSAGE-LIMIT, Patrick live-confirmed via real console
// error: "Message exceeded maximum allowed size of 64MiB"): this used to base64-encode the
// FULL, original-resolution image straight through, uncapped since the round-trip Promise.all
// change (same-session fix above, S-EXT-VINTED-RESET-DURING-PHOTO-REFETCH) removed the old
// photo-count cap. A listing with several full-resolution photos (originals are frequently
// several MB each; base64 adds ~33% on top) can blow past Chrome's hard 64MiB
// runtime.sendMessage ceiling -- and that failure is all-or-nothing, so fetchPhotos comes back
// with ZERO photos for the whole listing, not just the oversized one. Downsamples through
// OffscreenCanvas (available in MV3 service workers, no DOM needed) to a max 1600px long edge /
// JPEG q=0.82 before encoding -- more than enough resolution for a marketplace listing photo,
// and shrinks typical multi-MB originals by 5-10x. Falls back to the original, un-resized blob
// if OffscreenCanvas/createImageBitmap throws for any reason -- a resize failure should never be
// why a photo doesn't make it into the listing at all.
async function fetchImageDataUrl(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('img ' + res.status);
  const blob = await res.blob();
  try {
    const bitmap = await createImageBitmap(blob);
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const resizedBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
    const buf = await resizedBlob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'data:image/jpeg;base64,' + btoa(bin);
  } catch (e) {
    console.warn('[FAS background] fetchImageDataUrl: resize failed, falling back to original image:', e && e.message);
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = btoa(bin);
    const type = blob.type || 'image/jpeg';
    return 'data:' + type + ';base64,' + b64;
  }
}

// ---- Cross-channel auto-removal (ADR-084 amendment 2026-07-15, Part C) ----
// Facebook has no API to withdraw a listing server-side the way endEbayListingIfExists() calls
// eBay directly -- this polls GET /extension/pending-removals on a recurring alarm instead, and
// either notifies the organizer (default) or opens a background tab to remove sold items itself,
// per the fasAutoRemoveMode setting ('notify' | 'silent' | 'off', default 'notify').
// (2026-09-20, S-EXT-BOT-FINGERPRINT-REMEDIATION) chrome.alarms has no built-in way to add
// randomness to a periodic alarm's cadence (periodInMinutes fires on a perfectly fixed
// schedule -- a confirmed bot fingerprint, alongside the two removed elsewhere this same fix).
// FAS_REMOVAL_ALARM, FAS_AUTOLIST_QUEUE_ALARM and FAS_SAVED_SEARCH_ALARM are converted from
// periodic alarms into self-rescheduling one-shot alarms: each alarm's handler re-arms itself
// with chrome.alarms.create({ delayInMinutes: fasJitteredMinutes(basePeriod) }) at the end of its
// own run, so the interval varies +/-20% every cycle instead of landing on the exact same tick
// forever. FAS_RENEW_ALARM (daily) is intentionally left as a true periodic alarm -- out of scope
// for this fix.
function fasJitteredMinutes(baseMinutes) {
  return baseMinutes * (0.8 + Math.random() * 0.4);
}
const FAS_REMOVAL_ALARM_PERIOD_MINUTES = 20;

const FAS_REMOVAL_ALARM = 'fasCheckRemovals';

async function ensureRemovalAlarm() {
  const { fasAutoRemoveMode = 'silent' } = await chrome.storage.local.get(['fasAutoRemoveMode']);
  if (fasAutoRemoveMode === 'off') { chrome.alarms.clear(FAS_REMOVAL_ALARM); return; }
  // Creating an alarm with an existing name CANCELS+REPLACES it, resetting the 20-min
  // countdown. onInstalled/onStartup fire on every reload, so unconditionally recreating meant
  // frequent dev/QA reloads kept resetting the timer and the alarm rarely reached 20 min.
  // Only create when it doesn't already exist so the steady-state countdown is preserved.
  const existing = await chrome.alarms.get(FAS_REMOVAL_ALARM);
  if (!existing) chrome.alarms.create(FAS_REMOVAL_ALARM, { delayInMinutes: fasJitteredMinutes(FAS_REMOVAL_ALARM_PERIOD_MINUTES) });
}
// Ensure the alarm AND run one immediate (throttled) check so a freshly-loaded worker doesn't
// wait up to 20 min for its first poll. throttledCheckPendingRemovals internally no-ops when
// mode === 'off', so this is safe regardless of the current setting.
async function ensureRemovalAlarmAndCheck() {
  await ensureRemovalAlarm();
  await throttledCheckPendingRemovals();
}
chrome.runtime.onInstalled.addListener(ensureRemovalAlarmAndCheck);
chrome.runtime.onStartup.addListener(ensureRemovalAlarmAndCheck);

// ---- Auto-publish reporting reliability net (S-EXT-AUTOPUBLISH-REPORTING-NET, 2026-08-22) ----
// DB-CONFIRMED INCIDENT (queried production this session, not guessed): a Poshmark item had TWO
// real, distinct, live Poshmark listing IDs (a confirmed duplicate-publish incident, separately
// mitigated) yet the MarketplaceListingJob table had ZERO Poshmark rows for it at all -- meaning
// markListed was never successfully reported to the server despite genuinely successful publishes.
// Root cause (plausible, not 100% proven without live instrumentation of the content script's own
// execution context): fas-poshmark.js's doPoshmarkAutoPublish calls markListed+advanceQueue
// immediately after detecting a successful publish (the sell-form disappearing from the DOM) --
// but both confirmed duplicate listings ended up on real /listing/<id> URLs, and if Poshmark's
// real post-publish behavior is a hard navigation (full page load) rather than a client-side
// route change, the content script's execution context is destroyed at that exact moment, and the
// async continuation (markListed, advanceQueue) may simply never run. A service worker isn't tied
// to any one tab's navigation lifecycle, so it can catch this independently of whether the content
// script survives. This is a reliability NET, not a replacement -- each content script's own
// existing fast-path markListed/advanceQueue calls stay in place; this only catches the case where
// that fast path never got the chance to fire. Both sides being idempotent (markListed's own
// "most-recent-row-wins" pattern server-side; the reportKey guard below) makes double-firing safe.
const FAS_AUTOPUBLISH_LISTING_URL_PATTERNS = {
  POSHMARK: /poshmark\.com\/listing\//i,
  // UNVERIFIED -- Mercari's and Grailed's real post-publish redirect URL shape have not been
  // confirmed live (no equivalent duplicate-listing incident has surfaced their exact pattern
  // yet). Best-effort guesses based on each site's general listing-detail URL convention; if
  // these never match in practice, this net simply never fires for that platform and each
  // content script's own existing fast-path reporting remains the only path (same as before this
  // fix existed) -- not a regression, just an unconfirmed enhancement.
  MERCARI: /mercari\.com\/item\//i,
  GRAILED: /grailed\.com\/listings\//i,
  // LIVE-CONFIRMED (2026-08-28, Patrick's real 4-marketplace re-test, S-EXT-AUTOPUBLISH-STALL-FLEET
  // follow-up): fas-craigslist.js's own in-page continuation (doPreviewStep -> waitForCraigslistPublish
  // -> markListed/advanceCraigslistQueue/location.href=POST_URL) never runs after a REAL publish --
  // Craigslist's publish click causes a genuine full-page navigation to its own "Thanks for posting!"
  // confirmation page (Patrick's screenshot: kalamazoo.craigslist.org/atq/d/paw-paw-star-wars-electronic-talking/7956743525.html),
  // which destroys the old page's JS execution context mid-poll -- the exact same failure class this
  // reliability net was built for (see the 2026-08-22 header comment above), except Craigslist has NO
  // fallback at all today (not even in FAS_AUTOPUBLISH_QUEUE_KEYS below) since it predates this net.
  // Worse than Poshmark/Mercari/Grailed: the confirmation page lives on the CONNECTED-account regional
  // subdomain (<region>.craigslist.org), not post.craigslist.org, so fas-craigslist.js's content script
  // (manifest-scoped to post.craigslist.org/* only) cannot even run there to self-heal via detectStep().
  // chrome.tabs.onUpdated fires regardless of content-script injection permissions, so this background
  // net is the ONLY place that can observe this transition at all -- see the CRAIGSLIST-specific
  // re-navigation branch below, which the other 3 platforms don't need (their own SPA-style publish
  // doesn't destroy the JS context, so their content scripts drive their own next-item navigation).
  CRAIGSLIST: /craigslist\.org\/[a-z]{2,8}\/d\/[^/]+\/\d+\.html/i,
};
const FAS_AUTOPUBLISH_QUEUE_KEYS = {
  // tabId (S-EXT-AUTOPUBLISH-TAB-SCOPE, round 8): the tab actually driving each platform's queue,
  // recorded at queue-creation time -- see setPoshmarkQueue/setMercariQueue/setCraigslistQueue/
  // setGrailedQueue/reopenGrailedTab/autoRenewDueItems below. Used by the chrome.tabs.onUpdated
  // listener below to scope itself to that one tab instead of reacting to ANY tab in the browser.
  POSHMARK: { queue: 'fasPoshmarkQueue', index: 'fasPoshmarkIndex', autoPublish: 'fasPoshmarkAutoPublish', tabId: 'fasPoshmarkQueueTabId' },
  MERCARI: { queue: 'fasMercariQueue', index: 'fasMercariIndex', autoPublish: 'fasMercariAutoPublish', tabId: 'fasMercariQueueTabId' },
  GRAILED: { queue: 'fasGrailedQueue', index: 'fasGrailedIndex', autoPublish: 'fasGrailedAutoPublish', tabId: 'fasGrailedQueueTabId' },
  CRAIGSLIST: { queue: 'fasCraigslistQueue', index: 'fasCraigslistIndex', autoPublish: 'fasCraigslistAutoPublish', tabId: 'fasCraigslistQueueTabId' },
};
// Craigslist-only: post.craigslist.org, matches fas-craigslist.js's own POST_URL constant. Used to
// resume the queue loop from background.js since Craigslist's own content script can't do it itself
// once the browser has navigated to the (out-of-scope-for-injection) regional confirmation page.
const FAS_CRAIGSLIST_POST_URL = 'https://post.craigslist.org/';
// ---- Shared item+platform "listed" report dedup (S-EXT-AUTOPUBLISH-DEDUP fix, 2026-08-29) ----
// Two independent paths can each believe they are the one reporting a given item as listed for a
// given platform: (a) a content script's own fast-path 'markListed' message (handled below), and
// (b) this file's own chrome.tabs.onUpdated reliability net (below). The net's existing
// fasAutoPublishReportedKey guard only protects the net from firing twice on ITSELF -- it has zero
// visibility into whether a content script's own direct message already reported the same item.
// This shared guard closes that gap: whichever path reports a given item+platform FIRST wins:
// apiFetch actually runs; the other path is a no-op success. Uses chrome.storage.local (not an
// in-memory Set/Map) because an MV3 service worker can be killed and restarted mid-race -- an
// in-memory guard would not survive that. Keyed by platform+itemId (not index -- the point is
// catching the SAME item reported twice even if the two callers disagree about its index). A short
// TTL comfortably covers the realistic window between "content script's fast path fires" and "the
// onUpdated net independently fires for the same navigation" without entries accumulating forever.
const FAS_LISTED_REPORT_DEDUP_TTL_MS = 2 * 60 * 1000;
// 2026-10-13 (1.0.7): the report carries the posted listing's URL and/or bare id (remoteListingUrl /
// remoteListingId). Both are re-validated here against the platform's own host + id format
// (FAS_LISTING_REF.sanitizeListedRef) so a content script can never push a malformed or foreign reference;
// anything that fails validation degrades to null, never blocks the report.
function fasListedBody(platform, remoteListingId, remoteListingUrl) {
  let ref = { remoteListingId: null, remoteListingUrl: null };
  try { ref = FAS_LISTING_REF.sanitizeListedRef(platform, remoteListingId, remoteListingUrl); } catch (e) { /* null refs */ }
  return { remoteListingId: ref.remoteListingId || null, remoteListingUrl: ref.remoteListingUrl || null, platform };
}
async function reportItemListedOnce(itemId, platform, remoteListingId, remoteListingUrl) {
  const key = platform + ':' + itemId;
  const now = Date.now();
  const { fasListedReportDedup = {} } = await chrome.storage.local.get(['fasListedReportDedup']);
  // Prune stale entries on every check so this object never grows unbounded across a long session.
  const pruned = {};
  for (const k of Object.keys(fasListedReportDedup)) {
    if (now - fasListedReportDedup[k] < FAS_LISTED_REPORT_DEDUP_TTL_MS) pruned[k] = fasListedReportDedup[k];
  }
  if (pruned[key] != null) {
    // Some other path already reported this exact item+platform within the window -- treat as a
    // successful no-op. Never create a second POSTED row for the same real publish event.
    await chrome.storage.local.set({ fasListedReportDedup: pruned });
    // 1.0.80: unless THIS report carries the listing id. The earlier report may have had none (e.g. a
    // net or "I posted" report before the id was known); the backend's /listed only fills a still-empty
    // id on the latest POSTED row (set-once) and answers {deduped:true}, so re-sending can never add a row.
    const dedupBody = fasListedBody(platform, remoteListingId, remoteListingUrl);
    if (dedupBody.remoteListingId) {
      try {
        await apiFetch('/extension/items/' + encodeURIComponent(itemId) + '/listed', { method: 'POST', body: dedupBody });
      } catch (e) { /* best effort; the delayed wardrobe check retries */ }
    }
    return { ok: true, deduped: true };
  }
  pruned[key] = now;
  await chrome.storage.local.set({ fasListedReportDedup: pruned });
  // FIX 2026-10-02 (Patrick: Vinted publishes not landing in "pushed", forcing manual "already
  // listed"): the dedup key above is written BEFORE the request, so a FAILED report (not signed in,
  // 500, network blip, service worker killed) used to poison the key for 2 minutes -- every retry
  // (second click of "I posted", the onUpdated net) returned {ok:true,deduped:true} and the post was
  // silently never recorded. Release the key on any non-ok result so a retry really re-sends.
  const releaseKey = async () => {
    try {
      const cur = (await chrome.storage.local.get(['fasListedReportDedup'])).fasListedReportDedup || {};
      delete cur[key];
      await chrome.storage.local.set({ fasListedReportDedup: cur });
    } catch (e) { /* best-effort */ }
  };
  try {
    const resp = await apiFetch('/extension/items/' + encodeURIComponent(itemId) + '/listed',
      { method: 'POST', body: fasListedBody(platform, remoteListingId, remoteListingUrl) });
    if (!resp || (!resp.ok && !resp.deduped)) {
      await releaseKey();
      // 401 (signed out of finda.sale) or a network-level failure: keep the report and re-send it
      // automatically once sign-in is back, instead of leaving the organizer to mark it by hand.
      if (fasReportRetriable(resp)) await queuePendingListedReport(itemId, platform, remoteListingId, remoteListingUrl);
      if (resp && resp.status === 401) await fasNoteAuthState(false, true); // something was just published: say so now
    } else {
      flushPendingListedReports(); // a call just worked: drain anything queued earlier (fire-and-forget)
    }
    return resp;
  } catch (e) {
    await releaseKey();
    await queuePendingListedReport(itemId, platform, remoteListingId, remoteListingUrl);
    return { ok: false, error: (e && e.message) || 'threw' };
  }
}

// FIX 2026-10-02: durable retry queue for "listed" reports that failed because the extension was
// signed out of finda.sale (401 not_signed_in -- confirmed live on Vinted publishes) or the server
// was unreachable. Previously those posts were lost and Patrick had to use "already listed" by hand.
// The backend /listed endpoint is idempotent (latest POST/POSTED row -> {deduped:true}), so a replay
// can never create duplicate rows. Entries older than 7 days are dropped.
const FAS_PENDING_LISTED_KEY = 'fasPendingListedReports';
const FAS_PENDING_LISTED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// Statuses that will succeed later: the report is kept, never dropped.
const fasReportRetriable = (resp) => !resp || resp.status == null || resp.status === 401 || resp.status === 408 || resp.status === 429 || resp.status >= 500;
// Items published on `platform` whose report FindA.Sale has not accepted yet: the server still thinks they need posting.
async function fasUnrecordedIds(platform) {
  const pending = (await chrome.storage.local.get([FAS_PENDING_LISTED_KEY]))[FAS_PENDING_LISTED_KEY] || [];
  return pending.filter((r) => (r.platform || 'FACEBOOK') === platform).map((r) => r.itemId);
}
async function queuePendingListedReport(itemId, platform, remoteListingId, remoteListingUrl) {
  try {
    const cur = (await chrome.storage.local.get([FAS_PENDING_LISTED_KEY]))[FAS_PENDING_LISTED_KEY] || [];
    const old = cur.find((r) => r.itemId === itemId && r.platform === platform);
    if (old) { // a later report may carry the listing id the first one lacked
      old.remoteListingId = old.remoteListingId || remoteListingId || null;
      old.remoteListingUrl = old.remoteListingUrl || remoteListingUrl || null;
    } else {
      cur.push({ itemId, platform, remoteListingId: remoteListingId || null, remoteListingUrl: remoteListingUrl || null, at: Date.now() });
    }
    await chrome.storage.local.set({ [FAS_PENDING_LISTED_KEY]: cur.slice(-200) });
    console.log('[FAS] listed report queued for retry (not recorded yet):', platform, itemId);
  } catch (e) { /* best-effort */ }
}
let fasFlushingPendingListed = false;
async function flushPendingListedReports() {
  if (fasFlushingPendingListed) return;
  fasFlushingPendingListed = true;
  try {
    const cur = (await chrome.storage.local.get([FAS_PENDING_LISTED_KEY]))[FAS_PENDING_LISTED_KEY] || [];
    if (!cur.length) return;
    const keep = [];
    let blocked = false;
    for (const r of cur) {
      if (Date.now() - r.at > FAS_PENDING_LISTED_MAX_AGE_MS) continue;
      if (blocked) { keep.push(r); continue; }
      let resp;
      try {
        resp = await apiFetch('/extension/items/' + encodeURIComponent(r.itemId) + '/listed',
          { method: 'POST', body: fasListedBody(r.platform, r.remoteListingId, r.remoteListingUrl) });
      } catch (e) { resp = { ok: false }; }
      if (resp && (resp.ok || resp.deduped)) {
        if ((r.platform || 'FACEBOOK') === 'FACEBOOK') await fasFbSetUnconfirmed(r.itemId, 0);
        console.log('[FAS] queued listed report recorded:', r.platform, r.itemId); continue;
      }
      if (fasReportRetriable(resp)) { blocked = true; keep.push(r); continue; }
      // Any other 4xx (item deleted / not owned): will never succeed, drop it.
    }
    await chrome.storage.local.set({ [FAS_PENDING_LISTED_KEY]: keep });
  } catch (e) { /* best-effort */ } finally { fasFlushingPendingListed = false; }
}
// 1.0.90: same durable retry for a "removed" report whose delete really happened on the marketplace but whose POST /removed failed
// (signed out, network, 5xx). The backend /removed endpoint is idempotent for an already-removed listing.
const FAS_PENDING_REMOVED_KEY = 'fasPendingRemovedReports';
async function queuePendingRemovedReport(itemId, platform) {
  try {
    if (!itemId || !platform) return;
    const cur = (await chrome.storage.local.get([FAS_PENDING_REMOVED_KEY]))[FAS_PENDING_REMOVED_KEY] || [];
    if (!cur.some((r) => r.itemId === itemId && r.platform === platform)) cur.push({ itemId, platform, at: Date.now() });
    await chrome.storage.local.set({ [FAS_PENDING_REMOVED_KEY]: cur.slice(-200) });
  } catch (e) { /* best-effort */ }
}
let fasFlushingPendingRemoved = false;
async function flushPendingRemovedReports() {
  if (fasFlushingPendingRemoved) return;
  fasFlushingPendingRemoved = true;
  try {
    const cur = (await chrome.storage.local.get([FAS_PENDING_REMOVED_KEY]))[FAS_PENDING_REMOVED_KEY] || [];
    if (!cur.length) return;
    const keep = [];
    let blocked = false;
    for (const r of cur) {
      if (Date.now() - r.at > FAS_PENDING_LISTED_MAX_AGE_MS) continue;
      if (blocked) { keep.push(r); continue; }
      let resp;
      try { resp = await apiFetch('/extension/items/' + encodeURIComponent(r.itemId) + '/removed', { method: 'POST', body: { platform: r.platform } }); } catch (e) { resp = { ok: false }; }
      if (resp && resp.ok) continue;
      if (fasReportRetriable(resp)) { blocked = true; keep.push(r); continue; }
    }
    await chrome.storage.local.set({ [FAS_PENDING_REMOVED_KEY]: keep });
  } catch (e) { /* best-effort */ } finally { fasFlushingPendingRemoved = false; }
}
// Sign-in back (finda.sale auth cookie set) or browser start -> replay anything queued.
try {
  chrome.cookies.onChanged.addListener((chg) => {
    if (!chg.removed && chg.cookie && (chg.cookie.name === CFG.COOKIE_NAME || chg.cookie.name === CFG.REFRESH_COOKIE_NAME)) {
      flushPendingListedReports(); flushPendingRemovedReports();
      // Signed out until now: one call confirms the new sign-in, which clears the warning and resumes held runs.
      chrome.storage.local.get('fasSignedOut').then((s) => (s && s.fasSignedOut ? apiFetch('/extension/items') : null)).catch(() => {});
    }
  });
  chrome.runtime.onStartup.addListener(() => { flushPendingListedReports(); flushPendingRemovedReports(); });
} catch (e) { /* cookies API unavailable: the next successful report still drains the queue */ }

// Registered at top level (not inside a message handler) so it survives MV3 service worker
// restarts -- Chrome re-runs this whole script on wake and re-registers top-level listeners
// automatically, the same way the existing onInstalled/onStartup listeners below do.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return; // only act on an actual URL change, not every tab-update event
  (async () => {
    for (const platform of Object.keys(FAS_AUTOPUBLISH_LISTING_URL_PATTERNS)) {
      if (!FAS_AUTOPUBLISH_LISTING_URL_PATTERNS[platform].test(changeInfo.url)) continue;
      const keys = FAS_AUTOPUBLISH_QUEUE_KEYS[platform];
      const st = await chrome.storage.local.get([keys.queue, keys.index, keys.autoPublish, keys.tabId, 'fasAutoPublishReportedKey']);
      const queue = st[keys.queue] || [];
      const index = st[keys.index] || 0;
      if (!st[keys.autoPublish] || !queue.length || index >= queue.length) continue; // no active auto-publish run for this platform
      // FIX (S-EXT-AUTOPUBLISH-TAB-SCOPE, round 8): this listener used to treat ANY tab in the
      // browser navigating to a URL matching the platform pattern as a real signal -- it never
      // checked that the navigating tab was actually the one running this platform's auto-publish
      // queue. DB-CONFIRMED live incident (queried production this session): 3 real Poshmark
      // MarketplaceListingJob rows (POST/POSTED, remoteListingId: null -- this net's signature) for
      // "Mugig" and "Sound King", items Patrick confirmed were NEVER actually published on the real
      // Poshmark site. With many tabs open across Poshmark/Mercari/Vinted/Craigslist/a popup and a
      // stale fasPoshmarkAutoPublish flag left set from an earlier run, an unrelated, already-open
      // Poshmark listing tab navigating to any /listing/ URL was enough to falsely mark whatever
      // item was currently at the front of the Poshmark queue as posted. Now requires the
      // navigating tab to match the tab that actually opened/is driving this platform's queue
      // (recorded once at queue-creation time, updated again on Grailed's per-item tab reopen) --
      // any other tab's navigation is ignored regardless of how well the URL matches.
      const queueTabId = keys.tabId ? st[keys.tabId] : null;
      if (queueTabId == null || tabId !== queueTabId) continue;
      const item = queue[index];
      if (!item || !item.id) continue;
      // 1.0.90: when the content script's own fast path reported the PREVIOUS item and advanced the queue moments ago, this URL
      // change belongs to that publish, not to the item now at the head. Reporting it would mark an item listed that was never
      // posted, so the net stays out of it.
      const prevQueued = index > 0 ? queue[index - 1] : null;
      if (prevQueued && prevQueued.id) {
        const recentReports = (await chrome.storage.local.get(['fasListedReportDedup'])).fasListedReportDedup || {};
        const prevAt = recentReports[platform + ':' + prevQueued.id];
        if (typeof prevAt === 'number' && Date.now() - prevAt < 60 * 1000) continue;
      }
      // Idempotency guard: the content script's own fast-path may have already reported (and
      // advanced the queue) before this listener even runs -- re-check queue.length/index just
      // read above already covers "already advanced past this item", and this key guards against
      // this listener itself firing twice for the same item (e.g. two tab-update events in a row
      // matching the pattern before storage catches up).
      const reportKey = platform + ':' + item.id + ':' + index;
      if (st.fasAutoPublishReportedKey === reportKey) continue;
      // The queue tab showing some other posting is not this item being published: record nothing and do not advance.
      if (platform === 'CRAIGSLIST' && !FAS_LISTING_REF.craigslistUrlMatchesTitle(changeInfo.url, item.title)) {
        fasLog('warn', 'cl_not_this_item', 'The posting tab shows a different Craigslist posting, so "' + String(item.title || '').slice(0, 60) + '" was not recorded as posted', { url: String(changeInfo.url).slice(0, 200) }, { platform: platform, itemId: item.id });
        continue;
      }
      await chrome.storage.local.set({ fasAutoPublishReportedKey: reportKey });
      // FIX (S-EXT-AUTOPUBLISH-DEDUP): routed through the shared reportItemListedOnce() guard
      // above instead of calling apiFetch directly, so this net and a content script's own
      // fast-path report can never both actually hit the backend for the same item+platform.
      // 1.0.7: this tab (the queue's own) just navigated to the platform's listing URL, so that URL is
      // the posted listing's reference when it carries an id (null otherwise -- never blocks the report).
      let netRef = null;
      try { netRef = FAS_LISTING_REF.listingRefFromUrl(platform, changeInfo.url); } catch (e) { netRef = null; }
      const resp = await reportItemListedOnce(item.id, platform, netRef ? netRef.remoteListingId : null, netRef ? netRef.remoteListingUrl : null);
      if (!resp.ok && !resp.deduped) console.log('[FAS autopublish-reporting-net markListed FAILED]', JSON.stringify({ itemId: item.id, platform, resp }));
      // Re-read the index right before advancing -- if the content script's own fast-path already
      // advanced it between our read above and now, advancing again here would skip an item.
      const fresh = await chrome.storage.local.get([keys.index]);
      let didAdvanceHere = false;
      if ((fresh[keys.index] || 0) === index) {
        await chrome.storage.local.set({ [keys.index]: index + 1 });
        didAdvanceHere = true;
      }
      // CRAIGSLIST-only continuation (2026-08-28, see header comment above for why): the other 3
      // platforms' own content scripts drive their own next-item navigation via location.href once
      // their SPA-style publish resolves in-place. Craigslist's publish is a hard navigation to a
      // page this extension can't inject into, so nothing else will ever send this tab back to
      // POST_URL -- if we don't do it here, the queue is permanently stuck even though the index
      // above just correctly advanced. Only fire once per item: guarded by didAdvanceHere (skip if
      // the content script's fast path already handled navigation itself, e.g. a future fix lands
      // there too) and by there being a next item to actually resume for.
      if (platform === 'CRAIGSLIST' && didAdvanceHere && (index + 1) < queue.length) {
        await new Promise((r) => setTimeout(r, 700)); // let Craigslist's own confirmation page settle
        // BUG FIX (2026-08-30, S-EXT-CRAIGSLIST-RATE-LIMIT, Patrick live report -- hit Craigslist's
        // own "You are posting too rapidly. Craig can't type them in this fast." page mid-run):
        // this branch is the ONLY thing that actually advances a real Craigslist run in production
        // (see the header comment above -- fas-craigslist.js's own in-page continuation never
        // survives Craigslist's real cross-origin publish navigation) -- but it was re-navigating
        // straight back to POST_URL after only the 700ms settle-pause above, with NO pacing at all.
        // Every OTHER platform's queue-advance goes through humanQueueDelay() (10-25s randomized
        // pacing, S-EXT-QUEUE-PACING) before advancing; Craigslist was silently skipping it entirely
        // on the path that actually runs, so real multi-item Craigslist runs were posting roughly
        // 700ms+processing-time apart -- exactly the kind of rapid-fire pattern Craigslist's own
        // anti-spam throttle exists to catch. This was FindA.Sale's own extension causing the
        // rate-limit, not an unrelated Craigslist-side coincidence. Fix: apply the same
        // humanQueueDelay() every other platform already gets, right before the re-navigation --
        // does not change the 700ms settle-pause above (a separate, shorter DOM-render concern).
        // 2026-08-31: (index + 1) is the item we're about to resume on.
        // 2026-09-25 (ADR-craigslist-pacing-retune): the proactive CRAIGSLIST_SESSION_CAP stop that
        // used to fire here (every 20th item, forced 40-min chrome.alarms pause) is REMOVED --
        // Patrick-directed retune to a continuous ~20 items/hour steady pace instead of stop-and-go.
        // See claude_docs/feature-notes/ADR-craigslist-pacing-retune-2026-09-25.md for the research
        // and reasoning. The REACTIVE safety net (craigslistRateLimitHit -> startCraigslistSessionCooldown,
        // in the message listener below) is unchanged -- this run now only pauses when Craigslist's
        // own "posting too rapidly" wall is actually hit, not on a fixed item count.
        // CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS alone now carries the baseline per-item pacing.
        // 2026-09-26 (Patrick-directed hourly cap -- see CRAIGSLIST_HOURLY_CAP block near
        // CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS's definition): record this just-completed post and, if
        // the rolling 60-minute count is at/over the cap, hold here FIRST, additive to (never
        // instead of) the baseline delay right below.
        const clHourlyWaitMs = await recordPlatformPostAndGetHourlyWaitMs('CRAIGSLIST', CRAIGSLIST_HOURLY_CAP);
        if (clHourlyWaitMs > 0) {
          console.log('[FAS Craigslist] hourly cap (' + CRAIGSLIST_HOURLY_CAP + '/60min) reached, holding next post ~' + Math.ceil(clHourlyWaitMs / 1000) + 's');
        }
        // 1.0.90 (queue stall fix): the 150-210 s pacing wait (up to an hour at the hourly cap) used to be an in-memory sleep, and
        // an idle MV3 worker is stopped after ~30 s, which left the tab on Craigslist's confirmation page for good. The resume is
        // now persisted and driven by a chrome.alarms one-shot (fired even after the worker restarted), see fasClScheduleResume.
        const clPaceMs = CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS.MIN + Math.random() * (CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS.MAX - CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS.MIN);
        await fasClScheduleResume(tabId, Math.max(0, clHourlyWaitMs) + clPaceMs);
      }
    }
  })();
});

// 1.0.90: persisted Craigslist queue resume (see the onUpdated Craigslist branch above). { tabId, resumeAt } is stored and an alarm
// fires at resumeAt; the alarm handler (and a startup check) send the tab back to the post page. While a resume is pending the
// posting run still holds the Craigslist single-flight lock (fasClGatherLockState treats it like a cooldown pause).
const FAS_CL_RESUME_KEY = 'fasCraigslistResume';
const FAS_CL_RESUME_ALARM = 'fasCraigslistResume';
async function fasClScheduleResume(tabId, delayMs) {
  const resumeAt = Date.now() + Math.max(0, delayMs);
  await chrome.storage.local.set({ [FAS_CL_RESUME_KEY]: { tabId: tabId, resumeAt: resumeAt }, fasCraigslistPostBeat: Date.now() });
  injectCraigslistCountdownOverlay(tabId, Math.max(0, delayMs), false); // cosmetic only
  chrome.alarms.create(FAS_CL_RESUME_ALARM, { when: resumeAt });
}
async function fasClResumeDue(force) {
  const rec = (await chrome.storage.local.get([FAS_CL_RESUME_KEY]))[FAS_CL_RESUME_KEY];
  if (!rec || rec.tabId == null) return 'none';
  if (!force && Date.now() < (Number(rec.resumeAt) || 0)) {
    chrome.alarms.create(FAS_CL_RESUME_ALARM, { when: Number(rec.resumeAt) });
    return 'not_yet';
  }
  await chrome.storage.local.remove([FAS_CL_RESUME_KEY]);
  await chrome.storage.local.set({ fasCraigslistPostBeat: Date.now() });
  const tabId = rec.tabId;
  chrome.tabs.update(tabId, { url: FAS_CRAIGSLIST_POST_URL }, () => {
          // DIAGNOSTIC (2026-08-29, S-EXT-CRAIGSLIST-STALL round 3): this used to be
          // `void chrome.runtime.lastError` -- read-then-discarded, so a failed re-navigation
          // (closed tab, wrong tabId, permission issue, etc.) was completely invisible. If this
          // call fails, the tab is left stranded on Craigslist's own confirmation page (which
          // fas-craigslist.js cannot inject into -- manifest-scoped to post.craigslist.org/*
          // and www.craigslist.org/account* only) with no toast, no error, nothing. Now logged
          // so a live console watch can immediately tell re-navigation failure (this branch)
          // apart from the re-navigation succeeding but landing on Craigslist's own unavoidable
          // "choose your posting area" step, which requires a human click by design (see
          // fas-craigslist.js's run()/detectStep() fallback comment).
          if (chrome.runtime.lastError) {
            console.warn('[FAS Craigslist] re-navigation to POST_URL failed for tab', tabId, '-', chrome.runtime.lastError.message);
          }
        });
  return 'resumed';
}
try {
  chrome.runtime.onStartup.addListener(() => { fasClResumeDue(false).catch(() => {}); });
} catch (e) { /* tests */ }

// ---- Silent-mode removal tab lifecycle (2026-07-16 fix) ----
// Silent ("Remove automatically") mode used to open the "Your listings" page in a HIDDEN
// background tab (active:false). Chrome throttles rendering in background tabs -- React
// animations / requestAnimationFrame pause -- so Facebook's multi-step "Did you sell this
// item?" survey modal never rendered/advanced within fas-remove.js's timeouts: the removal
// silently timed out and skipped (no POST /removed), the item stayed "pending removal", and the
// 20-min alarm opened ANOTHER background tab every cycle (tab-spam). Live proof it was the
// hidden tab: focusing the same tab let the survey complete and the REMOVE row landed. Fix:
// open the removal tab FOREGROUNDED so FB renders, remember the organizer's current tab, and
// once fas-remove.js signals the queue is done, restore that tab's focus and auto-close the
// removal tab so it doesn't clutter. silentRemovalInProgress() guards the alarm from opening a
// second tab while one is mid-run.
const FAS_REMOVAL_MAX_MS = 10 * 60 * 1000; // a run not finished in 10 min is treated as dead so removals never wedge forever

function tabsGet(tabId) {
  return new Promise((resolve) => chrome.tabs.get(tabId, (t) => { void chrome.runtime.lastError; resolve(t || null); }));
}

// FIX 2026-10-11 (S-EXT-VINTED-REOPEN-RESUME-BUG, Patrick live report: closing a Vinted tab
// mid-queue and reopening Vinted -- even via Chrome's own "reopen closed tab" -- loses queue
// progress; he has to go back to the popup and reselect items from scratch). Root cause: the
// 2026-09-27 fix above (fasVintedTabId single-owner binding, added to stop multiple simultaneous
// Vinted tabs from all showing duplicate "Continue to next item?" prompts for the same queue)
// never gets updated once set. There is no chrome.tabs.onRemoved listener anywhere in this file,
// so when the one tab holding fasVintedTabId is closed, getVintedQueueItem/advanceVintedQueue
// keep comparing every future asking tab against that now-dead id forever -- any new or reopened
// Vinted tab is treated as a non-owner (item: null / notOwner: true) until the organizer starts a
// brand-new queue via the popup's setVintedQueue, which resets fasVintedIndex to 0 and throws away
// progress. That exactly matches Patrick's report.
//
// Shared by getVintedQueueItem and advanceVintedQueue (both need the identical ownership check):
// resolves whether `senderTab` counts as the current Vinted queue owner, and SELF-HEALS the
// fasVintedTabId binding storage-side when the recorded owner tab is simply gone. If the
// recorded owner tab no longer exists (closed -- chrome.tabs.get can't find it), this tab is
// adopted as the new owner so the queue resumes at whatever fasVintedIndex it was already at --
// fasVintedQueue/fasVintedIndex themselves are never touched here, only who's allowed to read/
// advance them. If the recorded owner tab is still open AND still on vinted.com, the original
// 2026-09-27 multi-tab behavior is preserved exactly: this asking tab is rejected as a non-owner
// so it can't hijack a still-live owner's queue and cause duplicate prompts again.
//
// Judgment call (not explicitly reported by Patrick, a related-but-distinct edge case): an owner
// tab that's still open but has since navigated away from vinted.com entirely (e.g. the organizer
// typed a different URL into that same tab) is treated the SAME as a closed tab here -- i.e. it
// no longer blocks adoption -- since a tab that isn't on vinted.com anymore can't be running
// fas-vinted.js's queue-consumption polling and isn't a real "owner" in any functional sense
// either. This is a one-line judgment call, not a hard requirement; revisit if that ever causes
// an unwanted takeover of a tab that's just mid-navigation.
async function resolveVintedTabOwner(senderTab) {
  if (!senderTab || senderTab.id == null) return false;
  const { fasVintedTabId = null } = await chrome.storage.local.get(['fasVintedTabId']);
  if (fasVintedTabId == null) return false; // no queue owner ever recorded -- nothing to adopt
  if (senderTab.id === fasVintedTabId) return true; // already the recorded owner

  // A different tab is asking. Check whether the recorded owner tab is still genuinely around.
  const oldTab = await tabsGet(fasVintedTabId); // resolves null if the tab no longer exists
  const ownerStillLive = !!(oldTab && typeof oldTab.url === 'string' && oldTab.url.includes('vinted.com'));
  if (ownerStillLive) {
    // Original owner tab still open and still on Vinted -- keep rejecting this new tab exactly as
    // before (2026-09-27 multi-tab-duplicate-prompt fix). Do not regress that.
    return false;
  }

  // Recorded owner tab is gone (closed) or navigated away from vinted.com -- re-adopt the CURRENT
  // asking tab as the new owner so it resumes the existing queue instead of being told there's
  // nothing pending. fasVintedQueue/fasVintedIndex are left completely untouched.
  await chrome.storage.local.set({ fasVintedTabId: senderTab.id });
  return true;
}

// 1.0.90 (duplicate auto-publish fix): Facebook and Grailed posting queues are tied to the tab that runs them, the same way the
// Poshmark/Vinted/Craigslist queues record their tab. Rules:
//   - the recorded tab is served normally;
//   - any other tab is refused while the recorded tab is still open on the marketplace (a second create tab, a duplicate
//     tab, or a /sell page opened by hand never fills and publishes the same item again);
//   - when no tab is recorded (an auto-queued run nobody opened yet) or the recorded tab is gone, the asking tab adopts the
//     queue, but an adopted tab is served WITHOUT auto-publish: the form is filled and the organizer clicks Publish.
//     Tabs the worker opens itself (setQueue/setGrailedQueue/openQueueTab/reopenGrailedTab) are never "adopted".
// -> { own: boolean, adopted: boolean }
const FAS_QUEUE_TAB_HOSTS = { fasQueueTabId: 'facebook.com', fasGrailedQueueTabId: 'grailed.com' };
async function fasResolveQueueTabOwner(tabKey, senderTab) {
  if (!senderTab || senderTab.id == null) return { own: false, adopted: false };
  const adoptedKey = tabKey + 'Adopted';
  const st = await chrome.storage.local.get([tabKey, adoptedKey]);
  const rec = st[tabKey] != null ? st[tabKey] : null;
  if (rec != null && senderTab.id === rec) return { own: true, adopted: st[adoptedKey] === true };
  if (rec != null) {
    const host = FAS_QUEUE_TAB_HOSTS[tabKey] || '';
    const t = await tabsGet(rec);
    if (t && typeof t.url === 'string' && (!host || t.url.indexOf(host) !== -1)) return { own: false, adopted: false };
  }
  await chrome.storage.local.set({ [tabKey]: senderTab.id, [adoptedKey]: true });
  return { own: true, adopted: true };
}
// Records a tab the worker itself opened for a queue (never "adopted": it may auto-publish).
async function fasRecordQueueTab(tabKey, tab) {
  await chrome.storage.local.set({ [tabKey]: tab && tab.id != null ? tab.id : null, [tabKey + 'Adopted']: false });
}

// 1.0.90 (Facebook publish-attempt marker, same idea as Poshmark's): written right before Facebook's Publish is clicked and
// cleared once the item is recorded listed or the queue moves past it. While a marker for the current item is fresh, the item is
// never auto-published again (a reload of the create page, a second tab, a restart): the tab is told to settle it from the
// organizer's live listings instead.
const FAS_FB_PUBLISH_ATTEMPT_KEY = 'fasFbPublishAttempt';
const FAS_FB_PUBLISH_ATTEMPT_MS = 6 * 60 * 60 * 1000;
function fasFbAttemptFor(rec, itemId, now) {
  return !!(rec && itemId && rec.itemId === itemId && typeof rec.at === 'number' && now - rec.at < FAS_FB_PUBLISH_ATTEMPT_MS);
}
async function fasFbClearAttempt(itemId) {
  try {
    const rec = (await chrome.storage.local.get([FAS_FB_PUBLISH_ATTEMPT_KEY]))[FAS_FB_PUBLISH_ATTEMPT_KEY];
    if (rec && (itemId == null || rec.itemId === itemId)) await chrome.storage.local.remove([FAS_FB_PUBLISH_ATTEMPT_KEY]);
  } catch (e) { /* best effort */ }
}

async function clearSilentRemovalState() {
  await chrome.storage.local.remove(['fasRemovalTabId', 'fasRemovalPrevTabId', 'fasRemovalStartedAt']);
}

// True only when a silent-mode removal tab is genuinely still open and recent. Self-heals:
// clears state and returns false if the organizer closed the tab or the run went stale, so the
// legitimate "next check" behavior resumes once a prior attempt actually finished.
async function silentRemovalInProgress() {
  const { fasRemovalTabId = null, fasRemovalStartedAt = 0 } =
    await chrome.storage.local.get(['fasRemovalTabId', 'fasRemovalStartedAt']);
  if (!fasRemovalTabId) return false;
  // S-EXT-FB-ACCOUNT-UNAVAILABLE (2026-09-23): both self-heal branches below mean the run ended
  // WITHOUT fas-remove.js ever reporting back (finishSilentRemoval clears this state before it
  // closes the tab, so a clean finish never reaches here). That is a failed attempt, and it used
  // to count as nothing at all -- see noteStalledRemovalRun.
  if (Date.now() - fasRemovalStartedAt > FAS_REMOVAL_MAX_MS) { await clearSilentRemovalState(); await noteStalledRemovalRun('FACEBOOK', 'timed_out_no_report'); return false; }
  const tab = await tabsGet(fasRemovalTabId);
  if (!tab) { await clearSilentRemovalState(); await noteStalledRemovalRun('FACEBOOK', 'tab_closed_no_report'); return false; }
  return true;
}

// ---- Per-marketplace pause (2026-09-30) ----------------------------------------------------
// The organizer can pause ONE marketplace (e.g. Facebook after an account suspension) from the popup
// without turning off automation for every other channel. The list lives on the server
// (Organizer.pausedMarketplaces, GET/PUT /extension/paused-marketplaces) so the web Add Items page and the
// autolist queue see it too and it survives a reinstall; a copy is cached here with a short TTL.
// Failure policy: if the network/server call fails, the LAST KNOWN list is used (never an implicit
// "nothing paused"), so a paused Facebook stays paused offline. A local change that has not reached the
// server yet is kept as `dirty` and re-sent before any read replaces it. While a platform is paused
// nothing here opens a tab, probes the site, or counts a stalled run/backoff.
const FAS_PAUSED_KEY = 'fasPausedMarketplaces';
const FAS_PAUSED_TTL_MS = 2 * 60 * 1000;
const FAS_PAUSED_FAIL_RETRY_MS = 15 * 1000;
const FAS_PAUSABLE_PLATFORMS = ['FACEBOOK', 'CRAIGSLIST', 'GUMTREE_AU', 'POSHMARK', 'MERCARI', 'VINTED', 'GRAILED'];
let fasPausedInFlight = null;
let fasPausedLastFailAt = 0;
function fasSanitizePaused(list) {
  const want = new Set((Array.isArray(list) ? list : []).map((x) => String(x || '').trim().toUpperCase()));
  return FAS_PAUSABLE_PLATFORMS.filter((p) => want.has(p));
}
async function fasReadPausedCache() {
  try {
    const st = await chrome.storage.local.get([FAS_PAUSED_KEY]);
    const c = st[FAS_PAUSED_KEY];
    if (c && typeof c === 'object') return { list: fasSanitizePaused(c.list), at: Number(c.at) || 0, dirty: c.dirty === true };
  } catch (e) { /* fall through to empty */ }
  return { list: [], at: 0, dirty: false };
}
async function fasWritePausedCache(list, dirty) {
  const entry = { list: fasSanitizePaused(list), at: Date.now(), dirty: !!dirty };
  try { await chrome.storage.local.set({ [FAS_PAUSED_KEY]: entry }); } catch (e) { /* best-effort */ }
  // The pause list is the authority: once Facebook is not on it, the local "account unavailable" notice is stale.
  if (entry.list.indexOf('FACEBOOK') === -1) { try { await clearPlatformUnavailable('FACEBOOK'); } catch (e) { /* best-effort */ } }
  // A list saved before a pause is never run after it: the server re-offers whatever is still wanted.
  if (entry.list.indexOf('FACEBOOK') !== -1) {
    try { await chrome.storage.local.remove(FAS_FB_LIST_KEYS); } catch (e) { /* best-effort */ }
  }
  return entry.list;
}
async function fasGetPausedPlatforms(opts) {
  const cache = await fasReadPausedCache();
  const force = !!(opts && opts.force);
  if (!force && !cache.dirty && cache.at && Date.now() - cache.at < FAS_PAUSED_TTL_MS) return cache.list;
  if (!force && Date.now() - fasPausedLastFailAt < FAS_PAUSED_FAIL_RETRY_MS) return cache.list;
  if (fasPausedInFlight) return fasPausedInFlight;
  fasPausedInFlight = (async () => {
    try {
      const r = cache.dirty
        ? await apiFetch('/extension/paused-marketplaces', { method: 'PUT', body: { paused: cache.list } })
        : await apiFetch('/extension/paused-marketplaces');
      if (r && r.ok && r.data && Array.isArray(r.data.paused)) {
        fasPausedLastFailAt = 0;
        return await fasWritePausedCache(r.data.paused, false);
      }
      fasPausedLastFailAt = Date.now();
      return cache.list; // last known list, never an implicit "not paused"
    } catch (e) {
      fasPausedLastFailAt = Date.now();
      return cache.list;
    } finally {
      fasPausedInFlight = null;
    }
  })();
  return fasPausedInFlight;
}
async function fasIsPlatformPaused(platform) {
  const p = String(platform || '').toUpperCase();
  if (!p) return false;
  return (await fasGetPausedPlatforms()).indexOf(p) !== -1;
}
// Popup save: local copy first (enforced immediately, even offline), then pushed to the server.
async function fasSetPausedPlatforms(list) {
  await fasWritePausedCache(list, true);
  const out = await fasGetPausedPlatforms({ force: true });
  const cache = await fasReadPausedCache();
  return { ok: true, paused: out, synced: !cache.dirty };
}
// ---- Facebook safety stops (2026-12-24) ------------------------------------------------------------
const FAS_FB_LIST_KEYS = ['fasQueue', 'fasIndex', 'fasQueueSetAt', 'fasRemovalQueue', 'fasRemovalIndex', 'fasRemovalFetchedAt_FACEBOOK',
  'fasRenewalQueue', 'fasRenewalIndex', 'fasRemovalFetchedAt_RENEWAL', 'fasFbBatchUntil'];
const FAS_FB_CLOSED_KEY = 'fasFbClosedByUs';     // { itemId: when this extension clicked "Mark as sold" }
const FAS_FB_BROWSER_KEY = 'fasBrowserId';
async function fasFbClosedMap() {
  return (await chrome.storage.local.get([FAS_FB_CLOSED_KEY]))[FAS_FB_CLOSED_KEY] || {};
}
async function fasBrowserId() {
  let id = (await chrome.storage.local.get([FAS_FB_BROWSER_KEY]))[FAS_FB_BROWSER_KEY];
  if (!id) { id = Date.now().toString(36) + Math.random().toString(36).slice(2, 10); await chrome.storage.local.set({ [FAS_FB_BROWSER_KEY]: id }); }
  return id;
}
const FAS_FB_RUN_MAX = 30;                       // removals or renewals loaded for one visit; the server paces the clicks
// Remove and renew clicks are paced by the server, per organizer across all browsers: one permit per click, no permit
// (or no answer) means no click.
const FAS_FB_PERMIT_KEY = 'fasFbPermit';          // { key, at } of the last permitted removal, for its later clicks
const FAS_FB_CONTINUE_MS = 5 * 60 * 1000;
const FAS_FB_MAX_WAIT_MS = 4 * 60 * 1000;         // longer waits end the visit; a later check picks the work up
const FAS_FB_SITTING_ALARM = 'fasFacebookNextSitting';
function fasFbScheduleNextSitting(retryAfterMs) {
  try { chrome.alarms.create(FAS_FB_SITTING_ALARM, { when: Date.now() + retryAfterMs + 30000 }); } catch (e) { /* the regular tick covers it */ }
}
// Whether it is worth opening a Facebook tab at all. Asking consumes nothing.
async function fasFbPaceOpen(action) {
  const r = await apiFetch('/extension/facebook-pace' + (action ? '?action=' + action : ''));
  if (!r || !r.ok || !r.data) return { ok: false, reason: 'server_unreachable' };
  const d = r.data;
  if (d.allowedNow === true || (d.reason === 'gap' && d.retryAfterMs <= FAS_FB_MAX_WAIT_MS)) return { ok: true };
  if (d.reason === 'gap' && d.retryAfterMs > 0) fasFbScheduleNextSitting(d.retryAfterMs);
  return { ok: false, reason: d.reason || 'not_allowed' };
}
// Returns { ok: true } or { ok: false, error: 'wait' | 'skip' | <why the visit ends>, waitMs }.
async function fasFbPermit(action, itemId) {
  const key = action + ':' + itemId;
  const last = (await chrome.storage.local.get([FAS_FB_PERMIT_KEY]))[FAS_FB_PERMIT_KEY];
  const step = action === 'REMOVE' && last && last.key === key && Date.now() - last.at < FAS_FB_CONTINUE_MS ? 'continue' : 'begin';
  const r = await apiFetch('/extension/items/' + encodeURIComponent(itemId) + '/facebook-permit',
    { method: 'POST', body: { action: action, step: step, browserId: await fasBrowserId() } });
  if (r && r.status === 404) return { ok: false, error: 'skip' }; // the server does not know this one item
  if (!r || !r.ok || !r.data) return { ok: false, error: 'server_unreachable' };
  // A visit that is still asking is alive, however long its sitting runs.
  if ((await chrome.storage.local.get(['fasRemovalTabId'])).fasRemovalTabId != null) await chrome.storage.local.set({ fasRemovalStartedAt: Date.now() });
  const d = r.data;
  if (d.granted === true) {
    if (step === 'begin') await chrome.storage.local.set({ [FAS_FB_PERMIT_KEY]: { key: key, at: Date.now() } });
    return { ok: true };
  }
  if (d.reason === 'gap' && d.retryAfterMs <= FAS_FB_MAX_WAIT_MS) return { ok: false, error: 'wait', waitMs: d.retryAfterMs };
  if (d.reason === 'recently_tried' || d.reason === 'claimed_elsewhere' || d.reason === 'not_due') return { ok: false, error: 'skip' };
  if (d.reason === 'gap') fasFbScheduleNextSitting(d.retryAfterMs);
  return { ok: false, error: d.reason || 'refused' };
}
const FAS_FB_PUBLISH_GAP_MS = 150 * 1000;        // minimum time between two Publish clicks, whatever tab or queue they come from
// The organizer's new-listings-per-day number (default 160) is enforced by the server's publish claim, across browsers.
// This is only this browser's backstop, at the highest number the setting allows, counted since local midnight.
const FAS_FB_DAILY_PUBLISH_MAX = 200;
const FAS_FB_BATCH_KEY = 'fasFbBatchUntil';     // the server's next batch start; the queue waits for it
const FAS_FB_BATCH_ALARM = 'fasFbNextBatch';
const FAS_FB_CAP_HIT_KEY = 'fasFbDailyCapAt';    // when the server last said the number is used up
const FAS_FB_CAP_RETRY_MS = 60 * 60 * 1000;      // the auto queue offers Facebook again after this
const FAS_FB_PUBLISH_LOG_KEY = 'fasFbPublishLog';
const FAS_FB_UNCONFIRMED_KEY = 'fasFbUnconfirmed'; // { itemId: clickedAt } until the listing is recorded or the organizer says it is not live
const FAS_FB_UNCONFIRMED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
async function fasFbUnconfirmedMap() {
  const all = (await chrome.storage.local.get([FAS_FB_UNCONFIRMED_KEY]))[FAS_FB_UNCONFIRMED_KEY] || {};
  const out = {};
  for (const id of Object.keys(all)) if (Date.now() - all[id] < FAS_FB_UNCONFIRMED_TTL_MS) out[id] = all[id];
  return out;
}
async function fasFbSetUnconfirmed(itemId, at) {
  if (!itemId) return;
  const all = await fasFbUnconfirmedMap();
  if (at) all[itemId] = at; else delete all[itemId];
  await chrome.storage.local.set({ [FAS_FB_UNCONFIRMED_KEY]: all });
}
// Items the automatic queue must not offer again: publish clicked but unconfirmed, or listed but not yet recorded on FindA.Sale.
async function fasFbHeldIds() {
  const pending = (await chrome.storage.local.get([FAS_PENDING_LISTED_KEY]))[FAS_PENDING_LISTED_KEY] || [];
  return Object.keys(await fasFbUnconfirmedMap()).concat(pending.filter((r) => (r.platform || 'FACEBOOK') === 'FACEBOOK').map((r) => r.itemId));
}
// Facebook showed a block, checkpoint or restriction: pause Facebook. Only the organizer can lift it.
async function fasStopFacebook(reason) {
  if ((await fasGetPausedPlatforms()).indexOf('FACEBOOK') !== -1) return;
  await fasSetPausedPlatforms((await fasGetPausedPlatforms()).concat(['FACEBOOK']));
  fasLog('warn', 'facebook_stopped', 'Facebook paused: ' + String(reason || 'unknown').slice(0, 120), { platform: 'FACEBOOK' });
  chrome.notifications.create('fasFacebookStopped', {
    type: 'basic', iconUrl: 'icon128.png', title: 'FindA.Sale', priority: 1,
    message: 'Facebook showed a block or account check, so FindA.Sale paused Facebook. Check your account there, then un-pause it in the FindA.Sale popup.'
  });
}
// ---- Older-title detection: the titles live on the selling page, read now and then, checked before a new listing --------
const FAS_FB_INVENTORY_URL = 'https://www.facebook.com/marketplace/you/selling/?fas_inventory=1';
const FAS_FB_LIVE_KEY = 'fasFbLiveSnapshot';        // { at: last full read, cards: [{ l: [text lines], t: seen }] }
const FAS_FB_INVENTORY_KEY = 'fasFbInventory';      // { at: when the read tab was opened, tabId }
const FAS_FB_DIFFERENT_KEY = 'fasFbDifferent';      // item ids the organizer says are not that live listing
const FAS_FB_LIVE_FRESH_MS = 12 * 60 * 60 * 1000;
const FAS_FB_LIVE_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const FAS_FB_LIVE_PUBLISH_MS = 24 * 60 * 60 * 1000; // publishing needs a read that reached the end within this
const FAS_FB_READ_MAX_MS = 16 * 60 * 1000;          // the loader's own limit is 15 minutes
async function fasRefreshFbLiveTitles() {
  const st = await chrome.storage.local.get([FAS_FB_LIVE_KEY, FAS_FB_INVENTORY_KEY]);
  const now = Date.now();
  if (st[FAS_FB_LIVE_KEY] && now - (st[FAS_FB_LIVE_KEY].at || 0) < FAS_FB_LIVE_FRESH_MS) return;
  // A read that could not reach the end is retried less often.
  const last = st[FAS_FB_INVENTORY_KEY];
  if (last && now - last.at < (last.incomplete ? 60 : 10) * 60 * 1000) return;
  if ((await fasIsPlatformPaused('FACEBOOK')) || (await getPlatformUnavailable('FACEBOOK'))) return;
  // Its own unfocused window: the page is visible (Facebook may not load more cards in a hidden tab) without taking focus.
  let tab = null;
  let windowId = null;
  try {
    const win = await chrome.windows.create({ url: FAS_FB_INVENTORY_URL, focused: false, type: 'normal', width: 900, height: 800 });
    tab = win && win.tabs && win.tabs[0];
    if (tab && typeof win.id === 'number') windowId = win.id;
  } catch (e) { /* no window available: fall back to a background tab */ }
  if (!tab || typeof tab.id !== 'number') tab = await chrome.tabs.create({ url: FAS_FB_INVENTORY_URL, active: false });
  await chrome.storage.local.set({ [FAS_FB_INVENTORY_KEY]: { at: now, tabId: tab && tab.id != null ? tab.id : null, windowId: windowId } });
}
// The read's window is covered, so Facebook stopped loading: bring that one window to the front, once per read.
async function fasShowFbInventoryWindow(senderTabId) {
  const pending = (await chrome.storage.local.get([FAS_FB_INVENTORY_KEY]))[FAS_FB_INVENTORY_KEY];
  if (!pending || senderTabId == null || pending.tabId !== senderTabId || pending.windowId == null || pending.raised) return;
  let prevWindowId = null;
  try {
    const prev = await chrome.windows.getLastFocused();
    // Only hand focus back to a window that really had it (not when the organizer is in another program).
    if (prev && prev.focused && prev.id !== pending.windowId) prevWindowId = prev.id;
  } catch (e) { /* nothing to hand back */ }
  await chrome.storage.local.set({ [FAS_FB_INVENTORY_KEY]: Object.assign({}, pending, { raised: true, prevWindowId: prevWindowId }) });
  try { await chrome.windows.update(pending.windowId, { focused: true }); } catch (e) { /* window gone */ }
}
async function fasSaveFbLiveTitles(cards, senderTabId, complete) {
  const st = await chrome.storage.local.get([FAS_FB_LIVE_KEY, FAS_FB_INVENTORY_KEY]);
  const now = Date.now();
  const pending = st[FAS_FB_INVENTORY_KEY];
  const own = !!(pending && senderTabId != null && pending.tabId === senderTabId);
  const full = own && complete === true; // only a read that reached the end may replace the list or mark it fresh
  const seen = (Array.isArray(cards) ? cards : []).filter((l) => Array.isArray(l) && l.length).slice(0, 1000).map((l) => ({ l: l.slice(0, 6), t: now }));
  if (seen.length) {
    const old = (st[FAS_FB_LIVE_KEY] && st[FAS_FB_LIVE_KEY].cards) || [];
    const keys = new Set(seen.map((c) => c.l.join('|')));
    // The extension's own full read replaces the list; a visit that may be partial only adds to it.
    const kept = full ? [] : old.filter((c) => now - c.t < FAS_FB_LIVE_KEEP_MS && !keys.has(c.l.join('|')));
    await chrome.storage.local.set({ [FAS_FB_LIVE_KEY]: { at: full ? now : ((st[FAS_FB_LIVE_KEY] && st[FAS_FB_LIVE_KEY].at) || 0), cards: kept.concat(seen) } });
  }
  if (own) {
    await chrome.storage.local.set({ [FAS_FB_INVENTORY_KEY]: { at: pending.at, tabId: null, incomplete: !full } });
    if (!full) fasLog('warn', 'facebook_title_read_partial', 'The read of your Facebook listings did not reach the end (' + seen.length + ' read); added them to the saved list.', { platform: 'FACEBOOK' });
    let handBack = false; // only if the read's window still has focus, i.e. the organizer has not moved on
    if (pending.raised && pending.prevWindowId != null) {
      try { handBack = !!(await chrome.windows.get(pending.windowId)).focused; } catch (e) { /* window gone */ }
    }
    try { await chrome.tabs.remove(senderTabId); } catch (e) { /* already closed */ }
    if (handBack) { try { await chrome.windows.update(pending.prevWindowId, { focused: true }); } catch (e) { /* window gone */ } }
  }
}
// 1.0.109: the prices of a full read go to FindA.Sale, so a price changed by hand on Facebook leaves its "Change these prices" list.
async function fasReportFbPrices(prices) {
  const listings = (Array.isArray(prices) ? prices : []).filter((p) => p && p.title && Number.isFinite(p.price)).slice(0, 1000);
  if (listings.length) await apiFetch('/extension/facebook-prices', { method: 'POST', body: { listings: listings } });
}
// A removed listing is no longer live: drop its card so relisting the item is not held by it.
async function fasForgetFbLiveTitle(title) {
  const snap = (await chrome.storage.local.get([FAS_FB_LIVE_KEY]))[FAS_FB_LIVE_KEY];
  const want = String(title || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!snap || !want) return;
  const cards = snap.cards.filter((c) => !c.l.some((l) => String(l).replace(/\s+/g, ' ').trim().toLowerCase() === want));
  await chrome.storage.local.set({ [FAS_FB_LIVE_KEY]: { at: snap.at, cards: cards } });
}
// The live title that looks like this item, or null. items is the server's current list.
async function fasSimilarFbListing(item, items) {
  const st = await chrome.storage.local.get([FAS_FB_LIVE_KEY, FAS_FB_DIFFERENT_KEY]);
  if (!st[FAS_FB_LIVE_KEY] || (st[FAS_FB_DIFFERENT_KEY] || []).indexOf(item.id) !== -1) return null;
  return self.FAS_FB_LIVE.liveListingFor(item, items, st[FAS_FB_LIVE_KEY].cards.map((c) => c.l));
}
// ---- Batches: between two batches the queue is kept and resumes at the server's time (or as soon as Chrome is back) ------
async function fasFbStartBreak(untilIso) {
  const until = Date.parse(untilIso);
  if (!Number.isFinite(until)) return;
  await chrome.storage.local.set({ [FAS_FB_BATCH_KEY]: until });
  chrome.alarms.create(FAS_FB_BATCH_ALARM, { when: until });
}
// The time the current break ends, or 0.
async function fasFbBreakUntil() {
  const until = (await chrome.storage.local.get([FAS_FB_BATCH_KEY]))[FAS_FB_BATCH_KEY] || 0;
  return until > Date.now() ? until : 0;
}
async function fasFbResumeBatch() {
  const st = await chrome.storage.local.get([FAS_FB_BATCH_KEY, 'fasQueue', 'fasIndex', 'fasQueueTabId']);
  if (!st[FAS_FB_BATCH_KEY] || st[FAS_FB_BATCH_KEY] > Date.now()) return;
  if ((await fasIsPlatformPaused('FACEBOOK')) || (await getPlatformUnavailable('FACEBOOK'))) return;
  await chrome.storage.local.remove([FAS_FB_BATCH_KEY]);
  if ((st.fasIndex || 0) >= (st.fasQueue || []).length) return;
  await chrome.storage.local.set({ fasQueueSetAt: Date.now() });
  const prev = st.fasQueueTabId != null ? await tabsGet(st.fasQueueTabId) : null;
  let tab = null;
  if (prev && typeof prev.url === 'string' && prev.url.indexOf('facebook.com') !== -1) tab = await chrome.tabs.update(prev.id, { url: CFG.FB_CREATE_URL });
  if (!tab) tab = await chrome.tabs.create({ url: CFG.FB_CREATE_URL });
  await fasRecordQueueTab('fasQueueTabId', tab);
}
// Asked by a content script right before it clicks Publish or Send: same account, not paused NOW, account usable, and (publish) paced.
async function fasConfirmFacebookAction(kind, itemId) {
  if (!(await fasGuardQueueOwner())) return { ok: false, error: 'account_unknown' };
  const askedAt = Date.now();
  const paused = await fasGetPausedPlatforms({ force: true });
  const cache = await fasReadPausedCache();
  if (paused.indexOf('FACEBOOK') !== -1) return { ok: false, error: 'platform_paused' };
  if (cache.dirty || cache.at < askedAt) return { ok: false, error: 'pause_unverified' };
  if (await getPlatformUnavailable('FACEBOOK')) return { ok: false, error: 'account_unavailable' };
  if (kind !== 'publish') return { ok: true };
  if (!itemId) return { ok: false, error: 'not_in_list' };
  if ((await fasFbHeldIds()).indexOf(itemId) !== -1) return { ok: false, error: 'already_clicked' };
  // The server has the last word, read now: still for sale, allowed on Facebook, not already listed there.
  const r = await apiFetch('/extension/items');
  const list = r && r.ok && r.data && Array.isArray(r.data.items) ? r.data.items : null;
  if (!list) return { ok: false, error: 'item_unverified' };
  const fresh = list.find((x) => x && x.id === itemId);
  if (!fresh) return { ok: false, error: 'item_unavailable' };
  if (fresh.facebookRestricted === true) return { ok: false, error: 'item_restricted' };
  if (fresh.marketplaceListedFacebook === true) return { ok: false, error: 'already_listed' };
  const reading = (await chrome.storage.local.get([FAS_FB_LIVE_KEY, FAS_FB_INVENTORY_KEY]));
  // Nothing is published off a partial or old read of the selling page: read it again, and wait while that is under way.
  const snap = reading[FAS_FB_LIVE_KEY];
  if (!snap || !snap.at || Date.now() - snap.at > FAS_FB_LIVE_PUBLISH_MS) {
    await fasRefreshFbLiveTitles().catch(() => {});
    const read = (await chrome.storage.local.get([FAS_FB_INVENTORY_KEY]))[FAS_FB_INVENTORY_KEY];
    if (read && read.tabId != null && Date.now() - read.at < FAS_FB_READ_MAX_MS) return { ok: false, error: 'too_soon', waitMs: 10000, reading: true };
    return { ok: false, error: 'titles_unread' };
  }
  const liveTitle = await fasSimilarFbListing(fresh, list);
  if (liveTitle) return { ok: false, error: 'similar_listing', liveTitle: liveTitle };
  const now = Date.now();
  const log = ((await chrome.storage.local.get([FAS_FB_PUBLISH_LOG_KEY]))[FAS_FB_PUBLISH_LOG_KEY] || []).filter((t) => now - t < 24 * 60 * 60 * 1000);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (log.filter((t) => t >= midnight.getTime()).length >= FAS_FB_DAILY_PUBLISH_MAX) return { ok: false, error: 'daily_cap' };
  const waitMs = log.length ? Math.max(...log) + FAS_FB_PUBLISH_GAP_MS - now : 0;
  if (waitMs > 0) return { ok: false, error: 'too_soon', waitMs: waitMs };
  const claim = await apiFetch('/extension/items/' + encodeURIComponent(itemId) + '/publish-claim', { method: 'POST', body: { browserId: await fasBrowserId() } });
  if (!claim || !claim.ok || !claim.data) return { ok: false, error: 'item_unverified' };
  if (claim.data.claimed !== true && claim.data.reason === 'batch_break') {
    await fasFbStartBreak(claim.data.waitUntil);
    return { ok: false, error: 'batch_break', until: Date.parse(claim.data.waitUntil) || 0 };
  }
  if (claim.data.claimed !== true && claim.data.reason === 'daily_cap') {
    await chrome.storage.local.set({ [FAS_FB_CAP_HIT_KEY]: now });
    return { ok: false, error: 'daily_cap' };
  }
  if (claim.data.claimed !== true) return { ok: false, error: 'other_browser' };
  await chrome.storage.local.set({ [FAS_FB_PUBLISH_LOG_KEY]: log.concat([now]) });
  if (claim.data.breakUntil) await fasFbStartBreak(claim.data.breakUntil); // this was the last listing of the batch
  return { ok: true };
}
// Drops paused platforms from a pending-removals style list (items carrying a `platforms` array).
// An entry with no `platforms` array is a legacy Facebook-only entry.
function fasStripPausedFromItems(items, paused) {
  if (!Array.isArray(items) || !paused || !paused.length) return items || [];
  const out = [];
  for (const it of items) {
    if (!it || !Array.isArray(it.platforms)) { if (paused.indexOf('FACEBOOK') === -1) out.push(it); continue; }
    const platforms = it.platforms.filter((p) => paused.indexOf(p) === -1);
    if (!platforms.length) continue;
    out.push(platforms.length === it.platforms.length ? it : Object.assign({}, it, { platforms }));
  }
  return out;
}

// ---- Saved lists belong to one finda.sale account (2026-12-23) -------------------------------------
// Live report: the browser was switched to another finda.sale account and a Facebook removal list saved weeks
// earlier under the first account ran, closing listings (the server answered 404 "Item not found" to every report).
// Every saved queue (publish, removal, renewal, price, edit) is now owned by the account that was signed in when
// it was written: when the signed-in account differs, or the owner of an old list is unknown, all of them are
// dropped. The server re-offers anything still needed.
const FAS_QUEUE_OWNER_KEY = 'fasQueueOwner';
const FAS_REMOVAL_LIST_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const FAS_OWNED_QUEUE_KEYS = [
  'fasQueue', 'fasIndex', 'fasCraigslistQueue', 'fasCraigslistIndex', 'fasGumtreeAuQueue', 'fasGumtreeAuIndex',
  'fasPoshmarkQueue', 'fasPoshmarkIndex', 'fasMercariQueue', 'fasMercariIndex', 'fasVintedQueue', 'fasVintedIndex',
  'fasGrailedQueue', 'fasGrailedIndex', 'fasRemovalQueue', 'fasRemovalIndex', 'fasRemovalFetchedAt_FACEBOOK',
  'fasRenewalQueue', 'fasRenewalIndex', 'fasRemovalFetchedAt_RENEWAL', 'fasPoshmarkRemovalQueue', 'fasPoshmarkRemovalIndex',
  'fasFbLiveSnapshot', 'fasFbDifferent', 'fasFbBatchUntil',
  'fasMercariRemovalQueue', 'fasMercariRemovalIndex', 'fasVintedRemovalQueue', 'fasVintedRemovalIndex',
  'fasGrailedRemovalQueue', 'fasGrailedRemovalIndex', 'fasGumtreeAuRemovalQueue', 'fasGumtreeAuRemovalIndex',
  'fasCraigslistRemovalQueue', 'fasCraigslistRemovalIndex', 'fasRemovalFetchedAt_POSHMARK', 'fasRemovalFetchedAt_MERCARI',
  'fasRemovalFetchedAt_VINTED', 'fasRemovalFetchedAt_GRAILED', 'fasRemovalFetchedAt_GUMTREE_AU',
  'fasRemovalFetchedAt_CRAIGSLIST', 'fasClRemovalPending', 'fasMercariPricePushQueue', 'fasMercariPricePushIndex',
  'fasEditPending', 'fasAutoQueued', 'fasQueueTouchedAt', 'fasVintedPendingUpload'
];
function fasAccountFromToken(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const data = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    return data && data.id ? String(data.id) : null;
  } catch (e) { return null; }
}
let fasRefreshedAccount = null; // { cookie, id }: the access cookie expires hourly, so remember what the refresh cookie maps to
async function fasCurrentAccount() {
  try {
    const direct = fasAccountFromToken(await getToken());
    if (direct) return direct;
    const c = await chrome.cookies.get({ url: CFG.COOKIE_URL, name: CFG.REFRESH_COOKIE_NAME });
    if (!c || !c.value) return null;
    if (fasRefreshedAccount && fasRefreshedAccount.cookie === c.value) return fasRefreshedAccount.id;
    const id = fasAccountFromToken(await refreshAccessToken());
    if (id) fasRefreshedAccount = { cookie: c.value, id: id };
    return id;
  } catch (e) { return null; }
}
let fasOwnerChain = Promise.resolve();
// Returns the signed-in account id (null when it cannot be told; then nothing is changed here).
function fasGuardQueueOwner() {
  const run = fasOwnerChain.then(async () => {
    const account = await fasCurrentAccount();
    if (!account) return null;
    const st = await chrome.storage.local.get([FAS_QUEUE_OWNER_KEY]);
    if (st[FAS_QUEUE_OWNER_KEY] !== account) {
      await chrome.storage.local.remove(FAS_OWNED_QUEUE_KEYS);
      // The cached pause list stays until the server answers for this account (never "nothing paused"), but an unsent change
      // made under the other account is never written to this one.
      const pause = await fasReadPausedCache();
      if (pause.at || pause.list.length) await chrome.storage.local.set({ [FAS_PAUSED_KEY]: { list: pause.list, at: 0, dirty: false } });
      await chrome.storage.local.set({ [FAS_QUEUE_OWNER_KEY]: account });
      console.log('[FAS] Saved lists from another (or unknown) account were dropped.');
    }
    return account;
  });
  fasOwnerChain = run.catch(() => null);
  return run.catch(() => null);
}
function fasRemovalKeys(platform) {
  if (platform === 'FACEBOOK') return { queueKey: 'fasRemovalQueue', indexKey: 'fasRemovalIndex' };
  if (platform === 'RENEWAL') return { queueKey: 'fasRenewalQueue', indexKey: 'fasRenewalIndex' };
  return FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform] || null;
}
async function fasDropRemovalList(platform) {
  const k = fasRemovalKeys(platform);
  if (!k) return;
  await chrome.storage.local.remove([k.queueKey, k.indexKey, 'fasRemovalFetchedAt_' + platform]);
}
async function fasDropIfOldRemovalList(platform) {
  const key = 'fasRemovalFetchedAt_' + platform;
  const at = Number((await chrome.storage.local.get([key]))[key]) || 0;
  if (at && Date.now() - at > FAS_REMOVAL_LIST_MAX_AGE_MS) await fasDropRemovalList(platform);
}
async function fasCloseRemovalRun(platform) {
  if (platform === 'FACEBOOK' || platform === 'RENEWAL') await finishSilentRemoval();
  else await finishSilentCrossPlatformRemoval(platform);
}
// Asked by a content script right before it clicks remove/renew: same account, still wanted, not paused NOW.
async function fasConfirmRemovalClick(platform, itemId) {
  const pausePlatform = platform === 'RENEWAL' ? 'FACEBOOK' : platform;
  const k = fasRemovalKeys(platform);
  if (!k) return { ok: false, error: 'unknown_platform' };
  let error = null;
  if (!(await fasGuardQueueOwner())) error = 'account_unknown';
  else {
    const askedAt = Date.now();
    const paused = await fasGetPausedPlatforms({ force: true });
    const cache = await fasReadPausedCache();
    if (paused.indexOf(pausePlatform) !== -1) error = 'platform_paused';
    else if (cache.dirty || cache.at < askedAt) error = 'pause_unverified';
    else {
      const queue = (await chrome.storage.local.get([k.queueKey]))[k.queueKey] || [];
      if (!queue.some((q) => q && q.id === itemId)) error = 'not_in_list';
    }
  }
  if (!error && pausePlatform === 'FACEBOOK') {
    const permit = await fasFbPermit(platform === 'RENEWAL' ? 'RENEW' : 'REMOVE', itemId);
    // Not yet, or not this item: the visit stays open and nothing is dropped.
    if (!permit.ok && (permit.error === 'wait' || permit.error === 'skip')) return permit;
    if (!permit.ok) error = permit.error;
  }
  // Remembered so a listing we closed ourselves is never read back as a sale.
  if (!error && platform === 'FACEBOOK') await chrome.storage.local.set({ [FAS_FB_CLOSED_KEY]: Object.assign(await fasFbClosedMap(), { [itemId]: Date.now() }) });
  if (!error) return { ok: true };
  fasLog('warn', 'removal_click_refused', platform + ' removal stopped before the click: ' + error, { platform: platform, itemId: itemId });
  if (error !== 'pause_unverified') await fasDropRemovalList(platform);
  await fasCloseRemovalRun(platform);
  return { ok: false, error: error };
}
// A "removed" report answered 404 means this list is not this account's: stop after the first one.
async function fasStopListIfNotFound(platform, resp) {
  if (!resp || resp.status !== 404) return false;
  fasLog('warn', 'removal_list_dropped', platform + ': FindA.Sale does not know this item, so the saved removal list was dropped', { platform: platform });
  await fasDropRemovalList(platform);
  await fasCloseRemovalRun(platform);
  return true;
}
try {
  chrome.cookies.onChanged.addListener((chg) => {
    if (chg && !chg.removed && chg.cookie && (chg.cookie.name === CFG.COOKIE_NAME || chg.cookie.name === CFG.REFRESH_COOKIE_NAME)) fasGuardQueueOwner();
  });
  chrome.runtime.onStartup.addListener(() => { fasGuardQueueOwner(); });
  chrome.runtime.onInstalled.addListener(() => { fasGuardQueueOwner(); });
} catch (e) { /* tests */ }

// Posting-pace hint (2026-10-01): records when each item of a queue was handed on, per marketplace, so the
// popup can SUGGEST slowing down after a long run. Purely informational: nothing here waits or blocks.
async function fasRecordPostTime(platform) {
  try {
    const key = 'fasPostTimes_' + platform;
    const st = await chrome.storage.local.get([key]);
    const cutoff = Date.now() - 60 * 60 * 1000;
    const times = (Array.isArray(st[key]) ? st[key] : []).filter((t) => t > cutoff);
    times.push(Date.now());
    await chrome.storage.local.set({ [key]: times });
  } catch (e) { /* best-effort */ }
}
// Message types that start or continue a publish/removal/sold-check for ONE platform's content script.
const FAS_PAUSE_START_MSGS = { setQueue: 'FACEBOOK', setCraigslistQueue: 'CRAIGSLIST', setGumtreeAuQueue: 'GUMTREE_AU', setPoshmarkQueue: 'POSHMARK', setMercariQueue: 'MERCARI', setVintedQueue: 'VINTED', setGrailedQueue: 'GRAILED', reopenGrailedTab: 'GRAILED' };
const FAS_PAUSE_READ_MSGS = { getQueueItem: 'FACEBOOK', getCraigslistQueueItem: 'CRAIGSLIST', getGumtreeAuQueueItem: 'GUMTREE_AU', getPoshmarkQueueItem: 'POSHMARK', getMercariQueueItem: 'MERCARI', getVintedQueueItem: 'VINTED', getGrailedQueueItem: 'GRAILED', getRemovalQueueItem: 'FACEBOOK', getRenewalQueueItem: 'FACEBOOK', getRenewalDialogList: 'FACEBOOK', getFacebookSoldChecks: 'FACEBOOK', getVintedSoldCheckRequested: 'VINTED' };

async function openSilentRemovalTab(url) {
  // Per-marketplace pause: never open a Facebook tab while paused (covers every caller).
  if (await fasIsPlatformPaused('FACEBOOK')) { console.log('[FAS] Facebook is paused -- not opening a Facebook tab.'); return; }
  // Remember the organizer's current tab so focus can be restored after the (brief) removal.
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const prevTabId = activeTabs && activeTabs[0] ? activeTabs[0].id : null;
  // TEST RESULT (2026-08-09, Patrick-confirmed live): flipped to active:false to test whether
  // renewal (click + toast detection) survives a genuinely hidden tab. It does NOT -- the tab
  // sat stuck and only completed the instant Patrick focused it, confirming realClick()'s
  // `await new Promise((r) => requestAnimationFrame(...))` preamble (fas-selectors.js) is the
  // same class of failure as the 2026-07-16 removal-survey-modal bug above, just via rAF
  // starvation instead of a stuck animated modal. Reverted to active:true, the proven-correct
  // setting for both the removal survey modal AND the renewal click. The sold-detection scan
  // (pure DOM read, no rAF dependency) was separately confirmed to work fine hidden -- but since
  // this one shared tab now also carries renewal, it must stay foregrounded regardless.
  const tab = await chrome.tabs.create({ url: url || FAS_YOU_SELLING_SOLD_FILTER_URL, active: true });
  await chrome.storage.local.set({ fasRemovalTabId: tab.id, fasRemovalPrevTabId: prevTabId, fasRemovalStartedAt: Date.now() });
}

// Called when fas-remove.js reports the removal queue is finished. Restores the organizer's
// previous tab focus, then closes the auto-opened removal tab. No-ops in notify mode (which
// never sets fasRemovalTabId), so it can never close a tab the organizer opened themselves.
async function finishSilentRemoval() {
  const { fasRemovalTabId = null, fasRemovalPrevTabId = null } =
    await chrome.storage.local.get(['fasRemovalTabId', 'fasRemovalPrevTabId']);
  await clearSilentRemovalState();
  if (fasRemovalPrevTabId != null) {
    await new Promise((resolve) => chrome.tabs.update(fasRemovalPrevTabId, { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
  }
  if (fasRemovalTabId != null) {
    await new Promise((resolve) => chrome.tabs.remove(fasRemovalTabId, () => { void chrome.runtime.lastError; resolve(); }));
  }
}

// ---- Account-unavailable pause + stalled-run backoff (2026-09-23, S-EXT-FB-ACCOUNT-UNAVAILABLE) ----
// Live report: Patrick's Facebook account is suspended, and the extension kept opening Facebook
// every ~20 minutes to remove sold items, forever. Root cause: the backend's skip cap
// (MAX_REMOVAL_SKIP_ATTEMPTS=3, then RETRY_COOLDOWN_MS=1h, extensionController.ts) only counts
// REMOVE/SKIPPED rows, and a row is only written when a content script runs and reports one. A
// suspended/checkpointed/logged-out account redirects the you/selling tab to a URL outside
// fas-remove.js's manifest match (/checkpoint/..., /login..., /disabled/...), so the content
// script never runs, nothing is reported, the item never accrues a skip, and
// silentRemovalInProgress() just self-healed the dead tab after FAS_REMOVAL_MAX_MS and let the
// next alarm open another one (DB check 2026-09-23: zero FACEBOOK REMOVE rows of any kind since
// 09-18 while the loop kept running). Two fixes live here:
//   1. Account-unavailable pause (per platform, today only FACEBOOK): detected from the removal
//      tab's URL (onUpdated below) or from page text (fas-remove.js). While flagged, no Facebook
//      removal / renewal / auto-post / price-update attempt is made, except ONE re-probe per
//      FAS_UNAVAILABLE_REPROBE_MS or an explicit "Retry Facebook" click in the popup.
//   2. Stalled-run backoff (every platform): a removal run that ends with no report from its
//      content script now counts as a failed attempt locally, and after FAS_RUN_STALL_FREE_TRIES
//      such stalls the platform backs off (1h, doubling, capped at 24h) until any report arrives.
// No backend endpoint exists for per-platform account state (it would need a schema field), so
// the flag is local to chrome.storage.local only.
const FAS_PLATFORM_UNAVAILABLE_KEY = 'fasPlatformUnavailable';
const FAS_FACEBOOK_UNAVAILABLE_MESSAGE = 'Facebook showed a login or account check, so FindA.Sale paused Facebook. Check your account there, then un-pause it in the FindA.Sale popup.';
// Conservative URL signals only: paths Facebook uses for account checkpoints, disabled/suspended
// accounts and its login wall. Anything else (an unknown redirect) is left to the stall backoff.
const FAS_FB_UNAVAILABLE_URL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)?facebook\.com\/(checkpoint|disabled|login|accountquality)(?:[/.?#]|$)/i;

function fasFacebookUnavailableReasonFromUrl(url) {
  const m = FAS_FB_UNAVAILABLE_URL_RE.exec(String(url || ''));
  if (!m) return null;
  const seg = m[1].toLowerCase();
  if (seg === 'login') return 'login_wall';
  if (seg === 'disabled') return 'account_disabled';
  if (seg === 'accountquality') return 'account_quality';
  return 'checkpoint';
}

async function getPlatformUnavailableMap() {
  const st = await chrome.storage.local.get([FAS_PLATFORM_UNAVAILABLE_KEY]);
  const all = st[FAS_PLATFORM_UNAVAILABLE_KEY];
  return (all && typeof all === 'object') ? all : {};
}
async function getPlatformUnavailable(platform) {
  return (await getPlatformUnavailableMap())[platform] || null;
}
// Returns { entry, isNew }. `since` is kept from the first detection.
async function markPlatformUnavailable(platform, reason, url) {
  const all = await getPlatformUnavailableMap();
  const prev = all[platform] || null;
  const now = Date.now();
  let safeUrl = null;
  try { const u = new URL(String(url || '')); safeUrl = u.origin + u.pathname; } catch (e) { safeUrl = null; }
  all[platform] = {
    since: (prev && prev.since) || now,
    reason: String(reason || 'unknown').slice(0, 200),
    url: safeUrl,
  };
  await chrome.storage.local.set({ [FAS_PLATFORM_UNAVAILABLE_KEY]: all });
  console.log('[FAS] ' + platform + ' account unavailable (' + all[platform].reason + ') -- ' + platform + ' automation paused.');
  return { entry: all[platform], isNew: !prev };
}
async function clearPlatformUnavailable(platform) {
  const all = await getPlatformUnavailableMap();
  if (!all[platform]) return false;
  delete all[platform];
  await chrome.storage.local.set({ [FAS_PLATFORM_UNAVAILABLE_KEY]: all });
  console.log('[FAS] ' + platform + ' account reachable again -- ' + platform + ' automation resumed.');
  return true;
}
const FAS_RUN_BACKOFF_KEY = 'fasRemovalRunBackoff';
const FAS_RUN_STALL_FREE_TRIES = 2; // mirrors MAX_REMOVAL_SKIP_ATTEMPTS=3: two free retries, the third stall backs off
const FAS_RUN_BACKOFF_BASE_MS = 60 * 60 * 1000; // same 1h as the backend's RETRY_COOLDOWN_MS
const FAS_RUN_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
async function noteStalledRemovalRun(platform, why) {
  const st = await chrome.storage.local.get([FAS_RUN_BACKOFF_KEY]);
  const all = st[FAS_RUN_BACKOFF_KEY] || {};
  const prev = all[platform] || { stalls: 0 };
  const stalls = (Number(prev.stalls) || 0) + 1;
  const over = stalls - FAS_RUN_STALL_FREE_TRIES;
  const delay = over > 0 ? Math.min(FAS_RUN_BACKOFF_MAX_MS, FAS_RUN_BACKOFF_BASE_MS * Math.pow(2, over - 1)) : 0;
  all[platform] = { stalls, until: delay ? Date.now() + delay : 0, lastReason: String(why || 'no_report'), lastAt: Date.now() };
  await chrome.storage.local.set({ [FAS_RUN_BACKOFF_KEY]: all });
  console.log('[FAS] ' + platform + ' removal run ended with no report (' + why + ') -- stall #' + stalls +
    (delay ? ', backing off ' + Math.round(delay / 60000) + ' min' : ''));
}
// Any report from a platform's content script proves the run reached the page -- reset its stalls.
async function clearStalledRemovalRuns(platform) {
  const st = await chrome.storage.local.get([FAS_RUN_BACKOFF_KEY]);
  const all = st[FAS_RUN_BACKOFF_KEY] || {};
  if (!all[platform]) return;
  delete all[platform];
  await chrome.storage.local.set({ [FAS_RUN_BACKOFF_KEY]: all });
}
// 0 when not backing off, else the epoch ms the backoff ends.
async function removalRunBackoffUntil(platform) {
  const st = await chrome.storage.local.get([FAS_RUN_BACKOFF_KEY]);
  const e = (st[FAS_RUN_BACKOFF_KEY] || {})[platform];
  const until = e ? Number(e.until) || 0 : 0;
  return until > Date.now() ? until : 0;
}

// Shared entry point for every Facebook account-unavailable signal (tab URL or page text).
async function handleFacebookUnavailable(reason, url, tabId) {
  // Pause first (writing the pause list clears stale local notices), then note why. Only the organizer lifts it.
  await fasStopFacebook(reason);
  const { isNew } = await markPlatformUnavailable('FACEBOOK', reason, url);
  // The cause is known now, so the generic stall backoff is not needed on top of the pause.
  await clearStalledRemovalRuns('FACEBOOK');
  const { fasRemovalTabId = null } = await chrome.storage.local.get(['fasRemovalTabId']);
  if (tabId != null && tabId === fasRemovalTabId) await finishSilentRemoval();
  if (isNew) {
    chrome.notifications.create('fasFacebookUnavailable', {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'FindA.Sale',
      message: FAS_FACEBOOK_UNAVAILABLE_MESSAGE,
      priority: 1
    });
  }
}

// Top-level so it survives MV3 worker restarts (same reason as the listener above). Scoped to the
// Facebook tabs this worker itself opened for removal (silent tab, notification-click tab), so an
// organizer's own browsing never flips the flag.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const reason = changeInfo && changeInfo.url ? fasFacebookUnavailableReasonFromUrl(changeInfo.url) : null;
  if (!reason) return;
  (async () => {
    const st = await chrome.storage.local.get(['fasRemovalTabId', 'fasFacebookProbeTabId', 'fasQueueTabId']);
    if (tabId !== st.fasRemovalTabId && tabId !== st.fasFacebookProbeTabId && tabId !== st.fasQueueTabId) return;
    await handleFacebookUnavailable(reason, changeInfo.url, tabId);
  })().catch((e) => console.log('[FAS facebook-unavailable check FAILED]', e && e.message));
});

// ---- Price-sync detection (ADR-086, Phase A -- 2026-07-18) ----
// Facebook has no API for a live price edit either (same gap as removal) -- this polls
// GET /extension/pending-updates on the SAME alarm tick as checkPendingRemovals (per the ADR's
// "fold into the existing ~20min poll cycle" decision, not a second poller). Phase A stops at
// detection: it notifies the organizer that N item(s) have drifted, but does NOT open a tab or
// attempt any edit -- Facebook's real edit-listing UI/selectors have not been live-verified via
// Chrome MCP yet (ADR-086 explicitly forbids guessing them), so there is no Phase B action to
// take yet. Phase B adds the actual edit action once that verification happens.
async function checkPendingUpdates() {
  // Gated by the SAME fasAutoRemoveMode setting as removal (ADR-086's "one combined toggle"
  // design) -- 'off' opts out of cross-channel FB sync entirely, both removal and price-sync
  // notifications. 'silent' has no Phase-A price-sync equivalent (no auto-edit action exists
  // yet to run silently), so both 'notify' and 'silent' behave identically here until Phase B.
  const { fasAutoRemoveMode = 'silent' } = await chrome.storage.local.get(['fasAutoRemoveMode']);
  if (fasAutoRemoveMode === 'off') return 'off';
  if (await fasIsPlatformPaused('FACEBOOK')) return 'facebook_paused';
  // S-EXT-FB-ACCOUNT-UNAVAILABLE: nothing can be updated on a Facebook account that is unavailable.
  if (await getPlatformUnavailable('FACEBOOK')) return 'facebook_account_unavailable';
  const resp = await apiFetch('/extension/pending-updates');
  if (!resp.ok) return 'error:' + (resp.error || resp.status);
  const items = (resp.data && resp.data.items) || [];
  if (!items.length) { if (fasAutoRemoveMode === 'silent') await fasEditEnqueue('FACEBOOK', []); return 'no_items'; }

  // 2026-10-13: 'silent' (the default) now APPLIES the price/quantity change itself (see the "Automatic price + quantity apply"
  // section below); 'notify' keeps the old "go update it" notification for organizers who opted out of background-tab automation.
  if (fasAutoRemoveMode === 'silent') {
    await fasEditEnqueue('FACEBOOK', items);
    const pumped = await fasEditPumpDetached();
    return 'queued_apply:' + items.length + ':' + pumped;
  }
  chrome.notifications.create('fasPendingUpdates', {
    type: 'basic',
    iconUrl: 'icon128.png',
    title: 'FindA.Sale',
    message: items.length === 1
      ? '1 item\'s price or quantity changed on FindA.Sale -- update it on Facebook Marketplace too.'
      : items.length + ' items\' prices or quantities changed on FindA.Sale -- update them on Facebook Marketplace too.',
    priority: 1
  });
  return 'notified:' + items.length;
}

// ---- Price-sync detection for the other 5 content-script platforms (ADR-129 -- 2026-09-19) ----
// Same Phase-A "detect + notify, never guess a live-edit DOM flow" posture ADR-086 established
// for Facebook above (checkPendingUpdates) -- extended here to CRAIGSLIST/GUMTREE_AU/GRAILED/
// POSHMARK/MERCARI via the new GET /extension/price-sync-queue (backend tracks readiness
// per-platform via MarketplaceListingJob.priceSyncedAt, not a single Item-level column, since
// these need to be independent of each other and of Facebook's own existing tracking). Folded
// into the SAME FAS_REMOVAL_ALARM tick as checkPendingUpdates, not a new poller -- same reasoning
// ADR-086 already gave for doing that with Facebook's own check.
async function checkPriceSyncQueue() {
  const { fasAutoRemoveMode = 'silent' } = await chrome.storage.local.get(['fasAutoRemoveMode']);
  if (fasAutoRemoveMode === 'off') return 'off';
  const resp = await apiFetch('/extension/price-sync-queue');
  if (!resp.ok) return 'error:' + (resp.error || resp.status);
  const queues = (resp.data && resp.data.queues) || {};
  const PLATFORM_LABELS = { CRAIGSLIST: 'Craigslist', GUMTREE_AU: 'Gumtree Australia', GRAILED: 'Grailed', POSHMARK: 'Poshmark', MERCARI: 'Mercari' };
  const outcomes = [];
  const pausedForSync = await fasGetPausedPlatforms();
  for (const platform of Object.keys(PLATFORM_LABELS)) {
    const items = queues[platform];
    if (pausedForSync.indexOf(platform) !== -1) { if (fasAutoRemoveMode === 'silent') await fasEditEnqueue(platform, []); outcomes.push(platform + ':paused'); continue; }
    if (!Array.isArray(items) || !items.length) { if (fasAutoRemoveMode === 'silent') await fasEditEnqueue(platform, []); outcomes.push(platform + ':empty'); continue; }
    // 2026-10-13: silent mode now applies price AND quantity automatically on all five platforms (the Mercari-only
    // background price-push this replaced -- S-EXT-MERCARI-PRICE-PUSH -- is superseded by the shared engine below; its old
    // helper functions remain but are no longer called). notify mode keeps the old notification for every platform.
    if (fasAutoRemoveMode === 'silent') {
      await fasEditEnqueue(platform, items);
      outcomes.push(platform + ':queued_apply_' + items.length);
      continue;
    }
    const label = PLATFORM_LABELS[platform];
    chrome.notifications.create('fasPriceSyncQueue_' + platform, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'FindA.Sale',
      message: items.length === 1
        ? '1 item\'s price or quantity changed on FindA.Sale -- update it on ' + label + ' too.'
        : items.length + ' items\' prices or quantities changed on FindA.Sale -- update them on ' + label + ' too.',
      priority: 1
    });
    outcomes.push(platform + ':notified_' + items.length);
  }
  if (fasAutoRemoveMode === 'silent') outcomes.push('pump:' + (await fasEditPumpDetached()));
  return outcomes.join(',') || 'no_platforms';
}

// Starts the edit pump without blocking the alarm tick (an apply run can take minutes). Resolves with how it started.
async function fasEditPumpDetached() {
  if (fasEditPumping) return 'already_running';
  fasEditPump().then(
    (o) => chrome.storage.local.set({ fasLastEditPumpOutcome: o, fasLastEditPumpAt: Date.now() }),
    (e) => chrome.storage.local.set({ fasLastEditPumpOutcome: 'error:' + String((e && e.message) || e), fasLastEditPumpAt: Date.now() })
  ).catch(() => {});
  return 'started';
}

// ---- Automatic price + quantity apply (2026-10-13, Patrick: "zero manual steps; notify only on failure") ----------------
// Replaces the notify-only price/quantity behavior for Facebook, Craigslist, Gumtree AU, Poshmark, Mercari and Grailed. Same
// consent toggle as every other silent automation here: Settings > "Keep listings in sync" (fasAutoRemoveMode): 'silent' (the
// default) applies the change itself in a dedicated tab, 'notify' keeps the old "go update it" notification, 'off' does nothing.
// Same per-marketplace pause and Facebook-unavailable gates as removal.
//
// Shape: checkPendingUpdates (Facebook) and checkPriceSyncQueue (the other five) only ENQUEUE what the backend reports as drifted
// (priceDrift / quantityDrift, remote listing id) into fasEditPending; fasEditPump() then works through the platforms one at a
// time, one dedicated foreground tab per platform run, items strictly serial with jittered 2-9 s gaps, per-run and per-hour caps
// (fas-edit-core.js LIMITS). Each item is a small state machine driven from here (a navigation destroys page JS, so state lives in
// this worker): fas-edit-engine.js is injected on demand and does ONE action per call, then reports.
//
// An item is confirmed to the backend (POST /extension/items/:id/price-synced for Facebook, /price-synced-for-platform for the
// rest) ONLY after the engine re-read the new value from the live listing (details.verified). A failed attempt leaves the drift in
// place and retries on a capped exponential backoff (15 min doubling to 6 h, parked for 24 h after 6 failures -- never a hot loop).
// Failures go to the popup's "Price and stock sync" log, to a per-platform diagnostics capture (form fields / button texts / last
// network URLs) the organizer can copy, to the backend runtime log (fasLog), and to ONE notification per new failure.
const FAS_EDIT_STATE_KEY = 'fasEditState';       // { items: { 'PLATFORM:itemId': backoff state }, hourly: { PLATFORM: [ts] }, idCache: {}, platformBackoff: { PLATFORM: { until, count } } }
const FAS_EDIT_LOG_KEY = 'fasEditLog';           // ring buffer for the popup
const FAS_EDIT_DIAG_KEY = 'fasEditDiag';         // { PLATFORM: [records] }
const FAS_EDIT_PENDING_KEY = 'fasEditPending';   // { PLATFORM: [raw backend entries] }
// 1.0.42: when an edit run stops on something only the organizer can do (sign in, a verification check, Poshmark's suspicious flag), its tab
// is left open and focused instead of being closed; this remembers it so the next run can close the stale one first.
const FAS_EDIT_NEEDS_USER_CODES = ['login_required', 'captcha_or_verification', 'poshmark_flagged'];
const FAS_EDIT_TARGET_REFUSED_CODES = ['listing_title_mismatch', 'remote_id_mismatch', 'edit_page_mismatch', 'payload_would_change_fields'];   // 1.0.85
const FAS_EDIT_KEPT_TAB_KEY = 'fasEditKeptTab';
// 1.0.66: Poshmark price/stock edits its API refused with a certify flag (fragile / oversized / prohibited) AND its own Edit Listing form
// then failed on. Held per item: { itemId: { at, price, qty, reason, code, title } }. Never retried automatically (certifying is the
// seller's call) until the wanted price/quantity changes, the item leaves the drift queue, or 30 days pass. Reported to the web page
// (kind "edit" in the poll's held parameter) as "Poshmark needs you to confirm this edit".
const FAS_POSH_EDIT_HOLD_KEY = 'fasPoshEditHold';
async function fasPoshEditHoldSync(entries, now) {
  const holds = (await chrome.storage.local.get(FAS_POSH_EDIT_HOLD_KEY))[FAS_POSH_EDIT_HOLD_KEY] || {};
  if (!Object.keys(holds).length) return new Set();
  const r = FAS_EDIT_CORE.prunePoshHolds(holds, entries, now);
  if (r.changed) await chrome.storage.local.set({ [FAS_POSH_EDIT_HOLD_KEY]: r.holds });
  return new Set(r.heldIds);
}
// -> true when this is a NEW hold (the organizer has not been told about this item+change yet).
async function fasPoshEditHoldRecord(entry, res) {
  const holds = (await chrome.storage.local.get(FAS_POSH_EDIT_HOLD_KEY))[FAS_POSH_EDIT_HOLD_KEY] || {};
  const hold = FAS_EDIT_CORE.poshHoldFor(entry, res, Date.now());
  const isNew = !FAS_EDIT_CORE.isPoshEditHeld(holds[entry.id], entry, Date.now());
  holds[entry.id] = isNew ? hold : holds[entry.id];
  await chrome.storage.local.set({ [FAS_POSH_EDIT_HOLD_KEY]: holds });
  return isNew;
}
async function fasPoshEditHoldClear(itemId) {
  const holds = (await chrome.storage.local.get(FAS_POSH_EDIT_HOLD_KEY))[FAS_POSH_EDIT_HOLD_KEY] || {};
  if (!holds[itemId]) return;
  delete holds[itemId];
  await chrome.storage.local.set({ [FAS_POSH_EDIT_HOLD_KEY]: holds });
}
// 2026-12-28: a held change the organizer has since made on Poshmark. Reads the public listing page (a plain GET without cookies: no tab, no
// sign-in, nothing saved there) and, when it already shows the wanted price, reports it to FindA.Sale and drops the hold. Any other answer
// changes nothing. -> ids settled now.
const FAS_POSH_HELD_CHECK_KEY = 'fasPoshHeldChecked';   // { itemId: last look }
async function fasPoshHeldSettle(entries, now) {
  const Core = FAS_EDIT_CORE;
  const settled = [];
  const st = await chrome.storage.local.get([FAS_POSH_EDIT_HOLD_KEY, FAS_POSH_HELD_CHECK_KEY]);
  const holds = st[FAS_POSH_EDIT_HOLD_KEY] || {};
  const before = st[FAS_POSH_HELD_CHECK_KEY] || {};
  const due = Core.poshHeldToCheck(holds, entries, before, now);
  if (!due.length) return settled;
  const checked = {};
  for (const id of Object.keys(before)) if (holds[id]) checked[id] = before[id];
  for (const e of due) checked[e.id] = now;
  await chrome.storage.local.set({ [FAS_POSH_HELD_CHECK_KEY]: checked });   // first, so a page that hangs is not asked again at once
  for (const e of due) {
    try {
      const r = await fetch('https://poshmark.com/listing/' + e.remoteListingId, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (!r.ok) { if (r.status === 403 || r.status === 429) break; continue; }
      const page = Core.poshListingPageState(await r.text());
      if (!Core.poshHeldDone(e, page)) continue;
      const c = await fasEditConfirm('POSHMARK', e);
      if (!c || !c.ok) continue;
      await fasPoshEditHoldClear(e.id);
      settled.push(e.id);
      await fasEditLogEntry('info', 'POSHMARK', e, 'posh_hold_already_changed', 'The live listing already shows $' + Core.formatPrice('POSHMARK', e.price) + ', so this edit no longer waits for you');
    } catch (err) { /* looked at again later */ }
  }
  return settled;
}
async function fasEditCloseKeptTab() {
  try {
    const st = await chrome.storage.local.get([FAS_EDIT_KEPT_TAB_KEY]);
    const id = st[FAS_EDIT_KEPT_TAB_KEY];
    await chrome.storage.local.remove([FAS_EDIT_KEPT_TAB_KEY]);
    if (typeof id === 'number') await new Promise((resolve) => chrome.tabs.remove(id, () => { void chrome.runtime.lastError; resolve(); }));
  } catch (e) { /* best-effort */ }
}
const FAS_EDIT_RUN_KEY = 'fasEditRun';           // lock: { platform, tabId, prevTabId, startedAt }
const FAS_EDIT_RUN_MAX_MS = 25 * 60 * 1000;
const FAS_EDIT_ITEM_MAX_MS = 150 * 1000;
const FAS_EDIT_MAX_STEPS = 32;
const FAS_EDIT_CORE = self.FAS_EDIT_CORE;

// 2026-10-17 automatic failure forwarding. Every failed or blocked edit (and every error-level publish/removal trace record from the page
// scripts) is posted, scrubbed and size-capped, to the backend runtime log so the developer can read it without anyone clicking
// "Copy diagnostics". Backend: POST /api/extension/logs -> ExtensionRuntimeLog row (source FAS_EDIT_DIAG / FAS_FLOW_DIAG) and one
// stdout JSON line prefixed FAS_EDIT_DIAG / FAS_FLOW_DIAG (greppable in Railway logs). Throttle: one full diagnostic per (platform, code)
// per FAS_EDIT_CORE.DIAG_WINDOW_MS, repeats only counted (the count rides on the next full one). The throttle store lives in
// chrome.storage.session, which is cleared whenever the extension restarts or updates, so the first occurrence after a restart always goes.
const FAS_DIAG_THROTTLE_KEY = 'fasDiagThrottle';
let fasDiagMemStore = {};
async function fasDiagGate(platform, code) {
  const now = Date.now();
  let store = fasDiagMemStore;
  const area = chrome.storage && chrome.storage.session;
  try { if (area) { const st = await area.get([FAS_DIAG_THROTTLE_KEY]); store = st[FAS_DIAG_THROTTLE_KEY] || {}; } } catch (e) { store = fasDiagMemStore; }
  const first = Object.keys(store).length === 0;
  const g = FAS_EDIT_CORE.diagThrottle(store, platform, code, now, FAS_EDIT_CORE.DIAG_WINDOW_MS);
  fasDiagMemStore = g.store;
  try { if (area) await area.set({ [FAS_DIAG_THROTTLE_KEY]: g.store }); } catch (e) { /* memory copy still throttles */ }
  return { send: g.send, suppressed: g.send ? g.suppressed : 0, first: first };
}
async function fasEditForwardDiag(platform, rec) {
  try {
    const code = String(rec.code || rec.outcome || 'failed');
    const gate = await fasDiagGate(platform, code);
    if (!gate.send) return false;
    const payload = FAS_EDIT_CORE.buildDiag(rec, { version: (chrome.runtime.getManifest() || {}).version, suppressed: gate.suppressed, firstSinceStart: gate.first });
    fasLog(rec.outcome === 'blocked' ? 'error' : 'warn', 'FAS_EDIT_DIAG', platform + ' ' + code + ' ' + String(payload.reason || '').slice(0, 200), payload, { platform: platform, itemId: rec.itemId });
    return true;
  } catch (e) { return false; }
}
// 2026-10-17: reason a queued removal is happening (SOLD_ELSEWHERE / POLICY_INELIGIBLE + rule text / ...), looked up from the stored queue
// so every removal log and auto-forwarded FAS_FLOW_DIAG says why, not just which item. Best effort; {} when unknown.
async function fasRemovalReasonFor(platform, itemId) {
  try {
    if (!platform || !itemId) return {};
    const key = platform === 'FACEBOOK' ? 'fasRemovalQueue' : (FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform] || {}).queueKey;
    if (!key) return {};
    const st = await chrome.storage.local.get([key]);
    const it = (st[key] || []).find((q) => q && String(q.id) === String(itemId));
    if (!it) return {};
    const rr = self.FAS_REMOVAL_REASON;
    const out = { removalReason: it.reason || 'SOLD_ELSEWHERE', removalReasonLabel: rr.label(it) };
    const pr = rr.policyReason(it, platform);
    if (pr) out.policyReason = pr;
    return out;
  } catch (e) { return {}; }
}
async function fasFlowForwardDiag(r) {
  try {
    const platform = String(r.plat || 'ext').slice(0, 30), code = String(r.code || 'error');
    const gate = await fasDiagGate(platform, 'flow:' + code);
    if (!gate.send) return false;
    const C = FAS_EDIT_CORE;
    const payload = { kind: 'flow', v: (chrome.runtime.getManifest() || {}).version, platform: platform, flow: C.scrubText(r.flow || '', 30), itemId: r.itemId ? String(r.itemId).slice(0, 40) : '', title: C.scrubText(String(r.item || '').slice(0, 60), 60),
      code: code.slice(0, 60), step: C.scrubText(r.step || '', 80), page: C.scrubText(r.page || '', 40), message: C.scrubText(r.msg || '', 400), ctx: C.scrubDeep(r.ctx),
      removal: r.flow === 'remove' ? C.scrubDeep(await fasRemovalReasonFor(String(r.plat || '').toUpperCase(), r.itemId)) : undefined,
      suppressedSinceLast: gate.suppressed, firstSinceStart: gate.first };
    let guard = 0;
    while (JSON.stringify(payload).length > C.DIAG_MAX_CHARS && guard++ < 3) payload.ctx = guard < 3 ? { trimmed: true, snapshot: payload.ctx && payload.ctx.snapshot ? C.compactSnapshot(payload.ctx.snapshot) : undefined } : { trimmed: true };
    fasLog('error', 'FAS_FLOW_DIAG', platform + ' ' + code + ' ' + String(r.msg || '').slice(0, 200), payload, { platform: platform, itemId: r.itemId });
    return true;
  } catch (e) { return false; }
}
// ---- Guarded reconcile of "listed" flags (1.0.19) -------------------------------------------------------------------------------------
// Production: items flagged "listed on Craigslist" (latest POST/POSTED job) with no posting on the account in ANY status. The flag can only be
// cleared with the extension's bearer token, so the extension does it: POST /extension/items/:id/removed {platform} (idempotent server side).
// Safety (pure logic in FAS_CL_GUARD.reconcileDecide, unit tested): complete scan of every dashboard page whose row count equals the "of N total"
// figure, logged in as the expected account, item absent (saved id AND title, any status) in TWO scans at least FAS_CL_GUARD.RECON_MIN_GAP_MS apart,
// at most RECON_CAP clears per run. Never on an incomplete / errored scan. Poshmark: the decision logic is platform-neutral, but no closet scanner
// is wired yet (see the 1.0.19 report), so only Craigslist is started from here.
const FAS_CL_RECON_KEY = 'fasClReconcile';
const FAS_CL_RECON_REQ_KEY = 'fasClReconcileRequested';
const FAS_CL_RECON_IDLE_MS = 6 * 60 * 60 * 1000;     // no pending sighting: look at most every 6 hours
const FAS_CL_RECON_FOLLOWUP_MS = 5 * 60 * 1000;      // a sighting is pending: second look no sooner than this
async function fasClMaybeStartReconcile() {
  try {
    const G = FAS_CL_GUARD_BG;
    if (!G || typeof G.reconcileDecide !== 'function') return 'no_guard';
    const { fasAutoRemoveMode = 'silent' } = await chrome.storage.local.get(['fasAutoRemoveMode']);
    if (fasAutoRemoveMode !== 'silent') return 'mode_not_silent';
    if (await fasIsPlatformPaused('CRAIGSLIST')) return 'paused';
    const st = await chrome.storage.local.get([FAS_CL_RECON_KEY, FAS_CL_RECON_REQ_KEY]);
    const rec = st[FAS_CL_RECON_KEY] || { state: {}, lastAttemptAt: 0 };
    const pending = Object.keys(rec.state || {}).length > 0;
    const wait = pending ? FAS_CL_RECON_FOLLOWUP_MS : FAS_CL_RECON_IDLE_MS;
    if (Date.now() - (rec.lastAttemptAt || 0) < wait) return 'not_due';
    if (st[FAS_CL_RECON_REQ_KEY] && Date.now() - (st[FAS_CL_RECON_REQ_KEY].at || 0) < 15 * 60 * 1000) return 'already_requested';
    if (await silentCrossPlatformRemovalInProgress('CRAIGSLIST')) return 'removal_tab_busy';
    const itemsResp = await apiFetch('/extension/items');
    if (!itemsResp.ok) return 'items_error';
    const items = ((itemsResp.data && itemsResp.data.items) || []).filter((it) => it && it.marketplaceListedCraigslist === true && it.title);
    rec.lastAttemptAt = Date.now();
    await chrome.storage.local.set({ [FAS_CL_RECON_KEY]: rec });
    if (!items.length) { if (pending) { rec.state = {}; await chrome.storage.local.set({ [FAS_CL_RECON_KEY]: rec }); } return 'nothing_listed'; }
    const expectedEmail = (itemsResp.data && itemsResp.data.organizer && itemsResp.data.organizer.email) || '';
    const gate = await fasClTryClaim('removal');   // single-flight: waits for an active Craigslist post / edit and tries again on the next check
    if (!gate.ok) { rec.lastAttemptAt = 0; await chrome.storage.local.set({ [FAS_CL_RECON_KEY]: rec }); return 'waiting_for_' + gate.heldBy; }
    await chrome.storage.local.set({ [FAS_CL_RECON_REQ_KEY]: { at: Date.now(), expectedEmail: expectedEmail,
      // 2026-11-01: craigslistRemoteListingId is the saved posting id ('' / null = none saved); idKnown says the backend sent the field at all
      // (an older backend does not), so the id backfill below only ever targets items KNOWN to have no saved id.
      items: items.map((it) => ({ id: it.id, title: String(it.title), remoteId: (it.craigslistRemoteListingId || it.remoteListingId || (it.listingRefs && it.listingRefs.CRAIGSLIST) || '') || null,
        idKnown: Object.prototype.hasOwnProperty.call(it, 'craigslistRemoteListingId') })) } });
    await openSilentCrossPlatformRemovalTab('CRAIGSLIST');
    fasT('info', 'reconcile_started', 'Checking ' + items.length + ' Craigslist item(s) marked as listed against your account postings', { platform: 'CRAIGSLIST', flow: 'reconcile', ctx: { count: items.length } });
    return 'started';
  } catch (e) { return 'error:' + String((e && e.message) || e); }
}
async function fasClReportLivePostings(scan) {
  const active = (scan.rows || []).filter((r) => r.status === 'active' && r.postingId);
  let revived = 0;
  const unmatched = [];
  for (let i = 0; i < active.length; i += 150) {
    const postings = active.slice(i, i + 150).map((r) => ({ postingId: r.postingId, title: r.titleRaw, href: r.href }));
    const r = await apiFetch('/extension/craigslist/live-postings', { method: 'POST', body: { postings: postings } });
    if (!r || !r.ok) break;
    revived += ((r.data && r.data.revived) || []).length;
    unmatched.push.apply(unmatched, (r.data && r.data.unmatched) || []);
  }
  if (revived) fasT('info', 'cl_live_revived', revived + ' Craigslist posting(s) recorded as removed are still live; put back on record', { platform: 'CRAIGSLIST', flow: 'reconcile' });
  if (unmatched.length) fasLog('warn', 'cl_live_unmatched', unmatched.length + ' live Craigslist posting(s) match no item; they may be older copies: ' + unmatched.slice(0, 40).join(', '), { ids: unmatched.slice(0, 100) }, { platform: 'CRAIGSLIST' });
  return revived;
}
// Applies one complete-or-not scan. Returns the decision plus which items were cleared on the server.
async function fasClApplyReconcile(req, msg) {
  const G = FAS_CL_GUARD_BG;
  const st = await chrome.storage.local.get([FAS_CL_RECON_KEY]);
  const rec = st[FAS_CL_RECON_KEY] || { state: {}, lastAttemptAt: 0 };
  const scan = { loggedIn: msg.loggedIn === true, accountOk: G.accountConfirmed(msg.accountText, req.expectedEmail), complete: msg.complete === true, total: msg.total == null ? null : Number(msg.total),
    rows: Array.isArray(msg.rows) ? msg.rows.slice(0, 5000).map((r) => ({ postingId: String(r.postingId || ''), status: String(r.status || ''), titleRaw: String(r.titleRaw || ''), href: String(r.href || '').slice(0, 400) })) : [] };
  const d = G.reconcileDecide({ platform: 'CRAIGSLIST', scan: scan, items: req.items || [], state: rec.state || {}, now: Date.now() });
  rec.state = d.state; rec.lastAttemptAt = Date.now();
  await chrome.storage.local.set({ [FAS_CL_RECON_KEY]: rec });
  if (!d.ok) {
    fasT('info', 'reconcile_skipped', 'Craigslist check skipped, nothing changed (' + d.skip + ')', { platform: 'CRAIGSLIST', flow: 'reconcile', ctx: { skip: d.skip, rows: scan.rows.length, total: scan.total, reason: msg.reason || '' } });
    return { decision: d, cleared: [] };
  }
  // 2026-11-01: the scan is complete and verified, so also fill in missing Craigslist posting ids (fasClBackfillIds). Never blocks the reconcile.
  try { await fasClBackfillIds(req, scan); } catch (e) { fasT('warn', 'cl_id_backfill_error', 'Craigslist posting-id backfill stopped: ' + String((e && e.message) || e).slice(0, 120), { platform: 'CRAIGSLIST', flow: 'reconcile' }); }
  // A posting that is still Active although FindA.Sale recorded it as removed goes back on record (a sold one is then removed).
  try { await fasClReportLivePostings(scan); } catch (e) { fasT('warn', 'cl_live_report_error', 'Could not report live Craigslist postings: ' + String((e && e.message) || e).slice(0, 120), { platform: 'CRAIGSLIST', flow: 'reconcile' }); }
  const cleared = [];
  for (const it of d.toReport) {
    const r = await apiFetch('/extension/items/' + encodeURIComponent(it.id) + '/removed', { method: 'POST', body: { platform: 'CRAIGSLIST' } });
    if (r && r.ok) {
      cleared.push(it.id);
      delete rec.state[it.id];
      const text = 'Craigslist no longer has a posting for "' + String(it.title).slice(0, 60) + '" (checked twice, all ' + scan.rows.length + ' postings, any status), so FindA.Sale marked it as not listed there';
      fasT('info', 'reconcile_cleared', text, { platform: 'CRAIGSLIST', flow: 'reconcile', itemId: it.id, title: it.title, ctx: { rows: scan.rows.length, total: scan.total } });
      fasFlowForwardDiag({ plat: 'CRAIGSLIST', flow: 'reconcile', itemId: it.id, item: it.title, code: 'reconcile_cleared', msg: text, ctx: { rows: scan.rows.length, total: scan.total, firstSeenAbsentAt: (st[FAS_CL_RECON_KEY] && st[FAS_CL_RECON_KEY].state && st[FAS_CL_RECON_KEY].state[it.id] && st[FAS_CL_RECON_KEY].state[it.id].firstAt) || null } });
    } else {
      fasT('warn', 'reconcile_report_failed', 'Could not tell FindA.Sale that "' + String(it.title).slice(0, 60) + '" is no longer on Craigslist (' + ((r && (r.error || r.status)) || 'no response') + '); will try on the next check', { platform: 'CRAIGSLIST', flow: 'reconcile', itemId: it.id, title: it.title });
    }
  }
  await chrome.storage.local.set({ [FAS_CL_RECON_KEY]: rec });
  if (d.capped) fasT('info', 'reconcile_capped', 'More than ' + G.RECON_CAP + ' items need clearing; the rest wait for the next check', { platform: 'CRAIGSLIST', flow: 'reconcile' });
  return { decision: d, cleared: cleared };
}

// ---- Craigslist posting-id backfill (2026-11-01) -----------------------------------------------------------------------------------------
// Runs inside a reconcile whose scan is complete (every page, all statuses, row count equal to Craigslist's "of N total", signed in as the
// expected account). For each listed item with NO saved posting id where exactly one ACTIVE posting matches its title (FAS_EDIT_CORE.clBackfillDecide),
// reports that posting to POST /extension/items/:id/remote-listing-id. That endpoint only writes the item's latest CRAIGSLIST POST/POSTED row,
// only when its remoteListingId is null (conditional update), refuses an id already saved on another item, and keeps the public posting URL
// when one is sent. A refused (item, posting) pair is remembered for 7 days so it is not re-sent on every scan.
const FAS_CL_BACKFILL_KEY = 'fasClIdBackfill';
async function fasClBackfillIds(req, scan) {
  const Core = FAS_EDIT_CORE;
  const st = await chrome.storage.local.get([FAS_CL_BACKFILL_KEY]);
  const memo = st[FAS_CL_BACKFILL_KEY] || {};
  const now = Date.now();
  Object.keys(memo).forEach((k) => { if (!(memo[k] && now - Number(memo[k].at || 0) < Core.CL_BACKFILL_RETRY_MS)) delete memo[k]; });
  const d = Core.clBackfillDecide(req.items || [], scan.rows || [], memo, now);
  const res = { filled: 0, unchanged: 0, refused: 0, failed: 0 };
  for (const c of d.report) {
    const body = { platform: 'CRAIGSLIST', remoteListingId: c.postingId };
    if (c.postingUrl) body.remoteListingUrl = c.postingUrl;
    const r = await apiFetch('/extension/items/' + encodeURIComponent(c.id) + '/remote-listing-id', { method: 'POST', body: body });
    if (r && r.ok) { if (r.data && r.data.unchanged) res.unchanged++; else res.filled++; delete memo[c.id]; }
    else if (r && r.status === 409) { res.refused++; memo[c.id] = { postingId: c.postingId, at: now, reason: String((r.data && r.data.reason) || '409').slice(0, 30) }; }
    else res.failed++;   // network / 5xx: try again on the next complete scan
  }
  await chrome.storage.local.set({ [FAS_CL_BACKFILL_KEY]: memo });
  const considered = (req.items || []).filter((it) => it && it.idKnown && !it.remoteId).length;
  if (d.report.length || considered) {
    const text = 'Craigslist posting ids: ' + res.filled + ' filled in, ' + res.unchanged + ' already saved, ' + res.refused + ' refused, ' + res.failed + ' failed of ' + d.report.length + ' unique matches (' + considered + ' item(s) had no saved id; skipped ' +
      d.skipped.ambiguous + ' with 2+ matching postings, ' + d.skipped.none + ' with no active match, ' + (d.skipped.claimed + d.skipped.shared) + ' whose posting belongs to another item, ' + d.skipped.memo + ' refused earlier)' + (d.capped ? '; more on the next check' : '');
    fasT('info', 'cl_id_backfill', text, { platform: 'CRAIGSLIST', flow: 'reconcile', ctx: { res: res, skipped: d.skipped, capped: d.capped } });
    if (d.report.length) fasLog('info', 'cl_id_backfill', text, { res: res, skipped: d.skipped, capped: d.capped, ids: d.report.slice(0, 20).map((c) => c.id + ':' + c.postingId) }, { platform: 'CRAIGSLIST' });
  }
  return { decision: d, result: res };
}

let fasEditPumping = false;

// 1.0.112: the popup switch "Accept Facebook's Shipping Terms on my price changes". Off unless the organizer turned it on; read before every
// step, so turning it off counts at once.
async function fasFbShipTermsOnEdits() {
  try { return (await chrome.storage.local.get(['fasFbShipTermsOnEdits'])).fasFbShipTermsOnEdits === true; } catch (e) { return false; }
}

async function fasEditGetState() {
  const st = await chrome.storage.local.get([FAS_EDIT_STATE_KEY]);
  const s = FAS_EDIT_CORE.freshRetriesFor(st[FAS_EDIT_STATE_KEY] || {}, (chrome.runtime.getManifest() || {}).version);   // 1.0.111
  return { retryVer: s.retryVer, items: s.items || {}, hourly: s.hourly || {}, idCache: s.idCache || {}, platformBackoff: s.platformBackoff || {}, reportedIds: s.reportedIds || {} };   // 1.0.83: remembered Poshmark copy lists are never read
}
async function fasEditSaveState(s) {
  // keep the id cache bounded
  const keys = Object.keys(s.idCache || {});
  if (keys.length > 500) keys.slice(0, keys.length - 500).forEach((k) => delete s.idCache[k]);
  delete s.copyIds;   // 1.0.83: never stored again
  await chrome.storage.local.set({ [FAS_EDIT_STATE_KEY]: s });
}
// 1.0.83 (2026-10-29 incident): a remembered Poshmark "copies" list replayed price edits onto 8 other items' listings. Purge every stored
// list as soon as the extension loads so nothing can replay it (the engine no longer has a copies path either).
async function fasPurgeRememberedCopies() {
  try {
    const st = await chrome.storage.local.get([FAS_EDIT_STATE_KEY]);
    const s = st && st[FAS_EDIT_STATE_KEY];
    if (s && s.copyIds) {
      const n = Object.keys(s.copyIds).length;
      delete s.copyIds;
      await chrome.storage.local.set({ [FAS_EDIT_STATE_KEY]: s });
      console.warn('[FAS] 1.0.83: purged ' + n + ' remembered Poshmark copy list(s)');
    }
  } catch (e) { /* best-effort: fasEditGetState never reads copyIds anyway */ }
}
fasPurgeRememberedCopies();
async function fasEditLogEntry(level, platform, entry, code, message, extra) {
  try {
    const st = await chrome.storage.local.get([FAS_EDIT_LOG_KEY]);
    const rec = Object.assign({ t: Date.now(), level: level, platform: platform, itemId: entry ? entry.id : undefined, title: entry ? String(entry.title || '').slice(0, 70) : undefined, code: code || '', msg: String(message || '').slice(0, 700) }, extra || {});
    await chrome.storage.local.set({ [FAS_EDIT_LOG_KEY]: FAS_EDIT_CORE.pushRing(st[FAS_EDIT_LOG_KEY], rec, 120) });
  } catch (e) { /* logging never breaks the run */ }
  if (level !== 'info') fasLog(level === 'error' ? 'error' : 'warn', 'autoApply', platform + ': ' + (code || '') + ' ' + String(message || '').slice(0, 300), extra && extra.step ? Object.assign({ step: extra.step, selector: extra.selector || '' }, extra.diag ? { diag: extra.diag } : {}) : null, { platform: platform, itemId: entry ? entry.id : undefined });
}
async function fasEditAddDiag(platform, record) {
  try {
    const st = await chrome.storage.local.get([FAS_EDIT_DIAG_KEY]);
    await chrome.storage.local.set({ [FAS_EDIT_DIAG_KEY]: FAS_EDIT_CORE.addDiag(st[FAS_EDIT_DIAG_KEY], platform, FAS_EDIT_CORE.redact(record), 4, 90000) });
  } catch (e) { /* ignore */ }
}

function fasEditNavigate(tabId, url) {
  return new Promise((resolve) => chrome.tabs.update(tabId, { url: url }, () => { void chrome.runtime.lastError; resolve(); }));
}
async function fasEditWaitComplete(tabId, timeoutMs) {
  const end = Date.now() + (timeoutMs || 25000);
  await sleep(450);
  while (Date.now() < end) {
    const t = await tabsGet(tabId);
    if (!t) return false;
    if (t.status === 'complete') {
      await sleep(500);
      const t2 = await tabsGet(tabId);
      if (t2 && t2.status === 'complete') return true;
    }
    await sleep(300);
  }
  return false;
}
// fas-trace.js is injected first so FAS_TRACE (step narration panel + diagnostics) exists before the engine runs; the engine works without it.
async function fasEditExec(tabId, ctx) {
  await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['fas-dock.js', 'fas-trace.js', 'fas-edit-core.js', 'fas-cl-guard.js', 'fas-fb-safety.js', 'fas-quantity.js', 'fas-edit-engine.js'] });
  const out = await chrome.scripting.executeScript({ target: { tabId: tabId }, func: (c) => self.FAS_EDIT_ENGINE.step(c), args: [ctx] });
  return out && out[0] ? out[0].result : null;
}

// 1.0.7: report a listing id the edit engine discovered and verified (after-the-fact capture for items
// posted before the extension captured ids, or whose posting flow exposed none). Validated with the same
// per-platform patterns the backend uses; reported once per item+platform (idCache-style marker kept in
// state.reportedIds, bounded); failures are logged and ignored.
function fasReportDiscoveredRemoteId(platform, itemId, rawId, state) {
  try {
    const id = FAS_LISTING_REF.normalizeRemoteId(platform, rawId);
    if (!id || !itemId) return;
    state.reportedIds = state.reportedIds || {};
    const k = platform + ':' + itemId;
    if (state.reportedIds[k] === id) return;
    state.reportedIds[k] = id;
    const keys = Object.keys(state.reportedIds);
    if (keys.length > 500) keys.slice(0, keys.length - 500).forEach((x) => delete state.reportedIds[x]);
    apiFetch('/extension/items/' + encodeURIComponent(itemId) + '/remote-listing-id',
      { method: 'POST', body: { platform, remoteListingId: id } })
      .then((r) => { if (r && !r.ok) { delete state.reportedIds[k]; console.log('[FAS discovered remoteListingId]', JSON.stringify({ itemId, platform, status: r.status, reason: r.data && r.data.reason })); } })
      .catch(() => { delete state.reportedIds[k]; });
  } catch (e) { /* best-effort */ }
}

// One item: drive the engine until it reports done / fail / blocked. Returns { state, code, reason, step, selector, scratch, diags, details }.
async function fasEditApplyItem(tabId, platform, entry, state, itemPos) {
  let scratch = {};
  const diags = [];
  const trail = [];
  const t0 = Date.now();
  let errs = 0;
  await fasEditNavigate(tabId, FAS_EDIT_CORE.startUrl(platform, entry, CFG, state.idCache));
  for (let i = 0; i < FAS_EDIT_MAX_STEPS + 8 * Math.min(12, (scratch.copies ? scratch.copies.length : 0)); i++) {
    // one FindA.Sale item that exists as several identical Poshmark listings is edited copy by copy, so its time budget grows per copy
    const copyExtraMs = 60 * 1000 * Math.min(12, (scratch.copies ? scratch.copies.length : 0));
    if (Date.now() - t0 > FAS_EDIT_ITEM_MAX_MS + copyExtraMs) return { state: 'fail', code: 'item_timeout', reason: 'Item took longer than ' + Math.round(FAS_EDIT_ITEM_MAX_MS / 1000) + 's', step: (scratch.phase || ''), scratch: scratch, diags: diags, trail: trail };
    await fasEditWaitComplete(tabId, 25000);
    const tab = await tabsGet(tabId);
    if (!tab) return { state: 'fail', code: 'tab_closed', reason: 'The edit tab was closed during the run', step: scratch.phase || '', scratch: scratch, diags: diags, trail: trail };
    const urlBlock = FAS_EDIT_CORE.classifyBlock('', '', tab.url || '');
    if (urlBlock) return { state: 'blocked', code: urlBlock.code, reason: 'Tab landed on ' + FAS_EDIT_CORE.safeUrl(tab.url || ''), step: scratch.phase || '', scratch: scratch, diags: diags, trail: trail };
    let res = null;
    try {
      res = await fasEditExec(tabId, { platform: platform, item: entry, scratch: scratch, cfg: { MERC_EDIT_URL_PREFIX: CFG.MERC_EDIT_URL_PREFIX, MERC_MANAGE_URL: CFG.MERC_MANAGE_URL, GRAILED_MANAGE_URL: CFG.GRAILED_MANAGE_URL, FB_SHIP_TERMS_ON_EDITS: platform === 'FACEBOOK' && (await fasFbShipTermsOnEdits()) }, idCache: state.idCache, stepNo: i, itemPos: itemPos || '' });
    } catch (e) {
      errs++;
      if (errs > 3) return { state: 'fail', code: 'inject_failed', reason: String((e && e.message) || e).slice(0, 160) + ' @ ' + FAS_EDIT_CORE.safeUrl(tab.url || ''), step: scratch.phase || '', scratch: scratch, diags: diags, trail: trail };
      await sleep(1300);
      continue;
    }
    if (!res) { errs++; if (errs > 3) return { state: 'fail', code: 'no_result', reason: 'Engine returned nothing 4 times', step: scratch.phase || '', scratch: scratch, diags: diags, trail: trail }; await sleep(1300); continue; }
    errs = 0;
    if (res.scratch) scratch = Object.assign({}, scratch, res.scratch);
    if (res.diag) { diags.push(res.diag); if (diags.length > 4) diags.shift(); }
    trail.push((scratch.phase || '') + ':' + res.state + (res.code ? '(' + res.code + ')' : ''));
    if (res.state === 'done') return { state: 'done', details: res.details || {}, scratch: scratch, diags: diags, trail: trail };
    if (res.state === 'fail' || res.state === 'blocked') return { state: res.state, code: res.code, reason: res.reason, step: res.step, selector: res.selector, scratch: scratch, diags: diags, trail: trail, details: res.details };
    if (res.state === 'goto') { await sleep(500 + Math.random() * 700); await fasEditNavigate(tabId, res.url); continue; }
    await sleep(Math.max(600, Math.min(res.delayMs || 1000, 8000)));   // 'continue'
  }
  return { state: 'fail', code: 'too_many_steps', reason: 'More than ' + FAS_EDIT_MAX_STEPS + ' steps without a verified result', step: scratch.phase || '', scratch: scratch, diags: diags, trail: trail };
}

async function fasEditConfirm(platform, entry, readBackQty) {
  // 2026-10-27: send the quantity the listing actually shows (read back after the edit) so the server records what the marketplace shows, not the stock number.
  const qBody = { platform: platform };
  if (Number.isInteger(readBackQty) && readBackQty >= 0) qBody.quantity = readBackQty;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = platform === 'FACEBOOK'
      ? await apiFetch('/extension/items/' + encodeURIComponent(entry.id) + '/price-synced', { method: 'POST', body: {} })
      : await apiFetch('/extension/items/' + encodeURIComponent(entry.id) + '/price-synced-for-platform', { method: 'POST', body: qBody });
    const ep = platform === 'FACEBOOK' ? 'price-synced' : 'price-synced-for-platform';
    if (r && r.ok) { fasT('info', 'confirm_ok', 'Told FindA.Sale the new value is verified on ' + platform + ' (/' + ep + ' HTTP ' + (r.status || 200) + ')', { platform: platform, flow: 'edit', itemId: entry.id, title: entry.title, ctx: { status: r.status || 200, attempt: attempt + 1 } }); return { ok: true }; }
    fasT('warn', 'confirm_failed', 'FindA.Sale did not accept the verified-price report for ' + platform + ' (/' + ep + ' HTTP ' + (r && r.status) + ' ' + String((r && r.error) || '').slice(0, 80) + ')', { platform: platform, flow: 'edit', itemId: entry.id, title: entry.title, ctx: { status: r && r.status, error: r && r.error, attempt: attempt + 1 } });
    if (r && r.status === 404) return { ok: false, status: 404, error: r.error || 'not_found' };
    await sleep(1500);
  }
  return { ok: false, error: 'confirm_failed' };
}

function fasEditNotifyFailures(list) {
  if (!list.length) return;
  const first = list[0];
  const label = FAS_EDIT_CORE.LABELS[first.platform] || first.platform;
  const msg = list.length === 1
    ? 'Couldn\'t update "' + String(first.title || 'an item').slice(0, 50) + '" on ' + label + ' (' + first.reason + '). ' + (first.parked ? 'Paused for 24 hours; ' : 'Retrying automatically; ') + 'details are in the extension\'s sync log.'
    : 'Couldn\'t update ' + list.length + ' listings (first: ' + label + ', ' + first.reason + '). Retrying automatically; details are in the extension\'s sync log.';
  chrome.notifications.create('fasEditFailure', { type: 'basic', iconUrl: 'icon128.png', title: 'FindA.Sale', message: msg, priority: 1 });
}

function fasEditNotifyTermsWaits(titles) {
  if (!titles.length) return;
  const what = titles.length === 1 ? 'the price of "' + String(titles[0] || 'an item').slice(0, 50) + '"' : titles.length + ' prices';
  try { chrome.notifications.create('fasEditTermsWait', { type: 'basic', iconUrl: 'icon128.png', title: 'FindA.Sale needs you', message: 'Facebook asks you to accept its Shipping Terms before it changes ' + what + '. Nothing was saved. The choice is under More settings in the extension.', priority: 1 }); } catch (e) { /* best-effort */ }
}

// Enqueue what the backend says has drifted for one platform, then try to run it.
async function fasEditEnqueue(platform, rawEntries) {
  const st = await chrome.storage.local.get([FAS_EDIT_PENDING_KEY]);
  const pending = st[FAS_EDIT_PENDING_KEY] || {};
  pending[platform] = Array.isArray(rawEntries) ? rawEntries : [];
  await chrome.storage.local.set({ [FAS_EDIT_PENDING_KEY]: pending });
  try {
    // Logged only when the queued set changes, not on every poll tick.
    const list = pending[platform];
    const sig = list.map((r) => (r && r.id) + '@' + (r && (r.newPrice != null ? r.newPrice : r.price))).join(',');
    if (list.length && fasTQueuedSig[platform] !== sig) {
      fasT('info', 'items_queued', list.length + ' item(s) queued for a price/stock edit on ' + platform, { platform: platform, flow: 'edit', ctx: { count: list.length, items: list.slice(0, 10).map((r) => ({ id: r && r.id, price: r && (r.newPrice != null ? r.newPrice : r.price), qty: r && r.quantity, hasRemoteId: !!(r && (r.remoteListingId || r.remoteListingUrl)) })) } });
    }
    fasTQueuedSig[platform] = sig;
  } catch (e) { /* ignore */ }
}
const fasTQueuedSig = {};


// ---- Craigslist single-flight lock (2026-10-17, extension 1.0.18) ---------------------------------------------------------------
// Craigslist keeps ONE posting-flow state per browser session. Production diagnostics (1.0.17) proved the post flow and the price-edit flow
// running at once in the same session adopt each other's pages. So at most one Craigslist flow that touches post.craigslist.org /
// accounts.craigslist.org (posting queue, price edit, removal / Renew All) may be active; the others WAIT (they are not failed).
// Holders are derived from the records each flow already keeps, each with a liveness check so a crashed flow cannot hold it forever:
//   post    fasCraigslistQueue has items left AND its tab is alive AND (heartbeat < FAS_CL_GUARD.LOCK_TTL_MS OR a session cooldown pause is on)
//   edit    fasEditRun is a CRAIGSLIST run whose tab is alive and started (heartbeat refreshed per item) < LOCK_TTL_MS ago
//   removal silentCrossPlatformRemovalInProgress('CRAIGSLIST') (its own FAS_REMOVAL_MAX_MS timeout)
// A claim record (60 s) plus an in-worker mutex makes check-then-start atomic. Pure decision logic: fas-cl-guard.js (unit tested).
const FAS_CL_CLAIM_KEY = 'fasClClaim';
const FAS_CL_GUARD_BG = self.FAS_CL_GUARD;
let fasClLockChain = Promise.resolve();
function fasClSerial(fn) { const run = fasClLockChain.then(fn, fn); fasClLockChain = run.catch(() => {}); return run; }
async function fasClGatherLockState(excludeKind) {
  const st = await chrome.storage.local.get(['fasCraigslistQueue', 'fasCraigslistIndex', 'fasCraigslistQueueTabId', 'fasCraigslistPostBeat', 'fasCraigslistSessionPaused', 'fasCraigslistPostWaiting', 'fasCraigslistResume', FAS_EDIT_RUN_KEY, FAS_CL_CLAIM_KEY]);
  const queueTabId = st.fasCraigslistQueueTabId != null ? st.fasCraigslistQueueTabId : null;
  const queueTab = queueTabId != null ? await tabsGet(queueTabId) : null;
  const run = st[FAS_EDIT_RUN_KEY] || null;
  const runTab = run && run.tabId != null ? await tabsGet(run.tabId) : null;
  return {
    post: { queueRemaining: !st.fasCraigslistPostWaiting && (st.fasCraigslistIndex || 0) < (st.fasCraigslistQueue || []).length, tabAlive: queueTabId == null ? true : !!queueTab, beatAt: Number(st.fasCraigslistPostBeat) || 0, paused: !!st.fasCraigslistSessionPaused || !!(st.fasCraigslistResume && st.fasCraigslistResume.tabId != null) },
    edit: run ? { platform: run.platform, startedAt: run.startedAt || 0, tabAlive: !!runTab } : null,
    removal: { inProgress: excludeKind === 'removal' ? false : await silentCrossPlatformRemovalInProgress('CRAIGSLIST') },
    claim: st[FAS_CL_CLAIM_KEY] || null
  };
}
// -> { ok:true } (and a 60 s claim is recorded) or { ok:false, heldBy:'post'|'edit'|'removal', reason }.
function fasClTryClaim(kind) {
  return fasClSerial(async () => {
    const g = FAS_CL_GUARD_BG.decideLock(kind, await fasClGatherLockState(kind), Date.now());
    if (g.ok) await chrome.storage.local.set({ [FAS_CL_CLAIM_KEY]: { kind: kind, at: Date.now() } });
    return g;
  });
}
// Which tab may receive / advance the Craigslist posting queue. 'serve' | 'adopt' | 'refuse' (see FAS_CL_GUARD.queueTabVerdict).
async function fasClQueueVerdict(sender) {
  const rmKey = FAS_CROSS_PLATFORM_REMOVAL_CONFIG.CRAIGSLIST.tabIdKey;
  const st = await chrome.storage.local.get(['fasCraigslistQueueTabId', 'fasCraigslistPostWaiting', 'fasCraigslistPostBeat', FAS_EDIT_RUN_KEY, rmKey]);
  if (st.fasCraigslistPostWaiting) return 'refuse';
  const senderTabId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : null;
  let queueTabId = st.fasCraigslistQueueTabId != null ? st.fasCraigslistQueueTabId : null;
  // No tab id for longer than the ~30 s a new queue needs to open its tab = a queue saved before this version: treat its tab as gone (adoptable).
  if (queueTabId == null && Date.now() - (Number(st.fasCraigslistPostBeat) || 0) > 30000) queueTabId = -1;
  const queueTab = queueTabId != null ? await tabsGet(queueTabId) : null;
  const run = st[FAS_EDIT_RUN_KEY] || null;
  return FAS_CL_GUARD_BG.queueTabVerdict(queueTabId, !!queueTab, senderTabId, [run && run.tabId, st[rmKey]]);
}
// Opens the posting tab for a stored queue once the lock is free. Safe to call repeatedly; one waiter at a time.
let fasClPostWaiter = false;
async function fasClStartWaitingPost() {
  const st = await chrome.storage.local.get(['fasCraigslistPostWaiting', 'fasCraigslistQueue', 'fasCraigslistIndex']);
  if (!st.fasCraigslistPostWaiting) return 'not_waiting';
  if ((st.fasCraigslistIndex || 0) >= (st.fasCraigslistQueue || []).length) { await chrome.storage.local.set({ fasCraigslistPostWaiting: false }); return 'queue_empty'; }
  const g = await fasClTryClaim('post');
  if (!g.ok) return 'waiting_for_' + g.heldBy;
  const tab = await chrome.tabs.create({ url: CFG.CL_POST_URL });
  await chrome.storage.local.set({ fasCraigslistPostWaiting: false, fasCraigslistQueueTabId: tab && tab.id != null ? tab.id : null, fasCraigslistPostBeat: Date.now() });
  fasT('info', 'cl_post_started_after_wait', 'The Craigslist posting run started now that other Craigslist work finished', { platform: 'CRAIGSLIST', flow: 'post' });
  return 'started';
}
function fasClWatchWaitingPost() {
  if (fasClPostWaiter) return;
  fasClPostWaiter = true;
  (async () => {
    try {
      const end = Date.now() + 40 * 60 * 1000;
      while (Date.now() < end) {
        const r = await fasClStartWaitingPost();
        if (r === 'started' || r === 'not_waiting' || r === 'queue_empty') return;
        await sleep(6000);
      }
    } catch (e) { /* the periodic alarm tick calls fasClStartWaitingPost again */ }
    finally { fasClPostWaiter = false; }
  })();
}

async function fasEditRunLockFree() {
  const st = await chrome.storage.local.get([FAS_EDIT_RUN_KEY]);
  const run = st[FAS_EDIT_RUN_KEY];
  if (!run) return true;
  const stale = Date.now() - (run.startedAt || 0) > FAS_EDIT_RUN_MAX_MS;
  const tab = run.tabId != null ? await tabsGet(run.tabId) : null;
  if (stale || !tab) {
    // A worker that died mid-run left this behind: clean up the orphan tab so the next poll can start fresh.
    if (tab && run.tabId != null) await new Promise((resolve) => chrome.tabs.remove(run.tabId, () => { void chrome.runtime.lastError; resolve(); }));
    await chrome.storage.local.remove([FAS_EDIT_RUN_KEY]);
    return true;
  }
  return false;
}

// 1.0.23: one info line per hour while Craigslist price edits are held back by FAS_CONFIG.FAS_CL_PRICE_EDIT_MODE (config.js): 'paused', or
// 'canary' with today's one test edit already used. gate = FAS_EDIT_CORE.clEditGate(...) (computed here when not passed).
function fasClPriceEditsPausedNote(queued, gate) {
  const g = gate || FAS_EDIT_CORE.clEditGate(CFG, null, Date.now());
  if (g.allowed || !queued) return;
  if (g.mode === 'canary') {
    fasTOnce('cl_canary_waiting', 60 * 60 * 1000, 'info', 'cl_canary_waiting', 'Craigslist price edits are in canary mode (FAS_CL_PRICE_EDIT_MODE canary): today\'s one test edit is used; ' + queued + ' queued item(s) wait' + (g.nextAt ? ' until ' + new Date(g.nextAt).toISOString() : ''), { platform: 'CRAIGSLIST', flow: 'edit', ctx: { queuedLeftPending: queued, nextAt: g.nextAt } });
    return;
  }
  fasTOnce('cl_price_edits_paused', 60 * 60 * 1000, 'info', 'cl_price_edits_paused', 'Craigslist price edits are paused (FAS_CL_PRICE_EDIT_MODE paused)', { platform: 'CRAIGSLIST', flow: 'edit', ctx: { queuedLeftPending: queued || 0 } });
}
// 2026-11-01 Craigslist canary (FAS_CL_PRICE_EDIT_MODE 'canary'): the one test edit per 24 h. The record is written BEFORE the edit starts
// (a crash mid-edit still uses up the day) and completed with the outcome afterwards.
// { at, itemId, title, postingId, postingUrl, oldPrice, newPrice, outcome: 'started'|'done'|'fail'|'blocked', code, verified, backendConfirmed, finishedAt, v }
const FAS_CL_CANARY_KEY = 'fasClCanary';
async function fasClCanaryGet() {
  try { return (await chrome.storage.local.get([FAS_CL_CANARY_KEY]))[FAS_CL_CANARY_KEY] || null; } catch (e) { return null; }
}
async function fasClCanaryStart(entry) {
  const rec = { at: Date.now(), itemId: entry.id, title: String(entry.title || '').slice(0, 80), postingId: entry.remoteListingId || '', postingUrl: FAS_EDIT_CORE.clPublicPostingUrl(entry.remoteListingUrl, entry.remoteListingId) || '',
    oldPrice: null, newPrice: entry.price, outcome: 'started', code: '', verified: false, backendConfirmed: null, finishedAt: null, v: (chrome.runtime.getManifest() || {}).version };
  await chrome.storage.local.set({ [FAS_CL_CANARY_KEY]: rec });
  return rec;
}
async function fasClCanaryFinish(rec, entry, res, confirmOk) {
  try {
    const sc = (res && res.scratch) || {}, det = (res && res.details) || {};
    const postingId = String(sc.postingId || (det.readBack && det.postingId) || rec.postingId || '');
    const out = Object.assign({}, rec, {
      postingId: postingId,
      postingUrl: rec.postingUrl || FAS_EDIT_CORE.clPublicPostingUrl(sc.postingUrl, postingId) || '',
      oldPrice: sc.oldPrice != null ? sc.oldPrice : (det.liveShown != null ? det.liveShown : null),
      outcome: (res && res.state) || 'fail', code: (res && res.code) || '', reason: String((res && res.reason) || '').slice(0, 200),
      verified: !!(res && res.state === 'done'), readBack: det.readBack || null, backendConfirmed: confirmOk == null ? null : !!confirmOk, finishedAt: Date.now()
    });
    await chrome.storage.local.set({ [FAS_CL_CANARY_KEY]: out });
    const msg = 'cl_canary_edit: ' + (out.verified ? 'VERIFIED' : 'NOT verified (' + (out.code || out.outcome) + ')') + ' Craigslist test edit of "' + out.title.slice(0, 60) + '" $' + (out.oldPrice == null ? '?' : out.oldPrice) + ' -> $' + out.newPrice +
      ' posting ' + (out.postingId || 'unknown') + (out.postingUrl ? ' ' + out.postingUrl : '');
    fasLog('warn', 'cl_canary_edit', msg, { itemId: out.itemId, postingId: out.postingId, postingUrl: out.postingUrl, oldPrice: out.oldPrice, newPrice: out.newPrice, outcome: out.outcome, code: out.code, verified: out.verified, readBack: out.readBack, backendConfirmed: out.backendConfirmed, startedAt: out.at, v: out.v }, { platform: 'CRAIGSLIST', itemId: out.itemId });
    fasT('info', 'cl_canary_edit', msg, { platform: 'CRAIGSLIST', flow: 'edit', itemId: out.itemId, title: out.title });
    return out;
  } catch (e) { return rec; }
}

// Works through every enqueued platform, one at a time. Safe to call repeatedly: only one pump runs.
// 1.0.49: a price/stock edit run drives the same marketplace tabs as a posting queue, and the two navigated each other away
// (a Poshmark post and a Poshmark price edit fighting over one tab). While a platform's posting queue is mid-run in a tab that
// still exists, its edits wait (they stay queued) and the pump retries shortly.
async function fasPostQueueActive(platform) {
  const cfg = FAS_AUTOPUBLISH_QUEUE_KEYS[platform];
  if (!cfg || platform === 'CRAIGSLIST') return false;
  try {
    const st = await chrome.storage.local.get([cfg.queue, cfg.index, cfg.tabId]);
    const q = st[cfg.queue] || [];
    if (!(q.length && (st[cfg.index] || 0) < q.length)) return false;
    const tid = st[cfg.tabId];
    if (tid == null) return false;
    try { await chrome.tabs.get(tid); return true; } catch (e) { return false; }
  } catch (e) { return false; }
}

async function fasEditPump() {
  if (fasEditPumping) return 'already_pumping';
  if (!(await fasEditRunLockFree())) return 'run_in_progress';
  fasEditPumping = true;
  const pumpT0 = Date.now();
  try {
    const outcomes = [];
    try {
      const pst = await chrome.storage.local.get([FAS_EDIT_PENDING_KEY]);
      const pcounts = {};
      Object.keys(pst[FAS_EDIT_PENDING_KEY] || {}).forEach((k) => { const a = pst[FAS_EDIT_PENDING_KEY][k]; if (Array.isArray(a) && a.length) pcounts[k] = a.length; });
      fasT('info', 'pump_start', 'Price/stock edit pump started', { flow: 'edit', ctx: { queued: pcounts } });
    } catch (e) { /* ignore */ }
    const clBusy = new Set();
    for (;;) {
      const st = await chrome.storage.local.get([FAS_EDIT_PENDING_KEY]);
      const pending = st[FAS_EDIT_PENDING_KEY] || {};
      const clCanary = await fasClCanaryGet();
      const platform = FAS_EDIT_CORE.nextEditPlatform(pending, clBusy, CFG, clCanary, Date.now());
      fasClPriceEditsPausedNote(Array.isArray(pending.CRAIGSLIST) ? pending.CRAIGSLIST.length : 0, FAS_EDIT_CORE.clEditGate(CFG, clCanary, Date.now()));
      if (!platform) break;
      if (platform === 'CRAIGSLIST') {
        // Single-flight: never run a Craigslist edit while a Craigslist post / removal / renew is active. The entries stay queued (not failed).
        const gate = await fasClTryClaim('edit');
        if (!gate.ok) {
          clBusy.add(platform);
          outcomes.push('CRAIGSLIST:waiting_for_' + gate.heldBy);
          fasTOnce('cl_edit_wait', 10 * 60 * 1000, 'info', 'craigslist_busy', 'Craigslist price edits are waiting: ' + gate.reason + '. They run on their own when it finishes.', { platform: platform, flow: 'edit', ctx: { heldBy: gate.heldBy, queued: pending[platform].length } });
          continue;
        }
      }
      if (await fasPostQueueActive(platform)) {
        clBusy.add(platform);
        outcomes.push(platform + ':waiting_for_post_queue');
        fasTOnce('edit_wait_post_' + platform, 10 * 60 * 1000, 'info', 'edit_waiting_for_post_queue', platform + ' price edits are waiting for the posting queue in its tab to finish. They stay queued and run afterwards.', { platform: platform, flow: 'edit', ctx: { queued: pending[platform].length } });
        continue;
      }
      const entries = pending[platform];
      delete pending[platform];
      await chrome.storage.local.set({ [FAS_EDIT_PENDING_KEY]: pending });
      try { outcomes.push(platform + ':' + (await fasEditRunPlatform(platform, entries))); }
      catch (e) { outcomes.push(platform + ':error:' + String((e && e.message) || e).slice(0, 80)); fasT('error', 'run_exception', 'The ' + platform + ' edit run crashed: ' + String((e && e.message) || e).slice(0, 200), { platform: platform, flow: 'edit' }); await fasEditLogEntry('error', platform, null, 'run_exception', String((e && e.message) || e)); }
    }
    if (clBusy.size) setTimeout(() => { fasEditPumpDetached().catch(() => {}); }, 2 * 60 * 1000);   // best effort; the alarm tick re-enqueues and re-pumps regardless
    fasT('info', 'pump_end', 'Price/stock edit pump finished: ' + (outcomes.join(', ') || 'nothing queued'), { flow: 'edit', ctx: { outcomes: outcomes, ms: Date.now() - pumpT0 } });
    return outcomes.join(',') || 'nothing_queued';
  } finally {
    fasEditPumping = false;
  }
}

async function fasEditRunPlatform(platform, rawEntries) {
  const Core = FAS_EDIT_CORE;
  // 1.0.23 defensive second gate: even if something calls this directly, a paused Craigslist run starts nothing and confirms/fails nothing (no trivial-confirm either).
  // 2026-11-01: the same gate covers canary mode with today's one test edit already used.
  let clGate = null;
  if (platform === 'CRAIGSLIST') {
    clGate = Core.clEditGate(CFG, await fasClCanaryGet(), Date.now());
    if (!clGate.allowed) { fasClPriceEditsPausedNote(rawEntries.length, clGate); return clGate.mode === 'canary' ? 'canary_used_today' : 'paused_by_config'; }
  }
  if (await fasIsPlatformPaused(platform)) { fasTOnce('skip_paused_' + platform, 30 * 60 * 1000, 'info', 'run_skipped', platform + ' edits skipped: this marketplace is paused in the extension', { platform: platform, flow: 'edit', ctx: { reason: 'paused', queued: rawEntries.length } }); return 'paused'; }
  if (platform === 'FACEBOOK' && (await getPlatformUnavailable('FACEBOOK'))) { fasTOnce('skip_fbunavail', 30 * 60 * 1000, 'warn', 'run_skipped', 'Facebook edits skipped: the Facebook account is flagged unavailable', { platform: platform, flow: 'edit', ctx: { reason: 'account_unavailable', queued: rawEntries.length } }); return 'facebook_account_unavailable'; }
  const state = await fasEditGetState();
  const now = Date.now();
  const pb = state.platformBackoff[platform];
  if (pb && pb.until > now) { fasTOnce('skip_backoff_' + platform, 30 * 60 * 1000, 'info', 'platform_backoff', platform + ' edits are waiting out a backoff after an earlier block (until ' + new Date(pb.until).toISOString() + ')', { platform: platform, flow: 'edit', ctx: { until: pb.until, blocks: pb.count, queued: rawEntries.length } }); return 'platform_backoff_until_' + new Date(pb.until).toISOString(); }
  const all = rawEntries.map((r) => Core.normalizeEntry(r, platform)).filter((e) => Core.hasWork(e) || (e.id && !e.priceDrift));
  // Quantity-only drift on a one-unit-per-listing marketplace: nothing to write -- confirm so the drift clears, no tab needed.
  const trivial = all.filter((e) => !e.priceDrift && !Core.wantsQuantity(platform, e));
  for (const e of trivial.slice(0, 25)) {
    const c = await fasEditConfirm(platform, e);
    await fasEditLogEntry(c.ok ? 'info' : 'warn', platform, e, c.ok ? 'quantity_not_applicable' : 'confirm_failed', c.ok ? 'One unit per listing here; stock number acknowledged, nothing to edit' : 'Could not acknowledge stock: ' + (c.error || c.status));
  }
  // 1.0.66: Poshmark items whose edit Poshmark flagged (certify) and whose own Edit Listing form also failed stay held until the wanted price changes.
  let poshHeldIds = new Set();
  if (platform === 'POSHMARK') {
    try { poshHeldIds = await fasPoshEditHoldSync(all, now); } catch (e) { /* hold is best-effort */ }
    // Settled ones stay out of this run too: they are done, and the next poll no longer lists them.
    const poshSettled = new Set();
    try { if (poshHeldIds.size) for (const id of await fasPoshHeldSettle(all.filter((e) => poshHeldIds.has(e.id)), now)) poshSettled.add(id); } catch (e) { /* looked at again later */ }
    if (poshHeldIds.size > poshSettled.size) fasTOnce('skip_posh_hold', 30 * 60 * 1000, 'info', 'posh_edit_held', (poshHeldIds.size - poshSettled.size) + ' Poshmark edit(s) are held for you to confirm on Poshmark and are not retried automatically', { platform: platform, flow: 'edit', ctx: { held: poshHeldIds.size } });
  }
  if (platform === 'FACEBOOK' && (await fasFbShipTermsOnEdits())) Core.clearTermsWaits(state);
  else if (platform === 'FACEBOOK' && Core.adoptTermsWaits(state, platform, all, now)) await fasEditSaveState(state);
  const work = all.filter((e) => Core.hasWork(e) && (e.priceDrift || Core.wantsQuantity(platform, e))).filter((e) => !poshHeldIds.has(e.id)).filter((e) => Core.shouldAttempt(state.items[platform + ':' + e.id], now, e));
  if (!work.length) {
    if (trivial.length) fasT('info', 'stock_acknowledged', trivial.length + ' stock-only change(s) acknowledged on ' + platform + ' (one unit per listing, nothing to edit)', { platform: platform, flow: 'edit', ctx: { count: trivial.length } });
    else if (all.length) fasTOnce('skip_notdue_' + platform, 30 * 60 * 1000, 'info', 'run_skipped', platform + ': ' + all.length + ' item(s) queued but none are due yet (retry backoff)', { platform: platform, flow: 'edit', ctx: { queued: all.length } });
    return trivial.length ? 'acknowledged_' + trivial.length : 'nothing_due';
  }
  const stamps = Core.pruneHourly(state.hourly[platform], now);
  const allow = Core.allowance(platform, stamps, now);
  if (allow <= 0) { fasTOnce('skip_cap_' + platform, 30 * 60 * 1000, 'info', 'hourly_cap', platform + ' edits skipped: hourly safety cap reached (' + stamps.length + ' edits in the last hour)', { platform: platform, flow: 'edit', ctx: { editsLastHour: stamps.length, queued: work.length } }); return 'hourly_cap_reached'; }
  let batch = work.slice(0, clGate ? Math.min(allow, clGate.cap) : allow);
  let clCanaryRec = null;
  if (clGate && clGate.mode === 'canary') {
    const pick = Core.pickCanaryEntry(work);
    if (!pick) { fasTOnce('cl_canary_none', 60 * 60 * 1000, 'info', 'cl_canary_no_candidate', 'Craigslist canary: no queued item is a plain price change, nothing edited', { platform: platform, flow: 'edit', ctx: { queued: work.length } }); return 'canary_no_candidate'; }
    batch = [pick];
    clCanaryRec = await fasClCanaryStart(pick);
    fasT('info', 'cl_canary_start', 'Craigslist canary: editing ONE item, "' + String(pick.title || '').slice(0, 60) + '" to $' + Core.formatPrice(platform, pick.price) + (pick.remoteListingId ? ' (posting ' + pick.remoteListingId + ')' : ' (no saved posting id, title match)') + '; ' + (work.length - 1) + ' more wait for mode on', { platform: platform, flow: 'edit', itemId: pick.id, title: pick.title, ctx: { postingId: pick.remoteListingId || '', postingUrl: clCanaryRec.postingUrl, queued: work.length } });
  }
  fasT('info', 'platform_run_start', 'Starting ' + platform + ' edits: ' + batch.length + ' item(s)' + (work.length > batch.length ? ' (' + (work.length - batch.length) + ' more wait for the hourly cap)' : ''), { platform: platform, flow: 'edit', ctx: { items: batch.slice(0, 10).map((e) => ({ id: e.id, price: e.priceDrift ? e.price : null, qty: e.quantityDrift ? e.quantity : null, hasRemoteId: !!e.remoteListingId })) } });

  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const prevTabId = activeTabs && activeTabs[0] ? activeTabs[0].id : null;
  await fasEditCloseKeptTab();
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  await chrome.storage.local.set({ [FAS_EDIT_RUN_KEY]: { platform: platform, tabId: tab.id, prevTabId: prevTabId, startedAt: Date.now() } });
  const failures = [], termsWaits = [];
  let applied = 0, failed = 0, stopped = '';
  try {
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i];
      const key = platform + ':' + entry.id;
      // keep the lock fresh for long runs
      await chrome.storage.local.set({ [FAS_EDIT_RUN_KEY]: { platform: platform, tabId: tab.id, prevTabId: prevTabId, startedAt: Date.now() } });
      const itemT0 = Date.now();
      const res = await fasEditApplyItem(tab.id, platform, entry, state, (i + 1) + ' of ' + batch.length);
      let itemConfirmOk = null;
      stamps.push(Date.now());
      state.hourly[platform] = stamps;
      const diagRecord = { t: Date.now(), platform: platform, itemId: entry.id, title: String(entry.title || '').slice(0, 60), outcome: res.state, code: res.code || '', step: res.step || '', selector: res.selector || '', reason: res.reason || '', trail: res.trail, snapshots: res.diags, details: res.details };
      fasT(res.state === 'done' ? 'info' : 'warn', 'item_' + res.state, (res.state === 'done' ? 'Verified ' : 'Did not finish ') + 'edit of "' + String(entry.title || '').slice(0, 50) + '" on ' + platform + (entry.priceDrift ? ' (target $' + Core.formatPrice(platform, entry.price) + (res.scratch && res.scratch.oldPrice != null ? ', was $' + res.scratch.oldPrice : '') + ')' : '') + (res.code ? ': ' + res.code : ''), { platform: platform, flow: 'edit', itemId: entry.id, title: entry.title, ctx: { outcome: res.state, code: res.code, reason: res.reason, step: res.step, selector: res.selector, trail: res.trail, ms: Date.now() - itemT0, remoteId: res.scratch && res.scratch.remoteId, candidates: res.details && res.details.candidates } });
      // 1.0.83: multi-copy Poshmark editing is gone; only the item's own listing id is ever cached (never one a guard refused: remoteId null).
      if (res.scratch && !(res.scratch.copies && res.scratch.copies.length) && res.scratch.remoteId && /^[0-9a-z]+$/i.test(String(res.scratch.remoteId))) state.idCache[key] = String(res.scratch.remoteId);
      // 1.0.85: a listing the pre-save title guard refused is dropped from the cache too (it may have been cached by an earlier run).
      if (FAS_EDIT_TARGET_REFUSED_CODES.indexOf(res.code) !== -1) delete state.idCache[key];
      // 1.0.7 after-the-fact capture: the engine found (and, on 'done', verified) this item's live listing by
      // title; record its id on the backend (set-once, idempotent) so later edits go straight to it. Covers
      // Facebook (itemIdFound), Craigslist (postingId) and the platforms whose engine reports remoteId.
      // Fire-and-forget; never affects the edit result.
      if (res.state === 'done' && !entry.remoteListingId) {
        const sc = res.scratch || {};
        const found = sc.remoteId || sc.itemIdFound || sc.postingId || '';
        fasReportDiscoveredRemoteId(platform, entry.id, found, state);
      }

      // 1.0.66: Poshmark flagged the API save (certify) and the Edit Listing form path failed too -> hold this item+change (see FAS_POSH_EDIT_HOLD_KEY).
      // An edit that found the Craigslist posting deleted records it, so the item does not stay "listed" forever.
      if (platform === 'CRAIGSLIST' && res.code === 'listing_gone_on_dashboard' && self.FAS_CL_GUARD.deletedConfirmsRemoval(res.details, entry.remoteListingId, entry.title)) {
        const r = await apiFetch('/extension/items/' + encodeURIComponent(entry.id) + '/removed', { method: 'POST', body: { platform: 'CRAIGSLIST' } });
        if (r && r.ok) {
          delete state.items[key];
          fasT('info', 'edit_posting_deleted_recorded', 'Craigslist shows the posting for "' + String(entry.title || '').slice(0, 60) + '" as deleted, so FindA.Sale marked it as not listed there', { platform: platform, flow: 'edit', itemId: entry.id, title: entry.title, ctx: { ids: res.details.ids } });
          await fasEditAddDiag(platform, diagRecord);
          continue;
        }
      }
      // 1.0.110: the marketplace itself says the item's saved listing is gone (HTTP 410 / deleted). Record it so the edit is not queued again.
      // Sent as a verified "not found", which also keeps the auto queue from posting the item there again by itself: Mercari removed it, or
      // the organizer had it deleted, so putting it back is their call.
      if (res.code === 'listing_gone_on_marketplace' && res.details && res.details.goneId && String(res.details.goneId) === String(entry.remoteListingId)) {
        const r = await apiFetch('/extension/items/' + encodeURIComponent(entry.id) + '/removal-skipped', { method: 'POST', body: { reason: 'listing_not_found', platform: platform, confirmedGone: true, verifyOnly: true } });
        if (r && r.ok) {
          delete state.items[key];
          delete state.idCache[key];
          const label = Core.LABELS[platform] || platform;
          fasT('info', 'edit_listing_gone_recorded', '"' + String(entry.title || '').slice(0, 60) + '" is no longer on ' + label + ' (' + res.details.proof + '), so FindA.Sale marked it as not listed there and will not post it again by itself', { platform: platform, flow: 'edit', itemId: entry.id, title: entry.title, ctx: { goneId: res.details.goneId } });
          await fasEditLogEntry('warn', platform, entry, 'listing_gone', 'This listing no longer exists on ' + label + ', so it is marked as not listed there and its price is not retried. It is not posted again by itself.', { step: res.step });
          await fasEditAddDiag(platform, diagRecord);
          await fasEditSaveState(state);
          continue;
        }
      }
      let poshHoldNew = false;
      const poshHeld = FAS_EDIT_CORE.poshHoldEligible(platform, res);
      if (poshHeld) { try { poshHoldNew = await fasPoshEditHoldRecord(entry, res); delete state.items[key]; } catch (e) { /* best-effort */ } }
      if (res.state === 'done') {
        if (platform === 'POSHMARK') { try { await fasPoshEditHoldClear(entry.id); } catch (e) { /* best-effort */ } }
        const c = await fasEditConfirm(platform, entry, res.details && res.details.readBack ? Number(res.details.readBack.quantity) : undefined);
        itemConfirmOk = !!(c && c.ok);
        applied++;
        delete state.items[key];
        const rb = res.details && res.details.readBack ? ' (read back ' + JSON.stringify(res.details.readBack).slice(0, 80) + ')' : '';
        await fasEditLogEntry(c.ok ? 'info' : 'warn', platform, entry, c.ok ? 'applied' : 'applied_confirm_failed',
          'Price ' + (entry.priceDrift ? '$' + Core.formatPrice(platform, entry.price) : 'unchanged') + (Core.wantsQuantity(platform, entry) ? ', quantity ' + entry.quantity : '') + ' verified on the live listing' + rb + (res.scratch && res.scratch.fbTermsAccepted ? '. Facebook\'s Shipping Terms were accepted, as your setting says' : '') + (c.ok ? '' : '; backend confirm failed (' + (c.error || c.status) + ') and will be re-checked'), { step: 'verify' });
        if (res.details && res.details.collateral && res.details.collateral.length) await fasEditLogEntry('warn', platform, entry, 'collateral_change', 'Poshmark echoed different values after the save for: ' + res.details.collateral.join(', ') + ' -- check the listing', { step: 'verify' });
        if (res.details && res.details.quantityControl === false && Core.wantsQuantity(platform, entry)) await fasEditLogEntry('warn', platform, entry, 'no_quantity_control', 'Price applied; the Facebook edit form has no quantity control (single-unit listing), so quantity was left alone', { step: 'form' });
        await fasEditAddDiag(platform, diagRecord);
      } else if (poshHeld && res.state === 'fail') {
        failed++;
        await fasEditLogEntry('warn', platform, entry, 'poshmark_needs_confirm', 'Poshmark needs you to confirm this edit (it flagged the change as "' + String((res.scratch && res.scratch.apiFlagged) || 'flagged') + '" and its own Edit Listing form did not take it: ' + (res.reason || res.code) + '). It will not be retried automatically; change it on Poshmark yourself, or change the price here again.', { step: res.step, selector: res.selector });
        await fasEditAddDiag(platform, diagRecord);
        await fasEditForwardDiag(platform, diagRecord);
        if (poshHoldNew) { try { chrome.notifications.create('fasPoshEditHold', { type: 'basic', iconUrl: 'icon128.png', title: 'FindA.Sale needs you', message: 'Poshmark needs you to confirm this edit: "' + String(entry.title || 'an item').slice(0, 50) + '". It will not be retried automatically.', priority: 1 }); } catch (e) { /* best-effort */ } }
      } else if (res.state === 'blocked') {
        const cnt = ((state.platformBackoff[platform] && state.platformBackoff[platform].count) || 0) + 1;
        state.platformBackoff[platform] = { until: Date.now() + Core.backoffMs(cnt, Math.random()), count: cnt };
        stopped = res.code;
        fasT('warn', 'platform_backoff_set', platform + ' edits stopped for this run and backed off until ' + new Date(state.platformBackoff[platform].until).toISOString() + ' (' + res.code + ')', { platform: platform, flow: 'edit', ctx: { code: res.code, until: state.platformBackoff[platform].until, blocks: cnt, remaining: batch.length - i - 1 } });
        await fasEditLogEntry('error', platform, entry, res.code, 'Run stopped: ' + res.reason + '. ' + Core.LABELS[platform] + ' will not be touched again until ' + new Date(state.platformBackoff[platform].until).toLocaleTimeString() + '. Details were sent automatically.' + (FAS_EDIT_NEEDS_USER_CODES.indexOf(res.code) !== -1 ? ' This one needs you: the tab was left open for it.' : ' Nothing is needed from you.'), { step: res.step, selector: res.selector });
        await fasEditAddDiag(platform, diagRecord);
        await fasEditForwardDiag(platform, diagRecord);
        failures.push({ platform: platform, title: entry.title, reason: res.code === 'login_required' ? 'signed out, sign in to ' + Core.LABELS[platform] : res.code });
        break;
      } else {
        failed++;
        const prev = state.items[key];
        if (Core.isPriceRefused(res, entry)) {
          state.items[key] = Core.recordPriceRefused(entry, Date.now(), res.code + ':' + (res.reason || ''));
          await fasEditLogEntry('warn', platform, entry, res.code, (res.reason || '') + '. Not tried again unless the price here changes.', { step: res.step, selector: res.selector });
          await fasEditAddDiag(platform, diagRecord);
          await fasEditSaveState(state);
          if (i < batch.length - 1) await sleep(Core.jitterDelay(platform, Math.random()));
          continue;
        }
        if (res.code === Core.FB_TERMS_CODE) {
          state.items[key] = Core.recordTermsWait(entry, Date.now());
          await fasEditLogEntry('warn', platform, entry, res.code, Core.FB_TERMS_NEEDS_YOU + '. Turn on "Accept Facebook\'s Shipping Terms on my price changes" under More settings, or change this price on Facebook yourself.', { step: res.step, selector: res.selector });
          await fasEditAddDiag(platform, diagRecord);
          if (!prev || !prev.termsWait) termsWaits.push(entry.title);
          await fasEditSaveState(state);
          if (i < batch.length - 1) await sleep(Core.jitterDelay(platform, Math.random()));
          continue;
        }
        const next = Core.recordFailure(prev, Date.now(), Math.random(), res.code + ':' + (res.reason || ''));
        state.items[key] = next;
        await fasEditLogEntry('error', platform, entry, res.code || 'failed', (res.reason || '') + ' -- attempt ' + (next.parked ? Core.MAX_ATTEMPTS : next.attempts) + ', ' + (next.parked ? 'parked 24 h' : 'retry after ' + new Date(next.nextAt).toLocaleTimeString()) + '. Details were sent automatically; nothing is needed from you.', { step: res.step, selector: res.selector });
        await fasEditAddDiag(platform, diagRecord);
        await fasEditForwardDiag(platform, diagRecord);
        if (!prev || next.parked) failures.push({ platform: platform, title: entry.title, reason: (res.code || 'failed') + (res.selector ? ' at ' + String(res.selector).slice(0, 40) : ''), parked: !!next.parked });
      }
      if (clCanaryRec && clCanaryRec.itemId === entry.id) clCanaryRec = await fasClCanaryFinish(clCanaryRec, entry, res, itemConfirmOk);
      await fasEditSaveState(state);
      if (i < batch.length - 1) await sleep(Core.jitterDelay(platform, Math.random()));
    }
  } finally {
    await fasEditSaveState(state);
    await chrome.storage.local.remove([FAS_EDIT_RUN_KEY]);
    if (FAS_EDIT_NEEDS_USER_CODES.indexOf(stopped) !== -1) {
      // Needs the organizer (sign in / verify / change it by hand): leave this tab open on the page, in front, and say so.
      await chrome.storage.local.set({ [FAS_EDIT_KEPT_TAB_KEY]: tab.id });
      await new Promise((resolve) => chrome.tabs.update(tab.id, { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
      try { chrome.notifications.create('fasEditNeedsYou', { type: 'basic', iconUrl: 'icon128.png', title: 'FindA.Sale needs you', message: stopped === 'login_required' ? 'Sign in to ' + (Core.LABELS[platform] || platform) + ' in the open tab; edits will resume on their own.' : stopped === 'poshmark_flagged' ? 'Poshmark put a check on an automatic price change, even through its edit form. The tab is left open on it.' : 'The marketplace is asking for a verification check. Finish it in the open tab; edits resume on their own.', priority: 2 }); } catch (e) { /* best-effort */ }
    } else {
      if (prevTabId != null) await new Promise((resolve) => chrome.tabs.update(prevTabId, { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
      await new Promise((resolve) => chrome.tabs.remove(tab.id, () => { void chrome.runtime.lastError; resolve(); }));
    }
    await chrome.storage.local.set({ fasEditLastRun: { at: Date.now(), platform: platform, applied: applied, failed: failed, stopped: stopped } });
    fasEditNotifyFailures(failures);
    fasEditNotifyTermsWaits(termsWaits);
    fasT(failed || stopped ? 'warn' : 'info', 'platform_run_end', 'Finished ' + platform + ' edits: ' + applied + ' verified, ' + failed + ' failed' + (stopped ? ', stopped by ' + stopped : ''), { platform: platform, flow: 'edit', ctx: { applied: applied, failed: failed, stopped: stopped, items: batch.length } });
  }
  return 'applied_' + applied + '_failed_' + failed + (stopped ? '_stopped_' + stopped : '');
}


// ---- Poshmark shipping normalizer (2026-10-14, Patrick: "yes, set all Poshmark shipping to No Discount") -----------------------
// Finds the signed-in seller's published Poshmark listings whose shipping_discount_type is "free" and sets each to "No Discount"
// through the real edit form (fas-posh-shipping.js), verified by re-reading shipping_discount_type from the API. Serial, jittered,
// at most FAS_POSH_SHIP_PER_RUN per run, resumes on the next alarm tick; stops for 6 h on any block. Same consent toggle as the
// other silent automations (fasAutoRemoveMode === 'silent'). Result lines go to the popup "Price and stock sync" log.
// Switch off with chrome.storage.local fasPoshShipNoDiscount = false.
const FAS_POSH_SHIP_STATE_KEY = 'fasPoshShipState';   // { fails: { id: { n, until } }, backoffUntil, lastRun, lastCheck, more }
// 1.0.64: smaller per-cycle cap, a rolling 24 h cap on edit attempts, and a flat 24 h per-listing back-off after any failure
// (was 2 h, 4 h, ... -- a listing that kept failing verify was re-opened and Update-clicked many times a day).
const FAS_POSH_SHIP_PER_RUN = 4;
const FAS_POSH_SHIP_PER_DAY = 12;
const FAS_POSH_SHIP_FAIL_BACKOFF_MS = 24 * 3600 * 1000;
const FAS_POSH_SHIP_CHECK_EVERY_MS = 6 * 3600 * 1000;
let fasPoshShipRunning = false;

async function fasPoshShipRun(force) {
  if (fasPoshShipRunning || fasEditPumping) return 'busy';
  const cfg = await chrome.storage.local.get([FAS_POSH_SHIP_STATE_KEY, 'fasPoshShipNoDiscount', 'fasAutoRemoveMode']);
  if (cfg.fasPoshShipNoDiscount === false) return 'disabled';
  if (cfg.fasAutoRemoveMode === 'off' || cfg.fasAutoRemoveMode === 'notify') return 'mode_' + cfg.fasAutoRemoveMode;
  if (!(await fasEditRunLockFree())) return 'run_in_progress';
  if (await fasIsPlatformPaused('POSHMARK')) return 'paused';
  const st = cfg[FAS_POSH_SHIP_STATE_KEY] || {};
  st.fails = st.fails || {};
  const now = Date.now();
  if (!force && st.backoffUntil && st.backoffUntil > now) return 'backoff';
  if (!force && st.lastCheck && now - st.lastCheck < FAS_POSH_SHIP_CHECK_EVERY_MS && !st.more) return 'checked_recently';
  fasPoshShipRunning = true;
  const prevTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const prevTabId = prevTabs && prevTabs[0] ? prevTabs[0].id : null;
  const tab = await chrome.tabs.create({ url: 'https://poshmark.com/feed', active: true });
  const lock = () => chrome.storage.local.set({ [FAS_EDIT_RUN_KEY]: { platform: 'POSHMARK', tabId: tab.id, prevTabId: prevTabId, startedAt: Date.now() } });
  await lock();
  let fixed = 0, failed = 0, stopped = '';
  try {
    const run = async (func, args) => { const o = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: func, args: args || [] }); return o && o[0] ? o[0].result : null; };
    await fasEditWaitComplete(tab.id, 25000);
    const t = await tabsGet(tab.id);
    if (t && /\/(login|signup)/.test(t.url || '')) { st.backoffUntil = now + 6 * 3600 * 1000; return 'signed_out'; }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['fas-posh-shipping.js'] });
    const path = await run(() => self.FAS_POSH_SHIP.closetPath());
    if (!path) { st.backoffUntil = now + 3600 * 1000; return 'closet_link_not_found'; }
    await fasEditNavigate(tab.id, 'https://poshmark.com' + path);
    await fasEditWaitComplete(tab.id, 25000);
    await sleep(2500);
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['fas-posh-shipping.js'] });
    const scan = await run(() => self.FAS_POSH_SHIP.collect());
    if (!scan) return 'scan_failed';
    if (scan.blocked) { st.backoffUntil = Date.now() + 6 * 3600 * 1000; await fasEditLogEntry('error', 'POSHMARK', null, scan.blocked, 'Shipping check stopped: Poshmark answered ' + scan.blocked + '. Will not touch Poshmark again for 6 hours.'); return 'blocked_' + scan.blocked; }
    st.lastCheck = Date.now();
    // 1.0.64: r.nd comes from seller_shipping_discount.discount_amount (fas-posh-shipping.js shipState). shipping_discount_type reads
    // "free" on every listing, including ones already on No Discount, so it is never used to decide.
    const rows = scan.rows || [];
    const unknown = rows.filter((r) => r.status === 'published' && r.nd === 'unknown').length;
    const free = rows.filter((r) => r.status === 'published' && r.nd === 'discounted' && !(st.fails[r.id] && st.fails[r.id].until > Date.now()));
    const dayStart = st.day && st.day.start && Date.now() - st.day.start < 24 * 3600 * 1000 ? st.day.start : Date.now();
    st.day = { start: dayStart, n: dayStart === (st.day && st.day.start) ? (st.day.n || 0) : 0 };
    const room = Math.max(0, Math.min(FAS_POSH_SHIP_PER_RUN, FAS_POSH_SHIP_PER_DAY - st.day.n));
    st.more = free.length > room && room > 0;
    await fasEditLogEntry('info', 'POSHMARK', null, 'shipping_scan', 'Closet scan: ' + rows.length + ' listings read, ' + free.length + ' with a seller-paid shipping discount' + (unknown ? ', ' + unknown + ' unreadable (left alone)' : '') + (free.length ? (room ? ' -- changing up to ' + room + ' to No Discount' : ' -- daily limit reached, resuming tomorrow') : ''));
    for (const r of free.slice(0, room)) {
      st.day.n++;
      await lock();
      let scratch = {}; let res = null; let errs = 0;
      await fasEditNavigate(tab.id, 'https://poshmark.com/edit-listing/' + r.id);
      for (let i = 0; i < 12; i++) {
        await fasEditWaitComplete(tab.id, 25000);
        const tb = await tabsGet(tab.id);
        if (!tb) { res = { state: 'fail', code: 'tab_closed', reason: 'tab closed' }; break; }
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['fas-posh-shipping.js'] });
          // 1.0.63: pass the whole scratch (finish clicks, picked value, re-read flag) so the verify step can report what happened.
          const o = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (c) => self.FAS_POSH_SHIP.step(c), args: [Object.assign({}, scratch, { id: r.id, phase: scratch.phase || '' })] });
          const x = o && o[0] ? o[0].result : null;
          if (!x) { if (++errs > 3) { res = { state: 'fail', code: 'no_result', reason: 'engine returned nothing' }; break; } await sleep(1300); continue; }
          if (x.scratch) scratch = Object.assign({}, scratch, x.scratch);
          if (x.state === 'done' || x.state === 'fail' || x.state === 'blocked') { res = x; break; }
          if (x.state === 'goto') { await sleep(600 + Math.random() * 600); await fasEditNavigate(tab.id, x.url); continue; }
          await sleep(Math.max(800, Math.min(x.delayMs || 1000, 8000)));
        } catch (e) { if (++errs > 3) { res = { state: 'fail', code: 'inject_failed', reason: String((e && e.message) || e).slice(0, 120) }; break; } await sleep(1300); }
      }
      if (!res) res = { state: 'fail', code: 'too_many_steps', reason: 'no verified result' };
      const entry = { id: r.id, title: r.title };
      if (res.state === 'done' && res.details && res.details.already) { delete st.fails[r.id]; }
      else if (res.state === 'done') { fixed++; delete st.fails[r.id]; await fasEditLogEntry('info', 'POSHMARK', entry, 'shipping_fixed', 'Shipping set to No Discount (verified on Poshmark)'); }
      else if (res.state === 'blocked') { stopped = res.code; st.backoffUntil = Date.now() + 6 * 3600 * 1000; await fasEditLogEntry('error', 'POSHMARK', entry, res.code, 'Shipping fix stopped: ' + res.reason + '. Will not touch Poshmark for 6 hours.'); break; }
      else { failed++; const f = st.fails[r.id] || { n: 0 }; f.n++; f.until = Date.now() + FAS_POSH_SHIP_FAIL_BACKOFF_MS; st.fails[r.id] = f; await fasEditLogEntry('error', 'POSHMARK', entry, res.code || 'failed', 'Shipping fix failed: ' + (res.reason || '') + ' (attempt ' + f.n + ', not retried for 24 hours)', { step: 'shipping', diag: res.diag }); }
      await chrome.storage.local.set({ [FAS_POSH_SHIP_STATE_KEY]: st });
      await sleep(4000 + Math.random() * 5000);
    }
    return 'fixed_' + fixed + '_failed_' + failed + (stopped ? '_stopped_' + stopped : '');
  } finally {
    st.lastRun = Date.now();
    await chrome.storage.local.set({ [FAS_POSH_SHIP_STATE_KEY]: st });
    await chrome.storage.local.remove([FAS_EDIT_RUN_KEY]);
    if (stopped === 'poshmark_flagged') {
      // 1.0.63: a certify / verification prompt after Update is for the person: leave the tab open on it (Patrick's rule:
      // flagged Poshmark items hold for the seller), and say so. The 6 h back-off above keeps automation off Poshmark.
      try { chrome.notifications.create('fasPoshShipNeedsYou', { type: 'basic', iconUrl: 'icon128.png', title: 'FindA.Sale needs you', message: 'Poshmark asked for a check while changing a listing to No Discount shipping. The tab is left open on it.', priority: 2 }); } catch (e) { /* best-effort */ }
    } else {
      if (prevTabId != null) await new Promise((resolve) => chrome.tabs.update(prevTabId, { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
      await new Promise((resolve) => chrome.tabs.remove(tab.id, () => { void chrome.runtime.lastError; resolve(); }));
    }
    fasPoshShipRunning = false;
  }
}
function fasPoshShipRunDetached(force) {
  fasPoshShipRun(force).then((o) => chrome.storage.local.set({ fasPoshShipLastOutcome: o, fasPoshShipLastAt: Date.now() }),
    (e) => chrome.storage.local.set({ fasPoshShipLastOutcome: 'error:' + String((e && e.message) || e), fasPoshShipLastAt: Date.now() })).catch(() => {});
}

// ---- Mercari background price-push (S-EXT-MERCARI-PRICE-PUSH, 2026-09-27, Patrick-approved --
// see claude_docs/decisions-log.md same date). Bounded by getPriceSyncQueue's own MERCARI filter
// (id-first-only, requires a captured remoteListingId) and by markdownCycleCron.ts being the only
// thing that re-stamps Item.priceUpdatedAt on an already-live item -- in practice this queue only
// ever fills on a markdown-tier transition, at most twice per item's whole lifetime. Mirrors the
// proven silentCrossPlatformRemovalInProgress/openSilentCrossPlatformRemovalTab/
// finishSilentCrossPlatformRemoval tab-lifecycle pattern above, kept as its own standalone
// mechanism (separate storage keys, no shared backoff/stall state with the removal feature) so a
// stall or bug in one can never block or corrupt the other.
const FAS_MERCARI_PRICE_PUSH_MAX_MS = 10 * 60 * 1000; // a run not finished in 10 min is treated as dead, same bound as removal

async function mercariPricePushInProgress() {
  const st = await chrome.storage.local.get(['fasMercariPricePushTabId', 'fasMercariPricePushStartedAt']);
  const tabId = st.fasMercariPricePushTabId || null;
  if (!tabId) return false;
  if (Date.now() - (st.fasMercariPricePushStartedAt || 0) > FAS_MERCARI_PRICE_PUSH_MAX_MS) {
    await chrome.storage.local.remove(['fasMercariPricePushTabId', 'fasMercariPricePushPrevTabId', 'fasMercariPricePushStartedAt']);
    console.warn('[FAS Mercari price-push] prior run timed out with no report -- clearing so the next poll can retry.');
    return false;
  }
  const tab = await tabsGet(tabId);
  if (!tab) {
    await chrome.storage.local.remove(['fasMercariPricePushTabId', 'fasMercariPricePushPrevTabId', 'fasMercariPricePushStartedAt']);
    return false;
  }
  return true;
}

async function openMercariPricePushTab(firstItem) {
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const prevTabId = activeTabs && activeTabs[0] ? activeTabs[0].id : null;
  const tab = await chrome.tabs.create({ url: CFG.MERC_EDIT_URL_PREFIX + firstItem.remoteListingId + '/', active: true });
  await chrome.storage.local.set({ fasMercariPricePushTabId: tab.id, fasMercariPricePushPrevTabId: prevTabId, fasMercariPricePushStartedAt: Date.now() });
}

async function finishMercariPricePush() {
  const st = await chrome.storage.local.get(['fasMercariPricePushTabId', 'fasMercariPricePushPrevTabId']);
  await chrome.storage.local.remove(['fasMercariPricePushTabId', 'fasMercariPricePushPrevTabId', 'fasMercariPricePushStartedAt']);
  if (st.fasMercariPricePushPrevTabId != null) {
    await new Promise((resolve) => chrome.tabs.update(st.fasMercariPricePushPrevTabId, { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
  }
  if (st.fasMercariPricePushTabId != null) {
    await new Promise((resolve) => chrome.tabs.remove(st.fasMercariPricePushTabId, () => { void chrome.runtime.lastError; resolve(); }));
  }
}

async function startMercariPricePush(items) {
  if (await mercariPricePushInProgress()) return 'skipped_in_progress';
  await chrome.storage.local.set({ fasMercariPricePushQueue: items, fasMercariPricePushIndex: 0 });
  await openMercariPricePushTab(items[0]);
  return 'started:' + items.length;
}

// Called when advancing the queue (mercariPricePushCompleted/mercariPricePushFailed handlers
// below) -- navigates the SAME tab to the next queued item's edit page (never opens a second
// tab), or finishes the run when the queue is exhausted. Same pacing-before-navigate rationale as
// advanceAndContinueCrossPlatformRemoval above (marketplace bot-detection risk).
async function advanceMercariPricePush(tabId) {
  const st = await chrome.storage.local.get(['fasMercariPricePushQueue', 'fasMercariPricePushIndex']);
  const next = (st.fasMercariPricePushIndex || 0) + 1;
  await chrome.storage.local.set({ fasMercariPricePushIndex: next });
  const queue = st.fasMercariPricePushQueue || [];
  const nextItem = queue[next] || null;
  if (nextItem && tabId != null) {
    await sleep(1500 + Math.random() * 1500);
    await new Promise((resolve) => chrome.tabs.update(tabId, { url: CFG.MERC_EDIT_URL_PREFIX + nextItem.remoteListingId + '/' }, () => { void chrome.runtime.lastError; resolve(); }));
  } else if (!nextItem) {
    await finishMercariPricePush();
  }
  return { ok: true, next: !!nextItem, index: next, total: queue.length };
}

// (2026-07-26) Items the backend has given up retrying (see MAX_REMOVAL_SKIP_ATTEMPTS in
// extensionController.ts) come back separately as needsManualReview instead of items -- notify
// about them ONCE per distinct set, not every ~20-min cycle, so a permanently-unmatchable item
// degrades to "one notification, then quiet" instead of reproducing the exact same infinite-
// error-spam bug this whole fix is closing, just moved one level up.
async function notifyManualReviewIfNew(needsManualReview) {
  if (!needsManualReview || !needsManualReview.length) return;
  const ids = needsManualReview.map((i) => i.id).sort().join(',');
  const { fasLastNotifiedManualReviewIds = '' } = await chrome.storage.local.get(['fasLastNotifiedManualReviewIds']);
  if (ids === fasLastNotifiedManualReviewIds) return; // same stuck set as last time -- already told Patrick
  await chrome.storage.local.set({ fasLastNotifiedManualReviewIds: ids });
  chrome.notifications.create('fasNeedsManualReview', {
    type: 'basic',
    iconUrl: 'icon128.png',
    title: 'FindA.Sale',
    message: (needsManualReview.length === 1
      ? '1 item couldn\'t be auto-removed from a marketplace after multiple tries'
      : needsManualReview.length + ' items couldn\'t be auto-removed from a marketplace after multiple tries') +
      ' -- remove manually: ' + needsManualReview.map((i) => i.title).join(', '),
    priority: 1
  });
}

// ---- Cross-platform auto-remove-on-sale-elsewhere (S-EXT-CROSS-PLATFORM-AUTOREMOVE, 2026-08-22) ----
// Patrick, explicit directive: "it must be built for all of them, that's part of the extension."
// Extends the existing Facebook-only sold-elsewhere auto-removal (checkPendingRemovals/
// fas-remove.js) to Poshmark, Mercari, Vinted, Grailed, and Gumtree Australia. Facebook's own
// code path above is completely unchanged -- this is a parallel, additive mechanism.
//
// CRAIGSLIST SCOPE NOTE (why it is not included here -- flagged, not silently dropped): Craigslist
// has no persistent logged-in "my postings" page the way every other platform does -- postings
// are managed via a unique link emailed at post time. fas-remove.js's own renewal-scope comment
// already flagged this exact gap for renewal ("the account page's manage-postings links resisted
// a plain DOM query when checked live"). Automating removal would need that manage-link captured
// and stored per-item at POST time (fas-craigslist.js does not currently do this) -- a real
// data-model addition, not just a new DOM script. Needs a Patrick/Architect decision on whether to
// add that field before Craigslist can be included.
//
// CODE-ONLY / UNVERIFIED (consistent with how every other new-platform integration in this
// extension started, e.g. fas-poshmark.js's original file header): none of the 5 platforms below
// have had this removal flow confirmed against a real sold item yet (no sold inventory exists on
// any of them to test against as of this dispatch). Each platform's own removal content-script
// function is built defensively (single-confident-title-match only, never guesses which listing
// to remove, skips and reports rather than acting on ambiguity) -- but the actual DOM selectors
// for "find this listing" and "remove/delete it" on each platform's real management page are
// UNVERIFIED until tested live against a genuine sold item.
const FAS_PLATFORM_LABEL = {
  POSHMARK: 'Poshmark', MERCARI: 'Mercari', VINTED: 'Vinted', GRAILED: 'Grailed', GUMTREE_AU: 'Gumtree Australia',
  CRAIGSLIST: 'Craigslist',
};
const FAS_CROSS_PLATFORM_REMOVAL_CONFIG = {
  POSHMARK: { manageUrlKey: 'POSH_MANAGE_URL', queueKey: 'fasPoshmarkRemovalQueue', indexKey: 'fasPoshmarkRemovalIndex', tabIdKey: 'fasPoshmarkRemovalTabId', prevTabIdKey: 'fasPoshmarkRemovalPrevTabId', startedAtKey: 'fasPoshmarkRemovalStartedAt' },
  MERCARI: { manageUrlKey: 'MERC_MANAGE_URL', queueKey: 'fasMercariRemovalQueue', indexKey: 'fasMercariRemovalIndex', tabIdKey: 'fasMercariRemovalTabId', prevTabIdKey: 'fasMercariRemovalPrevTabId', startedAtKey: 'fasMercariRemovalStartedAt' },
  VINTED: { manageUrlKey: 'VINTED_MANAGE_URL', queueKey: 'fasVintedRemovalQueue', indexKey: 'fasVintedRemovalIndex', tabIdKey: 'fasVintedRemovalTabId', prevTabIdKey: 'fasVintedRemovalPrevTabId', startedAtKey: 'fasVintedRemovalStartedAt' },
  GRAILED: { manageUrlKey: 'GRAILED_MANAGE_URL', queueKey: 'fasGrailedRemovalQueue', indexKey: 'fasGrailedRemovalIndex', tabIdKey: 'fasGrailedRemovalTabId', prevTabIdKey: 'fasGrailedRemovalPrevTabId', startedAtKey: 'fasGrailedRemovalStartedAt' },
  GUMTREE_AU: { manageUrlKey: 'GUMTREE_AU_MANAGE_URL', queueKey: 'fasGumtreeAuRemovalQueue', indexKey: 'fasGumtreeAuRemovalIndex', tabIdKey: 'fasGumtreeAuRemovalTabId', prevTabIdKey: 'fasGumtreeAuRemovalPrevTabId', startedAtKey: 'fasGumtreeAuRemovalStartedAt' },
  // Added 2026-08-22 -- Patrick confirmed https://www.craigslist.org/account lists every
  // posting, removing the earlier data-model blocker (no manage-link was being captured per
  // posting). FACEBOOK intentionally stays out of this generic map -- it keeps its own
  // dedicated, mature removal path (fas-remove.js + the silentRemovalInProgress/
  // openSilentRemovalTab/finishSilentRemoval functions above), unchanged by this feature.
  CRAIGSLIST: { manageUrlKey: 'CRAIG_MANAGE_URL', queueKey: 'fasCraigslistRemovalQueue', indexKey: 'fasCraigslistRemovalIndex', tabIdKey: 'fasCraigslistRemovalTabId', prevTabIdKey: 'fasCraigslistRemovalPrevTabId', startedAtKey: 'fasCraigslistRemovalStartedAt' },
};

// Mirrors silentRemovalInProgress/openSilentRemovalTab/finishSilentRemoval above exactly (same
// proven tab-lifecycle design: foregrounded tab, remember+restore the organizer's previous tab,
// self-heal if the tab was closed or the run went stale) -- parameterized by platform instead of
// hardcoded to Facebook.
async function silentCrossPlatformRemovalInProgress(platform) {
  const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform];
  const st = await chrome.storage.local.get([cfg.tabIdKey, cfg.startedAtKey]);
  const tabId = st[cfg.tabIdKey] || null;
  if (!tabId) return false;
  // S-EXT-FB-ACCOUNT-UNAVAILABLE: a run that ends here never reported back -- count it (see
  // noteStalledRemovalRun) so a platform whose page never loads backs off instead of looping.
  if (Date.now() - (st[cfg.startedAtKey] || 0) > FAS_REMOVAL_MAX_MS) {
    await chrome.storage.local.remove([cfg.tabIdKey, cfg.prevTabIdKey, cfg.startedAtKey]);
    await noteStalledRemovalRun(platform, 'timed_out_no_report');
    return false;
  }
  const tab = await tabsGet(tabId);
  if (!tab) { await chrome.storage.local.remove([cfg.tabIdKey, cfg.prevTabIdKey, cfg.startedAtKey]); await noteStalledRemovalRun(platform, 'tab_closed_no_report'); return false; }
  return true;
}

async function openSilentCrossPlatformRemovalTab(platform) {
  const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform];
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const prevTabId = activeTabs && activeTabs[0] ? activeTabs[0].id : null;
  const tab = await chrome.tabs.create({ url: CFG[cfg.manageUrlKey], active: true });
  await chrome.storage.local.set({ [cfg.tabIdKey]: tab.id, [cfg.prevTabIdKey]: prevTabId, [cfg.startedAtKey]: Date.now() });
}

async function finishSilentCrossPlatformRemoval(platform) {
  const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform];
  const st = await chrome.storage.local.get([cfg.tabIdKey, cfg.prevTabIdKey]);
  await chrome.storage.local.remove([cfg.tabIdKey, cfg.prevTabIdKey, cfg.startedAtKey]);
  if (st[cfg.prevTabIdKey] != null) {
    await new Promise((resolve) => chrome.tabs.update(st[cfg.prevTabIdKey], { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
  }
  if (st[cfg.tabIdKey] != null) {
    await new Promise((resolve) => chrome.tabs.remove(st[cfg.tabIdKey], () => { void chrome.runtime.lastError; resolve(); }));
  }
}

// S-EXT-REMOVAL-BACKGROUND-OWNED-TRANSITION (2026-09-04): shared terminal transition for every
// cross-platform removal outcome (deleted / permanently skipped / gave up after N failed
// attempts). Lives here rather than in each content script because the marketplace navigates the
// tab away immediately after a successful delete, tearing down the content script's execution
// context before it can advance the queue -- the confirmed root cause of a deleted listing being
// re-served on the next load and then reported as "no confident match" (live user report).
// background.js is a persistent worker, so it can always finish the transition.
async function advanceAndContinueCrossPlatformRemoval(platform, tabId, continueUrl) {
  const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform];
  if (!cfg) return { ok: false, error: 'unknown_platform' };
  const st = await chrome.storage.local.get([cfg.queueKey, cfg.indexKey]);
  const next = (st[cfg.indexKey] || 0) + 1;
  await chrome.storage.local.set({ [cfg.indexKey]: next });
  const queue = st[cfg.queueKey] || [];
  const nextItem = queue[next] || null;
  if (nextItem && tabId != null) {
    // Pacing between automated navigations -- marketplace bot-detection risk, same rationale as
    // the humanPause calls the content scripts already use.
    await sleep(1500 + Math.random() * 1500);
    await new Promise((resolve) => chrome.tabs.update(tabId, { url: continueUrl || CFG[cfg.manageUrlKey] }, () => { void chrome.runtime.lastError; resolve(); }));
  } else if (!nextItem) {
    await finishSilentCrossPlatformRemoval(platform);
  }
  return { ok: true, next: !!nextItem, index: next, total: queue.length };
}

// Bounded retry accounting for TRANSIENT removal failures (e.g. the confirm modal never
// hydrated). Without a cap, a deterministically-failing item blocks its whole platform queue
// forever, because the transient-failure path deliberately does not advance.
const FAS_REMOVAL_MAX_ATTEMPTS = 3;
const FAS_REMOVAL_DEFER_MS = 20 * 60 * 1000;   // 1.0.22: how long an item is left alone after 'tab_not_visible' (not counted as an attempt)
async function bumpRemovalAttempt(platform, itemId) {
  const { fasRemovalAttempts = {} } = await chrome.storage.local.get(['fasRemovalAttempts']);
  const key = platform + ':' + itemId;
  const n = (fasRemovalAttempts[key] || 0) + 1;
  fasRemovalAttempts[key] = n;
  await chrome.storage.local.set({ fasRemovalAttempts });
  return n;
}
async function clearRemovalAttempt(platform, itemId) {
  const { fasRemovalAttempts = {} } = await chrome.storage.local.get(['fasRemovalAttempts']);
  delete fasRemovalAttempts[platform + ':' + itemId];
  await chrome.storage.local.set({ fasRemovalAttempts });
}

// Second line of defence for S-EXT-REMOVAL-REPORT-NOT-IDEMPOTENT (the backend now dedupes too).
// A content script that re-fires a delete report in a tight loop must not reach the network at
// all. Keyed per platform+item, with a short window -- long enough to swallow a runaway loop,
// far shorter than any legitimate re-removal of the same item after a genuine relist.
const FAS_REMOVAL_REPORT_DEDUPE_MS = 60 * 1000;
async function removalReportIsDuplicate(platform, itemId) {
  const { fasRecentRemovalReports = {} } = await chrome.storage.local.get(['fasRecentRemovalReports']);
  const key = platform + ':' + itemId;
  const now = Date.now();
  if (fasRecentRemovalReports[key] && now - fasRecentRemovalReports[key] < FAS_REMOVAL_REPORT_DEDUPE_MS) return true;
  // Opportunistically drop entries well past the window so this map cannot grow without bound.
  for (const k of Object.keys(fasRecentRemovalReports)) {
    if (now - fasRecentRemovalReports[k] > FAS_REMOVAL_REPORT_DEDUPE_MS * 10) delete fasRecentRemovalReports[k];
  }
  fasRecentRemovalReports[key] = now;
  await chrome.storage.local.set({ fasRecentRemovalReports });
  return false;
}

// Called from checkPendingRemovals once per poll, right after the existing Facebook-specific
// logic (unchanged) has run. `pendingItems` is the SAME array already fetched from
// /extension/pending-removals -- now platform-aware (each item carries a `platforms` array, see
// extensionController.ts getPendingRemovals' same-session fix) -- so no extra API call is needed
// here to route each item to the right platform(s).
async function checkCrossPlatformRemovals(pendingItems, opts) {
  const stored = await chrome.storage.local.get(['fasAutoRemoveMode']);
  // An organizer-initiated Resync runs its checks silently even in "Notify me" mode (it is a repair
  // the organizer just asked for), but never overrides an explicit "Off".
  const fasAutoRemoveMode = (opts && opts.forceSilent && (stored.fasAutoRemoveMode || 'silent') !== 'off') ? 'silent' : (stored.fasAutoRemoveMode || 'silent');
  if (fasAutoRemoveMode === 'off') return 'off';
  const outcomes = [];
  const pausedForRemoval = await fasGetPausedPlatforms();
  for (const platform of Object.keys(FAS_CROSS_PLATFORM_REMOVAL_CONFIG)) {
    // Per-marketplace pause: no queue, no tab, no backoff bookkeeping for a paused platform.
    if (pausedForRemoval.indexOf(platform) !== -1) { outcomes.push(platform + ':paused'); continue; }
    const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform];
    const deferredMap = (await chrome.storage.local.get(['fasRemovalDeferred'])).fasRemovalDeferred || {};
    const itemsForPlatform = pendingItems.filter((i) => Array.isArray(i.platforms) && i.platforms.includes(platform) && !(deferredMap[platform + ':' + i.id] > Date.now()));
    if (!itemsForPlatform.length) continue;
    // SECURITY FIX 2026-09-22 (F2, hacker+architect review of Vinted auto-removal): notify mode
    // now ALSO records a dedicated removal tab id (on notification click, see onClicked below),
    // so the in-progress guard applies in both modes -- otherwise a poll mid-run would reset this
    // platform's queue index to 0 underneath a removal the organizer already approved.
    if (await silentCrossPlatformRemovalInProgress(platform)) {
      fasTOnce('rm_inprog_' + platform, 30 * 60 * 1000, 'info', 'removal_skipped', platform + ' removals skipped: a removal run is already in progress', { platform: platform, flow: 'remove', ctx: { pending: itemsForPlatform.length } });
      outcomes.push(platform + ':skipped_in_progress');
      continue;
    }
    // S-EXT-FB-ACCOUNT-UNAVAILABLE: repeated runs that never reported back -> back off this
    // platform only; the loop still continues with every other platform.
    const backoffUntil = await removalRunBackoffUntil(platform);
    if (backoffUntil) {
      fasTOnce('rm_backoff_' + platform, 30 * 60 * 1000, 'warn', 'removal_backoff', platform + ' removals are backing off after earlier runs never reported back', { platform: platform, flow: 'remove', ctx: { until: backoffUntil, pending: itemsForPlatform.length } });
      outcomes.push(platform + ':stalled_backoff');
      continue;
    }
    await chrome.storage.local.set({ [cfg.queueKey]: itemsForPlatform, [cfg.indexKey]: 0, ['fasRemovalFetchedAt_' + platform]: Date.now() });
    if (fasAutoRemoveMode === 'silent') {
      // SAFETY FIX 2026-09-04 (S-EXT-CROSSPLATFORM-REMOVAL-TAB-BURST, precautionary -- Patrick
      // live report of a runaway burst of background.js console activity, several messages/sec,
      // sustained even while idle; exact trigger not confirmed live since the console cleared
      // before it could be captured, but this loop is the strongest concrete candidate found on
      // code review: it iterates every platform in ONE call with zero delay between iterations,
      // and in silent mode opens a brand-new active tab per platform that has pending items --
      // today's getPendingRemovals fix (S-EXT-GETPENDINGREMOVALS-CROSS-PLATFORM-MASKING) likely
      // unmasked a real backlog across MULTIPLE platforms at once, not just Poshmark, so this loop
      // could open several tabs within about a second of each other, each then running its own
      // removal flow independently and concurrently -- consistent with what was observed. Added
      // defensively regardless of exact root cause, since opening several automated tabs back to
      // back with zero pacing is a real risk on its own (marketplace bot-detection).
      if (outcomes.length) await sleep(3000 + Math.random() * 2000);
      if (platform === 'CRAIGSLIST') {
        const clGate = await fasClTryClaim('removal');
        if (!clGate.ok) {
          fasTOnce('cl_rm_wait', 10 * 60 * 1000, 'info', 'craigslist_busy', 'Craigslist removals are waiting: ' + clGate.reason + '. They run on the next check.', { platform: platform, flow: 'remove', ctx: { heldBy: clGate.heldBy, pending: itemsForPlatform.length } });
          outcomes.push(platform + ':waiting_for_' + clGate.heldBy);
          continue;
        }
      }
      await openSilentCrossPlatformRemovalTab(platform);
      // 2026-10-17: the text and ctx carry the REAL reason per item (was "sold/ended" for every batch, which mislabelled a Vivitar flash that was taken down for POLICY_INELIGIBLE). policyReason is the matched rule text.
      const rr = self.FAS_REMOVAL_REASON;
      fasT('info', 'removal_started', rr.headline(itemsForPlatform, platform), { platform: platform, flow: 'remove', ctx: { count: itemsForPlatform.length, reasons: rr.counts(itemsForPlatform), items: rr.itemsCtx(itemsForPlatform, platform, 10) } });
      outcomes.push(platform + ':silent_removal_started:' + itemsForPlatform.length);
    } else {
      // S-COMPLIANCE-STALE-PUBLISHED-DOT (2026-09-28) + item-delete-cross-marketplace-removal
      // (2026-09-28): same reason-aware wording as buildRemovalNotificationMessage above -- items
      // may need removal because a marketplace policy now blocks them, because the FindA.Sale
      // item they belonged to was deleted, or because they sold elsewhere. describeRemovalReasons
      // (below) is the shared helper both call sites use so a new reason only needs adding there.
      const reasonSummaryForPlatform = describeRemovalReasons(itemsForPlatform);
      const crossPlatformMessage = itemsForPlatform.length === 1
        ? '1 item needs removal from ' + FAS_PLATFORM_LABEL[platform] + ' (' + reasonSummaryForPlatform.summary + ') \u2014 remove it?'
        : itemsForPlatform.length + ' items need removal from ' + FAS_PLATFORM_LABEL[platform] +
          ' (' + reasonSummaryForPlatform.summary + ') \u2014 remove them?';
      chrome.notifications.create('fasPendingRemovals_' + platform, {
        type: 'basic',
        iconUrl: 'icon128.png',
        title: 'FindA.Sale',
        message: crossPlatformMessage,
        priority: 1
      });
      outcomes.push(platform + ':notified:' + itemsForPlatform.length);
    }
  }
  return outcomes.join(',') || 'no_items';
}

// Builds the 'fasPendingRemovals' notification body for checkPendingRemovals below. Split out
// because the message now has three distinct cases (removals only, sold-checks only, or both at
// once) instead of the original single case -- see the 2026-08-05 sold-detection note there.
// UPDATED 2026-09-28 (S-COMPLIANCE-STALE-PUBLISHED-DOT companion): `removalItems` replaces the
// old plain `removalCount` -- getPendingRemovals now also returns items whose listing needs to
// come down because a marketplace policy rule now blocks it (reason: 'POLICY_INELIGIBLE'), not
// only because the item sold elsewhere (reason: 'SOLD_ELSEWHERE'). Telling Patrick "sold
// elsewhere" for a policy takedown (e.g. the dagger/currency-note incident that got the Facebook
// account flagged) would be actively misleading, so the message now reflects which reason(s) are
// actually in this batch. Items with no `reason` field (older cached response shape) are treated
// as SOLD_ELSEWHERE, matching every prior release's behavior.
// Shared by buildRemovalNotificationMessage (Facebook) and checkCrossPlatformRemovals'
// per-platform notify block above -- one place to teach a new getPendingRemovals `reason` value
// to both. Items with no `reason` field (older cached response shape) are treated as
// SOLD_ELSEWHERE, matching every prior release's behavior.
function describeRemovalReasons(removalItems) {
  // 2026-10-17: delegates to FAS_REMOVAL_REASON so UNPUBLISHED and RESYNC_VERIFY are named too (they used to fall into "sold elsewhere").
  const rr = self.FAS_REMOVAL_REASON;
  return { counts: rr.counts(removalItems), summary: rr.summary(removalItems) };
}

// Builds the 'fasPendingRemovals' notification body for checkPendingRemovals below. Split out
// because the message now has three distinct cases (removals only, sold-checks only, or both at
// once) instead of the original single case -- see the 2026-08-05 sold-detection note there.
// UPDATED 2026-09-28 (S-COMPLIANCE-STALE-PUBLISHED-DOT + item-delete-cross-marketplace-removal):
// `removalItems` replaces the old plain `removalCount` -- getPendingRemovals now also returns
// items whose listing needs to come down because a marketplace policy rule now blocks it
// (reason: 'POLICY_INELIGIBLE') or because the FindA.Sale item was deleted (reason:
// 'ITEM_DELETED'), not only because the item sold elsewhere (reason: 'SOLD_ELSEWHERE'). Telling
// Patrick "sold elsewhere" for a policy takedown (e.g. the dagger/currency-note incident that got
// the Facebook account flagged) or a delete-driven one would be actively misleading, so the
// message reflects which reason(s) are actually in this batch via describeRemovalReasons above.
function buildRemovalNotificationMessage(removalItems, soldCheckCount) {
  const removalCount = removalItems.length;
  const reasonSummary = describeRemovalReasons(removalItems);
  if (removalCount && soldCheckCount) {
    return removalCount + ' item' + (removalCount === 1 ? '' : 's') +
      ' need removal (' + reasonSummary.summary + ')' +
      ', plus Facebook listings due for a sync check -- open Marketplace?';
  }
  if (removalCount) {
    return removalCount === 1
      ? '1 item needs removal from Facebook Marketplace (' + reasonSummary.summary + ') — remove it?'
      : removalCount + ' items need removal from Facebook Marketplace (' + reasonSummary.summary + ') — remove them?';
  }
  // soldCheckCount only -- nothing has been confirmed sold on Facebook yet at notify time (that
  // confirmation only happens once the tab opens and fas-remove.js's scan actually runs), so
  // this deliberately does NOT claim anything sold -- it's a "go check" prompt, not a report.
  return 'Checking your Facebook listings for items that sold there -- open Marketplace?';
}

// (2026-08-05) Reverse-direction cross-channel sync (ADR-084 amendment, Part D): also checks
// GET /extension/pending-sold-checks on this SAME poll -- an item may have sold NATIVELY on
// Facebook, something FindA.Sale has no other way to learn (same DOM-poll gap as removal
// itself). Folded into checkPendingRemovals rather than a separate parallel function (the way
// checkPendingUpdates runs alongside it) because sold-checks CAN trigger the exact same
// tab-opening side effect removal does (silent mode) -- keeping both possible tab-opening
// triggers inside ONE sequential function is what guarantees at most one tab ever opens per
// alarm tick. fas-remove.js's restructured start() runs its own sold-detection scan every time
// it loads on this page, independent of whether anything was queued for removal, so a single
// tab open here already covers both jobs -- "one tab visit naturally handles both". No new
// alarm was added: this still rides the existing FAS_REMOVAL_ALARM 20-min cadence.
// checkPendingUpdates has no tab-opening side effect (notify-only, Phase A), so it correctly
// stays a separate, safely-parallel poll -- untouched here.
async function checkPendingRemovals(opts) {
  // opts.forceFacebook: the organizer clicked "Retry Facebook" in the popup -- probe now, in any
  // mode, even with nothing queued (the sold-filter page load alone tells us if access is back).
  const forceFacebook = !!(opts && opts.forceFacebook);
  // S-EXT-RESYNC (2026-09-30): organizer-initiated repair run from the popup's "Resync listings".
  const resync = !!(opts && opts.resync);
  const { fasAutoRemoveMode = 'silent' } = await chrome.storage.local.get(['fasAutoRemoveMode']);
  if (fasAutoRemoveMode === 'off') return 'off';
  // Per-marketplace pause (2026-09-30): paused platforms are stripped from everything below.
  const pausedNow = await fasGetPausedPlatforms();
  const facebookPaused = pausedNow.indexOf('FACEBOOK') !== -1;
  // Guard: don't open another Facebook removal tab while one is mid-run. Also prevents
  // overwriting fasRemovalQueue/fasRemovalIndex under an in-progress content script, which would
  // corrupt its queue position. Notify mode only tracks a tab after a Retry Facebook click.
  // S-EXT-FB-ACCOUNT-UNAVAILABLE (2026-09-23): this used to `return` HERE, before the
  // cross-platform check below -- so a wedged Facebook tab (up to FAS_REMOVAL_MAX_MS, e.g. one
  // stuck on a checkpoint page) also stopped Poshmark/Mercari/Vinted/etc. removals for that poll.
  // It now gates only the Facebook part. Calling it also records a stalled run (see
  // noteStalledRemovalRun) when the previous tab ended without a report.
  // Skipped while paused: silentRemovalInProgress records stalled runs (backoff), and pausing makes that moot.
  const facebookRunInProgress = facebookPaused ? false : await silentRemovalInProgress();

  const resp = await apiFetch('/extension/pending-removals?pace=1' + (resync ? '&resync=1' : '') + (fasAutoRemoveMode === 'silent' ? '&auto=1' : ''));
  if (!resp.ok) return 'error:' + (resp.error || resp.status);
  const items = fasStripPausedFromItems((resp.data && resp.data.items) || [], pausedNow);
  await notifyManualReviewIfNew(fasStripPausedFromItems(resp.data && resp.data.needsManualReview, pausedNow));

  // S-EXT-CROSS-PLATFORM-AUTOREMOVE: runs independently of everything else in this function --
  // must NOT be gated behind Facebook's own early-return conditions below (e.g. `!items.length &&
  // !soldCheckCount` would otherwise skip this entirely on a poll where only a non-Facebook
  // platform has something pending). `items` is the exact same platform-aware list just fetched
  // above (each item now carries a `platforms` array -- see extensionController.ts
  // getPendingRemovals' same-session fix); checkCrossPlatformRemovals filters it per platform
  // itself. Wrapped so a failure here can never take down the proven, working Facebook flow below.
  try { await checkCrossPlatformRemovals(items, { forceSilent: resync }); } catch (e) { console.log('[FAS cross-platform removal check FAILED]', e && e.message); }
  // A resync run only repairs the non-Facebook platforms (it never opens a Facebook tab -- see
  // fas-remove.js's own bot-fingerprint notes); Facebook keeps its normal 20-min path.
  if (resync) return 'resync:' + items.filter((i) => Array.isArray(i.platforms) && i.platforms.some((p) => p !== 'FACEBOOK')).length + '_items';

  // BUG FIX 2026-09-04 (S-EXT-FACEBOOK-QUEUE-FED-OTHER-PLATFORMS-ITEMS): `items` is
  // platform-agnostic -- each entry now carries a `platforms` array saying which platforms still
  // have a LIVE listing. fasRemovalQueue is consumed by fas-remove.js, which only knows how to act
  // on Facebook, so handing it an item whose Facebook listing was already removed guarantees a
  // "no confident match" skip. Live-confirmed: two items whose Facebook listing was removed days
  // earlier collected three FACEBOOK REMOVE/SKIPPED rows in four minutes each, which (via the
  // then item-level skip counter) dead-lettered their still-live POSHMARK listings for 24h.
  // Older API responses had no `platforms` field -- treat those as Facebook, preserving the
  // pre-existing behaviour rather than silently dropping them.
  // Per-marketplace pause: no Facebook sold-check fetch, no tab, no "Retry Facebook" probe while paused.
  if (facebookPaused) { console.log('[FAS] Facebook is paused -- skipping Facebook removal and sold checks.'); return 'facebook_paused'; }
  const facebookItems = items.filter((i) => !Array.isArray(i.platforms) || i.platforms.indexOf('FACEBOOK') !== -1).slice(0, FAS_FB_RUN_MAX);

  // Sold-checks failure is non-fatal to the removal flow above -- a broken/unreachable
  // pending-sold-checks call must never block a genuine pending removal from being processed.
  let soldCheckCount = 0;
  try {
    const soldResp = await apiFetch('/extension/pending-sold-checks');
    if (soldResp.ok) soldCheckCount = ((soldResp.data && soldResp.data.items) || []).length;
  } catch (e) { /* non-fatal -- see comment above */ }

  // (2026-09-20 fix, S-EXT-BOT-FINGERPRINT-REMEDIATION -- confirmed bot fingerprint, Facebook
  // account checkpointed for "automated behavior" this session) Previously, soldCheckCount>0
  // ALONE (no genuine pending removal) was still enough to open a silent-mode tab against
  // Facebook, throttled to only ~20 minutes -- a routine "nothing confirmed yet, just rescan"
  // signal essentially always true for any organizer with active FB listings, so this amounted to
  // an unconditional recurring background Facebook page load. That trigger path is removed
  // outright: a tab now opens from this function only when there is a genuine confirmed pending
  // removal (facebookItems.length>0) below, never as a passive "just check in case" action on
  // soldCheckCount alone.
  if (!facebookItems.length && !forceFacebook) return 'no_items';
  if (facebookRunInProgress) return 'skipped_in_progress';

  // A flagged account means no Facebook attempt until the organizer lifts the pause (which clears the flag).
  if (await getPlatformUnavailable('FACEBOOK')) return 'facebook_account_unavailable_paused';
  if (!forceFacebook && (await removalRunBackoffUntil('FACEBOOK'))) return 'facebook_stalled_backoff';
  if (fasAutoRemoveMode === 'silent' && !forceFacebook) {
    const pace = await fasFbPaceOpen('REMOVE');
    if (!pace.ok) return 'facebook_pacing:' + pace.reason;
  }

  // fasRemovalQueue only ever carries removal-processing candidates -- sold-check candidates
  // are fetched fresh by fas-remove.js itself (getFacebookSoldChecks) once the tab loads there;
  // no separate local queue needed for that flow (a single DOM scan against every candidate in
  // one pass, not runRemovalQueue's sequential per-item tab-lifecycle processing). Also stamps
  // fasLastSoldCheckActionAt whenever soldCheckCount contributed to this action firing, so the
  // throttle above measures time since the last real action, not time since the last poll.
  await chrome.storage.local.set({
    fasRemovalQueue: facebookItems,
    fasRemovalIndex: 0,
    fasRemovalFetchedAt_FACEBOOK: Date.now(),
    ...(soldCheckCount > 0 ? { fasLastSoldCheckActionAt: Date.now() } : {})
  });

  if (fasAutoRemoveMode === 'silent' || forceFacebook) {
    await openSilentRemovalTab();
    const fbRr = self.FAS_REMOVAL_REASON;
    fasT('info', 'removal_started', (forceFacebook ? 'Facebook retry: ' : '') + (facebookItems.length ? fbRr.headline(facebookItems, 'Facebook Marketplace') : 'No removals pending on Facebook Marketplace') + ', ' + soldCheckCount + ' sold check(s)', { platform: 'FACEBOOK', flow: 'remove', ctx: { count: facebookItems.length, soldChecks: soldCheckCount, forced: forceFacebook, reasons: fbRr.counts(facebookItems), items: fbRr.itemsCtx(facebookItems, 'FACEBOOK', 10) } });
    return (forceFacebook ? 'facebook_retry_started:' : 'silent_removal_started:') + facebookItems.length + '_soldchecks:' + soldCheckCount;
  }

  // 'notify' -- Chrome notification; clicking it opens the removal page in an active tab
  // (the content script picks up the already-stored queue on load, same as the listing flow
  // never needing an open popup to run). Message wording adapts to which of the two reasons
  // actually triggered this notification -- see buildRemovalNotificationMessage above.
  chrome.notifications.create('fasPendingRemovals', {
    type: 'basic',
    iconUrl: 'icon128.png',
    title: 'FindA.Sale',
    message: buildRemovalNotificationMessage(facebookItems, soldCheckCount),
    priority: 1
  });
  return 'notified:' + facebookItems.length + '_soldchecks:' + soldCheckCount;
}

// ---- Vinted bundle orders: make sure a Vinted tab exists to reconcile them (2026-10-12) ----------------
// A Vinted bundle sale is reconciled automatically by fas-vinted.js (it reads the order from Vinted with the
// organizer's own session). That content script only runs inside a vinted.com tab, so when the backend reports
// an open bundle order and no Vinted tab is open, this opens ONE inactive vinted.com tab (at most once per 30 minutes after a successful report,
// never while Vinted is paused) and the content script closes it again when it has finished (closeAutoOpenedVintedTab).
const FAS_VINTED_BUNDLE_OPEN_KEY = 'fasVintedBundleAutoOpenAt';
const FAS_VINTED_BUNDLE_TAB_KEY = 'fasVintedBundleAutoTabId';
const FAS_VINTED_BUNDLE_OPEN_GAP_MS = 30 * 60 * 1000;
// 2026-10-12: FAS_VINTED_BUNDLE_OPEN_KEY is now stamped only when a bundle report was ACCEPTED by the backend
// (see reportVintedBundleOrder); an auto-opened tab that produced no report only arms a short re-open guard.
const FAS_VINTED_BUNDLE_ATTEMPT_KEY = 'fasVintedBundleAutoAttemptAt';
const FAS_VINTED_BUNDLE_ATTEMPT_GUARD_MS = 10 * 60 * 1000;
async function maybeOpenVintedForBundleOrders() {
  try {
    if (await fasIsPlatformPaused('VINTED')) return 'vinted_paused';
    const r = await apiFetch('/extension/pending-sold-checks');
    const orders = r && r.ok && r.data && Array.isArray(r.data.vintedBundleOrders) ? r.data.vintedBundleOrders : [];
    if (!orders.length) return 'no_bundle_orders';
    const existing = await chrome.tabs.query({ url: 'https://www.vinted.com/*' });
    if (existing && existing.length) return 'vinted_tab_already_open';
    const st = await chrome.storage.local.get([FAS_VINTED_BUNDLE_OPEN_KEY, FAS_VINTED_BUNDLE_ATTEMPT_KEY]);
    if (Date.now() - (Number(st[FAS_VINTED_BUNDLE_OPEN_KEY]) || 0) < FAS_VINTED_BUNDLE_OPEN_GAP_MS) return 'recently_reported';
    if (Date.now() - (Number(st[FAS_VINTED_BUNDLE_ATTEMPT_KEY]) || 0) < FAS_VINTED_BUNDLE_ATTEMPT_GUARD_MS) return 'recently_opened';
    const tab = await chrome.tabs.create({ url: 'https://www.vinted.com/', active: false });
    await chrome.storage.local.set({ [FAS_VINTED_BUNDLE_ATTEMPT_KEY]: Date.now(), [FAS_VINTED_BUNDLE_TAB_KEY]: tab && typeof tab.id === 'number' ? tab.id : null });
    return 'opened_vinted_tab';
  } catch (e) {
    return 'error:' + String((e && e.message) || e);
  }
}

// Shared 30s throttle for on-demand checks (popup open, startup/install, mode change) so
// rapid reloads can't spawn duplicate removal tabs. The recurring 20-min alarm path below stays
// unguarded so the steady-state poll always runs.
async function throttledCheckPendingRemovals() {
  try {
    const { fasLastRemovalCheckAt = 0 } = await chrome.storage.local.get(['fasLastRemovalCheckAt']);
    if (Date.now() - fasLastRemovalCheckAt < 30000) return;
    await chrome.storage.local.set({ fasLastRemovalCheckAt: Date.now() });
    const removalOutcome = await checkPendingRemovals().catch((e) => 'error:' + String((e && e.message) || e));
    const updateOutcome = await checkPendingUpdates().catch((e) => 'error:' + String((e && e.message) || e));
    await maybeOpenVintedForBundleOrders(); // never throws
    await fasClMaybeStartReconcile(); // never throws
    // (2026-07-21) Same instrumentation as the alarm path, under separate keys -- lets the popup
    // tell "an automatic 20-min alarm tick did this" apart from "a manual/opportunistic trigger
    // (popup open, window refocus) did this", which is exactly the distinction needed to diagnose
    // "it only works when I open the extension" reports.
    await chrome.storage.local.set({
      fasLastManualCheckAt: Date.now(),
      fasLastManualRemovalOutcome: removalOutcome,
      fasLastManualUpdateOutcome: updateOutcome
    });
  } catch (e) {}
}
// (2026-07-21) Alarm-fire instrumentation: every tick of the automatic 20-min removal alarm
// persists a timestamp + outcome to storage, surfaced in the popup as "last automatic check".
// Added because there was previously NO way to tell "did the alarm actually fire" from "it fired
// but found nothing to do" without opening the service worker's DevTools console -- a
// stuck/never-firing alarm was indistinguishable from a healthy one with nothing pending.
// ---- Saved-Search Desktop Deal Alerts (Feature #595, 2026-08-04) ----
// Polls GET /saved-searches/check-new on its own recurring alarm and fires one desktop
// notification per saved search (notifyOnNew=true on the shopper's account) that has new
// matching items since the last check. apiFetch() already returns { ok:false, status:401,
// error:'not_signed_in' } when there's no finda.sale accessToken cookie, so this naturally
// no-ops for a signed-out browser -- same auth pattern as the removal/price-sync pollers above,
// no separate login check needed. Runs on a longer interval than the 20-min removal alarm since
// deal alerts are not time-sensitive the way a sold-elsewhere removal is.
const FAS_SAVED_SEARCH_ALARM = 'fasSavedSearchAlerts';
const FAS_SAVED_SEARCH_ALARM_PERIOD_MINUTES = 25;

async function ensureSavedSearchAlarm() {
  const existing = await chrome.alarms.get(FAS_SAVED_SEARCH_ALARM);
  if (!existing) chrome.alarms.create(FAS_SAVED_SEARCH_ALARM, { delayInMinutes: fasJitteredMinutes(FAS_SAVED_SEARCH_ALARM_PERIOD_MINUTES) });
}
chrome.runtime.onInstalled.addListener(ensureSavedSearchAlarm);
chrome.runtime.onStartup.addListener(ensureSavedSearchAlarm);

async function checkSavedSearchAlerts() {
  const resp = await apiFetch('/saved-searches/check-new');
  if (!resp.ok) return 'error:' + (resp.error || resp.status);
  const matches = (resp.data && resp.data.matches) || [];
  if (!matches.length) return 'no_matches';

  for (const m of matches) {
    const firstItem = m.items && m.items[0];
    const notifId = 'fasSavedSearch_' + m.savedSearchId;
    // One match opens its sale. Several can be in several sales, so they open the search itself, newest first.
    const searchPath = typeof m.searchPath === 'string' && m.searchPath.startsWith('/search?') ? m.searchPath : null;
    const url = m.count > 1 && searchPath ? 'https://finda.sale' + searchPath
      : firstItem ? ('https://finda.sale/sales/' + firstItem.saleId) : 'https://finda.sale/shopper/saved-searches';
    // Remember the click-through URL per saved search (notifications API carries no payload).
    await chrome.storage.local.set({ ['fasSavedSearchUrl_' + m.savedSearchId]: url });
    chrome.notifications.create(notifId, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'FindA.Sale -- new match for "' + m.name + '"',
      message: m.count === 1 && firstItem
        ? firstItem.title + (firstItem.price != null ? ' -- $' + firstItem.price : '')
        : (firstItem ? firstItem.title + ' and ' + (m.count - 1) + ' more new item' + (m.count === 2 ? '' : 's') : m.count + ' new items') + (m.searchPathIgnoresDistance ? '. Click to open the search, which also shows sales farther away.' : '. Click to see them all.'),
      priority: 1
    });
  }
  return 'notified:' + matches.length;
}

// ---- Marketplace Listing Auto-Renew (ADR-100, 2026-08-06/07) ----
// Polls GET /extension/pending-renewals on its own recurring alarm, same shape as the
// saved-search alarm above. Default behavior (fasAutoRenew unset/true, flipped 2026-08-09
// per Patrick: "renews should be automated not nudged") re-queues the due item through the
// SAME posting flow fas-content.js/fas-craigslist.js already use for a first-time post -- no
// duplicated FB/Craigslist automation logic (ADR-100 §8 amendment). The organizer can still
// opt OUT via the popup's "Automatically renew" toggle (fasAutoRenew=false, chrome.storage.local,
// same toggle mechanism as the existing fasAutoRemoveMode/fasQueue autoPublish settings) to fall
// back to notify-only -- this off-switch is kept (not removed) because the Craigslist
// logged-out safety fallback below still needs a notify-only path to hand off to when
// unattended auto-post would strand at a verification wall.
// ADR-100 §7 Q3 CONFIRMED 2026-08-16 (Patrick): once/day polling is fine -- renewal isn't
// time-critical the way the 20-min removal alarm is.
const FAS_RENEW_ALARM = 'fasRenewNudge';
const FAS_RENEW_PERIOD_MINUTES = 1440; // Confirmed 2026-08-16: once/day

// An extension update or reload clears alarms. A new alarm that waits a full day is pushed back again by every reload, so the
// daily renewal may never run: schedule it from the last run instead, a few minutes out when that is already a day old or unknown.
const FAS_RENEW_SOONEST_MINUTES = 10;
async function ensureRenewAlarm() {
  const existing = await chrome.alarms.get(FAS_RENEW_ALARM);
  if (existing) return;
  const { fasLastRenewAlarmFiredAt = 0 } = await chrome.storage.local.get(['fasLastRenewAlarmFiredAt']);
  const now = Date.now();
  const period = FAS_RENEW_PERIOD_MINUTES * 60 * 1000;
  const nextDue = (Number(fasLastRenewAlarmFiredAt) || 0) + period;
  const when = Math.min(Math.max(nextDue, now + FAS_RENEW_SOONEST_MINUTES * 60 * 1000), now + period);
  chrome.alarms.create(FAS_RENEW_ALARM, { when: when, periodInMinutes: FAS_RENEW_PERIOD_MINUTES });
}
chrome.runtime.onInstalled.addListener(ensureRenewAlarm);
chrome.runtime.onStartup.addListener(ensureRenewAlarm);

// ---- Auto-Fanout Queue Poller (Track B -- ADR-DRAFT-approve-to-autolist-fanout-2026-09-16,
// Architect Handoff 2026-09-17 SS D/E) ----
// Polls the new GET /extension/autolist-queue (Track A, backend) on its own recurring alarm,
// same 20-min cadence as FAS_REMOVAL_ALARM (Section E just says "mirror the existing
// pending-removals alarm pattern" with no cadence of its own specified). Response shape per the
// locked contract: { ok: true, queues: { CRAIGSLIST: [...], FACEBOOK: [...], GUMTREE_AU: [...],
// GRAILED: [...], POSHMARK: [...], MERCARI: [...] } }, empty array for any platform the organizer
// hasn't opted into (organizer.<platform>AutoListEnabled) -- each item already shaped like a
// normal /extension/items record, i.e. already a valid queue entry.
//
// The queue is written to the same storage keys those popup handlers use. A tab is opened (fasAutoOpenQueueTab) only when
// the organizer has both the auto queue on in the app and "Publish automatically" on for that marketplace; otherwise
// the loaded queue waits for them. Paused marketplaces are never served, and marketplaces that only fill and stop
// (Mercari, Vinted, Gumtree AU) never get a tab.
const FAS_AUTOLIST_QUEUE_ALARM = 'fasAutoListQueuePoll';
const FAS_AUTOLIST_QUEUE_ALARM_PERIOD_MINUTES = 20;
// Platforms with no local pickup option (mirrors popup.js PICKUP_INCOMPATIBLE_PLATFORMS minus Vinted, which has no auto queue).
const FAS_AUTOLIST_PICKUP_BLOCKED = ['MERCARI', 'POSHMARK'];

// One row per content-script-tier platform, matching this file's existing
// FAS_AUTOPUBLISH_QUEUE_KEYS-style config-table pattern (see the top-of-file block above) so the
// merge below is a single table-driven loop, not 6 copy-pasted branches. `autoPublish` is
// omitted for GUMTREE_AU on purpose -- same fact setGumtreeAuQueue's own handler comments above
// state: fas-gumtree-au.js never auto-fills or auto-submits anything, so there is no flag to
// preserve for that platform. `setAt` is omitted everywhere except FACEBOOK -- fasQueueSetAt/
// FAS_QUEUE_STALE_MS (the 30-min self-clear) is a Facebook-only mechanism today (confirmed by
// grep -- no other platform's setXQueue writes a *QueueSetAt key at all), so only that platform's
// entry gets a fresh timestamp on a queue this poller just filled.
const FAS_AUTOLIST_QUEUE_CFG = {
  CRAIGSLIST: { queue: 'fasCraigslistQueue', index: 'fasCraigslistIndex', autoPublish: 'fasCraigslistAutoPublish' },
  FACEBOOK: { queue: 'fasQueue', index: 'fasIndex', autoPublish: 'fasAutoPublish', setAt: 'fasQueueSetAt', tabId: 'fasQueueTabId' },
  GUMTREE_AU: { queue: 'fasGumtreeAuQueue', index: 'fasGumtreeAuIndex' },
  GRAILED: { queue: 'fasGrailedQueue', index: 'fasGrailedIndex', autoPublish: 'fasGrailedAutoPublish', tabId: 'fasGrailedQueueTabId' },
  POSHMARK: { queue: 'fasPoshmarkQueue', index: 'fasPoshmarkIndex', autoPublish: 'fasPoshmarkAutoPublish' },
  // autoPublish omitted 2026-09-22 (S-EXT-MERCARI-NO-AUTOPUBLISH, per claude_docs/architecture/
  // marketplace-ban-risk-playbook.md Part 4/Mercari) -- same reason GUMTREE_AU above has none:
  // this poller's own default-TRUE-when-unset merge logic below (st[cfg.autoPublish] !== false)
  // would otherwise silently re-enable Mercari auto-publish on a fresh/never-set account, undoing
  // the hardcoded-off fix in the setMercariQueue/getMercariQueueItem handlers above.
  MERCARI: { queue: 'fasMercariQueue', index: 'fasMercariIndex' },
};

async function ensureAutoListQueueAlarm() {
  const existing = await chrome.alarms.get(FAS_AUTOLIST_QUEUE_ALARM);
  if (!existing) chrome.alarms.create(FAS_AUTOLIST_QUEUE_ALARM, { delayInMinutes: fasJitteredMinutes(FAS_AUTOLIST_QUEUE_ALARM_PERIOD_MINUTES) });
}
chrome.runtime.onInstalled.addListener(ensureAutoListQueueAlarm);
chrome.runtime.onStartup.addListener(ensureAutoListQueueAlarm);

// Table-driven merge over all 6 platforms in one loop (per the handoff's explicit instruction not
// to split this into a per-platform block). For each platform with a non-empty response array,
// only writes that platform's queue when it is currently idle/exhausted -- empty, or its stored
// index has already walked off the end of its stored queue. This generalizes the same
// "abandoned/interrupted run" concept the FB-only FAS_QUEUE_STALE_MS check (getQueueItem handler
// above) uses, without needing a timestamp: an organizer actively mid-run on any platform (queue
// non-empty AND index < queue.length) is left completely untouched this tick, never clobbered or
// reordered -- their current run finishes on its own, and any newly-approved items for that
// platform simply get picked up on a later poll once it goes idle again.
// 1.0.63 (2026-10-23): the organizer's optional auto queue test limits, sent by the server with the queue
// (Organizer auto queue settings on the web: "max new listings per check" and "only these items"). The server already
// applies them; the extension applies them again to what it merges (defense in depth). Pure, so tests can run it.
function fasAutoQueueLimitPlan(limits) {
  const l = limits && typeof limits === 'object' ? limits : {};
  const ids = Array.isArray(l.onlyItemIds) ? l.onlyItemIds.filter((x) => typeof x === 'string' && x) : [];
  const n = l.maxNewPerRun;
  return {
    onlyIds: ids.length ? ids : null,
    budget: Number.isInteger(n) && n >= 1 ? n : Infinity,
  };
}
function fasAutoQueueApplyLimit(items, plan) {
  let out = Array.isArray(items) ? items : [];
  if (plan.onlyIds) out = out.filter((q) => q && plan.onlyIds.indexOf(q.id) !== -1);
  if (plan.budget !== Infinity) out = out.slice(0, Math.max(0, plan.budget));
  return out;
}

// ---- Abandoned posting queues (1.0.65, 2026-10-26) ----
// Before 1.0.65 a non-Facebook queue whose index never reached its length counted as an active run forever
// (skipped_active), so one leftover item from an old run (live: a Mercari item whose Sell form timed out) blocked every
// later auto queue pull for that marketplace indefinitely. Now each marketplace's queue has a "last touched" time,
// recorded by the storage listener below whenever its queue or index key changes (set by the popup, the auto queue, or
// a content script advancing it). A queue untouched for FAS_AUTOLIST_ABANDON_MS (6 hours) is treated as abandoned and
// replaced by the new auto queue pull. Why 6h: a real run advances on every item (each Mercari/Poshmark item is a
// person reviewing and clicking within minutes), so 6h with no progress is far past any live run, including a long
// manual run with breaks, while still freeing a stuck queue the same day. Facebook keeps its own 30-minute rule
// (FAS_QUEUE_STALE_MS, applied at its read site), mirrored here so the auto queue also refills it.
// Abandoned items are only dropped from the local queue: nothing is marked listed. The server re-offers any of them
// that are still unlisted and eligible on the same poll. Each abandonment is logged (FAS_AUTOQUEUE_ABANDONED).
// No touched time yet (queues written before 1.0.65): the time the auto queue loaded that same queue is used when known
// (fasAutoQueued), otherwise the clock starts now.
const FAS_AUTOLIST_ABANDON_MS = 6 * 60 * 60 * 1000;
const FAS_FB_QUEUE_STALE_MS = 30 * 60 * 1000; // same value as FAS_QUEUE_STALE_MS in the getQueueItem handler
const FAS_QUEUE_TOUCHED_KEY = 'fasQueueTouchedAt';
function fasAutoQueueRunState(queueLen, index, touchedAt, now, staleMs) {
  if (!queueLen || index >= queueLen) return 'idle';
  if (typeof touchedAt !== 'number' || !(touchedAt > 0)) return 'unknown_age';
  return now - touchedAt > staleMs ? 'abandoned' : 'active';
}
// 1.0.66 (2026-10-26 retest): a queue written before 1.0.65 had no touched time, and its 6h clock only started on the
// first 1.0.65 poll that had something new for that marketplace, so a leftover Mercari item (live: one Cecil Fielder
// item) sat forever whenever the server queue was empty. Two fixes:
// (a) on install/update every unfinished non-Facebook queue without a touched time gets one right away (the time the
//     auto queue loaded it when that is known, otherwise now), so legacy queues have a real clock immediately. Pure.
function fasLegacyQueueStamps(st, now) {
  const map = Object.assign({}, (st && st[FAS_QUEUE_TOUCHED_KEY]) || {});
  const aqAll = (st && st.fasAutoQueued) || {};
  let changed = false;
  for (const platform of Object.keys(FAS_AUTOLIST_QUEUE_CFG)) {
    const cfg = FAS_AUTOLIST_QUEUE_CFG[platform];
    if (cfg.setAt) continue; // Facebook keeps its own fasQueueSetAt clock
    const q = (st && st[cfg.queue]) || [];
    const idx = (st && st[cfg.index]) || 0;
    if (!q.length || idx >= q.length || map[platform] > 0) continue;
    const aq = aqAll[platform];
    map[platform] = aq && aq.at > 0 && aq.at <= now && q[0] && aq.firstId === q[0].id ? aq.at : now;
    changed = true;
  }
  return changed ? map : null;
}
async function fasStampLegacyQueues() {
  try {
    const keys = [FAS_QUEUE_TOUCHED_KEY, 'fasAutoQueued'];
    for (const p of Object.keys(FAS_AUTOLIST_QUEUE_CFG)) keys.push(FAS_AUTOLIST_QUEUE_CFG[p].queue, FAS_AUTOLIST_QUEUE_CFG[p].index);
    const map = fasLegacyQueueStamps(await chrome.storage.local.get(keys), Date.now());
    if (map) await chrome.storage.local.set({ [FAS_QUEUE_TOUCHED_KEY]: map });
  } catch (e) { /* best-effort; the poll still starts the clock as before */ }
}
try { chrome.runtime.onInstalled.addListener(fasStampLegacyQueues); } catch (e) { /* tests */ }
// (b) the abandonment check runs on every poll, also when the server has nothing new for that marketplace (or the
//     per-check limit is used up). An abandoned queue with nothing to replace it is cleared (nothing is marked listed;
//     the server re-offers any still-unlisted eligible item later) and logged as abandoned. Facebook is left to its own
//     30-minute rule at its read site. Returns the poll outcome string for this platform.
async function fasAutoQueueSweepStale(platform, fallbackOutcome) {
  const cfg = FAS_AUTOLIST_QUEUE_CFG[platform];
  if (!cfg || cfg.setAt) return platform + ':' + fallbackOutcome;
  try {
    const st = await chrome.storage.local.get([cfg.queue, cfg.index, FAS_QUEUE_TOUCHED_KEY, 'fasAutoQueued']);
    const curQueue = st[cfg.queue] || [];
    const curIndex = st[cfg.index] || 0;
    const touchedMap = st[FAS_QUEUE_TOUCHED_KEY] || {};
    let touchedAt = touchedMap[platform];
    if (!(touchedAt > 0)) {
      const aq = (st.fasAutoQueued || {})[platform];
      if (aq && aq.at > 0 && curQueue[0] && aq.firstId === curQueue[0].id) touchedAt = aq.at;
    }
    const runState = fasAutoQueueRunState(curQueue.length, curIndex, touchedAt, Date.now(), FAS_AUTOLIST_ABANDON_MS);
    if (runState === 'unknown_age') {
      touchedMap[platform] = Date.now();
      await chrome.storage.local.set({ [FAS_QUEUE_TOUCHED_KEY]: touchedMap });
      return platform + ':' + fallbackOutcome;
    }
    if (runState !== 'abandoned') return platform + ':' + fallbackOutcome;
    const left = curQueue.slice(curIndex);
    const idleHours = Math.round(((Date.now() - touchedAt) / 3600000) * 10) / 10;
    fasLog('warn', 'FAS_AUTOQUEUE_ABANDONED', platform + ': cleared a queue untouched for ' + idleHours + 'h (' + left.length + ' unfinished item(s), not marked listed, nothing new to replace it)',
      { platform: platform, idleHours: idleHours, index: curIndex, length: curQueue.length, replaced: false, leftoverIds: left.slice(0, 10).map((q) => q && q.id), leftoverTitles: left.slice(0, 3).map((q) => String((q && q.title) || '').slice(0, 60)) },
      { platform: platform, itemId: left[0] && left[0].id });
    fasT('warn', 'autoqueue_abandoned', 'Cleared an old ' + platform + ' queue nobody had touched for ' + idleHours + ' hours (nothing was marked listed)', { platform: platform, flow: 'autoqueue', itemId: left[0] && left[0].id, title: left[0] && left[0].title });
    await chrome.storage.local.set({ [cfg.queue]: [], [cfg.index]: 0 });
    return platform + ':abandoned_cleared_' + left.length;
  } catch (e) {
    return platform + ':' + fallbackOutcome;
  }
}
// 1.0.107: the same 6-hour rule at the moment a new-listing page asks for its item. The sweep above only runs with the
// auto queue's own check, so with the auto queue off one unfinished item stayed for good, and any Mercari, Poshmark or
// Craigslist new-listing page opened by hand, weeks later, started filling it. Facebook (30 minutes, plus its own tab)
// and Grailed already had this. True = the leftover was cleared and there is nothing to fill.
async function fasClearLeftoverQueue(platform) {
  return /:abandoned_cleared_\d+$/.test(await fasAutoQueueSweepStale(platform, 'kept'));
}
// The popup's own "Open the tab" on an older queue is a deliberate start, so its clock starts again first.
async function fasTouchQueue(platform) {
  const cfg = FAS_AUTOLIST_QUEUE_CFG[platform];
  if (!cfg || cfg.setAt) return false;
  const map = (await chrome.storage.local.get([FAS_QUEUE_TOUCHED_KEY]))[FAS_QUEUE_TOUCHED_KEY] || {};
  map[platform] = Date.now();
  await chrome.storage.local.set({ [FAS_QUEUE_TOUCHED_KEY]: map });
  return true;
}
// 1.0.66: "Skip this item" on the Mercari / Poshmark overlay advances the queue WITHOUT marking the item listed and
// records why. Reasons are a short fixed vocabulary from the content scripts; anything else reads as no skip. Pure.
function fasSkipReason(raw) {
  return typeof raw === 'string' && /^[a-z_]{3,40}$/.test(raw) ? raw : null;
}
async function fasPoshUnflag(itemId) {
  try {
    if (typeof itemId !== 'string' || !itemId) return;
    const f = (await chrome.storage.local.get('fasPoshFlagged')).fasPoshFlagged || {};
    if (!f[itemId]) return;
    delete f[itemId];
    await chrome.storage.local.set({ fasPoshFlagged: f });
  } catch (e) { /* best-effort */ }
}
function fasLogQueueSkip(platform, item, reason) {
  const id = item && item.id;
  fasLog('info', 'FAS_AUTOQUEUE_ITEM_SKIPPED', platform + ': skipped "' + String((item && item.title) || '').slice(0, 60) + '" (' + reason + '), not marked listed',
    { platform: platform, reason: reason, itemId: id || null }, { platform: platform, itemId: id });
  fasT('info', 'queue_item_skipped', 'Skipped an item in the ' + platform + ' queue (' + reason + '); it was not marked listed', { platform: platform, flow: 'autoqueue', itemId: id, title: item && item.title });
}
// Poshmark items held back because Poshmark's own checker flagged them in the last 30 days, as the `held` query
// parameter the server records with the heartbeat (itemId~kind~atMs,...). The web page lists them so the hold is visible.
function fasPoshHeldParam(flagged, now, editHolds) {
  const cutoff = now - 30 * 24 * 3600 * 1000;
  const out = [];
  // 1.0.66: Poshmark edits held for the organizer to confirm (fasPoshEditHold) ride along as kind "edit".
  for (const id of Object.keys(editHolds || {})) {
    const h = editHolds[id];
    if (!h || !(h.at > cutoff) || !/^[A-Za-z0-9_-]{8,40}$/.test(id)) continue;
    out.push(id + '~edit~' + h.at);
  }
  for (const id of Object.keys(flagged || {})) {
    const f = flagged[id];
    if (!f || !(f.at > cutoff) || (f.kind !== 'oversized' && f.kind !== 'prohibited')) continue;
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(id)) continue;
    out.push(id + '~' + f.kind + '~' + f.at);
  }
  return out.slice(-50).join(',');
}
// 1.0.67 (2026-10-26): the autolist-queue response can carry
//   releaseHolds -- Poshmark-flag holds the organizer asked to try again from the web card ("Try again on Poshmark");
//   dropHolds    -- holds for items that are sold, deleted, unpublished or already on Poshmark (live: Samurai Shodown II
//                   sold on Mercari stayed on the held list).
// Both are removed from fasPoshFlagged. Released ids are acked on the next poll (?released=) so the server clears them.
// If Poshmark flags a released item again, the post flow holds it exactly as before (overlay, never clicks inside Poshmark's box). Pure.
function fasPoshApplyHoldChanges(flagged, releaseIds, dropIds) {
  const out = Object.assign({}, flagged || {});
  const idOk = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(id);
  const release = (Array.isArray(releaseIds) ? releaseIds : []).filter(idOk).slice(0, 50);
  const drop = (Array.isArray(dropIds) ? dropIds : []).filter(idOk).slice(0, 50);
  const removed = [];
  for (const id of release.concat(drop)) {
    if (out[id]) { delete out[id]; removed.push(id); }
  }
  return { flagged: out, changed: removed.length > 0, removed: removed, ack: release };
}
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const touched = [];
    for (const platform of Object.keys(FAS_AUTOLIST_QUEUE_CFG)) {
      const cfg = FAS_AUTOLIST_QUEUE_CFG[platform];
      if (changes[cfg.queue] || changes[cfg.index]) touched.push(platform);
    }
    if (!touched.length) return;
    chrome.storage.local.get(FAS_QUEUE_TOUCHED_KEY).then((st) => {
      const m = st[FAS_QUEUE_TOUCHED_KEY] || {};
      const now = Date.now();
      for (const p of touched) m[p] = now;
      return chrome.storage.local.set({ [FAS_QUEUE_TOUCHED_KEY]: m });
    }).catch(() => {});
  });
} catch (e) { /* tests / no storage */ }

async function checkAutoListQueue() {
  let pollPath = '/extension/autolist-queue';
  try {
    const flagged = (await chrome.storage.local.get('fasPoshFlagged')).fasPoshFlagged || {};
    let editHolds = (await chrome.storage.local.get(FAS_POSH_EDIT_HOLD_KEY))[FAS_POSH_EDIT_HOLD_KEY] || {};
    try {
      // A held edit whose item has left the drift queue (changed on Poshmark by hand and confirmed, or the price changed again) is no longer reported.
      const pend = (await chrome.storage.local.get(FAS_EDIT_PENDING_KEY))[FAS_EDIT_PENDING_KEY] || {};
      if (Object.keys(editHolds).length && Array.isArray(pend.POSHMARK)) {
        const pr = FAS_EDIT_CORE.prunePoshHolds(editHolds, pend.POSHMARK.map((r) => FAS_EDIT_CORE.normalizeEntry(r, 'POSHMARK')), Date.now());
        editHolds = pr.holds;
        if (pr.changed) await chrome.storage.local.set({ [FAS_POSH_EDIT_HOLD_KEY]: pr.holds });
      }
    } catch (e) { /* informational */ }
    const held = fasPoshHeldParam(flagged, Date.now(), editHolds);
    pollPath += '?v=' + encodeURIComponent((chrome.runtime.getManifest() || {}).version || '') + (held ? '&held=' + encodeURIComponent(held) : '');
    // 1.0.67: ack the releases applied after the previous poll so the server stops sending them.
    const ack = (await chrome.storage.local.get('fasPoshReleaseAck')).fasPoshReleaseAck;
    if (Array.isArray(ack) && ack.length) pollPath += '&released=' + encodeURIComponent(ack.slice(0, 50).join(','));
  } catch (e) { /* the report is informational only */ }
  await flushPendingListedReports(); // record anything already live before asking what still needs posting
  const resp = await apiFetch(pollPath);
  if (!resp.ok) return 'error:' + (resp.error || resp.status);
  // 1.0.67: apply released / stale holds BEFORE the Poshmark filter below, so a released item is offered in this same poll.
  try {
    const rel = (resp.data && resp.data.releaseHolds) || [];
    const drp = (resp.data && resp.data.dropHolds) || [];
    const cur = (await chrome.storage.local.get('fasPoshFlagged')).fasPoshFlagged || {};
    const r = fasPoshApplyHoldChanges(cur, rel, drp);
    if (r.changed) await chrome.storage.local.set({ fasPoshFlagged: r.flagged });
    await chrome.storage.local.set({ fasPoshReleaseAck: r.ack });
    if (r.removed.length) {
      const nRel = r.removed.filter((id) => r.ack.indexOf(id) !== -1).length;
      fasT('info', 'posh_holds_cleared', (nRel ? nRel + ' Poshmark hold(s) released by you and offered to Poshmark again' : '') + (nRel && r.removed.length - nRel ? '; ' : '') + (r.removed.length - nRel ? (r.removed.length - nRel) + ' hold(s) dropped because the item sold, was removed, or is already on Poshmark' : ''), { platform: 'POSHMARK', flow: 'autoqueue', ctx: { released: nRel, dropped: r.removed.length - nRel } });
    }
  } catch (e) { /* best-effort; the server keeps the release until it is acked */ }
  // 1.0.71: FindA.Sale no longer certifies Poshmark's oversized box for anyone (Patrick 2026-10-27), so the 1.0.69/1.0.70 store goes.
  try { await chrome.storage.local.remove('fasPoshCertifyOk'); } catch (e) { /* best-effort */ }
  const queues = (resp.data && resp.data.queues) || {};
  const outcomes = [];
  // 1.0.73: the server holds Mercari items back at the account's active-listing cap and says so in notes.MERCARI.
  try {
    const mNote = resp.data && resp.data.notes && resp.data.notes.MERCARI;
    if (mNote) fasTOnce('mercari_at_limit', 6 * 60 * 60 * 1000, 'info', 'mercari_listing_cap', String(mNote).slice(0, 200), { platform: 'MERCARI', flow: 'autoqueue', ctx: resp.data.mercari || null });
  } catch (e) { /* informational only */ }
  const pausedForQueue = await fasGetPausedPlatforms();
  const limitPlan = fasAutoQueueLimitPlan(resp.data && resp.data.limits);
  for (const platform of Object.keys(FAS_AUTOLIST_QUEUE_CFG)) {
    let items = queues[platform];
    if (Array.isArray(items) && limitPlan.onlyIds) items = items.filter((q) => q && limitPlan.onlyIds.indexOf(q.id) !== -1);
    // 2026-10-21: defense in depth for the server's pickup-only rule (popup.js PICKUP_INCOMPATIBLE_PLATFORMS):
    // Mercari and Poshmark have no local pickup option, so a pickup-only item is never queued there.
    if (Array.isArray(items) && FAS_AUTOLIST_PICKUP_BLOCKED.indexOf(platform) !== -1) {
      items = items.filter((q) => !(q && q.localPickupOnly === true));
    }
    if (platform === 'FACEBOOK' && Array.isArray(items) && items.length) {
      const fbHeld = await fasFbHeldIds();
      items = items.filter((q) => !(q && fbHeld.indexOf(q.id) !== -1));
    }
    // 1.0.53: items Poshmark's validator already refused (oversized / prohibited) within the last 30 days are not re-offered.
    if (platform === 'POSHMARK' && Array.isArray(items) && items.length) {
      try {
        const flagged = (await chrome.storage.local.get('fasPoshFlagged')).fasPoshFlagged || {};
        const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
        items = items.filter((q) => !(q && flagged[q.id] && flagged[q.id].at > cutoff));
      } catch (e) { /* filter is best-effort */ }
    }
    // Published but not yet recorded on any marketplace: never offered again.
    if (Array.isArray(items) && items.length) {
      const unrecorded = await fasUnrecordedIds(platform);
      if (unrecorded.length) items = items.filter((q) => !(q && unrecorded.indexOf(q.id) !== -1));
    }
    // Per-marketplace pause: never fill a paused platform's posting queue.
    if (pausedForQueue.indexOf(platform) !== -1) { outcomes.push(platform + ':paused'); continue; }
    if (!Array.isArray(items) || !items.length) { outcomes.push(await fasAutoQueueSweepStale(platform, 'empty')); continue; }
    // S-EXT-FB-ACCOUNT-UNAVAILABLE: never queue auto-posts for an unavailable account.
    if (await getPlatformUnavailable(platform)) { outcomes.push(platform + ':account_unavailable'); continue; }
    if (platform === 'FACEBOOK') {
      await fasFbResumeBatch();
      if (await fasFbBreakUntil()) { outcomes.push(platform + ':batch_break'); continue; }
      const capAt = (await chrome.storage.local.get([FAS_FB_CAP_HIT_KEY]))[FAS_FB_CAP_HIT_KEY];
      if (capAt && Date.now() - capAt < FAS_FB_CAP_RETRY_MS) { outcomes.push(platform + ':daily_cap'); continue; }
    }
    const cfg = FAS_AUTOLIST_QUEUE_CFG[platform];
    const readKeys = [cfg.queue, cfg.index];
    if (cfg.autoPublish) readKeys.push(cfg.autoPublish);
    // 1.0.63: max new listings per check, across all platforms in this poll. (1.0.65: checked before the run-state
    // check so an abandoned queue is only logged and replaced when something will actually replace it.)
    if (limitPlan.budget <= 0) { outcomes.push(await fasAutoQueueSweepStale(platform, 'limit_reached')); continue; }
    if (cfg.setAt) readKeys.push(cfg.setAt);
    readKeys.push(FAS_QUEUE_TOUCHED_KEY, 'fasAutoQueued');
    if (cfg.tabId) readKeys.push(cfg.tabId);
    const st = await chrome.storage.local.get(readKeys);
    const curQueue = st[cfg.queue] || [];
    const curIndex = st[cfg.index] || 0;
    // 1.0.65: last progress on this queue (see FAS_AUTOLIST_ABANDON_MS above). Facebook uses its own fasQueueSetAt clock.
    const touchedMap = st[FAS_QUEUE_TOUCHED_KEY] || {};
    let touchedAt = cfg.setAt ? st[cfg.setAt] : touchedMap[platform];
    if (!(touchedAt > 0)) {
      const aq = (st.fasAutoQueued || {})[platform];
      if (aq && aq.at > 0 && curQueue[0] && aq.firstId === curQueue[0].id) touchedAt = aq.at;
    }
    const runState = fasAutoQueueRunState(curQueue.length, curIndex, touchedAt, Date.now(), cfg.setAt ? FAS_FB_QUEUE_STALE_MS : FAS_AUTOLIST_ABANDON_MS);
    if (runState === 'unknown_age') {
      // Start the clock; this queue is treated as active until it has been untouched for the full window.
      touchedMap[platform] = Date.now();
      await chrome.storage.local.set({ [FAS_QUEUE_TOUCHED_KEY]: touchedMap });
      outcomes.push(platform + ':skipped_active'); continue;
    }
    if (runState === 'active') { outcomes.push(platform + ':skipped_active'); continue; }
    if (runState === 'abandoned') {
      const left = curQueue.slice(curIndex);
      const idleHours = Math.round(((Date.now() - touchedAt) / 3600000) * 10) / 10;
      fasLog('warn', 'FAS_AUTOQUEUE_ABANDONED', platform + ': replaced a queue untouched for ' + idleHours + 'h (' + left.length + ' unfinished item(s), not marked listed)',
        { platform: platform, idleHours: idleHours, index: curIndex, length: curQueue.length, leftoverIds: left.slice(0, 10).map((q) => q && q.id), leftoverTitles: left.slice(0, 3).map((q) => String((q && q.title) || '').slice(0, 60)) },
        { platform: platform, itemId: left[0] && left[0].id });
      fasT('warn', 'autoqueue_abandoned', 'Replaced an old ' + platform + ' queue nobody had touched for ' + idleHours + ' hours (nothing was marked listed)', { platform: platform, flow: 'autoqueue', itemId: left[0] && left[0].id, title: left[0] && left[0].title });
      outcomes.push(platform + ':abandoned_' + left.length);
    }
    items = fasAutoQueueApplyLimit(items, limitPlan);
    if (limitPlan.budget !== Infinity) limitPlan.budget -= items.length;
    // Same write path/shape as the manual setXQueue handlers above (queue + index reset to 0).
    // autoPublish default (2026-09-17, per handoff): nobody clicked anything to get here, so
    // there is no msg.autoPublish to read -- preserve whatever the organizer already has stored
    // for this platform (st[cfg.autoPublish]) and only fall back to the same default TRUE those
    // handlers use (msg.autoPublish !== false) when nothing has ever been stored yet.
    // Kits (2026-10-16): autolist entries are stored as the server sent them (no whitelist), so add the normalized
    // quantity/isKit/kitComponents (and a guaranteed "Includes:" description) the content scripts read. Original fields kept.
    const writeObj = { [cfg.queue]: items.map((q) => Object.assign({}, q, self.FAS_KIT.queueFields(q))), [cfg.index]: 0 };
    if (cfg.autoPublish) writeObj[cfg.autoPublish] = st[cfg.autoPublish] !== false;
    if (cfg.setAt) writeObj[cfg.setAt] = Date.now();
    // The tab is cleared here and recorded again by fasAutoOpenQueueTab below (auto-publish on), or by the popup.
    if (cfg.tabId) { writeObj[cfg.tabId] = null; writeObj[cfg.tabId + 'Adopted'] = false; }
    await chrome.storage.local.set(writeObj);
    if (platform === 'FACEBOOK' && items.length) { try { await fasRefreshFbLiveTitles(); } catch (e) { /* checked again at the next refill */ } }
    // Auto queue switched on for this marketplace (the server only sends those) and "Publish automatically" on: the run
    // opens its own tab and works through it. Anything else stays loaded for the organizer to start.
    if (items.length && cfg.autoPublish && writeObj[cfg.autoPublish] === true) {
      try { await fasAutoOpenQueueTab(platform, cfg, cfg.tabId ? st[cfg.tabId] : null); }
      catch (e) { fasT('warn', 'autoqueue_tab', 'Could not open the ' + platform + ' tab: ' + ((e && e.message) || e), { platform: platform, flow: 'autoqueue' }); }
    }
    // 2026-10-21: remember what the auto queue loaded so the popup can say "N items queued" (cleared by the
    // popup's own check once the run moves on: it only shows while index is 0 and the first item id matches).
    try {
      const prior = (await chrome.storage.local.get('fasAutoQueued')).fasAutoQueued || {};
      prior[platform] = { count: items.length, firstId: items[0] && items[0].id, at: Date.now() };
      await chrome.storage.local.set({ fasAutoQueued: prior });
    } catch (e) { /* the notice is informational only */ }
    // 2026-10-27 (repost on single-quantity marketplaces): entries the server marked repostAfterSale replace a one-unit listing
    // that sold on this marketplace while stock remains (Mercari, Grailed, Facebook). One fresh listing per item, never copies.
    const reposts = items.filter((q) => q && q.repostAfterSale === true);
    if (reposts.length) fasT('info', 'autoqueue_repost_after_sale', reposts.length + ' item(s) queued again on ' + platform + ' because the last listing there sold and stock is left', { platform: platform, flow: 'autoqueue', itemId: reposts[0].id, title: reposts[0].title, ctx: { count: reposts.length, items: reposts.slice(0, 10).map((q) => ({ id: q.id, stock: q.stockRemaining })) } });
    outcomes.push(platform + ':queued_' + items.length + (reposts.length ? '_reposts_' + reposts.length : ''));
  }
  return outcomes.join(',') || 'no_platforms_configured';
}

// Opens (or reuses) the posting tab for a queue the auto queue just loaded, and records it as that queue's own tab.
async function fasAutoOpenQueueTab(platform, cfg, previousTabId) {
  if (platform === 'CRAIGSLIST') {
    // Same single-flight rule as a popup start: wait behind a running edit or removal.
    await chrome.storage.local.set({ fasCraigslistQueueTabId: null, fasCraigslistPostWaiting: false, fasCraigslistPostBeat: Date.now() });
    if (!(await fasClTryClaim('post')).ok) {
      await chrome.storage.local.set({ fasCraigslistPostWaiting: true });
      fasClWatchWaitingPost();
      return;
    }
    const clTab = await chrome.tabs.create({ url: CFG.CL_POST_URL });
    await chrome.storage.local.set({ fasCraigslistQueueTabId: clTab && clTab.id != null ? clTab.id : null, fasCraigslistPostBeat: Date.now() });
    return;
  }
  const url = { FACEBOOK: CFG.FB_CREATE_URL, GRAILED: CFG.GRAILED_POST_URL, POSHMARK: CFG.POSH_POST_URL }[platform];
  if (!url) return;
  const tabKey = cfg.tabId || 'fasPoshmarkQueueTabId';
  const prevId = previousTabId != null ? previousTabId : (await chrome.storage.local.get([tabKey]))[tabKey];
  // Reuse the last run's tab while it is still on that marketplace, so refills do not pile up tabs.
  const prev = prevId != null ? await tabsGet(prevId) : null;
  const host = new URL(url).hostname.replace(/^www\./, '');
  let tab = null;
  if (prev && typeof prev.url === 'string' && prev.url.indexOf(host) !== -1) tab = await chrome.tabs.update(prevId, { url: url });
  if (!tab) tab = await chrome.tabs.create({ url: url });
  await fasRecordQueueTab(tabKey, tab);
}

// True when a posting queue for this platform is already mid-run (organizer manually posting,
// or a prior auto-renew run still in flight) -- auto-renew must never clobber an in-progress
// queue by overwriting fasQueue/fasCraigslistQueue out from under a live content script.
// Skips this platform for the current alarm tick; the item stays due and is picked up on the
// NEXT tick since nothing here marks it renewed until fas-content.js/fas-craigslist.js's own
// markListed call actually succeeds.
async function hasActiveQueue(platform) {
  if (platform === 'CRAIGSLIST') {
    const { fasCraigslistQueue = [], fasCraigslistIndex = 0 } = await chrome.storage.local.get(['fasCraigslistQueue', 'fasCraigslistIndex']);
    return fasCraigslistIndex < fasCraigslistQueue.length;
  }
  // ADR-102 (2026-08-09): Gumtree Australia -- same shape as the Craigslist branch above.
  if (platform === 'GUMTREE_AU') {
    const { fasGumtreeAuQueue = [], fasGumtreeAuIndex = 0 } = await chrome.storage.local.get(['fasGumtreeAuQueue', 'fasGumtreeAuIndex']);
    return fasGumtreeAuIndex < fasGumtreeAuQueue.length;
  }
  const { fasQueue = [], fasIndex = 0 } = await chrome.storage.local.get(['fasQueue', 'fasIndex']);
  return fasIndex < fasQueue.length;
}

// Builds one posting-queue entry from a full /extension/items record. Deliberately mirrors
// popup.js's startQueue() field list exactly (same never-invent-a-value rule for location
// fields) -- this is the one place outside popup.js that needs to build a queue entry, since
// auto-renewal runs with no popup open at all.
// Price/shipping-change awareness (2026-08-09, Patrick): `full` comes from a fresh
// apiFetch('/extension/items') call made at the top of autoRenewDueItems(), i.e. a live DB
// read at renewal time -- NOT a snapshot cached from the item's original post. So price,
// shippingOverride, packageWeightOz/aiPackageWeightOz, and allowBestOffer/bestOfferMinimumAmt
// always reflect whatever the organizer has set as of the renewal moment, automatically --
// no separate diffing/staleness logic needed, since renewal already re-drives the full posting
// flow (a new post, not an in-place edit -- neither platform offers an edit API) with current data.
function buildRenewalQueueItem(it, organizerEmail) {
  return {
    id: it.id, title: it.title, price: it.price, condition: it.condition,
    conditionRaw: it.conditionRaw, conditionGrade: it.conditionGrade, // fas-condition.js
    // Kits (2026-10-16): description (Includes list ensured), quantity (current stock), isKit, kitComponents -- see config.js FAS_KIT.
    ...self.FAS_KIT.queueFields(it),
    category: it.category, photoUrls: it.photoUrls || [],
    // S-EXT-CATEGORY-MAPS (2026-10-05): renewals use the same exact category leaves as popup.js's queue map
    // (/extension/items carries them; absent stays undefined and the content script falls back to its own search).
    vintedCategoryId: it.vintedCategoryId, vintedCategoryPath: it.vintedCategoryPath,
    vintedCategorySource: it.vintedCategorySource,
    poshmarkCategoryId: it.poshmarkCategoryId, poshmarkCategoryPath: it.poshmarkCategoryPath,
    poshmarkCategorySource: it.poshmarkCategorySource,
    mercariCategoryId: it.mercariCategoryId, mercariCategoryPath: it.mercariCategoryPath,
    mercariCategorySource: it.mercariCategorySource,
    grailedCategoryId: it.grailedCategoryId, grailedCategoryPath: it.grailedCategoryPath,
    grailedCategorySource: it.grailedCategorySource,
    craigslistCategoryId: it.craigslistCategoryId, craigslistCategoryPath: it.craigslistCategoryPath,
    craigslistCategorySource: it.craigslistCategorySource,
    packageWeightOz: it.packageWeightOz, aiPackageWeightOz: it.aiPackageWeightOz,
    // S-EXT-MERCARI-BATCH-8 (2026-08-23): package dims now flow through, same pattern as bestOfferAutoAcceptAmt
    packageLengthIn: it.packageLengthIn, packageWidthIn: it.packageWidthIn, packageHeightIn: it.packageHeightIn,
    shippingOverride: it.shippingOverride,
    localPickupOnly: it.localPickupOnly === true, // S-VINTED-PICKUP-ONLY: same passthrough as popup.js's queue map
    allowBestOffer: it.allowBestOffer, bestOfferMinimumAmt: it.bestOfferMinimumAmt,
    bestOfferAutoAcceptAmt: it.bestOfferAutoAcceptAmt, // S-EXT-MERCARI-BATCH-4 (2026-08-23) -- same passthrough as popup.js's queue map
    city: it.city, geographicArea: it.geographicArea, saleCity: it.saleCity,
    postal: it.postal, postalCode: it.postalCode, zip: it.zip, saleZip: it.saleZip,
    saleAddress: it.saleAddress,
    email: organizerEmail || null
  };
}

// Auto-renew path (fasAutoRenew=true, now the default).
// CORRECTED 2026-08-09 (ADR-100, S10/S11/S12): originally every due item re-drove the full
// posting flow (a repost) regardless of platform or whether anything actually changed. Patrick
// caught that this wastes resources and risks the account getting flagged for bulk automated
// reposting, when Facebook already offers a lightweight, platform-sanctioned "Renew listing"
// button for exactly this purpose. Due items are now split three ways:
//   1. FACEBOOK, price unchanged since last post -- native "Renew listing" click via the
//      lightweight fasRenewalQueue + fas-remove.js's renewOne() (ADR-100, S10/S11).
//   2. FACEBOOK, price changed since last post -- falls back to the existing full-repost fbQueue
//      path (unchanged): a plain Renew click doesn't update listing content, only freshness/
//      position (Craigslist's own docs list "editing" and "renewing" as separate actions for
//      exactly this reason), so a changed item needs a real repost to carry the new price.
//   3. CRAIGSLIST -- CHANGED 2026-09-27 (Patrick-approved switch to native "Renew All"). The old
//      full-repost clQueue path for every due Craigslist item is REMOVED. ADR-100 S11's original
//      blocker ("the account page's manage-postings links resisted a plain DOM query when
//      checked live") is now root-caused and fixed: the postings table lives inside a
//      cross-origin iframe (accounts.craigslist.org/login/home), invisible to a plain
//      querySelector from the top-level www.craigslist.org/account page -- not a wrong selector,
//      a wrong frame. fas-craigslist-removal-frame.js already runs inside that exact iframe
//      (manifest: that path, all_frames) for the removal flow, so the native renew click lives
//      there too (runCraigslistRenewAll()). LIVE-VERIFIED 2026-09-27 against Patrick's real
//      account (artifactmi@gmail.com, 261 postings): the control is
//      `#accountRenewAllForm button.account-renew-all-btn` (form carries class
//      `has-renewables` when eligible postings exist); clicking it swaps the button's icon/text
//      to "renewing, please wait..." confirming a real async bulk-renew request fires. Full
//      completion signal (text reverting away from "please wait...") was not confirmed live in
//      the verification window -- runCraigslistRenewAll() polls for that with a generous timeout
//      and reports failure/UNVERIFIED rather than guessing success if it never resolves. Craigslist
//      renews ALL eligible postings in one action (there is no per-item native renew control), so
//      this is triggered once whenever ANY Craigslist item is due (not queued per-item like
//      Facebook/Gumtree), and on a confirmed success every item currently listed+active on
//      Craigslist (marketplaceListedCraigslist, from the same /extension/items response already
//      fetched below) is marked renewed via the existing reportItemListedOnce() path -- Craigslist's
//      bulk action doesn't distinguish which postings it touched, so FindA.Sale can't either.
// "Price changed" reuses the EXISTING getPendingUpdates/marketplaceListedPrice staleness check
// (ADR-086) -- not rebuilt. Shipping-change detection has no equivalent tracked field to diff
// against today (no marketplaceListedShippingOverride-style snapshot exists); adding one is a
// schema change and out of scope for this dispatch -- DECISION NEEDED, flagged in the handoff.
async function autoRenewDueItems(dueItems) {
  if (!dueItems.length) return 'no_items';
  // A renewal already done but not yet recorded still reads as due: record it first, and leave out whatever is still waiting.
  await flushPendingListedReports();
  const waiting = (await chrome.storage.local.get([FAS_PENDING_LISTED_KEY]))[FAS_PENDING_LISTED_KEY] || [];
  dueItems = dueItems.filter((d) => !waiting.some((r) => r.itemId === d.id && (r.platform || 'FACEBOOK') === (d.platform || 'FACEBOOK')));
  if (!dueItems.length) return 'no_items';
  const itemsResp = await apiFetch('/extension/items');
  if (!itemsResp.ok) return 'error:' + (itemsResp.error || itemsResp.status);
  const fullItems = (itemsResp.data && itemsResp.data.items) || [];
  const organizerEmail = (itemsResp.data && itemsResp.data.organizer && itemsResp.data.organizer.email) || null;
  const fullItemById = new Map(fullItems.map((it) => [it.id, it]));

  // Price-staleness set, reused from the existing ADR-086 detector -- a non-fatal fetch: if it
  // fails, fall back to treating NO items as stale (i.e. everything goes through native renew)
  // rather than blocking renewal entirely on a secondary endpoint being briefly unreachable.
  let staleIds = new Set();
  try {
    const updatesResp = await apiFetch('/extension/pending-updates');
    if (updatesResp.ok) {
      staleIds = new Set(((updatesResp.data && updatesResp.data.items) || []).map((i) => i.id));
    }
  } catch (e) { /* non-fatal, see comment above */ }

  const fbQueue = [];       // full-repost fallback (price changed)
  const gtQueue = [];       // full-repost, unchanged for Gumtree Australia (ADR-102 -- no native
                             // renew/bump action has ever been verified live, see fas-gumtree-au.js's
                             // trailing verification-needed list; always reposts, never a guessed
                             // native-renew click)
  const fbRenewQueue = [];  // lightweight native-renew queue: {id, title, saleId}
  const fbPriceChanged = []; // 1.0.90: due items whose price changed (renewed natively, price pushed by the edit engine)
  let craigslistDueCount = 0; // CHANGED 2026-09-27: Craigslist no longer queues per item -- native
                               // Renew All (see comment above) renews everything eligible in one
                               // action, so only a count is needed to decide whether to trigger it.

  for (const due of dueItems) {
    const full = fullItemById.get(due.id);
    if (!full) continue; // no longer AVAILABLE/listable -- getExtensionItems already excludes it
    if (due.platform === 'CRAIGSLIST') {
      craigslistDueCount++;
    } else if (due.platform === 'GUMTREE_AU') {
      gtQueue.push(buildRenewalQueueItem(full, organizerEmail));
    } else if (full.facebookRestricted === true) {
      // Facebook Commerce Policy defense-in-depth: getPendingRenewals already excludes
      // coin/currency items due on FACEBOOK (extensionController.ts), so `dueItems` should
      // never contain one -- this is a belt-and-suspenders skip in case a due item was cached
      // before that server-side filter existed. Never queue for a full repost OR a native
      // "Renew listing" click.
      continue;
    } else if (staleIds.has(due.id)) {
      // 1.0.90: a price-changed live Facebook listing is no longer reposted as a brand-new listing (the old one stayed up, a
      // duplicate). It is renewed natively like any other due item and its new price goes through the price-edit engine
      // (checkPendingUpdates -> fasEditEnqueue, the same path every price change uses), which edits the live listing in place.
      fbRenewQueue.push({ id: full.id, title: full.title, saleId: full.saleId });
      fbPriceChanged.push(full.id);
    } else {
      fbRenewQueue.push({ id: full.id, title: full.title, saleId: full.saleId });
    }
  }

  fasT('info', 'renew_plan', 'Renewal plan: ' + dueItems.length + ' due -- Facebook repost (price changed) ' + fbQueue.length + ', Facebook native renew ' + fbRenewQueue.length + ', Craigslist Renew All ' + (craigslistDueCount ? 'yes' : 'no') + ', Gumtree repost ' + gtQueue.length, { flow: 'renew', ctx: { due: dueItems.length, fbRepost: fbQueue.length, fbRenew: fbRenewQueue.length, craigslist: craigslistDueCount, gumtree: gtQueue.length, priceStale: staleIds.size } });
  let started = 0;
  // S-EXT-FB-ACCOUNT-UNAVAILABLE: no Facebook repost or native renew while the account is
  // flagged unavailable -- the removal flow owns the (24h) re-probe.
  const facebookUnavailable = !!(await getPlatformUnavailable('FACEBOOK'));
  if (facebookUnavailable) { if (fbQueue.length || fbRenewQueue.length) fasT('warn', 'renew_skipped', 'Facebook renewals skipped: the Facebook account is flagged unavailable', { platform: 'FACEBOOK', flow: 'renew', ctx: { skipped: fbQueue.length + fbRenewQueue.length } }); fbQueue.length = 0; fbRenewQueue.length = 0; }
  if (fbPriceChanged.length && !facebookUnavailable) {
    try { await checkPendingUpdates(); } catch (e) { /* the regular removal alarm tick retries the price push */ }
  }
  // 1.0.90: fbQueue stays empty (see above); kept so a future repost path must remove the old listing first. The organizer's
  // stored "Publish automatically" choice is never overridden here.
  if (fbQueue.length && !(await hasActiveQueue('FACEBOOK'))) {
    const { fasAutoPublish: renewAutoPublish = true } = await chrome.storage.local.get(['fasAutoPublish']);
    await chrome.storage.local.set({ fasQueue: fbQueue, fasIndex: 0, fasAutoPublish: renewAutoPublish !== false, fasQueueSetAt: Date.now(), fasQueueTabId: null, fasQueueTabIdAdopted: false });
    const renewTab = await chrome.tabs.create({ url: CFG.FB_CREATE_URL, active: false });
    await fasRecordQueueTab('fasQueueTabId', renewTab);
    started += fbQueue.length;
  }
  // CHANGED 2026-09-27 (Patrick-approved native Renew All switch, see this function's header
  // comment): shares the SAME cross-platform removal tab lifecycle as Craigslist's own removal
  // flow (silentCrossPlatformRemovalInProgress/openSilentCrossPlatformRemovalTab/
  // finishSilentCrossPlatformRemoval, defined above) rather than the old full-repost
  // fasCraigslistQueue -- both land on the same accounts.craigslist.org iframe, and
  // fas-craigslist-removal-frame.js's own entrypoint tries a queued removal first, then a
  // requested renew-all, so the two flows never race for the tab.
  // ADDED 2026-10-10 (Craigslist reload-loop fix): 6h cooldown after ANY Renew All attempt or a
  // granted in-flight click, so a failed/unverified run can never be re-triggered in a tight loop.
  const FAS_CL_RENEWALL_COOLDOWN_MS = 6 * 60 * 60 * 1000;
  let craigslistRenewAllCooling = false;
  if (craigslistDueCount > 0) {
    const clSt = await chrome.storage.local.get(['fasCraigslistRenewAllLastAttemptAt', 'fasCraigslistRenewAllInFlight']);
    const lastAt = Math.max(Number(clSt.fasCraigslistRenewAllLastAttemptAt) || 0, (clSt.fasCraigslistRenewAllInFlight && Number(clSt.fasCraigslistRenewAllInFlight.at)) || 0);
    if (lastAt && Date.now() - lastAt < FAS_CL_RENEWALL_COOLDOWN_MS) {
      craigslistRenewAllCooling = true;
      console.log('[FAS Craigslist Renew All] cooldown skip, last attempt ' + Math.round((Date.now() - lastAt) / 60000) + ' min ago');
      fasLog('info', 'autoRenewDueItems', 'Craigslist Renew All skipped: cooldown', { minutesSinceLastAttempt: Math.round((Date.now() - lastAt) / 60000) });
      fasT('info', 'renew_skipped', 'Craigslist Renew All skipped: the 6 hour cooldown is still running (last attempt ' + Math.round((Date.now() - lastAt) / 60000) + ' min ago)', { platform: 'CRAIGSLIST', flow: 'renew', ctx: { minutesSinceLastAttempt: Math.round((Date.now() - lastAt) / 60000) } });
    }
  }
  let craigslistRenewGate = { ok: true };
  if (craigslistDueCount > 0 && !craigslistRenewAllCooling && !(await silentCrossPlatformRemovalInProgress('CRAIGSLIST'))) {
    craigslistRenewGate = await fasClTryClaim('removal');   // single-flight: Renew All waits for an active Craigslist post / edit and runs on the next renewal check
    if (!craigslistRenewGate.ok) fasT('info', 'renew_skipped', 'Craigslist Renew All is waiting: ' + craigslistRenewGate.reason, { platform: 'CRAIGSLIST', flow: 'renew', ctx: { heldBy: craigslistRenewGate.heldBy } });
  }
  if (craigslistDueCount > 0 && !craigslistRenewAllCooling && craigslistRenewGate.ok && !(await silentCrossPlatformRemovalInProgress('CRAIGSLIST'))) {
    await chrome.storage.local.set({ fasCraigslistRenewAllRequested: true });
    await openSilentCrossPlatformRemovalTab('CRAIGSLIST');
    started += craigslistDueCount;
  }
  if (gtQueue.length && !(await hasActiveQueue('GUMTREE_AU'))) {
    await chrome.storage.local.set({ fasGumtreeAuQueue: gtQueue, fasGumtreeAuIndex: 0 });
    chrome.tabs.create({ url: CFG.GT_POST_URL, active: false });
    started += gtQueue.length;
  }
  // Native-renew queue shares the SAME you/selling management tab lifecycle as the removal flow
  // (silentRemovalInProgress/openSilentRemovalTab/finishSilentRemoval, defined above) rather than
  // tracking a second independent tab -- both flows target the same page and fas-remove.js's
  // start() already checks removal-then-renewal in one visit (see its 2026-08-09 comment). Guard
  // against opening a second tab if a removal (or a prior renewal) is already using it; the
  // renewal queue stays stored and gets picked up on the NEXT poll/tab-open instead.
  if (fbRenewQueue.length && !(await silentRemovalInProgress()) && (await fasFbPaceOpen('RENEW')).ok) {
    const fbRenewBatch = fbRenewQueue.slice(0, FAS_FB_RUN_MAX);
    await chrome.storage.local.set({ fasRenewalQueue: fbRenewBatch, fasRenewalIndex: 0, fasRemovalFetchedAt_RENEWAL: Date.now() });
    // Facebook's own renew screen first (one page for many listings); what it cannot handle falls back to the selling page.
    await openSilentRemovalTab(FAS_FB_RENEW_DIALOG_URL);
    started += fbRenewBatch.length;
  }
  fasT(started ? 'info' : 'info', 'renew_result', started ? 'Auto-renew started for ' + started + ' item(s)' : 'Auto-renew started nothing (a queue is already active or everything was skipped)', { flow: 'renew', ctx: { started: started } });
  return started ? 'auto_renew_started:' + started : 'skipped_active_queue';
}

// Notify-only path (fasAutoRenew=false, now opt-out only): mirrors checkSavedSearchAlerts's
// notification-per-match shape exactly -- one notification per due item, deep-linking to the
// item's sale page so the organizer lands on the right listing to renew manually.
async function notifyDueRenewals(dueItems) {
  if (!dueItems.length) return 'no_items';
  for (const due of dueItems) {
    const notifId = 'fasRenewDue_' + due.id;
    const url = due.saleId ? ('https://finda.sale/sales/' + due.saleId) : 'https://finda.sale/organizer/marketplace-extension';
    await chrome.storage.local.set({ ['fasRenewUrl_' + due.id]: url });
    const platformLabel = due.platform === 'CRAIGSLIST' ? 'Craigslist' : due.platform === 'GUMTREE_AU' ? 'Gumtree Australia' : 'Facebook Marketplace';
    chrome.notifications.create(notifId, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'FindA.Sale -- listing due for renewal',
      message: '"' + due.title + '" is due to be renewed on ' + platformLabel + '.',
      priority: 1
    });
  }
  return 'notified:' + dueItems.length;
}

// opts.facebookOnly: the regular tick renews Facebook through the day; the daily alarm covers every marketplace.
async function checkRenewals(opts) {
  const facebookOnly = !!(opts && opts.facebookOnly);
  if (facebookOnly) {
    const { fasAutoRenew: autoOn = true } = await chrome.storage.local.get(['fasAutoRenew']);
    if (!autoOn || (await fasIsPlatformPaused('FACEBOOK'))) return 'no_items';
  }
  const resp = await apiFetch('/extension/pending-renewals?pace=1');
  if (!resp.ok) return 'error:' + (resp.error || resp.status);
  const pausedForRenew = await fasGetPausedPlatforms();
  const dueItems = ((resp.data && resp.data.items) || []).filter((d) => pausedForRenew.indexOf(d.platform) === -1 && (!facebookOnly || d.platform === 'FACEBOOK'));
  if (!dueItems.length) return 'no_items';

  // 2026-08-09 (Patrick): default flipped true -- "renews should be automated not nudged".
  const { fasAutoRenew = true } = await chrome.storage.local.get(['fasAutoRenew']);
  if (!fasAutoRenew) { fasT('info', 'renew_notify_only', dueItems.length + ' listing(s) due for renewal; auto-renew is off so only a notification was sent', { flow: 'renew', ctx: { due: dueItems.length } }); return await notifyDueRenewals(dueItems); }

  // (2026-08-08 login gate) Craigslist auto-renew re-drives the guest-postable posting flow
  // with no human present -- fine when actually logged into a Craigslist account (verification
  // is typically skipped for logged-in posters), but likely to silently strand a background tab
  // at a phone/email/CAPTCHA verification wall when logged out, with nobody there to clear it.
  // Only acts on a POSITIVELY observed logged-out reading (fasCraigslistLoginState === false,
  // set by fas-craigslist.js's isLoggedIntoCraigslist via the craigslistLoginStateObserved
  // message below) -- an unknown/never-observed state (null/undefined, e.g. before the organizer
  // has ever opened a Craigslist tab on this install) falls through to the original
  // unconditional auto-renew call, so this can only ever get MORE permissive as real signal
  // accumulates, never silently disable a feature that used to work.
  // ADR-102 (2026-08-09): Gumtree Australia gets the SAME logged-out gate as Craigslist above,
  // for a stronger reason -- its entire posting flow is login-walled (unlike Craigslist, which is
  // guest-postable), so an unattended auto-renew run against a logged-out Gumtree AU session would
  // strand at the sign-in wall with nobody there to clear it, every single time. Only acts on a
  // POSITIVELY observed logged-out reading, same as Craigslist's gate (see the comment above) --
  // an unknown/never-observed state falls through to auto-renew, same permissive default.
  const { fasCraigslistLoginState = null, fasGumtreeAuLoginState = null } =
    await chrome.storage.local.get(['fasCraigslistLoginState', 'fasGumtreeAuLoginState']);
  if (fasCraigslistLoginState === false || fasGumtreeAuLoginState === false) {
    const loggedOutPlatforms = [];
    if (fasCraigslistLoginState === false) loggedOutPlatforms.push('CRAIGSLIST');
    if (fasGumtreeAuLoginState === false) loggedOutPlatforms.push('GUMTREE_AU');
    fasT('warn', 'renew_logged_out', 'Not auto-renewing on ' + loggedOutPlatforms.join(' + ') + ': last seen signed out (notification only)', { flow: 'renew', ctx: { platforms: loggedOutPlatforms } });
    const notifyDue = dueItems.filter((d) => loggedOutPlatforms.includes(d.platform));
    const otherDue = dueItems.filter((d) => !loggedOutPlatforms.includes(d.platform));
    const notifyOutcome = notifyDue.length ? await notifyDueRenewals(notifyDue) : 'no_items';
    const otherOutcome = otherDue.length ? await autoRenewDueItems(otherDue) : 'no_items';
    return 'notified_logged_out:' + notifyOutcome + ' other_auto_renewed:' + otherOutcome;
  }

  return await autoRenewDueItems(dueItems);
}

// ---- Loads its own newer files (1.0.113) ----------------------------------------------------
// The extension runs from a folder on the organizer's PC, and Chrome keeps the version it loaded until someone presses Reload. Every few
// minutes: read the folder's manifest.json, and once a newer version has settled, every file it needs is there, and nothing is running,
// reload. Decisions are in fas-self-update.js. Queues, holds and settings live in chrome.storage.local, which a reload keeps.
const FAS_SELF_UPDATE_ALARM = 'fasSelfUpdate';
const FAS_SELF_UPDATE_KEY = 'fasSelfUpdate';      // { version, since, tried: { version, at } }
const FAS_SELF_UPDATE_PERIOD_MINUTES = 10;
const FAS_SELF_UPDATE_QUIET_MS = 3 * 60 * 1000;   // no activity recorded by any page or the worker for this long
// A listing form open in any tab: a reload would cut the extension off from it halfway, and it may hold the organizer's own typing.
const FAS_SELF_UPDATE_FORM_RE = /facebook\.com\/marketplace\/(create|edit)|post\.craigslist\.org|poshmark\.com\/(create-listing|edit-listing)|mercari\.com\/sell|vinted\.[a-z.]+\/items\/(new|\d+\/edit)|grailed\.com\/(sell|listings\/\d+\/edit)|gumtree\.com\.au\/p-/i;

async function ensureSelfUpdateAlarm() {
  const existing = await chrome.alarms.get(FAS_SELF_UPDATE_ALARM);
  if (!existing) chrome.alarms.create(FAS_SELF_UPDATE_ALARM, { delayInMinutes: FAS_SELF_UPDATE_PERIOD_MINUTES, periodInMinutes: FAS_SELF_UPDATE_PERIOD_MINUTES });
}
chrome.runtime.onInstalled.addListener(ensureSelfUpdateAlarm);
chrome.runtime.onStartup.addListener(ensureSelfUpdateAlarm);

async function fasSelfUpdateRead(file) {
  const r = await fetch(chrome.runtime.getURL(file), { cache: 'no-store' });
  const text = r.ok ? await r.text() : '';
  if (!text) throw new Error('unreadable ' + file);
  return text;
}
// -> '' when nothing would be interrupted, else a short reason. Any doubt counts as busy.
async function fasSelfUpdateBusy() {
  try {
    if (fasEditPumping || fasPoshShipRunning || !(await fasEditRunLockFree())) return 'edit';
    if (await silentRemovalInProgress()) return 'removal';
    for (const p of Object.keys(FAS_CROSS_PLATFORM_REMOVAL_CONFIG)) if (await silentCrossPlatformRemovalInProgress(p)) return 'removal';
    const tabs = await chrome.tabs.query({});
    if (tabs.some((t) => FAS_SELF_UPDATE_FORM_RE.test(String(t.url || t.pendingUrl || '')))) return 'form_open';
    const key = (self.FAS_TRACE && self.FAS_TRACE.KEY) || 'fasTrace';
    const trace = (await chrome.storage.local.get([key]))[key] || [];
    const last = trace.length ? Number(trace[trace.length - 1].t) || 0 : 0;
    if (Date.now() - last < FAS_SELF_UPDATE_QUIET_MS) return 'recent_work';
    return '';
  } catch (e) { return 'unknown'; }
}
async function fasSelfUpdateCheck() {
  const U = self.FAS_SELF_UPDATE;
  const running = chrome.runtime.getManifest().version;
  const manifest = JSON.parse(await fasSelfUpdateRead('manifest.json'));
  const state = (await chrome.storage.local.get([FAS_SELF_UPDATE_KEY]))[FAS_SELF_UPDATE_KEY] || {};
  const ask = (busy) => U.decide({ running: running, disk: manifest.version, state: state, now: Date.now(), busy: busy });
  let d = ask('');
  if (d.action === 'reload') {
    // Only now look at what is running, and read every file the new version needs.
    d = ask(await fasSelfUpdateBusy());
    if (d.action === 'reload') {
      const files = U.filesOf(manifest);
      for (const f of files) {
        const text = await fasSelfUpdateRead(f);
        if (f === (manifest.background && manifest.background.service_worker)) for (const g of U.importsOf(text)) await fasSelfUpdateRead(g);
      }
    }
  }
  if (JSON.stringify(d.state) !== JSON.stringify(state)) await chrome.storage.local.set({ [FAS_SELF_UPDATE_KEY]: d.state });
  if (d.action !== 'reload') return d.reason;
  fasLog('info', 'fasSelfUpdate', 'Loading version ' + manifest.version + ' (was ' + running + ')');
  await new Promise((r) => setTimeout(r, 1500));   // let the log line leave
  chrome.runtime.reload();
  return 'reloading';
}

// 1.0.116: sold prices from the seller's own order pages. FindA.Sale says which marketplaces have sales without a price; this reads
// that marketplace's order page (fas-sale-orders.js, read only) in an inactive tab, sends the rows and closes the tab. One marketplace
// at a time, only while nothing else runs, and each group of sales is looked for at most three times, a day apart.
// 1.0.117: canceled and returned orders come with how they ended, so FindA.Sale can put a canceled one back on sale.
// Facebook is never opened for this: its orders are read only when its order page is already open.
const FAS_SALE_ORDERS_KEY = 'fasSaleOrders';   // { askedAt, tab, seen: { VINTED: { key, tries, at } } }
const FAS_SALE_ORDERS_ASK_MS = 60 * 60 * 1000;
const FAS_SALE_ORDERS_AGAIN_MS = 20 * 60 * 60 * 1000;
const FAS_SALE_ORDERS_TRIES = 3;
const FAS_SALE_ORDERS_RETRY_ALARM = 'fasSaleOrdersRetry';
async function fasSaleOrdersLoaded(tabId) {
  for (let i = 0; i < 40; i++) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
async function fasSaleOrdersFrom(tabId, platform, look) {
  await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['fas-sale-orders.js'] });
  const out = await chrome.scripting.executeScript({ target: { tabId: tabId }, args: [platform, look], func: (p, l) => self.FAS_SALE_ORDERS.read(p, document, { look: l }) });
  return (out && out[0] && out[0].result) || { ok: false, why: 'no_result', orders: [] };
}
const fasSendSaleOrders = (platform, orders) => apiFetch('/extension/sale-orders', { method: 'POST', body: { platform: platform, orders: orders } });
async function fasReadSaleOrders() {
  const st = (await chrome.storage.local.get([FAS_SALE_ORDERS_KEY]))[FAS_SALE_ORDERS_KEY] || {};
  const save = (patch) => chrome.storage.local.set({ [FAS_SALE_ORDERS_KEY]: Object.assign(st, patch) });
  if (st.tab) { await chrome.tabs.remove(st.tab).catch(() => {}); await save({ tab: null }); }   // left behind by a reload
  if (Date.now() - (Number(st.askedAt) || 0) < FAS_SALE_ORDERS_ASK_MS) return 'asked_recently';
  if (await fasSelfUpdateBusy()) {
    // 1.0.119: other work runs every few minutes and could meet this alarm each time, so it asks again shortly instead of in ten minutes.
    chrome.alarms.create(FAS_SALE_ORDERS_RETRY_ALARM, { delayInMinutes: 2 });
    return 'busy';
  }
  const r = await apiFetch('/extension/sale-orders');
  if (!r || !r.ok) return 'not_answered';
  await save({ askedAt: Date.now() });
  const wanted = r.data && Array.isArray(r.data.wanted) ? r.data.wanted : [];
  // 1.0.118: an open Facebook order page is read first, and beside another marketplace: it opens no tab, and it came last in line
  // behind marketplaces that ask again every day.
  wanted.sort((a, b) => (b.platform === 'FACEBOOK') - (a.platform === 'FACEBOOK'));
  const seen = st.seen || {};
  let done = '';
  for (const w of wanted) {
    const pages = self.FAS_SALE_ORDERS.PAGES[w.platform], last = seen[w.platform] || {};
    if (!pages) continue;
    const same = last.key === w.key;
    if (same && last.tries >= FAS_SALE_ORDERS_TRIES) continue;
    if (Date.now() - (Number(last.at) || 0) < (same ? FAS_SALE_ORDERS_AGAIN_MS : FAS_SALE_ORDERS_ASK_MS)) continue;
    if (await fasIsPlatformPaused(w.platform)) continue;
    // 1.0.119: a tab that Chrome put to sleep answers with an empty page.
    const own = w.platform === 'FACEBOOK' ? (await chrome.tabs.query({ url: pages[0].split('?')[0] + '*' })).find((t) => !t.discarded && !t.frozen) : null;
    if (w.platform === 'FACEBOOK' && !own) continue;

    let found = [], why = '', orders = [], filled = 0, back = 0;
    const send = async (rows) => {
      const sent = rows.length ? await fasSendSaleOrders(w.platform, rows) : null;
      const data = sent && sent.ok && sent.data ? sent.data : {};
      filled += data.summary ? data.summary.filled : 0;
      back += Number(data.putBack) || 0;
      return Array.isArray(data.lookUp) ? data.lookUp : [];
    };
    try {
      if (own) found = (await fasSaleOrdersFrom(own.id, w.platform, true)).orders;
      else {
        for (const url of pages) {
          const tab = st.tab ? await chrome.tabs.update(st.tab, { url: url }) : await chrome.tabs.create({ url: url, active: false });
          await save({ tab: tab.id });
          await new Promise((res) => setTimeout(res, 1500));
          if (!(await fasSaleOrdersLoaded(tab.id))) { why = 'not_loaded'; continue; }
          const got = await fasSaleOrdersFrom(tab.id, w.platform, false);
          if (!got.ok) why = got.why;
          found = found.concat(got.orders);
        }
      }
      orders = self.FAS_SALE_ORDERS.finish(found);
      const ask = await send(orders);
      if (w.platform === 'VINTED' && ask.length && st.tab) {   // titles that changed since: the order still names its listing
        const again = await chrome.scripting.executeScript({ target: { tabId: st.tab }, args: [orders.filter((o) => ask.includes(o.orderId))], func: (rows) => self.FAS_SALE_ORDERS.lookUp(rows) });
        await send((again && again[0] && again[0].result) || []);
      }
    } catch (e) { why = String((e && e.message) || e).slice(0, 120); }
    if (st.tab) { await chrome.tabs.remove(st.tab).catch(() => {}); await save({ tab: null }); }
    if (own && !orders.length) continue;   // his page was still loading or empty: look again in an hour, this was no try

    seen[w.platform] = { key: w.key, tries: same ? last.tries + 1 : 1, at: Date.now() };
    await save({ seen: seen });
    fasLog(why && !orders.length ? 'warn' : 'info', 'saleOrders', w.platform + ': ' + orders.length + ' order(s) read, ' + filled + ' sale(s) filled in' + (back ? ', ' + back + ' back on sale' : '') + (why ? ' (' + why + ')' : ''));
    done = done ? done + ', ' + w.platform : w.platform;
    if (!own) return done;
  }
  return done || 'nothing_due';
}

// A batch that came due while Chrome was closed runs once, now; its own break follows.
chrome.runtime.onStartup.addListener(() => { fasGuardQueueOwner().then(fasFbResumeBatch).catch(() => {}); });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === FAS_SELF_UPDATE_ALARM) {
    const update = await fasSelfUpdateCheck().catch(() => '');   // a missing or half-written file: look again next time
    if (update !== 'reloading') await fasReadSaleOrders().catch(() => {});
    return;
  }
  if (alarm.name === FAS_SALE_ORDERS_RETRY_ALARM) {
    await fasReadSaleOrders().catch(() => {});
    return;
  }
  await fasGuardQueueOwner();
  if (alarm.name === FAS_FB_BATCH_ALARM) {
    await fasFbResumeBatch();
    return;
  }
  if (alarm.name === FAS_CL_RESUME_ALARM) {
    await fasClResumeDue(false);
    return;
  }
  if (alarm.name === FAS_CRAIGSLIST_SESSION_ALARM) {
    // 2026-09-17: resumes a Craigslist run paused by startCraigslistSessionCooldown().
    // 2026-09-25: now reactive-only (craigslistRateLimitHit safety net) -- the proactive
    // CRAIGSLIST_SESSION_CAP boundary that used to also pause here is removed, see
    // ADR-craigslist-pacing-retune-2026-09-25.md.
    // chrome.alarms fires this even if the service worker was killed and restarted while waiting --
    // that's the whole reason this uses chrome.alarms instead of a raw setTimeout/sleep() for a
    // delay this long (CRAIGSLIST_SESSION_COOLDOWN_MINUTES, currently 40 minutes).
    const { fasCraigslistSessionPausedTabId = null } = await chrome.storage.local.get(['fasCraigslistSessionPausedTabId']);
    await chrome.storage.local.set({ fasCraigslistSessionPaused: false, fasCraigslistSessionResumeAt: null, fasCraigslistSessionPausedTabId: null });
    if (fasCraigslistSessionPausedTabId != null) {
      chrome.tabs.update(fasCraigslistSessionPausedTabId, { url: FAS_CRAIGSLIST_POST_URL }, () => {
        if (chrome.runtime.lastError) {
          // Tab was closed while paused, most likely -- not an error worth surfacing loudly. The
          // queue index is already correctly persisted, so the run resumes normally whenever
          // Craigslist's post page is opened again (manually or by a future run).
          console.warn('[FAS Craigslist] session-cooldown resume: tab', fasCraigslistSessionPausedTabId, 'unavailable -', chrome.runtime.lastError.message);
        }
      });
    }
    return;
  }
  if (alarm.name === FAS_SAVED_SEARCH_ALARM) {
    return checkSavedSearchAlerts()
      .catch((e) => 'error:' + String((e && e.message) || e))
      .then((outcome) => chrome.storage.local.set({
        fasLastSavedSearchAlarmFiredAt: Date.now(),
        fasLastSavedSearchOutcome: outcome
      }))
      // Self-reschedule with jitter -- see fasJitteredMinutes() above.
      .then(() => chrome.alarms.create(FAS_SAVED_SEARCH_ALARM, { delayInMinutes: fasJitteredMinutes(FAS_SAVED_SEARCH_ALARM_PERIOD_MINUTES) }));
  }
  if (alarm.name === FAS_FB_SITTING_ALARM) {
    await checkPendingRemovals().catch(() => {});
    await checkRenewals({ facebookOnly: true }).catch(() => {});
    return;
  }
  if (alarm.name === FAS_RENEW_ALARM) {
    return checkRenewals()
      .catch((e) => 'error:' + String((e && e.message) || e))
      .then((outcome) => chrome.storage.local.set({
        fasLastRenewAlarmFiredAt: Date.now(),
        fasLastRenewOutcome: outcome
      }));
  }
  if (alarm.name === FAS_AUTOLIST_QUEUE_ALARM) {
    return checkAutoListQueue()
      .catch((e) => 'error:' + String((e && e.message) || e))
      .then((outcome) => chrome.storage.local.set({
        fasLastAutoListQueueFiredAt: Date.now(),
        fasLastAutoListQueueOutcome: outcome
      }))
      // Self-reschedule with jitter -- see fasJitteredMinutes() above.
      .then(() => chrome.alarms.create(FAS_AUTOLIST_QUEUE_ALARM, { delayInMinutes: fasJitteredMinutes(FAS_AUTOLIST_QUEUE_ALARM_PERIOD_MINUTES) }));
  }
  if (alarm.name !== FAS_REMOVAL_ALARM) return;
  // (2026-09-20, S-EXT-BOT-FINGERPRINT-REMEDIATION) The independent hourly sold-check that used
  // to also run from this branch (checkReverseSoldDetectionIndependently) has been removed
  // outright -- it opened a hidden background tab against Facebook roughly once an hour whenever
  // the organizer had any live Facebook listing, a confirmed bot fingerprint. checkPendingRemovals
  // and checkPendingUpdates/checkPriceSyncQueue below are unchanged.
  await fasClStartWaitingPost().catch(() => {});   // 2026-10-17: a post run that waited behind other Craigslist work (a worker restart loses the in-memory waiter)
  const removalOutcome = await checkPendingRemovals().catch((e) => 'error:' + String((e && e.message) || e));
  await checkRenewals({ facebookOnly: true }).catch(() => {}); // after removals, which go first
  const updateOutcome = await checkPendingUpdates().catch((e) => 'error:' + String((e && e.message) || e));
  const priceSyncOutcome = await checkPriceSyncQueue().catch((e) => 'error:' + String((e && e.message) || e));
  await maybeOpenVintedForBundleOrders(); // 2026-10-12: never throws
  await fasClMaybeStartReconcile(); // 2026-10-17 (1.0.19): guarded 'listed but not on Craigslist' check; never throws
  fasPoshShipRunDetached(false); // 2026-10-14: Poshmark shipping normalizer; never throws, self-throttled
  await chrome.storage.local.set({
    fasLastAlarmFiredAt: Date.now(),
    fasLastAlarmRemovalOutcome: removalOutcome,
    fasLastAlarmUpdateOutcome: updateOutcome,
    fasLastAlarmPriceSyncOutcome: priceSyncOutcome
  });
  // Self-reschedule with jitter -- see fasJitteredMinutes() above.
  return chrome.alarms.create(FAS_REMOVAL_ALARM, { delayInMinutes: fasJitteredMinutes(FAS_REMOVAL_ALARM_PERIOD_MINUTES) });
});

// (2026-07-21) Opportunistic secondary trigger -- backstops the 20-min alarm, doesn't replace it.
// Uses chrome.windows (already available, no extra manifest permission needed) so a pending
// removal also gets caught whenever the organizer actually comes back to Chrome -- switches into
// it from another app, wakes the laptop and clicks in -- instead of relying solely on the alarm
// landing while the service worker happens to already be awake. throttledCheckPendingRemovals is
// already 30s-throttled so this is safe to call freely. Also re-asserts the alarm itself in case
// it was ever silently cleared (e.g. by an extension reload) -- self-healing rather than waiting
// for the next onInstalled/onStartup to notice.
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return; // Chrome lost focus entirely, not gained
  ensureRemovalAlarm();
  throttledCheckPendingRemovals();
});
chrome.notifications.onClicked.addListener((notifId) => {
  if (notifId === FAS_SIGNED_OUT_NOTIF) {
    chrome.notifications.clear(notifId);
    chrome.tabs.create({ url: FAS_SIGNIN_URL, active: true }, () => { void chrome.runtime.lastError; });
    return;
  }
  if (notifId === 'fasPendingRemovals') {
    chrome.notifications.clear(notifId);
    // Per-marketplace pause: a stale notification must not open Facebook.
    fasIsPlatformPaused('FACEBOOK').then((paused) => {
      if (paused) return;
      chrome.tabs.create({ url: FAS_YOU_SELLING_SOLD_FILTER_URL, active: true }, (tab) => {
        void chrome.runtime.lastError;
        if (tab && tab.id != null) chrome.storage.local.set({ fasFacebookProbeTabId: tab.id });
      });
    });
    return;
  }
  if (notifId === 'fasFacebookUnavailable') {
    chrome.notifications.clear(notifId);
    return;
  }
  // S-EXT-CROSS-PLATFORM-AUTOREMOVE: 'fasPendingRemovals_POSHMARK' etc. -- see
  // checkCrossPlatformRemovals above.
  if (notifId.indexOf('fasPendingRemovals_') === 0) {
    const platform = notifId.slice('fasPendingRemovals_'.length);
    const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[platform];
    if (cfg) {
      chrome.notifications.clear(notifId);
      // SECURITY FIX 2026-09-22 (F2): open the removal tab through the SAME helper silent mode
      // uses, so its id is recorded under cfg.tabIdKey. getRemovalQueueItemFor only serves a
      // queued item to that exact tab -- any other tab (the organizer browsing the marketplace
      // normally) gets item:null and the content script never attempts a delete there.
      (async () => {
        if (platform === 'CRAIGSLIST') {
          const clGate = await fasClTryClaim('removal');
          if (!clGate.ok) { fasT('info', 'craigslist_busy', 'Craigslist removal not opened yet: ' + clGate.reason + '. It runs on the next check.', { platform: platform, flow: 'remove', ctx: { heldBy: clGate.heldBy } }); return; }
        }
        await openSilentCrossPlatformRemovalTab(platform);
      })().catch((e) => console.log('[FAS removal tab open FAILED]', platform, e && e.message));
    }
    return;
  }
  if (notifId.indexOf('fasSavedSearch_') === 0) {
    chrome.notifications.clear(notifId);
    const key = 'fasSavedSearchUrl_' + notifId.slice('fasSavedSearch_'.length);
    chrome.storage.local.get([key], (st) => {
      chrome.tabs.create({ url: st[key] || 'https://finda.sale/shopper/saved-searches', active: true });
    });
    return;
  }
  if (notifId.indexOf('fasRenewDue_') === 0) {
    chrome.notifications.clear(notifId);
    const itemId = notifId.slice('fasRenewDue_'.length);
    const key = 'fasRenewUrl_' + itemId;
    chrome.storage.local.get([key], (st) => {
      chrome.tabs.create({ url: st[key] || 'https://finda.sale/organizer/marketplace-extension', active: true });
    });
    return;
  }
  // ADDED 2026-09-02 (S-EXT-VINTED-CONTINUE-UX round 2) -- see showVintedContinueNotification
  // above. Just dismiss on click; the Vinted tab itself is where the real action (the on-page
  // continue-prompt toast) already lives.
  if (notifId.indexOf('fasVintedContinue_') === 0) {
    chrome.notifications.clear(notifId);
  }
});

// (2026-08-30, S-EXT-QUEUE-PACING, Patrick-directed research: "investigate what other listing
// software does and let's create some safe defaults that we can tune as needed") -- until this
// session, there was NO delay at all between items in any posting queue; each item advanced as
// fast as the DOM allowed. Verified research (see claude_docs session log 2026-08-30) found: no
// platform publishes a specific numeric "safe" posting-velocity limit; Poshmark's own real
// enforced risk ("share jail") is about bulk SHARING/liking/following, which this extension never
// does, not listing creation; established browser-extension crosslisting tools (Vendoo, List
// Perfectly, Crosslist) use the same client-side automation model as this extension and are not
// reported as banned for listing-creation speed itself. The one CONFIRMED real risk already
// documented in this file is Vinted's active enforcement wave against automated relist/bump
// behavior (see advanceVintedQueue's queue-setup comment) -- already mitigated there by Vinted's
// manual-publish-only design (fillListing() fills and stops; the organizer always clicks Upload
// themselves). Given no evidence supports a specific number, this is a modest, deliberately-tuned
// default -- long enough to break up an obviously-instant machine-gun pattern, short enough not to
// look like the extension has stalled (there's no on-page "waiting" indicator yet, so anything
// much longer would read as broken to a non-technical organizer watching the tab). Tune by editing
// this one constant; nothing else needs to change.
// 2026-10-01 (Patrick): enforced waits REMOVED for Poshmark, Mercari, Grailed and Gumtree AU (no evidence any of
// them acts on the gap between listings; see ADR-084 research passes). KEPT for Craigslist (its own "posting too
// rapidly" block was hit repeatedly in production) and Facebook (account checkpoint 2026-09-20). The
// POSHMARK/GRAILED/GUMTREE_AU constants and QUEUE_ADVANCE_DELAY_MS below are now unused by those platforms.
const QUEUE_ADVANCE_DELAY_MS = { MIN: 10000, MAX: 25000 };
// CRAIGSLIST-only override (2026-08-30, S-EXT-CRAIGSLIST-RATE-LIMIT round 2, Patrick live report --
// hit "You are posting too rapidly" AGAIN even after the same-session fix that gave the
// reliability-net re-navigation branch the standard 10-25s humanQueueDelay() pacing every other
// platform gets. Confirmed the delay itself WAS firing (Patrick: "the delay between listings
// appeared to be working") -- this isn't a repeat of the missing-pacing bug, it's that Craigslist's
// own anti-spam throttle is simply stricter than the shared 10-25s range tuned against the other 6
// platforms. Patrick-directed: widen Craigslist specifically (now 45-60s, bumped 2026-08-31 after a live
// "posting too rapidly" hit at 25-45s) rather than raising the
// shared range (which would needlessly slow every other platform that wasn't hitting a limit).
// REDESIGNED 2026-09-17 (round 4, Patrick correction): "20 every 40 minutes" means the 20 items
// should take about 40 minutes TOTAL to post, not run at the old fast pace and then get a
// separate 40-minute cooldown tacked on afterward (that was this file's previous, wrong reading).
// 40 min / 20 items = 120s/item average; narrowed slightly below that (95-125s, ~110s avg) to
// leave room for each item's own real processing time (page loads, image-upload waits, step
// clicks) on top of this deliberate pause, so the REALISTIC total lands close to 40 minutes
// rather than under it. This replaces the old separate CRAIGSLIST_BATCH_SIZE/
// CRAIGSLIST_BATCH_COOLDOWN_MS two-tier scheme below (now unused/superseded, left defined rather
// than deleted in case a future session wants the reference) -- stacking that on top of this would
// have pushed 20 items well past 40 minutes, contradicting the actual ask.
// WIDENED 2026-09-18 (Patrick): live run at the 40-minute pacing above got through 40 items before
// Craigslist's "posting too rapidly" block, then only 12 more after resuming -- rather than chase
// the exact rate-limiter model, Patrick's call was simple: add another 5 minutes, so 20 items now
// takes ~45 minutes instead of ~40 (+15s/item, spread evenly across all 20).
// RETUNED 2026-09-25 (Patrick-directed, see
// claude_docs/feature-notes/ADR-craigslist-pacing-retune-2026-09-25.md): the proactive 20-item
// session cap this constant used to pair with is now REMOVED (see the SESSION COOLDOWN constant
// block below) -- Patrick asked for a continuous ~20 items/hour steady rate instead of stop-and-go,
// informed by researching what other Craigslist automation tools/forums use. No official Craigslist
// rate limit is published; concrete numbers found ranged from ~120s/item
// (github.com/clickthisnick/CraigLister, ~30/hr) to a 5-minute cooldown
// (github.com/PINNACLEAISOLUTIONS/craigslistautoposter, ~12/hr) -- no source backed a number with
// real incident data. FindA.Sale's OWN production history above (hits around item 19-21 regardless
// of per-item spacing tried) is the strongest evidence available and argues for the conservative
// end: 150-210s/item, averaging exactly 180000ms (3min) = 20 items/hour, still slower than every
// concrete tool found.
const CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS = { MIN: 150000, MAX: 210000 };
// CROSS-PLATFORM PACING HARDENING (2026-09-26, same-day follow-up to the Craigslist retune above --
// see claude_docs/feature-notes/ADR-craigslist-pacing-retune-2026-09-25.md addendum for the full
// research writeup). A fresh multi-agent audit of every other crosslist platform found three still
// on the generic 10-25s QUEUE_ADVANCE_DELAY_MS fallback with real risk signal: Facebook (a real
// rolling-60-minute burst hit 34 posts/hour on 2026-09-02 -- above this project's own researched
// 20-25/hr Facebook-jail threshold -- and a real account got an "automated behavior" checkpoint on
// 2026-09-20, see claude_docs/audits/facebook-marketplace-checkpoint-incident-2026-09-20.md);
// Poshmark (full auto-publish at real production volume up to 113 posts in observed history; no
// official numeric limit exists, unofficial vendor guidance converges around ~300 new listings/24h
// as a loose outer bound, but that's directional, not a hard fact); and Grailed (only 4 production
// jobs so far, but the single strictest anti-automation ToS clause of any platform studied --
// requires "prior written consent" for any third-party tool and its Code of Conduct explicitly
// names bots/scraping/AI as suspension grounds). All three get Craigslist's same conservative
// 150-210s/item pacing (~20/hr average) plus the same real sliding hourly cap below. Gumtree AU
// (manual-assist only -- fas-gumtree-au.js never auto-fills or auto-submits, a human always copies
// fields and clicks Post themselves; zero production rows ever; no stated Gumtree AU posting-count
// limit and no confirmed automation-ban case found) gets only a modest, dedicated bump as cheap
// insurance -- no hourly cap, since there's no real automated submission there to pace against (see
// GUMTREE_AU_QUEUE_ADVANCE_DELAY_MS below). Mercari and Vinted needed NO changes: Mercari's
// auto-publish is already hardcoded off (2026-09-22, S-EXT-MERCARI-NO-AUTOPUBLISH) and Vinted never
// auto-publishes at all -- both already require a human click to advance, safer than any timing
// constant here.
const FACEBOOK_QUEUE_ADVANCE_DELAY_MS = { MIN: 150000, MAX: 210000 };
const POSHMARK_QUEUE_ADVANCE_DELAY_MS = { MIN: 150000, MAX: 210000 };
const GRAILED_QUEUE_ADVANCE_DELAY_MS = { MIN: 150000, MAX: 210000 };
const GUMTREE_AU_QUEUE_ADVANCE_DELAY_MS = { MIN: 25000, MAX: 45000 };
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// HOURLY ROLLING CAP (2026-09-26, Patrick-directed follow-up to the 2026-09-25 pacing retune --
// see claude_docs/feature-notes/ADR-craigslist-pacing-retune-2026-09-25.md addendum). A per-item
// delay range above only AVERAGES its target rate -- it is a randomized per-item delay, not a hard
// cap, so an unlucky run of low draws near a range's floor could post faster than the intended rate
// in a given rolling hour, with nothing actually counting real posts against a real window. Enforce
// a genuine sliding N-posts-per-60-minutes ceiling, ADDITIVE to (not a replacement for) each
// platform's own per-item delay above -- that delay still sets the baseline spacing between
// individual posts; this cap only adds extra wait time on top when the rolling count would
// otherwise exceed the cap. This is a continuously-sliding rate limit, not a flat per-session cap --
// a run can go on indefinitely at the sustained rate, it never gets cut off after one batch.
// GENERALIZED 2026-09-26 (cross-platform pacing hardening, same day as the Craigslist-only version
// this replaces): rather than duplicating this ~25-line function once per platform, it is now a
// single helper parameterized by platform key -- see recordPlatformPostAndGetHourlyWaitMs below.
// Timestamps are persisted per-platform in chrome.storage.local (not an in-memory array) for the
// same reason CRAIGSLIST_SESSION_COOLDOWN_MINUTES's resume state is: a long run can span an MV3
// service-worker restart, and an in-memory array would silently reset to empty on restart, defeating
// the whole point of a rolling cap.
const CRAIGSLIST_HOURLY_CAP = 20;
const FACEBOOK_HOURLY_CAP = 20;
const POSHMARK_HOURLY_CAP = 12; // 2026-09-26: tightened from 20 -> 12 after research found competitor
// tools (Vendoo et al.) converge on ~300 new listings/24h (~12.5/hr sustained) as their own safe-guidance
// ceiling for Poshmark -- 20/hr was looser than what competitors themselves consider safe.
const GRAILED_HOURLY_CAP = 20;
const PLATFORM_HOURLY_WINDOW_MS = 60 * 60 * 1000;
const FAS_PLATFORM_POST_TIMESTAMPS_KEY_PREFIX = 'fasPlatformPostTimestamps_';
// Pre-generalization (2026-09-26 first pass), Craigslist used its own dedicated storage key. Left
// here so the helper below can do a one-time carry-forward of any timestamps already in flight
// under the old key the first time it runs post-refactor -- after that, Craigslist reads/writes the
// shared 'fasPlatformPostTimestamps_CRAIGSLIST' key exactly like every other platform.
const FAS_CRAIGSLIST_POST_TIMESTAMPS_KEY_LEGACY = 'fasCraigslistPostTimestamps';

// Records the platform post that just completed (every call site below only reaches this function
// after a real publish succeeded) and returns how many additional ms the NEXT post on that SAME
// platform must wait, on top of that platform's own normal per-item pacing, to keep its rolling
// 60-minute window at or under `hourlyCap` posts. Returns 0 when there is still room in the window
// (the common case). Prunes timestamps older than the window on every call, so the cap
// self-corrects run after run -- no separate reset logic needed, and there is no fixed per-session
// ceiling: once old posts age out, new ones are allowed again. Each platform's timestamps are
// tracked independently (separate storage key per `platformKey`) so a busy run on one platform can
// never eat into another platform's own allowance.
async function recordPlatformPostAndGetHourlyWaitMs(platformKey, hourlyCap) {
  const now = Date.now();
  const cutoff = now - PLATFORM_HOURLY_WINDOW_MS;
  const storageKey = FAS_PLATFORM_POST_TIMESTAMPS_KEY_PREFIX + platformKey;
  const { [storageKey]: existingRaw } = await chrome.storage.local.get([storageKey]);
  let existing = existingRaw;
  if (existing === undefined && platformKey === 'CRAIGSLIST') {
    // One-time migration (2026-09-26 generalization): carry forward any timestamps already in
    // flight under Craigslist's old dedicated key the first time this runs post-refactor.
    const legacy = await chrome.storage.local.get([FAS_CRAIGSLIST_POST_TIMESTAMPS_KEY_LEGACY]);
    existing = legacy[FAS_CRAIGSLIST_POST_TIMESTAMPS_KEY_LEGACY] || [];
  }
  existing = existing || [];
  // existing is chronological (append-only below); dropping anything outside the window keeps the
  // array from growing unbounded across a long-running or multi-day queue.
  const timestamps = existing.filter((t) => typeof t === 'number' && t > cutoff);
  timestamps.push(now); // this post just happened -- count it toward the rolling total immediately
  await chrome.storage.local.set({ [storageKey]: timestamps });
  if (timestamps.length < hourlyCap) return 0;
  // At/over the cap: hold the next post until the OLDEST in-window timestamp ages out of the
  // window -- that is exactly what frees the next slot under a true sliding-window cap (as opposed
  // to a fixed-bucket "reset every hour" scheme, which is not what was asked for here).
  const oldest = timestamps[0];
  return Math.max(0, (oldest + PLATFORM_HOURLY_WINDOW_MS) - Date.now());
}

// BATCH COOLDOWN (2026-08-31, Patrick live report -- 60-75s per-item still tripped Craigslist's
// "You are posting too rapidly" throttle, the THIRD widening attempt to fail. Patrick's own
// observation: it trips roughly every 6 items regardless of per-item spacing, which points at
// Craigslist counting total posts within some window rather than purely spacing between them.
// Additive fix, not a replacement: keep the existing per-item delay AND add a much longer pause
// after every batch of CRAIGSLIST_BATCH_SIZE items.
// SUPERSEDED 2026-09-17 (round 4) -- no longer called anywhere (see CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS
// above). Left defined rather than deleted: craigslistIsBatchBoundary() below is dead code now too.
const CRAIGSLIST_BATCH_SIZE = 5;
const CRAIGSLIST_BATCH_COOLDOWN_MS = { MIN: 360000, MAX: 420000 }; // 6-7 minutes between batches -- UNUSED, see above
// WIDENED 2026-09-17 -- tripped "posting too rapidly" again around item 19 despite this cooldown;
// narrowing the window slightly while adding a post-timing log (see fasCraigslistPostLog) so the
// next occurrence has real data instead of another guess.
function craigslistIsBatchBoundary(nextIndex) {
  return nextIndex > 0 && nextIndex % CRAIGSLIST_BATCH_SIZE === 0;
}

// SESSION COOLDOWN (2026-09-17, Patrick-directed, round 3; REDEFINED 2026-09-25, see
// ADR-craigslist-pacing-retune-2026-09-25.md): originally paired with a proactive
// CRAIGSLIST_SESSION_CAP that forced a stop every 20 items regardless of whether Craigslist had
// actually objected. That proactive cap is REMOVED as of 2026-09-25 (Patrick-directed: steady
// ~20 items/hour instead of stop-and-go) -- this cooldown mechanism now fires ONLY reactively,
// from the craigslistRateLimitHit handler below, when Craigslist's own "posting too rapidly" wall
// is actually hit. Still forces a real CRAIGSLIST_SESSION_COOLDOWN_MINUTES-long pause using
// chrome.alarms (NOT a raw setTimeout/sleep() -- at 40 minutes that's well past the point where an
// MV3 service worker can be safely assumed to stay alive on a bare pending timer; chrome.alarms
// persists across worker restarts and is the documented-correct mechanism for delays this long)
// before resuming automatically.
// NOTE 2026-09-17 (round 4, still accurate post-2026-09-25): this 40 is the pause length once a
// real rate-limit hit occurs -- a DIFFERENT number than CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS above
// (which controls the steady in-run per-item pacing). No required relationship between the two --
// change independently if a different post-hit gap is wanted.
const CRAIGSLIST_SESSION_COOLDOWN_MINUTES = 40;
const FAS_CRAIGSLIST_SESSION_ALARM = 'fasCraigslistSessionResume';

// Starts the session-cooldown (2026-09-25: now reactive-only, see constant block above): persists
// what's needed to resume (which tab, when), schedules the chrome.alarms-backed resume, and
// injects a visible countdown so this doesn't look like a silent stall. Safe to call more than
// once (chrome.alarms.create replaces an existing alarm of the same name) -- callers don't need to
// dedupe against each other. `postedCount` (added 2026-09-25) is the REAL number of items posted
// this run when the cooldown started -- passed through to the overlay so its text reflects actual
// reality instead of a fixed target (there is no fixed target anymore).
async function startCraigslistSessionCooldown(tabId, postedCount) {
  const resumeAt = Date.now() + CRAIGSLIST_SESSION_COOLDOWN_MINUTES * 60000;
  await chrome.storage.local.set({
    fasCraigslistSessionPaused: true,
    fasCraigslistSessionResumeAt: resumeAt,
    fasCraigslistSessionPausedTabId: tabId != null ? tabId : null,
  });
  chrome.alarms.create(FAS_CRAIGSLIST_SESSION_ALARM, { delayInMinutes: CRAIGSLIST_SESSION_COOLDOWN_MINUTES });
  injectCraigslistSessionPauseOverlay(tabId, resumeAt, postedCount); // fire-and-forget, cosmetic only
}

// FIX (2026-08-31, S-EXT-CRAIGSLIST-COUNTDOWN-VISIBILITY, Patrick live report -- "still no
// countdown timer for craigslist visible although the delay does seem to be working"): the
// humanQueueDelay() 'fasQueueDelayStarted' chrome.tabs.sendMessage approach (added earlier this
// session to give Craigslist the same countdown fas-content.js already renders for Facebook)
// silently does nothing here, because of a fact already documented above (S-EXT-CRAIGSLIST-STALL
// round 3, ~line 306): at the exact moment this delay fires, the tab is sitting on Craigslist's
// OWN "Thanks for posting!" confirmation page on the regional subdomain (e.g.
// kalamazoo.craigslist.org/...), NOT on post.craigslist.org -- and fas-craigslist.js is
// manifest-scoped to post.craigslist.org/* + www.craigslist.org/account* only, so it isn't
// injected there at all. sendMessage to a tab with no listening content script just goes nowhere.
// Fix: inject the overlay directly via chrome.scripting.executeScript instead of relying on a
// content-script listener -- manifest already grants "scripting" + "https://*.craigslist.org/*"
// host permission (used elsewhere in this file), so this works on ANY craigslist.org origin the
// tab happens to be on, confirmation page included. Self-contained: the injected function must
// not close over anything in this file's scope (it runs in the page's own isolated world).
async function injectCraigslistCountdownOverlay(tabId, ms, isBatchCooldown) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (totalMs, isBatch, batchSize) => {
        try {
          const ID = 'fas-cl-queue-delay-overlay';
          let el = document.getElementById(ID);
          if (!el) {
            el = document.createElement('div');
            el.id = ID;
            el.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483647;' +
              'background:#1a1a1a;color:#fff;padding:10px 14px;border-radius:8px;' +
              'font:13px/1.4 -apple-system,Segoe UI,Arial,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.4);' +
              'border:1px solid #f97316;max-width:280px;';
            document.body.appendChild(el);
          }
          const deadline = Date.now() + Math.max(0, Number(totalMs) || 0);
          if (window.__fasClOverlayInterval) clearInterval(window.__fasClOverlayInterval);
          const render = () => {
            const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
            const mins = Math.floor(remaining / 60);
            const secs = remaining % 60;
            const timeLabel = isBatch ? (mins + 'm ' + secs + 's') : (remaining + 's');
            el.textContent = isBatch
              ? 'Batch cooldown: waiting ' + timeLabel + ' before starting the next batch of ' + batchSize + ' (this is normal, not a stall)\u2026'
              : 'Pacing pause before the next item: ' + timeLabel + ' (this is normal, not a stall)\u2026';
            if (remaining <= 0) {
              clearInterval(window.__fasClOverlayInterval);
              window.__fasClOverlayInterval = null;
              if (el && el.parentNode) el.parentNode.removeChild(el);
            }
          };
          render();
          window.__fasClOverlayInterval = setInterval(render, 1000);
        } catch (e) { /* best-effort visual only -- never let this break the real pacing pause */ }
      },
      args: [ms, !!isBatchCooldown, CRAIGSLIST_BATCH_SIZE],
    });
  } catch (e) {
    // Injection can legitimately fail (tab closed, mid-navigation, chrome:// page, etc.) -- this
    // overlay is cosmetic only, so swallow and let the real sleep()-based pacing continue unaffected.
    console.warn('[FAS Craigslist] countdown overlay injection failed (non-fatal):', e && e.message);
  }
}

// Session-cooldown overlay (2026-09-17) -- separate from injectCraigslistCountdownOverlay above
// on purpose: reusing that function's "Batch cooldown" text here would be actively misleading
// (this isn't the 6-7min per-5-item batch pause, it's the much longer per-CRAIGSLIST_SESSION_CAP
// stop), and Patrick has specifically called out messaging that doesn't say what's actually
// happening. Same injection mechanism (chrome.scripting.executeScript, works on any craigslist.org
// origin including the post-publish confirmation page) and same self-contained-closure constraint.
async function injectCraigslistSessionPauseOverlay(tabId, resumeAtMs, postedCount) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (resumeAt, count, mins) => {
        try {
          const ID = 'fas-cl-session-pause-overlay';
          let el = document.getElementById(ID);
          if (!el) {
            el = document.createElement('div');
            el.id = ID;
            el.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483647;' +
              'background:#1a1a1a;color:#fff;padding:12px 16px;border-radius:8px;' +
              'font:13px/1.4 -apple-system,Segoe UI,Arial,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.4);' +
              'border:1px solid #f97316;max-width:300px;';
            document.body.appendChild(el);
          }
          if (window.__fasClSessionOverlayInterval) clearInterval(window.__fasClSessionOverlayInterval);
          const headline = (count != null) ? ('Paused after ' + count + ' items this run') : 'Paused';
          const render = () => {
            const remaining = Math.max(0, Math.ceil((resumeAt - Date.now()) / 1000));
            const m = Math.floor(remaining / 60);
            const s = remaining % 60;
            el.innerHTML = "<b style=\"color:#ffcf7a\">" + headline + "</b><br>" +
              "Craigslist said we're posting too rapidly -- pausing " + mins + " minutes, resuming automatically in " + m + "m " + s + "s. Safe to close this tab.";
            if (remaining <= 0) {
              clearInterval(window.__fasClSessionOverlayInterval);
              window.__fasClSessionOverlayInterval = null;
              el.textContent = 'Resuming now\u2026';
            }
          };
          render();
          window.__fasClSessionOverlayInterval = setInterval(render, 1000);
        } catch (e) {}
      },
      args: [resumeAtMs, (postedCount != null ? postedCount : null), CRAIGSLIST_SESSION_COOLDOWN_MINUTES],
    });
  } catch (e) {
    console.warn('[FAS Craigslist] session-pause overlay injection failed (non-fatal):', e && e.message);
  }
}

// Craigslist-specific wrapper around the shared pacing pattern: resolves the actual delay ms
// itself (instead of letting humanQueueDelay() pick internally) so the SAME ms value can drive
// both the visible overlay above and the real sleep -- kept separate from humanQueueDelay() so
// the other 3 platforms' behavior is untouched.
async function craigslistDelayWithOverlay(tabId, range, isBatchCooldown) {
  const ms = range.MIN + Math.random() * (range.MAX - range.MIN);
  injectCraigslistCountdownOverlay(tabId, ms, isBatchCooldown); // fire-and-forget, cosmetic only
  // 2026-10-17: heartbeat for the Craigslist single-flight lock - a long pacing / hourly-cap hold is still an active posting run.
  const holdEnd = Date.now() + ms;
  while (Date.now() < holdEnd) {
    await sleep(Math.min(60000, Math.max(0, holdEnd - Date.now())));
    try { await chrome.storage.local.set({ fasCraigslistPostBeat: Date.now() }); } catch (e) { /* lock heartbeat is best effort */ }
  }
}

// 2026-08-30 addition (Patrick live report -- watching a real run, couldn't tell if it had
// stalled or was just in this pause): the comment above ("no on-page waiting indicator yet")
// flagged this exact gap when the delay itself was first added. Fixes it WITHOUT touching the
// timing/pacing logic at all (ms/MIN/MAX all unchanged) -- purely adds an optional one-way
// notification to the tab that originated the request, so its content script can render its own
// live countdown. Fire-and-forget: `tabId` may legitimately be undefined (message came from a
// non-tab context) and the receiving tab may have no listener yet (fresh page load) or may have
// navigated away already -- both are harmless, non-fatal, and must never block or delay the real
// sleep, so the sendMessage call is wrapped and its rejection is swallowed.
async function humanQueueDelay(tabId, range) {
  // 2026-08-30: optional `range` param ({MIN,MAX}) lets a specific platform override the shared
  // 10-25s pacing -- see CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS above. Defaults to the shared range so
  // every other existing call site (unchanged) behaves exactly as before.
  const r = range || QUEUE_ADVANCE_DELAY_MS;
  const ms = r.MIN + Math.random() * (r.MAX - r.MIN);
  if (tabId) {
    try { chrome.tabs.sendMessage(tabId, { type: 'fasQueueDelayStarted', ms: ms }).catch(() => {}); } catch (e) {}
  }
  await sleep(ms);
}

// DIAGNOSTIC 2026-09-27 (S-EXT-VINTED-CDP-NAVDIAG): ground-truth navigation-cause capture for
// the still-unexplained "Leave site?" beforeunload that fires ~200-270ms after the Language
// modal's Save button click during a book/comic/magazine Vinted listing fill (see fas-vinted.js's
// pickFromPanel, marker S-EXT-VINTED-CDP-NAVDIAG). Every JS-level navigation vector reachable from
// the page's own realm (pushState/replaceState, location.assign/replace/href, window.open, anchor
// clicks, the 'submit' DOM event, HTMLFormElement.prototype.submit(), meta-refresh injection,
// service-worker navigation) has been instrumented in fas-vinted-bridge.js and NONE of them fired
// in that window on two separate live runs. This listener uses chrome.debugger's CDP Page domain
// (already an existing permission/pattern in this file -- see fasTrustedClick below) to ask the
// browser engine itself what triggered the navigation, via Page.frameRequestedNavigation's
// browser-assigned `reason` field -- something no page-level JS hook can be blind to, since it is
// not implemented via any JS-visible API. Scoped per-tab and only active between fasNavDiagStart
// and fasNavDiagStop so it never conflicts with fasTrustedClick's own separate, ephemeral
// attach/detach used moments earlier for the same modal's leaf-option click.
const FAS_NAV_DIAG_ACTIVE_TABS = new Set();
const FAS_NAV_DIAG_LOG_CAP = 40;

function fasNavDiagAppend(entry) {
  chrome.storage.local.get(['fasVintedCdpNavLog'], (res) => {
    const log = Array.isArray(res.fasVintedCdpNavLog) ? res.fasVintedCdpNavLog : [];
    log.push(entry);
    while (log.length > FAS_NAV_DIAG_LOG_CAP) log.shift();
    chrome.storage.local.set({ fasVintedCdpNavLog: log });
  });
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId == null || !FAS_NAV_DIAG_ACTIVE_TABS.has(tabId)) return;
  if (method === 'Page.frameRequestedNavigation') {
    fasNavDiagAppend({
      kind: 'frameRequestedNavigation',
      reason: params && params.reason,
      url: params && params.url,
      disposition: params && params.disposition,
      frameId: params && params.frameId,
      t: Date.now()
    });
  } else if (method === 'Page.javascriptDialogOpening') {
    fasNavDiagAppend({
      kind: 'javascriptDialogOpening',
      dialogType: params && params.type,
      message: params && params.message,
      url: params && params.url,
      t: Date.now()
    });
    // Auto-cancel the native dialog ourselves (equivalent of clicking "Cancel"/"Stay") now that
    // it's logged, so this diagnostic run doesn't depend on Patrick dismissing it by hand.
    try {
      chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: false }, () => { /* best-effort */ });
    } catch (e) { /* best-effort */ }
  } else if (method === 'Page.navigatedWithinDocument') {
    fasNavDiagAppend({ kind: 'navigatedWithinDocument', url: params && params.url, t: Date.now() });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Shared step narration/diagnostic trail (fas-trace.js): store the record, forward warn/error to the backend runtime log.
  if (msg && msg.type === 'fasTrace') {
    try {
      const worth = self.FAS_TRACE && self.FAS_TRACE.ingest(msg.rec);
      if (worth && msg.rec) {
        const r = msg.rec;
        fasLog(r.lvl === 'error' ? 'error' : 'warn', 'trace:' + String(r.plat || 'ext'), '[' + String(r.code || '') + '] ' + String(r.msg || '').slice(0, 300),
          { flow: r.flow, step: r.step, item: r.item, itemId: r.itemId, page: r.page, run: r.run, ctx: r.ctx });
        if (r.lvl === 'error' && r.flow !== 'edit') fasFlowForwardDiag(r);   // publish / removal failures: full scrubbed context, throttled
      }
    } catch (e) { /* never break the page */ }
    try { sendResponse({ ok: true }); } catch (e) { /* ignore */ }
    return false;
  }
  if (msg && msg.type === 'fasTraceRecent') {
    try { self.FAS_TRACE.recent(msg.n || 200, (recs) => sendResponse({ ok: true, recs })); } catch (e) { sendResponse({ ok: false, recs: [] }); }
    return true;
  }
  (async () => {
    try {
      // Per-marketplace pause (2026-09-30): popup read/save of the paused list.
      if (msg.type === 'getPausedMarketplaces') {
        sendResponse({ ok: true, paused: await fasGetPausedPlatforms({ force: true }), pausable: FAS_PAUSABLE_PLATFORMS });
        return;
      }
      if (msg.type === 'setPausedMarketplaces') {
        sendResponse(await fasSetPausedPlatforms(msg.paused));
        return;
      }
      await fasGuardQueueOwner();
      if (msg.type === 'fasConfirmRemoval') {
        sendResponse(await fasConfirmRemovalClick(String(msg.platform || ''), msg.itemId));
        return;
      }
      // Central pause gate: a paused platform can neither start a publish/removal run nor be handed
      // a queued item, so its content scripts do nothing. (Does not touch fasRemovalRunBackoff.)
      {
        const startPlatform = FAS_PAUSE_START_MSGS[msg.type];
        const readPlatform = FAS_PAUSE_READ_MSGS[msg.type];
        const crossPlatform = (msg.type === 'getRemovalQueueItemFor' || msg.type === 'advanceRemovalQueueFor') ? msg.platform : null;
        const gatePlatform = startPlatform || readPlatform || crossPlatform || (msg.type === 'retryFacebookAccess' ? 'FACEBOOK' : null);
        if (gatePlatform && await fasIsPlatformPaused(gatePlatform)) {
          if (startPlatform || msg.type === 'retryFacebookAccess') sendResponse({ ok: false, error: 'platform_paused', platform: gatePlatform });
          else sendResponse({ ok: true, item: null, index: 0, total: 0, paused: true, items: [], data: { items: [], paused: true } });
          return;
        }
      }
      if (msg.type === 'getGuildXp') {
        // (#596 Guild/XP Toolbar Tie-In) Read-only reuse of the existing authenticated
        // GET /api/xp/profile endpoint (packages/backend/src/controllers/xpController.ts) --
        // same shape the frontend's useXpProfile hook consumes (guildXp, spendableXp,
        // explorerRank, rankProgress{currentXp,nextRankXp,nextRank}). No new backend
        // endpoint needed; this just gives the popup the same data over the extension's
        // existing Bearer-token apiFetch path.
        sendResponse(await apiFetch('/xp/profile'));
      } else if (msg.type === 'getItems') {
        // Also check for sold-elsewhere Marketplace removals whenever the popup opens -- the
        // 20-min alarm alone means a just-sold item can sit un-removed for up to 20 min. This
        // makes removals fire on-demand (and makes the flow testable without waiting). Fire-and-
        // forget so it never blocks the item list. Guarded by a 30s throttle so rapid popup
        // re-opens can't spawn duplicate removal tabs; the 20-min alarm path stays unguarded.
        // (2026-07-16)
        throttledCheckPendingRemovals(); // fire-and-forget; shared 30s throttle
        sendResponse(await apiFetch('/extension/items'));
      } else if (msg.type === 'checkItemListedStatus') {
        // FEATURE 2026-08-22 (S-EXT-DUPLICATE-LISTING-GUARD, Patrick live-confirmed incident):
        // a Poshmark queue entry got resumed after Patrick had ALREADY manually completed that
        // listing outside the extension's own "I posted -- done" flow -- nothing re-checked
        // current listed-status before re-filling and re-publishing, so a second, genuinely
        // duplicate live Poshmark listing was created for the same item. This is a general
        // resume-staleness risk, not unique to Poshmark's specific bug that surfaced it.
        // No new backend endpoint needed -- reuses the same authenticated GET /extension/items
        // call getItems already makes (extensionController.ts's `shaped` response, which as of
        // this same session correctly includes marketplaceListedPoshmark/-Mercari/-Vinted/
        // -Grailed). fas-poshmark.js/fas-mercari.js/fas-grailed.js call this right after pulling
        // a queue item and before filling anything; a `listed: true` result skips the fill/
        // publish entirely (see each content script's start()).
        const FAS_LISTED_FIELD_BY_PLATFORM = {
          POSHMARK: 'marketplaceListedPoshmark', MERCARI: 'marketplaceListedMercari',
          GRAILED: 'marketplaceListedGrailed', VINTED: 'marketplaceListedVinted',
        };
        const r = await apiFetch('/extension/items');
        if (!r.ok) { sendResponse({ ok: false, error: r.error || 'request_failed' }); }
        else {
          const items = (r.data && r.data.items) || [];
          const it = items.find((x) => x.id === msg.itemId);
          const field = FAS_LISTED_FIELD_BY_PLATFORM[msg.platform];
          sendResponse({ ok: true, found: !!it, listed: !!(it && field && it[field] === true) });
        }
      } else if (msg.type === 'markListed') {
        // ADR-100 (2026-08-06/07): platform threaded through -- fas-content.js's FB call site
        // never sets it (defaults 'FACEBOOK' server-side, matching today's behavior exactly);
        // fas-craigslist.js's new call site sets 'CRAIGSLIST'.
        // FIX (S-EXT-AUTOPUBLISH-DEDUP, 2026-08-29): routed through the shared
        // reportItemListedOnce() dedup guard (see its definition above the onUpdated listener)
        // instead of calling apiFetch directly -- this is the other half of the same race the
        // onUpdated reliability net above already had a one-sided guard for. A content script's
        // own fast-path report and the net's independent report for the SAME item+platform can now
        // only ever actually hit the backend once, no matter which one runs first or whether they race.
        const markListedResp = await reportItemListedOnce(msg.itemId, msg.platform || 'FACEBOOK', msg.remoteListingId, msg.remoteListingUrl);
        // 2026-10-17: the LAST queued Craigslist item is published, so the posting run no longer holds the Craigslist single-flight lock
        // (the queue index is not advanced past the last item, so release it by zeroing the heartbeat instead of waiting for the TTL).
        if (msg.platform === 'CRAIGSLIST') {
          try {
            const clq = await chrome.storage.local.get(['fasCraigslistQueue', 'fasCraigslistIndex']);
            const clCur = (clq.fasCraigslistQueue || [])[clq.fasCraigslistIndex || 0];
            if (clCur && clCur.id === msg.itemId && (clq.fasCraigslistIndex || 0) + 1 >= (clq.fasCraigslistQueue || []).length) await chrome.storage.local.set({ fasCraigslistPostBeat: 0 });
          } catch (e) { /* best effort */ }
        }
        // (2026-08-09) markListed is called fire-and-forget from fas-remove.js/fas-content.js/
        // fas-craigslist.js, none of which check the response -- a failure here (auth, 500,
        // etc.) previously vanished with zero trace anywhere, which is exactly how the
        // not_signed_in gap fixed in apiFetch() above went unnoticed. Kept as a permanent,
        // failure-only log (service worker console persists past any tab's lifecycle, unlike
        // logging from the content-script side) so a regression here is visible again.
        if (!markListedResp.ok && !markListedResp.deduped) console.log('[FAS markListed FAILED]', JSON.stringify({ itemId: msg.itemId, platform: msg.platform, resp: markListedResp }));
        // 1.0.66 (2026-10-26 retest): an item Poshmark flagged earlier and that is now listed there (live: a marquee
        // flagged at 12:25 and published at 18:52 the same day) is no longer held back, so it stops being reported as held.
        if (msg.platform === 'POSHMARK' && (markListedResp.ok || markListedResp.deduped)) await fasPoshUnflag(msg.itemId);
        if ((msg.platform || 'FACEBOOK') === 'FACEBOOK' && (markListedResp.ok || markListedResp.deduped)) { await fasFbClearAttempt(msg.itemId); await fasFbSetUnconfirmed(msg.itemId, 0); const closed = await fasFbClosedMap(); if (closed[msg.itemId]) { delete closed[msg.itemId]; await chrome.storage.local.set({ [FAS_FB_CLOSED_KEY]: closed }); } }
        sendResponse(markListedResp);
      } else if (msg.type === 'setRemoteListingId') {
        // S-EXT-VINTED-REMOTE-LISTING-ID (2026-09-23), generalized ADR-mercari-remote-listing-id-
        // capture-2026-09-24: fas-vinted.js / fas-mercari.js report the listing id they learned
        // AFTER the organizer published (own listing/detail page after a fill, own wardrobe/listings
        // page after publish, or the removal flow's own unique title match). Only a content script
        // for that SAME platform's own origin may send it, only an id matching that platform's own
        // format -- the backend re-checks all of this plus item ownership and set-once semantics.
        // Per-platform origin + id-format config, keyed the same way REMOTE_ID_FORMATS is keyed
        // server-side (extensionController.ts) -- VINTED's own check is unchanged from before this
        // generalization; MERCARI's id (e.g. 'm12345678') is normalized lowercase before the POST,
        // matching mercRemItemIdFromHref's own .toLowerCase() convention in fas-mercari.js.
        const SET_REMOTE_ID_CONFIG = {
          VINTED: { originRe: /^https:\/\/www\.vinted\.com\//, idRe: /^\d{1,20}$/ },
          MERCARI: { originRe: /^https:\/\/www\.mercari\.com\//, idRe: /^m\d{1,20}$/i },
          // 1.0.7: same shape for the remaining platforms; the id formats mirror the backend's
          // REMOTE_ID_FORMATS (packages/backend/src/services/marketplaceListingRef.ts) and
          // FAS_EDIT_CORE.REMOTE_ID_RE. Origins are the hosts each platform's content script runs on.
          FACEBOOK: { originRe: /^https:\/\/www\.facebook\.com\//, idRe: /^\d{6,20}$/ },
          POSHMARK: { originRe: /^https:\/\/(?:www\.)?poshmark\.com\//, idRe: /^[0-9a-f]{24}$/i },
          GRAILED: { originRe: /^https:\/\/www\.grailed\.com\//, idRe: /^\d{1,20}$/ },
          CRAIGSLIST: { originRe: /^https:\/\/(?:[a-z0-9-]+\.)*craigslist\.org\//, idRe: /^\d{9,12}$/ },
          GUMTREE_AU: { originRe: /^https:\/\/www\.gumtree\.com\.au\//, idRe: /^\d{8,12}$/ },
        };
        const senderUrl = String((sender && (sender.url || (sender.tab && sender.tab.url))) || '');
        const ridRaw = typeof msg.remoteListingId === 'string' ? msg.remoteListingId : '';
        const setRemoteIdCfg = SET_REMOTE_ID_CONFIG[msg.platform];
        const rid = setRemoteIdCfg && setRemoteIdCfg.idRe.test(ridRaw) ? ridRaw.toLowerCase() : ridRaw; // ids are digits or lowercase hex, so lowercasing is lossless
        if (!setRemoteIdCfg || !setRemoteIdCfg.originRe.test(senderUrl) ||
            !setRemoteIdCfg.idRe.test(ridRaw) || typeof msg.itemId !== 'string' || !msg.itemId) {
          sendResponse({ ok: false, status: 400, error: 'invalid_request' });
        } else {
          const r = await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/remote-listing-id',
            { method: 'POST', body: { platform: msg.platform, remoteListingId: rid } });
          if (!r.ok) console.log('[FAS setRemoteListingId]', JSON.stringify({ itemId: msg.itemId, platform: msg.platform, source: msg.source || null, status: r.status, reason: r.data && r.data.reason }));
          sendResponse(r);
        }
      } else if (msg.type === 'reportVintedSold') {
        // S-EXT-VINTED-SOLD-DETECT (2026-09-23): fas-vinted.js reports the organizer's own Vinted
        // listings that Vinted shows as sold (complete wardrobe read only). Only a vinted.com
        // content script may send it; entries are shape-checked here and again server-side, where
        // they are resolved strictly within this organizer's items. When anything was newly sold,
        // run the normal (30s-throttled) pending-removals check right away so the item's other live
        // listings come down now instead of on the next ~20-min alarm. The Vinted listing itself is
        // closed on the server before the sale commits, so it is never queued for deletion.
        const senderUrl = String((sender && (sender.url || (sender.tab && sender.tab.url))) || '');
        const entries = Array.isArray(msg.items)
          ? msg.items
              .filter((e) => e && /^\d{1,20}$/.test(String(e.vintedId)) && typeof e.title === 'string')
              .slice(0, 200)
              .map((e) => ({ vintedId: String(e.vintedId), title: e.title.slice(0, 500) }))
          : [];
        // 2026-10-12: a failed wardrobe read arrives with no items; log its short reason code (re-sanitized, never free text).
        const soldFailReason = msg.readFailed === true && typeof msg.failReason === 'string'
          ? msg.failReason.replace(/[^a-z0-9_:.-]/gi, '').slice(0, 120) : '';
        if (/^https:\/\/www\.vinted\.com\//.test(senderUrl) && msg.readFailed === true && !entries.length) {
          const reason = soldFailReason || 'unknown';
          fasLog('warn', 'vintedSoldReadFailed', 'vinted sold-check wardrobe read failed: ' + reason, { reason: reason }, { platform: 'vinted' });
          console.log('[FAS reportVintedSold]', JSON.stringify({ readFailed: true, failReason: reason }));
          sendResponse({ ok: true, status: 200, data: { logged: true } });
        } else if (!/^https:\/\/www\.vinted\.com\//.test(senderUrl) || !entries.length) {
          sendResponse({ ok: false, status: 400, error: 'invalid_request' });
        } else {
          const r = await apiFetch('/extension/vinted-sold', { method: 'POST', body: { items: entries } });
          console.log('[FAS reportVintedSold]', JSON.stringify({ sent: entries.length, status: r.status, summary: r.data && r.data.summary }));
          sendResponse(r);
          if (r.ok && r.data && r.data.summary && r.data.summary.sold > 0) {
            throttledCheckPendingRemovals().catch(() => {});
          }
        }
      } else if (msg.type === 'reportVintedLive') {
        // 1.0.118: the organizer's whole Vinted wardrobe (listing id, title, state) after a complete read; the server closes records of
        // listings that are gone and records the ones it did not know.
        const fromVinted = /^https:\/\/www\.vinted\.com\//.test(String((sender && (sender.url || (sender.tab && sender.tab.url))) || ''));
        const listings = (Array.isArray(msg.listings) ? msg.listings : [])
          .filter((e) => e && /^\d{1,20}$/.test(String(e.vintedId)) && typeof e.title === 'string' && /^(live|hidden|sold|unsettled)$/.test(e.state))
          .slice(0, 3000)
          .map((e) => ({ vintedId: String(e.vintedId), title: e.title.slice(0, 200), state: e.state }));
        if (!fromVinted || !listings.length) { sendResponse({ ok: false, status: 400, error: 'invalid_request' }); return; }
        const r = await apiFetch('/extension/vinted-live', { method: 'POST', body: { complete: true, listings: listings } });
        console.log('[FAS reportVintedLive]', JSON.stringify({ sent: listings.length, status: r.status, summary: r.data && r.data.summary }));
        sendResponse(r);
      } else if (msg.type === 'reportVintedBundleOrder') {
        // 2026-10-12 (automatic Vinted bundle reconciliation): fas-vinted.js read the bundle order from Vinted
        // (conversation id served by pending-sold-checks as vintedBundleOrders) and reports the Vinted item ids.
        // Only a vinted.com content script may send it; the backend resolves every id strictly within this
        // organizer's own items, commits each sale like a normal Vinted sale, and closes the notice only when the
        // whole bundle resolved. Anything newly sold -> run the pending-removals check now so the items' other
        // live listings come down right away.
        const senderUrl = String((sender && (sender.url || (sender.tab && sender.tab.url))) || '');
        const noticeId = typeof msg.noticeId === 'string' ? msg.noticeId.slice(0, 64) : '';
        const conversationId = typeof msg.conversationId === 'string' && /^(?:\d{5,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(msg.conversationId) ? msg.conversationId : '';
        const entries = Array.isArray(msg.items)
          ? msg.items
              .filter((e) => e && /^\d{1,20}$/.test(String(e.vintedId)) && typeof e.title === 'string')
              .slice(0, 200)
              .map((e) => ({ vintedId: String(e.vintedId), title: e.title.slice(0, 500) }))
          : [];
        // Short failure code from the content script (e.g. http_403_csrf_missing); re-sanitized, never free text.
        const failReason = msg.readFailed === true && typeof msg.failReason === 'string'
          ? msg.failReason.replace(/[^a-z0-9_:.-]/gi, '').slice(0, 120) : '';
        if (!/^https:\/\/www\.vinted\.com\//.test(senderUrl) || !noticeId || !conversationId) {
          sendResponse({ ok: false, status: 400, error: 'invalid_request' });
        } else {
          const reportBody = { noticeId, conversationId, items: entries, readFailed: msg.readFailed === true };
          if (failReason) reportBody.failReason = failReason;
          if (failReason) fasLog('warn', 'vintedBundleOrderReadFailed', 'bundle order read failed: ' + failReason, { noticeId: noticeId, conversationId: conversationId });
          const r = await apiFetch('/extension/vinted-bundle-orders/report', { method: 'POST', body: reportBody });
          console.log('[FAS reportVintedBundleOrder]', JSON.stringify({ sent: entries.length, failReason: failReason || undefined, status: r.status, outcome: r.data && r.data.status, resolved: r.data && r.data.resolved }));
          // 2026-10-12: only an accepted, non-failed read starts the 30-minute no-reopen gap; a failed read or a
          // rejected report clears it so the next alarm can open a fresh tab (10-minute attempt guard still applies).
          try {
            if (r.ok && msg.readFailed !== true) await chrome.storage.local.set({ [FAS_VINTED_BUNDLE_OPEN_KEY]: Date.now() });
            else await chrome.storage.local.remove([FAS_VINTED_BUNDLE_OPEN_KEY]);
          } catch (e) { /* best-effort */ }
          sendResponse(r);
          if (r.ok && r.data && r.data.results && r.data.results.some((x) => x && x.result === 'sold')) {
            throttledCheckPendingRemovals().catch(() => {});
          }
        }
      } else if (msg.type === 'closeAutoOpenedVintedTab') {
        // Closes the Vinted tab THIS extension opened for bundle reconciliation (never one the organizer opened).
        try {
          const st = await chrome.storage.local.get([FAS_VINTED_BUNDLE_TAB_KEY]);
          const tabId = st[FAS_VINTED_BUNDLE_TAB_KEY];
          if (sender && sender.tab && typeof tabId === 'number' && sender.tab.id === tabId) {
            await chrome.storage.local.remove([FAS_VINTED_BUNDLE_TAB_KEY]);
            chrome.tabs.remove(tabId, () => { void chrome.runtime.lastError; });
          }
        } catch (e) { /* best-effort */ }
        sendResponse({ ok: true });
      } else if (msg.type === 'markRemoved') {
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/removed',
          { method: 'POST', body: {} }));
      } else if (msg.type === 'fetchPhotos') {
        // FIX 2026-09-27 (S-EXT-VINTED-RESET-DURING-PHOTO-REFETCH): this handler is shared by
        // every content script (fas-content/craigslist/grailed/mercari/poshmark/vinted.js), each
        // of which already applies its OWN platform-appropriate cap (12-20 -- grep each file's
        // own 'fetchPhotos' call site) before sending -- re-slicing to 10 here (a stale
        // Facebook-specific limit from before this handler was shared across platforms) silently
        // dropped photos 11+ for every other platform, Vinted's 20-photo cap included. Removed;
        // each caller's own slice is respected as-is.
        // Also switched the fetch loop from sequential to parallel (Promise.all) -- on Vinted,
        // this round trip runs while the organizer's tab sits idle waiting for a response
        // (live-diagnosed via chrome.storage breadcrumbs -- every observed reset's last recorded
        // step was mid-await on this exact message, see injectPhotos()'s own comment in
        // fas-vinted.js), so cutting its wall-clock time directly shrinks that idle window,
        // independent of injectPhotos()'s own new caching fix for the second (re-attach) call.
        // .catch(() => null) + filter(Boolean) preserves the original per-photo skip-on-failure
        // behavior and the original array order (Promise.all resolves in input order regardless
        // of completion order), just concurrently instead of one photo at a time.
        const urls = msg.urls || [];
        const fetchedPhotos = await Promise.all(urls.map((u) => fetchImageDataUrl(u).catch(() => null)));
        // FIX 2026-09-27 (S-EXT-VINTED-64MB-MESSAGE-LIMIT, same incident as fetchImageDataUrl's
        // resize fix above): belt-and-suspenders cap on top of the resize -- if photos are still
        // large enough in aggregate to risk Chrome's hard 64MiB runtime.sendMessage ceiling (a
        // pathological image, or simply many photos on one listing), stop adding more BEFORE
        // building a message that fails wholesale and returns zero photos. Caps at ~45MiB of
        // actual data-URL text, leaving headroom under the 64MiB limit for the rest of the
        // message envelope.
        const FAS_PHOTOS_MSG_BUDGET_CHARS = 45 * 1024 * 1024;
        const out = [];
        let fasPhotosBudgetUsed = 0;
        for (const photoDataUrl of fetchedPhotos) {
          if (!photoDataUrl) continue;
          if (fasPhotosBudgetUsed + photoDataUrl.length > FAS_PHOTOS_MSG_BUDGET_CHARS) {
            console.warn('[FAS background] fetchPhotos: stopping early, ' + out.length + '/' + fetchedPhotos.filter(Boolean).length + ' photos included -- remaining photos would exceed the safe message size budget.');
            break;
          }
          out.push(photoDataUrl);
          fasPhotosBudgetUsed += photoDataUrl.length;
        }
        sendResponse({ ok: true, dataUrls: out });
      } else if (msg.type === 'setQueue') {
        // 1.0.90: the worker opens the Facebook create tab itself (msg.openTab, sent by the popup) and records it as the queue's tab.
        await chrome.storage.local.set({ fasQueue: msg.queue || [], fasIndex: 0, fasAutoPublish: msg.autoPublish !== false, fasQueueSetAt: Date.now(), fasQueueTabId: null, fasQueueTabIdAdopted: false });
        await fasFbClearAttempt(null);
        if (msg.openTab === true) {
          const fbQueueTab = await chrome.tabs.create({ url: CFG.FB_CREATE_URL });
          await fasRecordQueueTab('fasQueueTabId', fbQueueTab);
          await fasRefreshFbLiveTitles().catch(() => {});
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'touchQueue') {
        sendResponse({ ok: await fasTouchQueue(String(msg.platform || '').toUpperCase()) });
      } else if (msg.type === 'openQueueTab') {
        // 1.0.90: the popup's "Reopen that tab" / "Open the tab" for a queue that is already stored. Opened here so the tab is
        // recorded as the queue's own (it may auto-publish); a tab opened by hand only adopts the queue without auto-publish.
        const oqPlat = String(msg.platform || '').toUpperCase();
        const oqCfg = { FACEBOOK: { key: 'fasQueueTabId', url: CFG.FB_CREATE_URL }, GRAILED: { key: 'fasGrailedQueueTabId', url: CFG.GRAILED_POST_URL } }[oqPlat];
        if (!oqCfg) { sendResponse({ ok: false, error: 'unsupported_platform' }); return; }
        if (await fasIsPlatformPaused(oqPlat)) { sendResponse({ ok: false, error: 'paused' }); return; }
        const oqTab = await chrome.tabs.create({ url: oqCfg.url });
        await fasRecordQueueTab(oqCfg.key, oqTab);
        sendResponse({ ok: true });
      } else if (msg.type === 'getQueueItem') {
        // (2026-08-02 fix -- Christmas-tree phantom-refill bug) A queue is only ever advanced by
        // 'advanceQueue' below, which fires AFTER a full fill+publish completes in fas-content.js.
        // If the create-item tab is closed/navigated away mid-fill (aborted run, or the organizer
        // closing the tab right after seeing "Published" before advanceAuto() gets to run), fasIndex
        // never moves off the same stuck item and NOTHING previously cleared fasQueue -- so it sat in
        // chrome.storage.local (durable across restarts/extension reloads) and re-filled the SAME
        // item every time /marketplace/create/item loaded, with no user action, indefinitely.
        // FAS_QUEUE_STALE_MS treats a queue that hasn't advanced in 30+ min as an abandoned/interrupted
        // run rather than a live one and self-clears it here at the read site (the actual "is anything
        // queued" check), instead of trusting storage forever. 30 min comfortably covers a real
        // multi-item run (each item normally fills in well under a minute) while still self-healing a
        // leftover from a run abandoned days earlier.
        const FAS_QUEUE_STALE_MS = 30 * 60 * 1000;
        const fbBreak = await fasFbBreakUntil();
        if (fbBreak) { sendResponse({ ok: true, item: null, breakUntil: fbBreak }); return; }
        await fasFbResumeBatch(); // a break that ended while this tab was opened by hand
        const { fasQueue = [], fasIndex = 0, fasAutoPublish = true, fasQueueSetAt = 0 } =
          await chrome.storage.local.get(['fasQueue', 'fasIndex', 'fasAutoPublish', 'fasQueueSetAt']);
        const fbHeldForBatch = !!(await chrome.storage.local.get([FAS_FB_BATCH_KEY]))[FAS_FB_BATCH_KEY];
        if (fasQueue.length && !fbHeldForBatch && Date.now() - fasQueueSetAt > FAS_QUEUE_STALE_MS) {
          await chrome.storage.local.set({ fasQueue: [], fasIndex: 0 });
          sendResponse({ ok: true, item: null, index: 0, total: 0, autoPublish: fasAutoPublish });
        } else if (!fasQueue[fasIndex]) {
          sendResponse({ ok: true, item: null, index: fasIndex, total: fasQueue.length, autoPublish: fasAutoPublish });
        } else {
          // 1.0.90: only the queue's own tab is served (see fasResolveQueueTabOwner); an adopted tab fills without publishing.
          const fbOwner = await fasResolveQueueTabOwner('fasQueueTabId', sender && sender.tab);
          if (!fbOwner.own) {
            sendResponse({ ok: true, item: null, index: fasIndex, total: fasQueue.length, autoPublish: false, notOwner: true });
          } else {
            const fbCur = fasQueue[fasIndex];
            const fbAttempt = (await chrome.storage.local.get([FAS_FB_PUBLISH_ATTEMPT_KEY]))[FAS_FB_PUBLISH_ATTEMPT_KEY];
            const fbUnconfirmedAt = fbCur ? (await fasFbUnconfirmedMap())[fbCur.id] : null;
            const fbPending = fasFbAttemptFor(fbAttempt, fbCur && fbCur.id, Date.now()) || !!fbUnconfirmedAt;
            sendResponse({ ok: true, item: await freshenQueueItem(fasQueue[fasIndex]), index: fasIndex, total: fasQueue.length,
              autoPublish: fasAutoPublish && !fbOwner.adopted && !fbPending && !(await fasHoldForSignIn('FACEBOOK', sender && sender.tab)),
              publishAttempt: fbPending ? { at: fbUnconfirmedAt || fbAttempt.at } : null });
          }
        }
      } else if (msg.type === 'fasChatSales') {   // 1.0.116: Facebook chats the seller has open whose buyer he sold to (fas-fb-chats.js)
        const r = await apiFetch('/extension/chat-sales', { method: 'POST', body: { chats: msg.chats } });
        sendResponse({ ok: !!(r && r.ok) });
      } else if (msg.type === 'fbLiveTitles') {
        await fasSaveFbLiveTitles(msg.cards, sender && sender.tab ? sender.tab.id : null, msg.complete);
        if (msg.complete === true) await fasReportFbPrices(msg.prices).catch(() => {});
        sendResponse({ ok: true });
      } else if (msg.type === 'fbLiveTitlesHidden') {
        await fasShowFbInventoryWindow(sender && sender.tab ? sender.tab.id : null);
        sendResponse({ ok: true });
      } else if (msg.type === 'fbLiveRemoved') {
        await fasForgetFbLiveTitle(msg.title);
        sendResponse({ ok: true });
      } else if (msg.type === 'fbNotSameListing') {
        const diff = (await chrome.storage.local.get([FAS_FB_DIFFERENT_KEY]))[FAS_FB_DIFFERENT_KEY] || [];
        if (typeof msg.itemId === 'string' && diff.indexOf(msg.itemId) === -1) await chrome.storage.local.set({ [FAS_FB_DIFFERENT_KEY]: diff.concat([msg.itemId]).slice(-500) });
        sendResponse({ ok: true });
      } else if (msg.type === 'fbStop') {
        await fasStopFacebook(String(msg.reason || 'stopped'));
        sendResponse({ ok: true });
      } else if (msg.type === 'fbListingRejected') {
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/listing-rejected', { method: 'POST', body: {} }));
        await fasStopFacebook('listing_rejected');
      } else if (msg.type === 'fbPublishAttempt') {
        // 1.0.90: fas-content.js reports the Publish click it is about to make (see FAS_FB_PUBLISH_ATTEMPT_KEY).
        if (msg.itemId != null && typeof msg.itemId === 'string') {
          await chrome.storage.local.set({ [FAS_FB_PUBLISH_ATTEMPT_KEY]: { itemId: msg.itemId, at: Date.now(), tabId: sender && sender.tab ? sender.tab.id : null } });
          await fasFbSetUnconfirmed(msg.itemId, Date.now());
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'fbPublishAttemptResolved') {
        // The organizer settled an unconfirmed publish ("not live, fill it again"): the marker goes, nothing is recorded.
        await fasFbClearAttempt(msg.itemId || null);
        await fasFbSetUnconfirmed(msg.itemId, 0);
        sendResponse({ ok: true });
      } else if (msg.type === 'fbConfirmAction') {
        sendResponse(await fasConfirmFacebookAction(msg.kind, msg.itemId));
      } else if (msg.type === 'advanceQueue') {
        const st = await chrome.storage.local.get(['fasQueue', 'fasIndex']);
        // 1.0.90: only the queue's own tab advances it, and only past the item it was given (itemId compare-and-swap, same as
        // advancePoshmarkQueue / advanceGrailedQueue). A second tab or a double click can never skip the next item.
        const fbAdvOwner = await fasResolveQueueTabOwner('fasQueueTabId', sender && sender.tab);
        const fbAdvCur = (st.fasQueue || [])[st.fasIndex || 0];
        if (!fbAdvOwner.own || (msg.itemId != null && (!fbAdvCur || fbAdvCur.id !== msg.itemId))) {
          sendResponse({ ok: true, item: fbAdvCur || null, index: st.fasIndex || 0, total: (st.fasQueue || []).length, alreadyAdvanced: true, notOwner: !fbAdvOwner.own });
          return;
        }
        if (fbAdvCur) await fasFbClearAttempt(fbAdvCur.id);
        const next = (st.fasIndex || 0) + 1;
        // Refresh the staleness clock on real forward progress so a legitimate long multi-item run
        // never gets treated as abandoned mid-way through.
        await chrome.storage.local.set({ fasIndex: next, fasQueueSetAt: Date.now() });
        const item = (st.fasQueue || [])[next] || null;
        const fbAdvBreak = item ? await fasFbBreakUntil() : 0;
        if (fbAdvBreak) { sendResponse({ ok: true, item: null, breakUntil: fbAdvBreak, index: next, total: (st.fasQueue || []).length }); return; }
        // 2026-08-30: pass the originating tab id so humanQueueDelay can show a live countdown --
        // see that function's own comment. sender.tab is present here because 'advanceQueue' is
        // always sent from the FB content script's own tab context, never the popup.
        // BUG FIX 2026-09-04 (S-EXT-QUEUE-PACING-STUCK-ON-DONE, Patrick live report: a finished
        // 20-item Poshmark run left the overlay stuck reading "Pacing pause before the next item:
        // 0s" forever): this used to call humanQueueDelay unconditionally, even when `item` is
        // null (queue exhausted) -- the delay's countdown overlay would count to 0 and then just
        // sit there, since nothing ever overlays a "done" message afterward when there's no next
        // item to actually process. Only pace/show the countdown when there's a real next item.
        if (item) {
          // 2026-09-26 (cross-platform pacing hardening): Facebook full auto-publish is default ON
          // and production data showed a real 34-posts/hour burst plus a real automated-behavior
          // checkpoint hit -- widened from the generic 10-25s fallback to Craigslist's conservative
          // 150-210s/item pacing plus the same real 20/hr sliding cap. See the constant block above
          // (FACEBOOK_QUEUE_ADVANCE_DELAY_MS) for the full research citation.
          const fbHourlyWaitMs = await recordPlatformPostAndGetHourlyWaitMs('FACEBOOK', FACEBOOK_HOURLY_CAP);
          // 1.0.90: a pacing hold is not an abandoned run. Stamp the stale clock past the end of the hold so getQueueItem's 30-minute
          // self-clear never wipes a queue that is only waiting out the hourly cap; it is stamped again when the hold ends.
          await chrome.storage.local.set({ fasQueueSetAt: Date.now() + Math.max(0, fbHourlyWaitMs) + FACEBOOK_QUEUE_ADVANCE_DELAY_MS.MAX });
          if (fbHourlyWaitMs > 0) {
            console.log('[FAS Facebook] hourly cap (' + FACEBOOK_HOURLY_CAP + '/60min) reached, holding next post ~' + Math.ceil(fbHourlyWaitMs / 1000) + 's');
            await humanQueueDelay(sender.tab && sender.tab.id, { MIN: fbHourlyWaitMs, MAX: fbHourlyWaitMs });
          }
          await humanQueueDelay(sender.tab && sender.tab.id, FACEBOOK_QUEUE_ADVANCE_DELAY_MS); // S-EXT-QUEUE-PACING, see this file's top-of-file comment
          await chrome.storage.local.set({ fasQueueSetAt: Date.now() });
        }
        sendResponse({ ok: true, item, index: next, total: (st.fasQueue || []).length });
      } else if (msg.type === 'setCraigslistQueue') {
        // Craigslist channel (ADR-084 extension): store the queue and OPEN the posting tab here in
        // the worker (parallel to the FB flow, which stores fasQueue then the popup opens the FB
        // tab). fas-craigslist.js reads fasCraigslistQueue/fasCraigslistIndex via
        // getCraigslistQueueItem once post.craigslist.org loads. Kept fully separate from the FB
        // queue keys so the two channels never interfere.
        // autoPublish (2026-08-06): same fasAutoPublish pattern as the FB queue below --
        // defaults true unless the popup checkbox was explicitly unchecked.
        // fasCraigslistQueueTabId cleared first (fail-closed) then set to the real tab id once
        // creation resolves -- see the S-EXT-AUTOPUBLISH-TAB-SCOPE fix in the onUpdated listener above.
        await chrome.storage.local.set({ fasCraigslistQueue: msg.queue || [], fasCraigslistIndex: 0, fasCraigslistAutoPublish: msg.autoPublish !== false, fasCraigslistQueueTabId: null, fasCraigslistPostWaiting: false, fasCraigslistPostBeat: Date.now() });
        // 2026-10-17 single-flight (see fasClTryClaim): if a Craigslist price edit or removal/renew is running, the queue is kept and the tab opens
        // by itself when that work finishes (the run waits, it does not fail).
        const clPostGate = await fasClTryClaim('post');
        if (!clPostGate.ok) {
          await chrome.storage.local.set({ fasCraigslistPostWaiting: true });
          fasT('info', 'cl_post_wait', 'Craigslist posting is waiting: ' + clPostGate.reason + '. It starts on its own when that finishes.', { platform: 'CRAIGSLIST', flow: 'post', ctx: { heldBy: clPostGate.heldBy, items: (msg.queue || []).length } });
          fasClWatchWaitingPost();
          sendResponse({ ok: true, waiting: true, heldBy: clPostGate.heldBy });
        } else {
          const clQueueTab = await chrome.tabs.create({ url: CFG.CL_POST_URL });
          await chrome.storage.local.set({ fasCraigslistQueueTabId: clQueueTab && clQueueTab.id != null ? clQueueTab.id : null, fasCraigslistPostBeat: Date.now() });
          sendResponse({ ok: true });
        }
      } else if (msg.type === 'getCraigslistQueueItem') {
        await fasClearLeftoverQueue('CRAIGSLIST'); // 1.0.107: an old unfinished run is dropped, never filled into a page opened by hand
        const { fasCraigslistQueue = [], fasCraigslistIndex = 0, fasCraigslistAutoPublish = true } =
          await chrome.storage.local.get(['fasCraigslistQueue', 'fasCraigslistIndex', 'fasCraigslistAutoPublish']);
        // 2026-10-17: fas-craigslist.js runs on EVERY post.craigslist.org tab, including the price-edit flow's own tab, which used to be handed
        // this queue item and drive the edit tab's pages as a post (production: a post run stuck on another item's posting page). Only the
        // tab the queue opened (or, if that tab is gone, the tab the organizer reopened by hand) gets the item.
        const clVerdict = await fasClQueueVerdict(sender);
        if (clVerdict === 'refuse') {
          sendResponse({ ok: true, item: null, index: fasCraigslistIndex, total: fasCraigslistQueue.length, autoPublish: fasCraigslistAutoPublish, reason: 'not_post_tab' });
        } else {
          if (clVerdict === 'adopt') await chrome.storage.local.set({ fasCraigslistQueueTabId: sender.tab.id });
          if (fasCraigslistQueue[fasCraigslistIndex]) await chrome.storage.local.set({ fasCraigslistPostBeat: Date.now() });
          sendResponse({ ok: true, item: await freshenQueueItem(fasCraigslistQueue[fasCraigslistIndex] || null), index: fasCraigslistIndex, total: fasCraigslistQueue.length, autoPublish: fasCraigslistAutoPublish && !(await fasHoldForSignIn('CRAIGSLIST', sender && sender.tab)) });
        }
      } else if (msg.type === 'advanceCraigslistQueue') {
        // FIX (S-EXT-AUTOPUBLISH-DEDUP, 2026-08-29): compare-and-swap on msg.itemId -- see the
        // reportItemListedOnce() comment above for the full incident. A content script's own
        // fast-path advance call and the onUpdated reliability net's own advance (further up this
        // file) can both legitimately believe they're the one advancing past a given item; without
        // this guard the SAME real publish could increment the index twice (permanently skipping
        // the next item) or leave the two paths disagreeing about which item is "current". If the
        // item currently AT the index doesn't match the itemId the caller thinks it's advancing
        // past, some other path already moved the index -- treat this as an already-succeeded
        // no-op (return the current state unchanged) instead of double-advancing or erroring, so no
        // caller's `.then` chain breaks. msg.itemId is optional for backward compatibility with any
        // caller that doesn't pass it (falls back to the old unconditional-increment behavior).
        const st = await chrome.storage.local.get(['fasCraigslistQueue', 'fasCraigslistIndex']);
        const queue = st.fasCraigslistQueue || [];
        const curIndex = st.fasCraigslistIndex || 0;
        const curItem = queue[curIndex];
        if ((msg.itemId != null && (!curItem || curItem.id !== msg.itemId)) || (await fasClQueueVerdict(sender)) === 'refuse') {
          sendResponse({ ok: true, item: curItem || null, index: curIndex, total: queue.length, alreadyAdvanced: true });
        } else {
          const next = curIndex + 1;
          await chrome.storage.local.set({ fasCraigslistIndex: next, fasCraigslistPostBeat: Date.now() });
          const item = queue[next] || null;
          // 2026-08-31: pass sender.tab.id (was undefined) so the overlay has a tab to inject
          // into on the rare path where this in-page continuation actually runs -- see the
          // header comment above ("never runs after a REAL publish") for why the onUpdated
          // branch's craigslistDelayWithOverlay() call is the one that matters in practice.
          const clAdvanceTabId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : undefined;
          // 2026-09-25 (ADR-craigslist-pacing-retune): proactive session-boundary stop removed from
          // this mirror path too, in sync with the primary path above -- see that block's comment.
          // Diagnostic timing log kept (still useful for spotting real rate-limit patterns), just
          // without the now-meaningless sessionBoundary field.
          try {
            const { fasCraigslistPostLog: clLog0 = [] } = await chrome.storage.local.get(['fasCraigslistPostLog']);
            const clLog1 = clLog0.concat([{ t: Date.now(), index: next }]);
            await chrome.storage.local.set({ fasCraigslistPostLog: clLog1.length > 200 ? clLog1.slice(-200) : clLog1 });
          } catch (e) {}
          // 2026-09-26 (Patrick-directed hourly cap -- see CRAIGSLIST_HOURLY_CAP block near
          // CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS's definition): mirrored here in sync with the
          // primary reliability-net path above, same reasoning -- additive, never a replacement.
          const clHourlyWaitMs = await recordPlatformPostAndGetHourlyWaitMs('CRAIGSLIST', CRAIGSLIST_HOURLY_CAP);
          if (clHourlyWaitMs > 0) {
            console.log('[FAS Craigslist] hourly cap (' + CRAIGSLIST_HOURLY_CAP + '/60min) reached, holding next post ~' + Math.ceil(clHourlyWaitMs / 1000) + 's');
            await craigslistDelayWithOverlay(clAdvanceTabId, { MIN: clHourlyWaitMs, MAX: clHourlyWaitMs }, false);
          }
          // 2026-09-17 (round 4): no more batch-of-5 branch -- see reliability-net call site above.
          await craigslistDelayWithOverlay(
            clAdvanceTabId,
            CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS,
            false
          ); // S-EXT-QUEUE-PACING, widened for Craigslist -- see CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS
          sendResponse({ ok: true, item, index: next, total: queue.length });
        }
      } else if (msg.type === 'craigslistRateLimitHit') {
        // ADDED 2026-09-17 (S-EXT-CRAIGSLIST-RATE-LIMIT diagnostic round) -- reported by
        // waitForCraigslistPublish's isRateLimited check in fas-craigslist.js when Craigslist's own
        // "posting too rapidly" text is detected. Appends to the SAME fasCraigslistPostLog array
        // the advanceCraigslistQueue handler above writes to (same 200-entry cap), including the
        // current fasCraigslistIndex as `index` so this entry is directly comparable to the normal
        // advance-log entries. Diagnostic-only: must never throw back to the sender.
        // ROUND 2 (Patrick: log came back undefined) -- catch(e) {} was swallowing any real error
        // silently; now logs both receipt and any failure so this is visible in the service
        // worker's OWN console (chrome://extensions -> FindA.Sale -> "service worker" -> Console),
        // which is a DIFFERENT console than the Craigslist tab's own devtools.
        console.log('[FAS BG] craigslistRateLimitHit received, index=' + (await chrome.storage.local.get(['fasCraigslistIndex'])).fasCraigslistIndex);
        let clRateLimitIndex = null;
        try {
          const { fasCraigslistPostLog: clLog0 = [], fasCraigslistIndex: clIdx0 = null } =
            await chrome.storage.local.get(['fasCraigslistPostLog', 'fasCraigslistIndex']);
          clRateLimitIndex = clIdx0;
          const clLog1 = clLog0.concat([{ t: Date.now(), event: 'rate_limited', index: clIdx0, bodyTextSnippet: msg.bodyTextSnippet || null }]);
          await chrome.storage.local.set({ fasCraigslistPostLog: clLog1.length > 200 ? clLog1.slice(-200) : clLog1 });
          console.log('[FAS BG] craigslistRateLimitHit logged OK, log length now ' + clLog1.length);
        } catch (e) {
          console.error('[FAS BG] craigslistRateLimitHit FAILED to write to storage:', e && e.message);
        }
        // 2026-09-25 (ADR-craigslist-pacing-retune): this is now the ONLY thing that starts a
        // session cooldown -- the proactive CRAIGSLIST_SESSION_CAP boundary that used to also
        // trigger it is removed (see the SESSION COOLDOWN constant block above). Every cooldown
        // from here on is a real Craigslist "posting too rapidly" hit, not a scheduled stop. Same
        // chrome.alarms-backed auto-resume, so a real hit doesn't require Patrick to notice and
        // manually restart the queue. clRateLimitIndex (null if the storage read above failed) is
        // passed through so the on-page overlay shows the real item count, not a guess.
        try {
          await startCraigslistSessionCooldown(
            sender && sender.tab && sender.tab.id != null ? sender.tab.id : null,
            clRateLimitIndex
          );
        } catch (e) {
          console.error('[FAS BG] craigslistRateLimitHit FAILED to start session cooldown:', e && e.message);
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'craigslistLoginStateObserved') {
        // (2026-08-08) Best-effort DOM-observed login state reported by fas-craigslist.js's
        // isLoggedIntoCraigslist(). Only ever a definite true/false (the content script never
        // reports its own "unknown" reading -- see reportLoginState there). Stored so
        // checkRenewals above can skip starting an unattended Craigslist auto-renew run when
        // we've positively observed the organizer is logged out, and so the popup can show the
        // organizer an informational note (getCraigslistLoginState below).
        await chrome.storage.local.set({ fasCraigslistLoginState: !!msg.loggedIn, fasCraigslistLoginObservedAt: Date.now() });
        sendResponse({ ok: true });
      } else if (msg.type === 'getCraigslistLoginState') {
        const { fasCraigslistLoginState = null, fasCraigslistLoginObservedAt = null } =
          await chrome.storage.local.get(['fasCraigslistLoginState', 'fasCraigslistLoginObservedAt']);
        sendResponse({ ok: true, loggedIn: fasCraigslistLoginState, observedAt: fasCraigslistLoginObservedAt });
      } else if (msg.type === 'setGumtreeAuQueue') {
        // ADR-102 (2026-08-09): Gumtree Australia channel -- same shape as setCraigslistQueue
        // above. No autoPublish flag: fas-gumtree-au.js never auto-fills or auto-submits anything
        // (manual-assist only, see its file header), so there is nothing to toggle yet.
        await chrome.storage.local.set({ fasGumtreeAuQueue: msg.queue || [], fasGumtreeAuIndex: 0 });
        chrome.tabs.create({ url: CFG.GT_POST_URL });
        sendResponse({ ok: true });
      } else if (msg.type === 'getGumtreeAuQueueItem') {
        const { fasGumtreeAuQueue = [], fasGumtreeAuIndex = 0 } =
          await chrome.storage.local.get(['fasGumtreeAuQueue', 'fasGumtreeAuIndex']);
        sendResponse({ ok: true, item: await freshenQueueItem(fasGumtreeAuQueue[fasGumtreeAuIndex] || null), index: fasGumtreeAuIndex, total: fasGumtreeAuQueue.length });
      } else if (msg.type === 'advanceGumtreeAuQueue') {
        const st = await chrome.storage.local.get(['fasGumtreeAuQueue', 'fasGumtreeAuIndex']);
        const next = (st.fasGumtreeAuIndex || 0) + 1;
        await chrome.storage.local.set({ fasGumtreeAuIndex: next });
        const item = (st.fasGumtreeAuQueue || [])[next] || null;
        // 2026-09-26 (cross-platform pacing hardening): manual-assist only (a human always copies
        // fields and clicks Post themselves) with zero production volume and no stated Gumtree AU
        // posting-count limit or confirmed enforcement case -- a modest dedicated bump as cheap
        // insurance, not a response to a real problem. No hourly cap: there's no real automated
        // submission here to pace against.
        // 2026-10-01 (Patrick): no enforced wait for Gumtree AU (manual-assist; a human copies and posts each one).
        sendResponse({ ok: true, item, index: next, total: (st.fasGumtreeAuQueue || []).length });
      } else if (msg.type === 'gumtreeAuLoginStateObserved') {
        // (ADR-102, 2026-08-09) Same shape as craigslistLoginStateObserved above -- best-effort
        // DOM-observed reading from fas-gumtree-au.js's isLoggedIntoGumtreeAu(). Only ever a
        // definite true/false; feeds checkRenewals' logged-out gate above and the popup's
        // informational note (getGumtreeAuLoginState below).
        await chrome.storage.local.set({ fasGumtreeAuLoginState: !!msg.loggedIn, fasGumtreeAuLoginObservedAt: Date.now() });
        sendResponse({ ok: true });
      } else if (msg.type === 'getGumtreeAuLoginState') {
        const { fasGumtreeAuLoginState = null, fasGumtreeAuLoginObservedAt = null } =
          await chrome.storage.local.get(['fasGumtreeAuLoginState', 'fasGumtreeAuLoginObservedAt']);
        sendResponse({ ok: true, loggedIn: fasGumtreeAuLoginState, observedAt: fasGumtreeAuLoginObservedAt });
      } else if (msg.type === 'setPoshmarkQueue') {
        // 2026-08-18 dispatch (fas-poshmark.js): same queue-storage shape as
        // setGumtreeAuQueue above. Not wired into autoRenewDueItems()/checkRenewals() above --
        // posting only, no renewal automation for this dispatch.
        // autoPublish (2026-08-22, S-EXT-AUTOPUBLISH-POLICY): fas-poshmark.js's blanket
        // "never auto-publish" was a real deviation from the 2026-07-17 locked decision (full
        // automation including auto-publish is a PRO/TEAMS-only opt-in, not disabled outright) --
        // corrected. Same fasAutoPublish pattern as the FB/Craigslist queues, defaults true.
        // fasPoshmarkRunNotes (2026-08-22, S-EXT-POSHMARK-RUN-SUMMARY, Patrick-directed): reset to
        // empty on every NEW queue -- these accumulate "published but had to guess something"
        // notes across the whole run (see recordPoshmarkRunNote/getPoshmarkRunNotes below) and must
        // not leak stale notes from a prior run into this one.
        // fasPoshmarkQueueTabId cleared first (fail-closed) then set to the real tab id once
        // creation resolves -- see the S-EXT-AUTOPUBLISH-TAB-SCOPE fix in the onUpdated listener above.
        await chrome.storage.local.set({ fasPoshmarkQueue: msg.queue || [], fasPoshmarkIndex: 0, fasPoshmarkAutoPublish: msg.autoPublish !== false, fasPoshmarkRunNotes: [], fasPoshmarkQueueTabId: null });
        const poshQueueTab = await chrome.tabs.create({ url: CFG.POSH_POST_URL });
        await chrome.storage.local.set({ fasPoshmarkQueueTabId: poshQueueTab && poshQueueTab.id != null ? poshQueueTab.id : null });
        sendResponse({ ok: true });
      } else if (msg.type === 'getPoshmarkQueueItem') {
        await fasClearLeftoverQueue('POSHMARK'); // 1.0.107: an old unfinished run is dropped, never filled into a page opened by hand
        const { fasPoshmarkQueue = [], fasPoshmarkIndex = 0, fasPoshmarkAutoPublish = true, fasPoshmarkQueueTabId = null } =
          await chrome.storage.local.get(['fasPoshmarkQueue', 'fasPoshmarkIndex', 'fasPoshmarkAutoPublish', 'fasPoshmarkQueueTabId']);
        // 1.0.58: the auto queue never records a queue tab id, so the tab check below cannot catch it. Also refuse the item to the tab the
        // price/stock edit pump (or a removal run) is driving and to any /edit-listing/ page: posting never happens on an edit form.
        const poshEditRun = (await chrome.storage.local.get(['fasEditRun', 'fasPoshmarkRemovalTabId']));
        const poshSenderTabId = sender && sender.tab ? sender.tab.id : null;
        const poshSenderUrl = (sender && sender.tab && sender.tab.url) || '';
        const poshOnEditSurface = /\/edit-listing\//.test(poshSenderUrl) ||
          (poshSenderTabId != null && ((poshEditRun.fasEditRun && poshEditRun.fasEditRun.tabId === poshSenderTabId) || poshEditRun.fasPoshmarkRemovalTabId === poshSenderTabId));
        // 1.0.57: the post flow content script loads on EVERY poshmark.com tab, including the edit-listing and closet tabs the price/stock
        // edit pump opens. It used to fill the queued item into those (typing a title, description and price into another listing's edit
        // form) and each such start counted toward the 3-starts-in-15-minutes loop guard, which then skipped good items. Only the tab that
        // is actually driving the queue is handed the item.
        // 1.0.61: the strict 'must be the recorded queue tab' check from 1.0.57 is gone: a tab the organizer reopens by hand (popup "reopen that tab", the
        // auto-queue notice, or Chrome's own reopen) is never the recorded id, so it was refused and the run could not resume. The edit-surface rule is what stops the bug.
        const poshNotQueueTab = poshOnEditSurface;
        sendResponse({ ok: true, item: poshNotQueueTab ? null : await freshenQueueItem(fasPoshmarkQueue[fasPoshmarkIndex] || null), index: fasPoshmarkIndex, total: fasPoshmarkQueue.length, autoPublish: fasPoshmarkAutoPublish && !(await fasHoldForSignIn('POSHMARK', sender && sender.tab)) });
      } else if (msg.type === 'recordPoshmarkRunNote') {
        // FEATURE 2026-08-22 (S-EXT-POSHMARK-RUN-SUMMARY, Patrick-directed): "if you have those
        // kinds of issues they should be given a default to get them published, reported at the
        // end of the run and should not be a reason to stop the extension continuing forward" --
        // auto-publish no longer blocks on a guessed category (see fas-poshmark.js run()); instead
        // each guessed item appends a note here, and the LAST item's Published screen reads all of
        // them back (getPoshmarkRunNotes below) instead of interrupting the run mid-way.
        const { fasPoshmarkRunNotes = [] } = await chrome.storage.local.get(['fasPoshmarkRunNotes']);
        fasPoshmarkRunNotes.push({ title: msg.title || '', note: msg.note || '' });
        await chrome.storage.local.set({ fasPoshmarkRunNotes });
        sendResponse({ ok: true });
      } else if (msg.type === 'getPoshmarkRunNotes') {
        const { fasPoshmarkRunNotes = [] } = await chrome.storage.local.get(['fasPoshmarkRunNotes']);
        sendResponse({ ok: true, notes: fasPoshmarkRunNotes });
      } else if (msg.type === 'advancePoshmarkQueue') {
        // FIX (S-EXT-AUTOPUBLISH-DEDUP, 2026-08-29): same itemId compare-and-swap as
        // advanceCraigslistQueue above -- see its comment for the full rationale.
        // 1.0.53: when Poshmark's own validator refused the item (oversized / prohibited), remember it so the auto queue stops
        // re-offering the same item every cycle. Only a sender in this extension with a known kind can set it.
        if (msg.flagged === 'oversized' || msg.flagged === 'prohibited') {
          try {
            if (msg.itemId != null && typeof msg.itemId === 'string') {
              const f = (await chrome.storage.local.get('fasPoshFlagged')).fasPoshFlagged || {};
              f[msg.itemId] = { kind: msg.flagged, at: Date.now() };
              await chrome.storage.local.set({ fasPoshFlagged: f });
            }
          } catch (e) { /* best-effort */ }
        }
        if (msg.flagOnly === true) {
          // 1.0.56: only record the refusal; the page holds for the person's decision and advances later.
          sendResponse({ ok: true, flagOnly: true });
        } else {
        const st = await chrome.storage.local.get(['fasPoshmarkQueue', 'fasPoshmarkIndex']);
        const queue = st.fasPoshmarkQueue || [];
        const curIndex = st.fasPoshmarkIndex || 0;
        const curItem = queue[curIndex];
        if (msg.itemId != null && (!curItem || curItem.id !== msg.itemId)) {
          sendResponse({ ok: true, item: curItem || null, index: curIndex, total: queue.length, alreadyAdvanced: true });
        } else {
          const next = curIndex + 1;
          await chrome.storage.local.set({ fasPoshmarkIndex: next });
          // 1.0.66: a skip (the person's "Skip this item") is logged with its reason and is not a post.
          if (fasSkipReason(msg.skipped)) fasLogQueueSkip('POSHMARK', curItem, fasSkipReason(msg.skipped));
          else await fasRecordPostTime('POSHMARK');
          const item = queue[next] || null;
          // BUG FIX 2026-08-31 (Patrick live report: Poshmark/Mercari never show the queue-advance
          // countdown Craigslist/FB do): humanQueueDelay() only sends its 'fasQueueDelayStarted'
          // notification when a tabId is actually passed in (see its own comment) -- this call site
          // passed none, so no message was ever sent for Poshmark, independent of whether the content
          // script even listens for it. 'advancePoshmarkQueue' is always sent from fas-poshmark.js's
          // own tab context (same pattern as the FB 'advanceQueue' handler above), so sender.tab.id
          // is the real originating tab.
          // BUG FIX 2026-09-04 (S-EXT-QUEUE-PACING-STUCK-ON-DONE): same root cause as the FB
          // 'advanceQueue' fix above -- this fired even when `item` is null (queue exhausted),
          // leaving the countdown overlay stuck at "...0s" forever after the last item. Only pace
          // when there's a real next item.
          if (item) {
            // 2026-10-01 (Patrick): no enforced wait or hourly cap between Poshmark items. Research found no report of
            // Poshmark acting on listing speed (its enforcement is about sharing/following automation); the popup
            // shows a suggestion-only pace hint instead (fasRecordPostTime + showPaceHint).
          }
          sendResponse({ ok: true, item, index: next, total: queue.length });
        }
        }
      } else if (msg.type === 'setMercariQueue') {
        // 2026-08-18 dispatch (fas-mercari.js): same queue-storage shape as
        // setGumtreeAuQueue above. Not wired into autoRenewDueItems()/checkRenewals() above --
        // posting only, no renewal automation for this dispatch.
        // REVERSED 2026-09-22 (S-EXT-MERCARI-NO-AUTOPUBLISH, per claude_docs/architecture/
        // marketplace-ban-risk-playbook.md Part 4/Mercari): the 2026-08-22 S-EXT-AUTOPUBLISH-POLICY
        // correction below this comment (now removed) threaded msg.autoPublish through same as
        // FB/Craigslist -- that premise didn't hold up. Mercari's own Prohibited Conduct policy
        // explicitly bans automated posting tools and its Safety Guidelines separately bar
        // third-party account access, so fasMercariAutoPublish is now hardcoded false regardless
        // of what the popup sends -- this background handler no longer honors an auto-publish-on
        // request for Mercari specifically (every other platform's toggle here is untouched).
        // fasMercariQueueTabId cleared first (fail-closed) then set to the real tab id once
        // creation resolves -- see the S-EXT-AUTOPUBLISH-TAB-SCOPE fix in the onUpdated listener above.
        await chrome.storage.local.set({ fasMercariQueue: msg.queue || [], fasMercariIndex: 0, fasMercariAutoPublish: false, fasMercariQueueTabId: null });
        const mercQueueTab = await chrome.tabs.create({ url: CFG.MERC_POST_URL });
        await chrome.storage.local.set({ fasMercariQueueTabId: mercQueueTab && mercQueueTab.id != null ? mercQueueTab.id : null });
        sendResponse({ ok: true });
      } else if (msg.type === 'getMercariQueueItem') {
        await fasClearLeftoverQueue('MERCARI'); // 1.0.107: an old unfinished run is dropped, never filled into a page opened by hand
        // fasMercariAutoPublish default flipped to false 2026-09-22 (S-EXT-MERCARI-NO-AUTOPUBLISH)
        // -- fas-mercari.js no longer reads this field at all (hardcoded manual-review-only, same
        // as fas-vinted.js), kept in the response only for any older cached content-script build.
        const { fasMercariQueue = [], fasMercariIndex = 0, fasMercariAutoPublish = false } =
          await chrome.storage.local.get(['fasMercariQueue', 'fasMercariIndex', 'fasMercariAutoPublish']);
        sendResponse({ ok: true, item: await freshenQueueItem(fasMercariQueue[fasMercariIndex] || null), index: fasMercariIndex, total: fasMercariQueue.length, autoPublish: fasMercariAutoPublish && !(await fasHoldForSignIn('MERCARI', sender && sender.tab)) });
      } else if (msg.type === 'advanceMercariQueue') {
        // FIX (S-EXT-AUTOPUBLISH-DEDUP, 2026-08-29): same itemId compare-and-swap as
        // advanceCraigslistQueue above -- see its comment for the full rationale.
        const st = await chrome.storage.local.get(['fasMercariQueue', 'fasMercariIndex']);
        const queue = st.fasMercariQueue || [];
        const curIndex = st.fasMercariIndex || 0;
        const curItem = queue[curIndex];
        if (msg.itemId != null && (!curItem || curItem.id !== msg.itemId)) {
          sendResponse({ ok: true, item: curItem || null, index: curIndex, total: queue.length, alreadyAdvanced: true });
        } else {
          const next = curIndex + 1;
          await chrome.storage.local.set({ fasMercariIndex: next });
          // 1.0.66: a skip (the person's "Skip this item") is logged with its reason and is not a post.
          if (fasSkipReason(msg.skipped)) fasLogQueueSkip('MERCARI', curItem, fasSkipReason(msg.skipped));
          else await fasRecordPostTime('MERCARI');
          const item = queue[next] || null;
          // BUG FIX 2026-08-31 (Patrick live report, same root cause as the Poshmark branch above):
          // no tabId was passed, so humanQueueDelay() never sent its countdown notification for
          // Mercari either. 'advanceMercariQueue' always comes from fas-mercari.js's own tab.
          // BUG FIX 2026-09-04 (S-EXT-QUEUE-PACING-STUCK-ON-DONE): same root cause as the FB
          // 'advanceQueue' fix above -- only pace/notify when there's a real next item.
          // 2026-10-01 (Patrick): no enforced wait between Mercari items (a human click advances each one anyway).
          sendResponse({ ok: true, item, index: next, total: queue.length });
        }
      } else if (msg.type === 'markVintedTabNonDiscardable') {
        // FIX 2026-09-27 (S-EXT-VINTED-FALSE-CONTINUE-PROMPT companion): autoDiscardable=false
        // used to be set ONLY on the tab this extension itself created at setVintedQueue time --
        // a tab Patrick reuses across many items (via the continue-prompt's same-tab
        // location.href, not a fresh chrome.tabs.create) never gets this call re-applied, and
        // Chrome's own flag can in principle be dropped by later browser-internal state changes
        // even on a tab that got it once. fas-vinted.js's start() now sends this on every load
        // it runs on a real listing page, so whichever tab is actually running the fill gets the
        // flag (re-)asserted directly, not just the one tab that happened to exist when the
        // queue was first set. Best-effort only, same caveat as before: Chrome can still discard
        // under severe memory pressure regardless of this flag.
        if (sender.tab && sender.tab.id != null) {
          try { await chrome.tabs.update(sender.tab.id, { autoDiscardable: false }); } catch (e) { /* non-fatal */ }
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'setVintedQueue') {
        // 2026-08-18 dispatch (fas-vinted.js): same queue-storage shape as
        // setGumtreeAuQueue above -- no autoPublish flag, since fas-vinted.js never
        // auto-clicks the final publish/list action (fills and stops, always -- see
        // that content script's file header). CRITICAL, non-negotiable (see fas-vinted.js's
        // file-header legal constraint): this queue is a one-shot NEW-listing post only --
        // NEVER wire Vinted into autoRenewDueItems()/checkRenewals() above, no timers, no
        // retry-by-resubmitting. Vinted has an active enforcement wave against automated
        // relist/bump behavior.
        await chrome.storage.local.set({ fasVintedQueue: msg.queue || [], fasVintedIndex: 0 });
        // BUG FIX 2026-09-02 (Patrick-reported: left a Vinted listing sitting filled-but-unpublished
        // for ~30min, came back, clicked Vinted's own Upload, and the continue-prompt never showed).
        // Vinted's flow is inherently the most idle-prone of all 7 platforms -- it's the one where
        // FindA.Sale deliberately never auto-clicks Publish (see this file's own legal constraint),
        // so the organizer is expected to sit on a filled, reviewed listing for as long as it takes
        // them to look it over before manually uploading. Chrome's own tab-discarding (Memory Saver /
        // memory-pressure eviction) can silently reload an inactive tab to free memory -- if that
        // happens while this tab is sitting idle, it kills watchForVintedNavigationAway()'s polling
        // interval outright and can wipe the in-page review overlay before Patrick ever gets to Vinted's
        // real Upload button, a plausible contributor to exactly this symptom (the mechanism itself is
        // navigation-triggered, not time-based -- see maybeShowVintedContinuePrompt()'s own comment --
        // so a discard-and-reload, not the elapsed time itself, is the most likely way it could be
        // skipped). chrome.tabs.update's autoDiscardable flag tells Chrome not to auto-discard this
        // specific tab -- best-effort only (Chrome can still discard on severe memory pressure; this
        // is not a hard guarantee), and non-fatal if the call fails for any reason.
        const vintedTab = await chrome.tabs.create({ url: CFG.VINTED_POST_URL });
        try {
          await chrome.tabs.update(vintedTab.id, { autoDiscardable: false });
        } catch (e) {
          console.warn('[FAS] Vinted tab autoDiscardable=false failed (non-fatal):', e && e.message);
        }
        // BUG FIX 2026-09-27 (Patrick live report: "vinted tab is shared... still looping").
        // Root cause, confirmed via chrome.storage.local dump: getVintedQueueItem/advanceVintedQueue
        // had no tab-identity check at all, unlike the sibling removal queue
        // (FAS_CROSS_PLATFORM_REMOVAL_CONFIG.VINTED's tabIdKey pattern). fas-vinted.js's content
        // script runs on EVERY https://www.vinted.com/* page (manifest match pattern), and
        // maybeShowVintedContinuePrompt() polls getVintedQueueItem every 800ms from ALL of them --
        // so with several Vinted tabs open, every one of them independently asked "is there a
        // queued item?" and got back the SAME global answer, each showing its own "Continue to
        // next item?" prompt for the one pending item. Because nothing but an explicit human click
        // ever advances the queue, and each tab's 20s re-prompt cooldown is tracked in that tab's
        // own sessionStorage (not shared), the prompt kept reappearing across tabs/after cooldown
        // for as long as that one item sat unconfirmed -- reading as "shared" and "looping."
        // Fix: record which tab this queue actually belongs to (mirroring the removal queue's
        // tabIdKey) and only serve/advance it for that tab; every other tab now sees "no item
        // pending" and stays silent.
        await chrome.storage.local.set({ fasVintedTabId: vintedTab.id });
        sendResponse({ ok: true });
      } else if (msg.type === 'debugSetVintedQueueForThisTab') {
        // 1.0.90: debug bridge removed (see the note at the top of this file). Always refused, nothing is written.
        sendResponse({ ok: false, error: 'debug_bridge_removed' });
      } else if (msg.type === 'getVintedQueueItem') {
        // FIX 2026-10-11 (S-EXT-VINTED-REOPEN-RESUME-BUG): ownership is now resolved (and
        // self-healed if the recorded owner tab closed) via the shared resolveVintedTabOwner()
        // helper above -- see its own comment for the full rationale. fasVintedQueue/fasVintedIndex
        // are read separately and are never touched by that resolution.
        const { fasVintedQueue = [], fasVintedIndex = 0 } =
          await chrome.storage.local.get(['fasVintedQueue', 'fasVintedIndex']);
        const isOwnVintedTab = await resolveVintedTabOwner(sender.tab);
        if (!isOwnVintedTab) {
          sendResponse({ ok: true, item: null, index: fasVintedIndex, total: fasVintedQueue.length });
        } else {
          sendResponse({ ok: true, item: await freshenQueueItem(fasVintedQueue[fasVintedIndex] || null), index: fasVintedIndex, total: fasVintedQueue.length });
        }
      } else if (msg.type === 'advanceVintedQueue') {
        // FIX 2026-10-11 (S-EXT-VINTED-REOPEN-RESUME-BUG): same shared ownership resolution as
        // getVintedQueueItem above, instead of the old same-tab-id-only inline check.
        const st = await chrome.storage.local.get(['fasVintedQueue', 'fasVintedIndex']);
        const isOwnVintedTab = await resolveVintedTabOwner(sender.tab);
        if (!isOwnVintedTab) {
          sendResponse({ ok: true, item: (st.fasVintedQueue || [])[st.fasVintedIndex || 0] || null, index: st.fasVintedIndex || 0, total: (st.fasVintedQueue || []).length, notOwner: true });
          return;
        }
        const next = (st.fasVintedIndex || 0) + 1;
        await chrome.storage.local.set({ fasVintedIndex: next });
        const item = (st.fasVintedQueue || [])[next] || null;
        // BUG FIX 2026-09-02 (S-EXT-VINTED-NO-COUNTDOWN round 2, Patrick correction: "why would you
        // only remove the cosmetic part?" -- correctly called out that the first pass at this only
        // hid the ticking countdown TEXT and left the actual humanQueueDelay() sleep(10-25s) running
        // underneath, which is worse, not better: the wait is still there but now with less visible
        // reassurance that it's expected. REMOVED the real delay here, not just its display. Per
        // this file's own S-EXT-QUEUE-PACING header comment above (2026-08-30): the shared
        // QUEUE_ADVANCE_DELAY_MS pacing exists to avoid an "obviously-instant machine-gun" listing-
        // creation pattern reading as automated/bannable, and that SAME comment explicitly says
        // "the one CONFIRMED real risk... is Vinted's active enforcement wave against automated
        // relist/bump behavior... already mitigated there by Vinted's manual-publish-only design
        // (fillListing() fills and stops; the organizer always clicks Upload themselves)." In other
        // words: the file's own prior reasoning already establishes Vinted needs no pacing delay
        // here -- every single Vinted listing is gated behind Patrick physically clicking Vinted's
        // real Upload button, so there is no rapid-fire automated listing-creation risk this could
        // ever be protecting against. Advancing the queue is now instant.
        sendResponse({ ok: true, item, index: next, total: (st.fasVintedQueue || []).length });
      } else if (msg.type === 'showVintedContinueNotification') {
        // ADDED 2026-09-02 (S-EXT-VINTED-CONTINUE-UX round 2, Patrick live report: "re shared
        // vinted, same issue no modal on the page after clicking upload"). Root-caused live via
        // read_console_messages on Patrick's actual open Vinted tabs: the on-page continue-prompt
        // toast (fas-vinted.js maybeShowVintedContinuePrompt) WAS firing correctly -- console
        // evidence showed "continue-prompt: showing for item ..." logged exactly once, and a
        // screenshot confirmed the toast was actually rendered, bottom-right -- but it's a small
        // 360px corner toast that's easy to miss, especially with Vinted's own centered "Item
        // listed" dialog often on screen at the same moment competing for attention. A native OS
        // notification can't be missed the same way (survives outside the tab, stays until
        // dismissed/clicked). Content scripts have no direct chrome.notifications access, hence
        // this message-relay from fas-vinted.js. Non-fatal by design -- the on-page toast is the
        // primary UI either way; this is a belt-and-suspenders addition, not a replacement.
        const notifId = 'fasVintedContinue_' + msg.itemId;
        try {
          chrome.notifications.create(notifId, {
            type: 'basic',
            iconUrl: 'icon128.png',
            title: 'FindA.Sale -- ready for the next item?',
            message: 'Finished with "' + (msg.itemTitle || 'this item') + '" on Vinted? Switch back to the tab to continue.',
            priority: 2
          });
        } catch (e) { console.warn('[FAS] showVintedContinueNotification failed (non-fatal):', e && e.message); }
        sendResponse({ ok: true });
      } else if (msg.type === 'setGrailedQueue') {
        // 2026-08-18 dispatch (fas-grailed.js): same queue-storage shape as
        // setGumtreeAuQueue above. Not wired into autoRenewDueItems()/checkRenewals() above --
        // posting only, no renewal automation for this dispatch.
        // autoPublish (2026-08-22, S-EXT-AUTOPUBLISH-POLICY): fas-grailed.js's blanket
        // "never auto-publish" was a real deviation from the 2026-07-17 locked decision (full
        // automation including auto-publish is a PRO/TEAMS-only opt-in, not disabled outright) --
        // corrected. Same fasAutoPublish pattern as the FB/Craigslist queues, defaults true.
        // (fas-grailed.js additionally falls back to manual review whenever Designer wasn't
        // confirmed, regardless of this flag -- see its own file header/run().)
        // fasGrailedQueueTabId cleared first (fail-closed) then set to the real tab id once
        // creation resolves -- see the S-EXT-AUTOPUBLISH-TAB-SCOPE fix in the onUpdated listener
        // above. Updated again on every reopenGrailedTab call below, since Grailed (unlike
        // Poshmark/Mercari/Craigslist) opens a genuinely NEW tab per queue item instead of
        // navigating the same tab in place.
        await chrome.storage.local.set({ fasGrailedQueue: msg.queue || [], fasGrailedIndex: 0, fasGrailedAutoPublish: msg.autoPublish !== false, fasGrailedQueueTabId: null, fasGrailedQueueTabIdAdopted: false });
        const grailedQueueTab = await chrome.tabs.create({ url: CFG.GRAILED_POST_URL });
        await fasRecordQueueTab('fasGrailedQueueTabId', grailedQueueTab);
        sendResponse({ ok: true });
      } else if (msg.type === 'getGrailedQueueItem') {
        const { fasGrailedQueue = [], fasGrailedIndex = 0, fasGrailedAutoPublish = true } =
          await chrome.storage.local.get(['fasGrailedQueue', 'fasGrailedIndex', 'fasGrailedAutoPublish']);
        // 1.0.90: a queue nobody has touched for FAS_AUTOLIST_ABANDON_MS is an abandoned run (Grailed had no stale clear, so a
        // /sell page opened days later auto-published the old head item). It is cleared here, nothing is marked listed.
        const grTouched = ((await chrome.storage.local.get([FAS_QUEUE_TOUCHED_KEY]))[FAS_QUEUE_TOUCHED_KEY] || {}).GRAILED;
        if (fasGrailedQueue.length && fasGrailedIndex < fasGrailedQueue.length && grTouched > 0 && Date.now() - grTouched > FAS_AUTOLIST_ABANDON_MS) {
          await chrome.storage.local.set({ fasGrailedQueue: [], fasGrailedIndex: 0 });
          sendResponse({ ok: true, item: null, index: 0, total: 0, autoPublish: false, stale: true });
        } else if (!fasGrailedQueue[fasGrailedIndex]) {
          sendResponse({ ok: true, item: null, index: fasGrailedIndex, total: fasGrailedQueue.length, autoPublish: fasGrailedAutoPublish });
        } else {
          // 1.0.90: tied to the queue's own tab (see fasResolveQueueTabOwner); an adopted tab fills without publishing.
          const grOwner = await fasResolveQueueTabOwner('fasGrailedQueueTabId', sender && sender.tab);
          if (!grOwner.own) sendResponse({ ok: true, item: null, index: fasGrailedIndex, total: fasGrailedQueue.length, autoPublish: false, notOwner: true });
          else sendResponse({ ok: true, item: await freshenQueueItem(fasGrailedQueue[fasGrailedIndex]), index: fasGrailedIndex, total: fasGrailedQueue.length, autoPublish: fasGrailedAutoPublish && !grOwner.adopted && !(await fasHoldForSignIn('GRAILED', sender && sender.tab)) });
        }
      } else if (msg.type === 'reopenGrailedTab') {
        // BUG FIX 2026-08-19 (S-EXT-BATCH, P0): fas-grailed.js used to advance to the next queue
        // item via `location.href = LISTING_URL_HINT` -- a same-URL in-page reassignment (the
        // page is already grailed.com/sell) that doesn't reliably reset Grailed's React SPA state,
        // leaving stale form state behind for every item after the first (only the photo dropzone,
        // likely a persistent/global element, survived -- every other field silently stayed
        // unfilled). background.js only ever opened a genuinely fresh tab for the FIRST item
        // (setGrailedQueue below). This handler gives every SUBSEQUENT item that same real fresh
        // tab/page-load treatment: open a brand-new tab at the post URL, then close the tab the
        // request came from. sender.tab is only present for a content-script message (never a
        // popup message), which this always is -- guarded anyway for safety.
        // FIX (S-EXT-AUTOPUBLISH-TAB-SCOPE, round 8): this opens a brand-new tab for every
        // subsequent Grailed queue item (see the file-header comment above) -- fasGrailedQueueTabId
        // must be re-pointed at that new tab each time, or the onUpdated reliability net would keep
        // matching against the now-closed previous tab's id (which Chrome may even reassign to an
        // unrelated tab later) and never fire for the tab actually running the rest of the queue.
        // 1.0.90: only the queue's own tab may do this, once. The new tab is recorded before the old one is closed, so a repeat
        // request from the old tab (a double click on "I posted / next") is a no-op instead of a second new tab that auto-publishes
        // the next item again.
        const reopenSt = await chrome.storage.local.get(['fasGrailedQueueTabId']);
        const reopenSenderId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : null;
        if (reopenSenderId == null || reopenSt.fasGrailedQueueTabId == null || reopenSenderId !== reopenSt.fasGrailedQueueTabId) {
          sendResponse({ ok: false, error: 'not_queue_tab' });
          return;
        }
        const newGrailedQueueTab = await chrome.tabs.create({ url: CFG.GRAILED_POST_URL });
        await fasRecordQueueTab('fasGrailedQueueTabId', newGrailedQueueTab);
        chrome.tabs.remove(reopenSenderId, () => { void chrome.runtime.lastError; });
        sendResponse({ ok: true });
      } else if (msg.type === 'advanceGrailedQueue') {
        // FIX (S-EXT-AUTOPUBLISH-DEDUP, 2026-08-29): same itemId compare-and-swap as
        // advanceCraigslistQueue above -- see its comment for the full rationale.
        const st = await chrome.storage.local.get(['fasGrailedQueue', 'fasGrailedIndex']);
        const queue = st.fasGrailedQueue || [];
        const curIndex = st.fasGrailedIndex || 0;
        const curItem = queue[curIndex];
        if (msg.itemId != null && (!curItem || curItem.id !== msg.itemId)) {
          sendResponse({ ok: true, item: curItem || null, index: curIndex, total: queue.length, alreadyAdvanced: true });
        } else {
          const next = curIndex + 1;
          await chrome.storage.local.set({ fasGrailedIndex: next });
          await fasRecordPostTime('GRAILED');
          const item = queue[next] || null;
          // 2026-10-01 (Patrick): no enforced wait or hourly cap between Grailed items; suggestion-only pace hint in the popup.
          sendResponse({ ok: true, item, index: next, total: queue.length });
        }
      } else if (msg.type === 'getRemovalQueueItem') {
        await fasDropIfOldRemovalList('FACEBOOK');
        const { fasRemovalQueue = [], fasRemovalIndex = 0 } = await chrome.storage.local.get(['fasRemovalQueue', 'fasRemovalIndex']);
        sendResponse({ ok: true, item: fasRemovalQueue[fasRemovalIndex] || null, index: fasRemovalIndex, total: fasRemovalQueue.length });
      } else if (msg.type === 'advanceRemovalQueue') {
        const st = await chrome.storage.local.get(['fasRemovalQueue', 'fasRemovalIndex']);
        const next = (st.fasRemovalIndex || 0) + 1;
        await chrome.storage.local.set({ fasRemovalIndex: next });
        const item = (st.fasRemovalQueue || [])[next] || null;
        await chrome.storage.local.remove([FAS_FB_PERMIT_KEY]);
        sendResponse({ ok: true, item, index: next, total: (st.fasRemovalQueue || []).length });
      } else if (msg.type === 'getRenewalQueueItem') {
        // (2026-08-09, ADR-100 §10/§11/§12) Native-renew queue -- same shape as
        // getRemovalQueueItem above, deliberately separate storage keys (fasRenewalQueue/
        // fasRenewalIndex) since it holds different, lighter entries ({id, title, saleId}, no
        // full item data needed for a Renew click) even though both share one tab lifecycle.
        // A renewal list with no time on it, or an old one, is dropped (same 2 hour limit as removals).
        if (!(await chrome.storage.local.get(['fasRemovalFetchedAt_RENEWAL'])).fasRemovalFetchedAt_RENEWAL) await fasDropRemovalList('RENEWAL');
        else await fasDropIfOldRemovalList('RENEWAL');
        const { fasRenewalQueue = [], fasRenewalIndex = 0 } = await chrome.storage.local.get(['fasRenewalQueue', 'fasRenewalIndex']);
        sendResponse({ ok: true, item: fasRenewalQueue[fasRenewalIndex] || null, index: fasRenewalIndex, total: fasRenewalQueue.length });
      } else if (msg.type === 'getRenewalDialogList') {
        // Facebook's renew screen: the due list, only for the tab this worker opened for it.
        const st = await chrome.storage.local.get(['fasRemovalTabId', 'fasRemovalFetchedAt_RENEWAL']);
        const own = !!(sender && sender.tab && sender.tab.id === st.fasRemovalTabId);
        if (!st.fasRemovalFetchedAt_RENEWAL) await fasDropRemovalList('RENEWAL');
        else await fasDropIfOldRemovalList('RENEWAL');
        const { fasRenewalQueue = [], fasRenewalIndex = 0 } = await chrome.storage.local.get(['fasRenewalQueue', 'fasRenewalIndex']);
        sendResponse({ ok: true, own, items: own ? fasRenewalQueue.slice(fasRenewalIndex) : [] });
      } else if (msg.type === 'renewDialogItemDone') {
        const { fasRenewalQueue = [], fasRenewalIndex = 0 } = await chrome.storage.local.get(['fasRenewalQueue', 'fasRenewalIndex']);
        await chrome.storage.local.set({ fasRenewalQueue: fasRenewalQueue.slice(fasRenewalIndex).filter((q) => q.id !== msg.itemId), fasRenewalIndex: 0 });
        sendResponse({ ok: true });
      } else if (msg.type === 'renewDialogFinished') {
        // On to the selling page: it runs the sold check, renews what the renew screen could not, and closes the tab.
        const { fasRemovalTabId = null } = await chrome.storage.local.get(['fasRemovalTabId']);
        if (sender && sender.tab && sender.tab.id === fasRemovalTabId) {
          await chrome.storage.local.set({ fasRemovalStartedAt: Date.now() });
          await chrome.tabs.update(fasRemovalTabId, { url: FAS_YOU_SELLING_SOLD_FILTER_URL });
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'reportRenewalFailed') {
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/renewal-failed',
          { method: 'POST', body: { reason: String(msg.reason || 'unknown').slice(0, 300) } }));
      } else if (msg.type === 'advanceRenewalQueue') {
        const st = await chrome.storage.local.get(['fasRenewalQueue', 'fasRenewalIndex']);
        const next = (st.fasRenewalIndex || 0) + 1;
        await chrome.storage.local.set({ fasRenewalIndex: next });
        const item = (st.fasRenewalQueue || [])[next] || null;
        sendResponse({ ok: true, item, index: next, total: (st.fasRenewalQueue || []).length });
      } else if (msg.type === 'getRemovalQueueItemFor') {
        // S-EXT-CROSS-PLATFORM-AUTOREMOVE: generic version of getRemovalQueueItem, parameterized
        // by msg.platform instead of hardcoded to Facebook's fasRemovalQueue/fasRemovalIndex.
        const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[msg.platform];
        if (!cfg) { sendResponse({ ok: false, error: 'unknown_platform' }); }
        else {
          await fasDropIfOldRemovalList(msg.platform);
          const st = await chrome.storage.local.get([cfg.queueKey, cfg.indexKey, cfg.tabIdKey]);
          const queue = st[cfg.queueKey] || [];
          const index = st[cfg.indexKey] || 0;
          // SECURITY FIX 2026-09-22 (F2): only the dedicated removal tab this worker itself opened
          // (openSilentCrossPlatformRemovalTab -- silent-mode auto-open or notify-mode click) may
          // receive a queued item. Every other tab on the same marketplace -- including one the
          // organizer opened by hand while a queue happens to be filled -- gets item:null, so no
          // content script can auto-delete outside the approved removal tab. Iframes inside the
          // removal tab (Craigslist's accounts.craigslist.org frame) report the same sender.tab.id.
          const senderTabId = (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null;
          const removalTabId = st[cfg.tabIdKey] != null ? st[cfg.tabIdKey] : null;
          if (senderTabId == null || removalTabId == null || senderTabId !== removalTabId) {
            sendResponse({ ok: true, item: null, index, total: queue.length, reason: 'not_removal_tab' });
          } else {
            sendResponse({ ok: true, item: queue[index] || null, index, total: queue.length });
          }
        }
      } else if (msg.type === 'advanceRemovalQueueFor') {
        const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[msg.platform];
        if (!cfg) { sendResponse({ ok: false, error: 'unknown_platform' }); }
        else {
          const st = await chrome.storage.local.get([cfg.queueKey, cfg.indexKey]);
          const next = (st[cfg.indexKey] || 0) + 1;
          await chrome.storage.local.set({ [cfg.indexKey]: next });
          const queue = st[cfg.queueKey] || [];
          sendResponse({ ok: true, item: queue[next] || null, index: next, total: queue.length });
        }
      } else if (msg.type === 'getCraigslistReconcileRequest') {
        // 1.0.19: same tab-identity rule as Renew All: only the dedicated tab this worker opened gets the request, and it is consumed once.
        const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG.CRAIGSLIST;
        const st = await chrome.storage.local.get([FAS_CL_RECON_REQ_KEY, cfg.tabIdKey]);
        const senderTabId = (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null;
        const req = st[FAS_CL_RECON_REQ_KEY] || null;
        if (!req || senderTabId == null || st[cfg.tabIdKey] == null || senderTabId !== st[cfg.tabIdKey] || Date.now() - (req.at || 0) > 15 * 60 * 1000) {
          sendResponse({ ok: true, requested: false });
        } else {
          sendResponse({ ok: true, requested: true });
        }
      } else if (msg.type === 'craigslistReconcileScan') {
        const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG.CRAIGSLIST;
        const st = await chrome.storage.local.get([FAS_CL_RECON_REQ_KEY, cfg.tabIdKey]);
        const senderTabId = (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null;
        const req = st[FAS_CL_RECON_REQ_KEY] || null;
        if (!req || senderTabId == null || senderTabId !== st[cfg.tabIdKey]) { sendResponse({ ok: false, error: 'no_request' }); }
        else {
          await chrome.storage.local.remove([FAS_CL_RECON_REQ_KEY]);
          let out = null;
          try { out = await fasClApplyReconcile(req, msg); }
          catch (e) { fasT('warn', 'reconcile_error', 'Craigslist check stopped, nothing changed (' + String((e && e.message) || e).slice(0, 120) + ')', { platform: 'CRAIGSLIST', flow: 'reconcile' }); }
          await finishSilentCrossPlatformRemoval('CRAIGSLIST');
          sendResponse({ ok: true, skip: out && out.decision ? out.decision.skip : 'error', cleared: out ? out.cleared.length : 0 });
        }
      } else if (msg.type === 'getCraigslistRenewAllRequested') {
        // ADDED 2026-09-27 (Patrick-approved native Renew All switch, see autoRenewDueItems'
        // header comment): fas-craigslist-removal-frame.js's own entrypoint asks this on every
        // load of the accounts.craigslist.org iframe. Same tab-identity check as
        // getRemovalQueueItemFor above -- only the dedicated tab this worker itself opened via
        // openSilentCrossPlatformRemovalTab('CRAIGSLIST') may receive requested:true, so an
        // organizer's own, separately-opened Craigslist tab can never auto-trigger a real click.
        const cfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG.CRAIGSLIST;
        const st = await chrome.storage.local.get(['fasCraigslistRenewAllRequested', 'fasCraigslistRenewAllInFlight', cfg.tabIdKey]);
        const senderTabId = (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null;
        const removalTabId = st[cfg.tabIdKey] != null ? st[cfg.tabIdKey] : null;
        const inFlight = st.fasCraigslistRenewAllInFlight || null;
        const inFlightFresh = !!(inFlight && (Date.now() - (Number(inFlight.at) || 0)) < 10 * 60 * 1000);
        if (senderTabId == null || removalTabId == null || senderTabId !== removalTabId) {
          sendResponse({ ok: true, requested: false });
        } else if (inFlightFresh && inFlight.tabId === senderTabId) {
          // ADDED 2026-10-10: the click already happened in this tab and the page reloaded (the
          // content script died before reporting). NEVER click again -- tell the frame to just
          // close out honestly.
          console.log('[FAS Craigslist Renew All] RESUMED after reload, not clicking again (tab ' + senderTabId + ')');
          fasLog('warn', 'getCraigslistRenewAllRequested', 'resumed after reload; not clicking again', { tabId: senderTabId });
          sendResponse({ ok: true, requested: false, resumed: true });
        } else if (!st.fasCraigslistRenewAllRequested) {
          if (inFlight && !inFlightFresh) await chrome.storage.local.remove(['fasCraigslistRenewAllInFlight']);
          sendResponse({ ok: true, requested: false });
        } else {
          // CONSUME the request atomically-before-reply: one request = at most one granted click.
          await chrome.storage.local.remove(['fasCraigslistRenewAllRequested']);
          await chrome.storage.local.set({
            fasCraigslistRenewAllInFlight: { at: Date.now(), tabId: senderTabId },
            fasCraigslistRenewAllLastAttemptAt: Date.now()
          });
          console.log('[FAS Craigslist Renew All] GRANTED one-shot click to tab ' + senderTabId);
          fasLog('info', 'getCraigslistRenewAllRequested', 'granted one-shot Renew All click', { tabId: senderTabId });
          sendResponse({ ok: true, requested: true });
        }
      } else if (msg.type === 'craigslistRenewAllFinished') {
        // 1.0.90: only the frame this worker granted the Renew All click to (fasCraigslistRenewAllInFlight.tabId) may report it.
        // Any other report is ignored and marks nothing renewed.
        const raSt = await chrome.storage.local.get(['fasCraigslistRenewAllInFlight']);
        const raFlight = raSt.fasCraigslistRenewAllInFlight || null;
        const raSender = sender && sender.tab && sender.tab.id != null ? sender.tab.id : null;
        if (!raFlight || raSender == null || raFlight.tabId !== raSender) {
          fasLog('warn', 'craigslistRenewAllFinished', 'ignored: report did not come from the Renew All tab', { hasInFlight: !!raFlight });
          sendResponse({ ok: false, error: 'not_renew_all_tab' });
          return;
        }
        // ADDED 2026-09-27: fas-craigslist-removal-frame.js reports the outcome of one
        // runCraigslistRenewAll() attempt, fire-and-forget. Always clears the request flag and
        // closes the shared removal/renew tab (mirrors removalQueueDoneFor) -- a failed or
        // UNVERIFIED attempt is not retried until the next due-renewal poll (once/day, ADR-100
        // S7 Q3), same backoff shape as every other renewal path here.
        await chrome.storage.local.remove(['fasCraigslistRenewAllRequested', 'fasCraigslistRenewAllInFlight']);
        await chrome.storage.local.set({ fasCraigslistRenewAllLastAttemptAt: Date.now() });
        if (msg.ok) {
          // Craigslist's Renew All has no per-item response -- it renews every eligible posting
          // in one action, so FindA.Sale marks every item it currently believes is listed+active
          // on Craigslist as renewed (advances renewDueAt via the same reportItemListedOnce()
          // path a native Facebook renew or a fresh post already uses). A live DB read, not a
          // snapshot from earlier in this run, since real time may have passed while the tab
          // loaded and the button was clicked.
          try {
            const itemsResp = await apiFetch('/extension/items');
            const items = (itemsResp.ok && itemsResp.data && itemsResp.data.items) || [];
            const listed = items.filter((it) => it.marketplaceListedCraigslist === true);
            for (const it of listed) {
              await reportItemListedOnce(it.id, 'CRAIGSLIST', null);
            }
            console.log('[FAS Craigslist Renew All] succeeded, marked ' + listed.length + ' item(s) renewed.');
            fasLog('info', 'craigslistRenewAllFinished', 'succeeded, marked ' + listed.length + ' item(s) renewed', { itemCount: listed.length });
          } catch (e) {
            console.log('[FAS Craigslist Renew All FAILED to mark items renewed]', String((e && e.message) || e));
            fasLog('error', 'craigslistRenewAllFinished', 'renew reported ok but marking items renewed failed', { error: String((e && e.message) || e) });
          }
        } else {
          console.log('[FAS Craigslist Renew All] did not complete: ' + (msg.reason || 'unknown'));
          fasLog('warn', 'craigslistRenewAllFinished', 'did not complete', { reason: msg.reason || 'unknown' });
        }
        await finishSilentCrossPlatformRemoval('CRAIGSLIST');
        sendResponse({ ok: true });
      } else if (msg.type === 'platformRestricted') {
        // A content script saw a full-page bot-wall / verification challenge (or a restriction page) on its
        // marketplace. Respond like a person would: stop automating that marketplace until the organizer
        // has looked at their account and un-pauses it in the popup. We never try to solve a challenge.
        const plat = String(msg.platform || '').toUpperCase();
        if (plat && plat !== 'FACEBOOK' && FAS_PAUSABLE_PLATFORMS.indexOf(plat) !== -1) {
          const cur = await fasGetPausedPlatforms();
          if (cur.indexOf(plat) === -1) {
            await fasSetPausedPlatforms(cur.concat([plat]));
            fasLog('warn', 'platformRestricted', 'marketplace paused after challenge/restriction page', { platform: plat, reason: String(msg.reason || '').slice(0, 120) });
            chrome.notifications.create('fasPlatformRestricted_' + plat, {
              type: 'basic',
              iconUrl: 'icon128.png',
              title: 'FindA.Sale',
              message: plat.charAt(0) + plat.slice(1).toLowerCase() + ' is showing a verification or restriction page, so FindA.Sale paused ' + plat.charAt(0) + plat.slice(1).toLowerCase() + ' for you. Check your account there, then un-pause it in the FindA.Sale popup. If it was a notice or limit, please email support@finda.sale.',
              priority: 1
            });
          }
          sendResponse({ ok: true, paused: true });
        } else {
          sendResponse({ ok: false, error: 'unsupported_platform' });
        }
      } else if (msg.type === 'facebookAccountUnavailable') {
        // S-EXT-FB-ACCOUNT-UNAVAILABLE: fas-remove.js saw a login wall / "can't use Marketplace" /
        // suspended-account page on you/selling itself (no redirect for onUpdated to catch).
        await handleFacebookUnavailable(msg.reason || 'page_signal', (sender && sender.tab && sender.tab.url) || null,
          (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null);
        sendResponse({ ok: true });
      } else if (msg.type === 'facebookAccountHealthy') {
        // fas-remove.js loaded a normal you/selling page -- clear the local notice. The pause itself is the organizer's to lift.
        const wasFlagged = await clearPlatformUnavailable('FACEBOOK');
        await clearStalledRemovalRuns('FACEBOOK');
        sendResponse({ ok: true, cleared: wasFlagged });
      } else if (msg.type === 'getPlatformAccountState') {
        // Popup status banner.
        sendResponse({ ok: true, unavailable: await getPlatformUnavailableMap() });
      } else if (msg.type === 'retryFacebookAccess') {
        // Check Facebook now, skipping any stall backoff (refused while Facebook is paused).
        await clearStalledRemovalRuns('FACEBOOK');
        const outcome = await checkPendingRemovals({ forceFacebook: true }).catch((e) => 'error:' + String((e && e.message) || e));
        sendResponse({ ok: true, outcome });
      } else if (msg.type === 'removalQueueDoneFor') {
        // Mirrors the Facebook-only 'removalQueueDone' handler below, parameterized by platform --
        // restores the organizer's previous tab and closes the auto-opened removal tab (silent
        // mode only; no-ops harmlessly in notify mode, same as the Facebook version, since notify
        // mode never sets a tracked tab id).
        if (FAS_CROSS_PLATFORM_REMOVAL_CONFIG[msg.platform]) {
          await clearStalledRemovalRuns(msg.platform);
          await finishSilentCrossPlatformRemoval(msg.platform);
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'fbShipTermsOnEditsChanged') {
        // The switch was turned on: the price changes that stopped at Facebook's Shipping Terms get their try now.
        const cur = await fasEditGetState();
        const waiting = (await fasFbShipTermsOnEdits()) ? FAS_EDIT_CORE.clearTermsWaits(cur) : 0;
        if (waiting) { await fasEditSaveState(cur); checkPendingUpdates().catch(() => { /* the next alarm run picks them up */ }); }
        sendResponse({ ok: true, waiting: waiting });
      } else if (msg.type === 'fasEditRunNow') {
        // Popup "Sync now": forget the retry backoff for every item and platform, then poll the backend immediately.
        const cur = await fasEditGetState();
        cur.items = {}; cur.platformBackoff = {};
        await fasEditSaveState(cur);
        const u = await checkPendingUpdates().catch((e) => 'error:' + String((e && e.message) || e));
        const p = await checkPriceSyncQueue().catch((e) => 'error:' + String((e && e.message) || e));
        fasPoshShipRunDetached(true);
        sendResponse({ ok: true, facebook: u, others: p });
      } else if (msg.type === 'getMercariPricePushQueueItem') {
        // Same tab-identity security check as getRemovalQueueItemFor above -- only the dedicated
        // tab this worker itself opened via openMercariPricePushTab may receive a queued item, so
        // an organizer's own, separately-opened Mercari edit tab can never trigger this.
        const st = await chrome.storage.local.get(['fasMercariPricePushQueue', 'fasMercariPricePushIndex', 'fasMercariPricePushTabId']);
        const queue = st.fasMercariPricePushQueue || [];
        const index = st.fasMercariPricePushIndex || 0;
        const senderTabId = (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null;
        const pushTabId = st.fasMercariPricePushTabId != null ? st.fasMercariPricePushTabId : null;
        if (senderTabId == null || pushTabId == null || senderTabId !== pushTabId) {
          sendResponse({ ok: true, item: null, index, total: queue.length, reason: 'not_price_push_tab' });
        } else {
          sendResponse({ ok: true, item: queue[index] || null, index, total: queue.length });
        }
      } else if (msg.type === 'mercariPricePushCompleted') {
        // Fire-and-forget from fas-mercari.js the instant its Save click succeeds. Marks THIS
        // platform's price synced (MarketplaceListingJob.priceSyncedAt) so getPriceSyncQueue stops
        // re-queuing it, then advances to the next queued item or finishes the run.
        {
          const tabId = (sender && sender.tab && sender.tab.id) || null;
          try {
            const r = await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/price-synced-for-platform', {
              method: 'POST',
              body: { platform: 'MERCARI' },
            });
            if (!r.ok) console.warn('[FAS Mercari price-push] price-synced-for-platform call failed for', msg.itemId, r.error || r.status);
          } catch (e) {
            console.warn('[FAS Mercari price-push] price-synced-for-platform call threw for', msg.itemId, e && e.message);
          }
          await advanceMercariPricePush(tabId);
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'mercariPricePushFailed') {
        // Reported, never retried by re-navigating within this same run (advances the queue like
        // a success) -- the item stays un-synced (priceSyncedAt untouched) so it naturally comes
        // back on a LATER poll rather than looping against a page that already failed once.
        {
          const tabId = (sender && sender.tab && sender.tab.id) || null;
          console.warn('[FAS Mercari price-push] failed for', msg.itemId, '-', msg.reason);
          fasLog('warn', 'mercariPricePushFailed', String(msg.reason || 'unknown'), null, { platform: 'MERCARI', itemId: msg.itemId });
          await advanceMercariPricePush(tabId);
        }
        sendResponse({ ok: true });
      } else if (msg.type === 'crossPlatformRemovalDeleted') {
        // Sent fire-and-forget by a content script the instant its final delete-confirm click
        // succeeds, BEFORE the marketplace can navigate the tab away. Everything after that click
        // is owned here. See advanceAndContinueCrossPlatformRemoval's comment for the root cause.
        const tabId = (sender && sender.tab && sender.tab.id) || null;
        // S-EXT-REMOVAL-REPORT-NOT-IDEMPOTENT: bail before touching the network if this exact
        // (platform, item) delete report already fired inside the dedupe window. A bare `return`
        // here exits the enclosing async IIFE -- nothing runs after this if/else-if chain except
        // its own catch, so no required trailing work is skipped. Deliberately NOT applied to
        // crossPlatformRemovalSkipped / crossPlatformRemovalAttemptFailed: repeated skip and
        // attempt reports are meaningful there (they drive the retry cap) and must keep flowing.
        if (await removalReportIsDuplicate(msg.platform, msg.itemId)) { sendResponse({ ok: true, deduped: true }); return; }
        await clearStalledRemovalRuns(msg.platform);
        const removed = await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/removed',
          { method: 'POST', body: { platform: msg.platform } });
        // 1.0.74: an optional note (e.g. Poshmark's id-first check: 'already removed on Poshmark') -- log only; the backend
        // writes the same REMOVE/REMOVED row either way.
        if (msg.note) fasLog('info', 'crossPlatformRemovalDeleted', String(msg.note).slice(0, 120) + (removed && removed.ok ? '' : ' (report failed)'),
          await fasRemovalReasonFor(msg.platform, msg.itemId), { platform: msg.platform, itemId: msg.itemId });
        // 1.0.90: the delete on the marketplace really happened (the content script verified it), so the queue still moves on, but a
        // failed /removed report is no longer dropped: it is kept and re-sent (sign-in back, browser start, next good report).
        if (removed && removed.ok) flushPendingRemovedReports();
        else await queuePendingRemovedReport(msg.itemId, msg.platform);
        await clearRemovalAttempt(msg.platform, msg.itemId);
        if (await fasStopListIfNotFound(msg.platform, removed)) { sendResponse({ ok: true, removed: false, next: false }); return; }
        const cont = await advanceAndContinueCrossPlatformRemoval(msg.platform, tabId, msg.continueUrl || null);
        sendResponse({ ok: true, removed: !!(removed && removed.ok), next: cont.next });
      } else if (msg.type === 'crossPlatformRemovalSkipped') {
        // PERMANENT failure for this item (zero or ambiguous title match after a real search).
        // Reported to the backend so it can stop re-serving it, then the queue moves on -- a
        // permanently unmatchable item must never block the rest of the platform's backlog.
        const tabId = (sender && sender.tab && sender.tab.id) || null;
        await clearStalledRemovalRuns(msg.platform);
        // 2026-09-04: `platform` now sent -- without it the backend files every skip under the
        // schema default (FACEBOOK), so Poshmark's skips counted against Facebook's budget and
        // per-platform skip counting in getPendingRemovals was meaningless.
        const { fasResyncUntil = 0 } = await chrome.storage.local.get(['fasResyncUntil']);
        const resyncActive = Date.now() < fasResyncUntil;
        const skipResp = await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/removal-skipped',
          { method: 'POST', body: { reason: msg.reason || null, platform: msg.platform, confirmedGone: resyncActive && msg.reason === 'listing_not_found', verifyOnly: msg.verifyOnly === true } });
        // S-EXT-LISTING-GONE (2026-09-29): removal skips previously left NO server-side trace beyond
        // the job row itself. resolved:true means the backend confirmed the listing gone (3
        // consecutive zero-match reports) and marked it removed.
        const skipResolved = !!(skipResp && skipResp.ok && skipResp.data && skipResp.data.resolved);
        fasLog(skipResolved ? 'info' : 'warn', 'crossPlatformRemovalSkipped',
          skipResolved ? 'listing confirmed gone -- marked removed' : 'skipped: ' + (msg.reason || 'unknown'),
          await fasRemovalReasonFor(msg.platform, msg.itemId), { platform: msg.platform, itemId: msg.itemId });
        await clearRemovalAttempt(msg.platform, msg.itemId);
        const cont = await advanceAndContinueCrossPlatformRemoval(msg.platform, tabId, msg.continueUrl || null);
        sendResponse({ ok: true, next: cont.next });
      } else if (msg.type === 'fasFocusRemovalTab') {
        // 1.0.22: the Vinted removal tab reports it is hidden; bring it and its window to the front. Only the tab this removal run opened.
        const fcfg = FAS_CROSS_PLATFORM_REMOVAL_CONFIG[msg.platform];
        const ftab = sender && sender.tab;
        const fst = fcfg ? await chrome.storage.local.get([fcfg.tabIdKey]) : {};
        if (!ftab || !fcfg || fst[fcfg.tabIdKey] !== ftab.id) { sendResponse({ ok: false, error: 'not_removal_tab' }); return; }
        await new Promise((resolve) => chrome.tabs.update(ftab.id, { active: true }, () => { void chrome.runtime.lastError; resolve(); }));
        if (ftab.windowId != null) await new Promise((resolve) => chrome.windows.update(ftab.windowId, { focused: true }, () => { void chrome.runtime.lastError; resolve(); }));
        sendResponse({ ok: true });
      } else if (msg.type === 'crossPlatformRemovalAttemptFailed') {
        // TRANSIENT failure (delete control or confirm modal not found/confirmable). Does NOT
        // advance the queue -- the next poll retries the same item -- until FAS_REMOVAL_MAX_ATTEMPTS
        // is reached, at which point it is treated as permanent so it cannot wedge the queue.
        const tabId = (sender && sender.tab && sender.tab.id) || null;
        // The content script reached the page and reported, so this is NOT a stalled run; the
        // per-item attempt cap below handles it.
        await clearStalledRemovalRuns(msg.platform);
        // 2026-10-17 (1.0.22): 'tab_not_visible' means the removal tab was in the background, nothing was clicked and the listing was never tried.
        // That is not a failure of this item: no attempt is counted and removal-skipped is NOT called (it would raise skipCount and push the item
        // to manual review). The item is deferred locally and the queue moves on; the run ends if nothing else is queued, and the next poll retries.
        if (msg.reason === 'tab_not_visible') {
          const dk = String(msg.platform) + ':' + String(msg.itemId);
          const dst = await chrome.storage.local.get(['fasRemovalDeferred']);
          const dmap = dst.fasRemovalDeferred || {};
          dmap[dk] = Date.now() + FAS_REMOVAL_DEFER_MS;
          await chrome.storage.local.set({ fasRemovalDeferred: dmap });
          fasLog('warn', 'crossPlatformRemovalDeferred', 'tab not visible; nothing clicked, retrying later (no attempt counted)',
            await fasRemovalReasonFor(msg.platform, msg.itemId), { platform: msg.platform, itemId: msg.itemId });
          const dcont = await advanceAndContinueCrossPlatformRemoval(msg.platform, tabId, msg.continueUrl || null);
          sendResponse({ ok: true, deferred: true, next: dcont.next });
          return;
        }
        const attempts = await bumpRemovalAttempt(msg.platform, msg.itemId);
        fasLog('warn', 'crossPlatformRemovalAttemptFailed', 'attempt ' + attempts + ': ' + (msg.reason || 'unknown'),
          await fasRemovalReasonFor(msg.platform, msg.itemId), { platform: msg.platform, itemId: msg.itemId });
        if (attempts >= FAS_REMOVAL_MAX_ATTEMPTS) {
          await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/removal-skipped',
            { method: 'POST', body: { reason: 'delete_unconfirmed_after_' + attempts + '_attempts: ' + (msg.reason || 'unknown'), platform: msg.platform } });
          await clearRemovalAttempt(msg.platform, msg.itemId);
          const cont = await advanceAndContinueCrossPlatformRemoval(msg.platform, tabId, msg.continueUrl || null);
          sendResponse({ ok: true, gaveUp: true, attempts, next: cont.next });
        } else {
          sendResponse({ ok: true, gaveUp: false, attempts });
        }
      } else if (msg.type === 'markItemRemovedByRemoval') {
        // BUG FIX 2026-08-22 (S-EXT-CROSS-PLATFORM-AUTOREMOVE): now threads msg.platform through
        // (default 'FACEBOOK' preserves fas-remove.js's own exact existing behavior, which never
        // set one before this fix) -- see extensionController.ts markItemRemoved's own comment for
        // why an unset platform silently corrupted per-platform LISTED tracking for any non-
        // Facebook caller.
        await clearStalledRemovalRuns(msg.platform || 'FACEBOOK');
        const byRemoval = await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/removed',
          { method: 'POST', body: { platform: msg.platform || 'FACEBOOK' } });
        await fasStopListIfNotFound(msg.platform || 'FACEBOOK', byRemoval);
        sendResponse(byRemoval);
      } else if (msg.type === 'markItemRemovalSkipped') {
        // (2026-07-26 fix) Report a genuine removal skip (zero/ambiguous title match) so the
        // backend can eventually stop re-serving an item that keeps failing the same way --
        // see extensionController.ts's getPendingRemovals dead-letter note.
        // 2026-09-04: msg.platform threaded through, defaulting to 'FACEBOOK' -- fas-remove.js
        // sends none today, so its behaviour is byte-for-byte unchanged, while a future caller
        // can scope its skip to the right platform.
        await clearStalledRemovalRuns(msg.platform || 'FACEBOOK');
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/removal-skipped',
          { method: 'POST', body: { reason: msg.reason || null, platform: msg.platform || 'FACEBOOK' } }));
      } else if (msg.type === 'getVintedSoldCheckRequested') {
        // 2026-10-12 (Vinted bundle sale): fas-vinted.js's forced early wardrobe check used to ask via
        // getFacebookSoldChecks, which the central pause gate answers with an empty `{items, paused}` whenever
        // FACEBOOK is paused (Patrick's Facebook account is suspended/paused), so the backend's
        // vintedSoldCheckRequested flag never arrived and the bundle items were never checked. This type is
        // gated on VINTED (FAS_PAUSE_READ_MSGS) instead. Same passthrough, same backend endpoint.
        const checks = await apiFetch('/extension/pending-sold-checks');
        if (checks && checks.data && Array.isArray(checks.data.items)) {
          const closed = await fasFbClosedMap();
          checks.data.items = checks.data.items.filter((i) => !closed[i.id]);
        }
        sendResponse(checks);
      } else if (msg.type === 'getFacebookSoldChecks') {
        // (2026-08-05) Reverse-direction cross-channel sync (ADR-084 amendment, Part D):
        // fas-remove.js's sold-detection scan asks for the candidate titles to check against
        // this page's currently-Sold cards. Straight passthrough to the backend -- no local
        // queue/index needed the way removal has one, since the content script checks every
        // candidate in a single DOM pass, not sequentially across separate tab lifecycles.
        const checks = await apiFetch('/extension/pending-sold-checks');
        if (checks && checks.data && Array.isArray(checks.data.items)) {
          const closed = await fasFbClosedMap();
          checks.data.items = checks.data.items.filter((i) => !closed[i.id]);
        }
        sendResponse(checks);
      } else if (msg.type === 'getMessageAutosendDecision') {
        // Feature #602 (2026-08-05): fas-messages.js (advisory-only, see its file header --
        // PENDING LIVE VERIFICATION, never auto-clicks Send) asks the backend how to handle a
        // buyer message it read on a Marketplace inbox thread. Straight passthrough, same
        // shape as markItemSoldFromFacebook above -- ownership/threshold logic all lives
        // server-side (decideMessageAutosendForItem / messageAutosendService.ts), this worker
        // never evaluates a threshold itself.
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/message-autosend-decision',
          { method: 'POST', body: { messageText: msg.messageText || '' } }));
      } else if (msg.type === 'markItemSoldFromFacebook') {
        // fas-remove.js confidently matched this item's title against a Sold card on Facebook's
        // own "Your listings" page -- report it so the backend can commit the SOLD transition
        // and cascade the eBay/Shopify withdrawal (see markItemSoldOnFacebook in
        // extensionController.ts). Mirrors markItemRemovedByRemoval's passthrough shape exactly.
        if ((await fasFbClosedMap())[msg.itemId]) { sendResponse({ ok: false, error: 'closed_by_extension' }); return; }
        if (await fasIsPlatformPaused('FACEBOOK')) { sendResponse({ ok: false, error: 'platform_paused' }); return; }
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/sold-on-facebook',
          { method: 'POST', body: { orderId: msg.orderId, listedOn: msg.listedOn, several: msg.several } }));
      } else if (msg.type === 'markAlreadyPosted') {
        // Manual counterpart to markListed above -- the organizer is telling us they already
        // posted this item themselves (outside this extension's automated flow), so there is no
        // MarketplaceListingJob row for it yet. Straight passthrough to the backend's
        // authoritative endpoint (extensionController.ts markItemAlreadyPostedManually), same
        // shape as markItemSoldFromFacebook above -- ownership + Facebook Commerce Policy
        // (coins/currency) gating both live server-side, this worker never re-derives either
        // check. GENERALIZED 2026-08-30 (S-EXT-MARK-POSTED-PARITY): now passes msg.platform
        // through (popup.js sends the current channel, e.g. 'FACEBOOK'/'CRAIGSLIST'/'VINTED')
        // instead of always leaving it unset, which the backend used to default -- and used to
        // hardcode regardless -- to FACEBOOK.
        sendResponse(await apiFetch('/extension/items/' + encodeURIComponent(msg.itemId) + '/mark-posted',
          { method: 'POST', body: { platform: msg.platform } }));
      } else if (msg.type === 'removalQueueDone') {
        // fas-remove.js finished the queue -- restore the organizer's tab + close the auto-opened
        // silent-mode removal tab. No-op in notify mode (no fasRemovalTabId tracked there).
        await clearStalledRemovalRuns('FACEBOOK');
        await finishSilentRemoval();
        sendResponse({ ok: true });
      } else if (msg.type === 'refreshRemovalAlarm') {
        await ensureRemovalAlarm();
        sendResponse({ ok: true });
      } else if (msg.type === 'resyncListings') {
        // S-EXT-RESYNC (2026-09-30): popup "Resync listings" -- see extensionController.ts
        // getPendingRemovals' `resync` note. Opens a 30-min window in which a zero-match removal
        // report counts as confirmed (the organizer asked for this run), then polls right now.
        await chrome.storage.local.set({ fasResyncUntil: Date.now() + 30 * 60 * 1000, fasLastRemovalCheckAt: 0 });
        const outcome = await checkPendingRemovals({ resync: true }).catch((e) => 'error:' + String((e && e.message) || e));
        fasLog('info', 'resyncListings', 'organizer-initiated resync: ' + outcome, null, {});
        sendResponse({ ok: true, outcome });
      } else if (msg.type === 'removalModeChanged') {
        // Mode just changed in the popup -- (re)ensure the alarm for the new mode and poll
        // immediately (throttled) so switching to 'silent'/'notify' acts without waiting 20 min.
        await ensureRemovalAlarm();
        await throttledCheckPendingRemovals();
        sendResponse({ ok: true });
      } else if (msg.type === 'renewModeChanged') {
        // ADR-100: fasAutoRenew toggle just changed in the popup -- re-assert the alarm (in case
        // it was ever cleared) so the new mode takes effect on its next scheduled tick. Renewal
        // isn't time-critical (unlike removal), so this deliberately does NOT also trigger an
        // immediate poll the way removalModeChanged does above.
        await ensureRenewAlarm();
        sendResponse({ ok: true });
      } else if (msg.type === 'fasTrustedClick') {
        // FEATURE 2026-08-24 (S-EXT-ROUND6, Patrick-directed -- "make it work", after live
        // isTrusted instrumentation confirmed Grailed's Designer autocomplete panel-open/select
        // behavior genuinely requires a browser-trusted input event, which a content script's
        // dispatchEvent() calls can never produce). chrome.debugger's CDP Input domain is the one
        // legitimate way an extension can get a real, isTrusted:true click -- it's the same
        // mechanism Puppeteer/Playwright use for browser automation. Requires the sender's own tab
        // (never an arbitrary tabId from the message -- see security note below) and the
        // "debugger" permission (added to manifest.json this round). Chrome shows a persistent
        // "FindA.Sale -- Marketplace Autofill started debugging this browser" infobar on the tab
        // for the duration of the attach -- unavoidable, part of Chrome's own security model, and
        // it also means the tab's real DevTools can't be open at the same time (only one debugger
        // client per tab). Attach -> dispatch mouseMoved/mousePressed/mouseReleased at the given
        // viewport coordinates -> detach immediately, so the infobar is visible only for the
        // fraction of a second the click takes, not for the whole fill run.
        if (!sender.tab || sender.tab.id == null) {
          sendResponse({ ok: false, error: 'no_sender_tab' });
        } else {
          const tabId = sender.tab.id;
          const x = Number(msg.x), y = Number(msg.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            sendResponse({ ok: false, error: 'invalid_coordinates' });
          } else {
            try {
              await new Promise((resolve, reject) => {
                chrome.debugger.attach({ tabId }, '1.3', () => {
                  if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
                  resolve();
                });
              });
              const dispatch = (params) => new Promise((resolve, reject) => {
                chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', params, () => {
                  if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
                  resolve();
                });
              });
              try {
                await dispatch({ type: 'mouseMoved', x, y, buttons: 0 });
                await dispatch({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
                await dispatch({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
                sendResponse({ ok: true });
              } finally {
                await new Promise((resolve) => chrome.debugger.detach({ tabId }, () => resolve()));
              }
            } catch (e) {
              sendResponse({ ok: false, error: String(e && e.message || e) });
            }
          }
        }
      } else if (msg.type === 'fasNavDiagStart') {
        // See the FAS_NAV_DIAG_ACTIVE_TABS block above for the full rationale. Attaches CDP the
        // same way fasTrustedClick does below, enables the Page domain, and marks this tab as
        // actively diagnosed so the shared chrome.debugger.onEvent listener starts logging for it.
        if (!sender.tab || sender.tab.id == null) {
          sendResponse({ ok: false, error: 'no_sender_tab' });
        } else {
          const tabId = sender.tab.id;
          try {
            await new Promise((resolve, reject) => {
              chrome.debugger.attach({ tabId }, '1.3', () => {
                if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
                resolve();
              });
            });
            await new Promise((resolve, reject) => {
              chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}, () => {
                if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
                resolve();
              });
            });
            FAS_NAV_DIAG_ACTIVE_TABS.add(tabId);
            sendResponse({ ok: true });
          } catch (e) {
            sendResponse({ ok: false, error: String(e && e.message || e) });
          }
        }
      } else if (msg.type === 'fasNavDiagStop') {
        if (!sender.tab || sender.tab.id == null) {
          sendResponse({ ok: false, error: 'no_sender_tab' });
        } else {
          const tabId = sender.tab.id;
          FAS_NAV_DIAG_ACTIVE_TABS.delete(tabId);
          try {
            await new Promise((resolve) => chrome.debugger.detach({ tabId }, () => resolve()));
          } catch (e) { /* best-effort */ }
          sendResponse({ ok: true });
        }
      } else {
        sendResponse({ ok: false, error: 'unknown_message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message || e) });
    }
  })();
  return true; // async
});
