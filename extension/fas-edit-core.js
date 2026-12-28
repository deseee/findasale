// fas-edit-core.js -- pure, DOM-free helpers for the automatic price/quantity apply feature (2026-10-13).
//
// Loaded in THREE places: background.js (importScripts), the page (chrome.scripting.executeScript files:[...] right
// before fas-edit-engine.js), and Node (module.exports) for extension/tests/fas-edit-core.test.js (no extension test
// runner exists, so these helpers are the part that is unit-tested; the DOM engine is self-verifying at runtime).
// Nothing here touches chrome.*, document or the network.
(function (root) {
  'use strict';

  // ---- Per-platform limits (serial edits, jittered delay, per-run and per-hour caps) ---------------------------------
  // Facebook is the most edit-rate-sensitive (third-party reports of "Action Blocked" on frequent edits), so it gets the
  // smallest caps and the longest delays. Values are deliberately conservative starting points, tuned from the popup log.
  var LIMITS = {
    FACEBOOK:   { perRun: 5,  perHour: 8,  delayMin: 4000, delayMax: 9000 },
    CRAIGSLIST: { perRun: 6,  perHour: 10, delayMin: 3000, delayMax: 7000 },
    GUMTREE_AU: { perRun: 8,  perHour: 12, delayMin: 2000, delayMax: 6000 },
    POSHMARK:   { perRun: 10, perHour: 20, delayMin: 2000, delayMax: 6000 },
    MERCARI:    { perRun: 6,  perHour: 12, delayMin: 3000, delayMax: 7000 },
    GRAILED:    { perRun: 6,  perHour: 10, delayMin: 3000, delayMax: 7000 }
  };
  var PLATFORM_ORDER = ['FACEBOOK', 'POSHMARK', 'MERCARI', 'GRAILED', 'CRAIGSLIST', 'GUMTREE_AU'];
  var LABELS = { FACEBOOK: 'Facebook Marketplace', CRAIGSLIST: 'Craigslist', GUMTREE_AU: 'Gumtree Australia', POSHMARK: 'Poshmark', MERCARI: 'Mercari', GRAILED: 'Grailed' };
  // Platforms whose listing has a quantity concept the extension can write. Everything else is one unit per listing:
  // quantity drift is "not applicable" there (stock 0 never arrives here, it is a removal -- see pending-removals).
  var QTY_PLATFORMS = { FACEBOOK: true, POSHMARK: true, CRAIGSLIST: false, GUMTREE_AU: false, MERCARI: false, GRAILED: false };

  // ---- Retry / backoff -----------------------------------------------------------------------------------------------
  var BACKOFF_BASE_MS = 15 * 60 * 1000;      // first retry after ~15 min
  var BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;   // never wait longer than 6 h between attempts
  var MAX_ATTEMPTS = 6;                      // after this many consecutive failures the item is parked
  var PARK_MS = 24 * 60 * 60 * 1000;         // parked items are retried once per day, not hammered, not forgotten

  // attempt is 1-based (the attempt that just failed). rand in [0,1) adds up to +20% jitter.
  function backoffMs(attempt, rand) {
    var n = Math.max(1, Math.floor(Number(attempt) || 1));
    var ms = BACKOFF_BASE_MS * Math.pow(2, n - 1);
    if (!isFinite(ms) || ms > BACKOFF_CAP_MS) ms = BACKOFF_CAP_MS;
    var r = typeof rand === 'number' ? rand : 0;
    return Math.min(BACKOFF_CAP_MS, Math.round(ms * (1 + 0.2 * r)));
  }

  // state: { attempts, nextAt, parkedUntil } or undefined (never failed). True when an attempt is allowed now.
  function shouldAttempt(state, now, entry) {
    if (!state) return true;
    var t = typeof now === 'number' ? now : Date.now();
    // 1.0.110: a price the marketplace itself refuses is not asked for again until the wanted price changes (or 30 days pass).
    if (state.refusedPrice != null && entry && entry.priceDrift && cents(entry.price) !== state.refusedPrice) return true;
    // 1.0.115: the same for a price that waits on Facebook's Shipping Terms.
    if (state.termsWait && state.termsPrice != null && entry && entry.priceDrift && cents(entry.price) !== state.termsPrice) return true;
    if (state.parkedUntil && t < state.parkedUntil) return false;
    if (state.nextAt && t < state.nextAt) return false;
    return true;
  }

  function recordFailure(state, now, rand, reason) {
    var t = typeof now === 'number' ? now : Date.now();
    var prev = state || { attempts: 0 };
    var attempts = (prev.attempts || 0) + 1;
    var next = { attempts: attempts, lastReason: String(reason || prev.lastReason || '').slice(0, 160), lastAt: t, nextAt: t + backoffMs(attempts, rand), parkedUntil: 0 };
    if (attempts >= MAX_ATTEMPTS) {
      // Parked: stop retrying on the backoff ladder, try again after PARK_MS with a fresh ladder (attempts reset to 0).
      next.attempts = 0;
      next.parkedUntil = t + PARK_MS;
      next.nextAt = next.parkedUntil;
      next.parked = true;
    }
    return next;
  }

  // 1.0.112: on listings that ship, Facebook's form says "By selecting Next, you agree to Facebook's Shipping Terms". other: the page asks for
  // agreement to something else as well, which no setting covers.
  var FB_TERMS_CODE = 'shipping_terms_needs_you';
  var FB_TERMS_NEEDS_YOU = 'Facebook asks you to accept its Shipping Terms before it changes this price, so nothing was saved';
  function fbTermsCheck(text) {
    var t = String(text || '').replace(/\s+/g, ' '), re = /agree to [^.]{0,80}shipping terms/gi;
    return { shipping: /agree to [^.]{0,80}shipping terms/i.test(t), other: /\byou (?:also )?agree to\b/i.test(t.replace(re, ' ')) };
  }
  // Waiting on the organizer, not failing. 1.0.115: asking Facebook again gets the same page, so the price waits until they turn the switch
  // on or the wanted price changes (30 days at most, in case they agreed on Facebook itself). It used to be asked again every day.
  function recordTermsWait(entry, now) {
    var t = typeof now === 'number' ? now : Date.now(), until = t + PRICE_REFUSED_HOLD_MS;
    return { attempts: 0, lastReason: FB_TERMS_CODE, lastAt: t, nextAt: until, parkedUntil: until, termsWait: true, termsPrice: entry ? cents(entry.price) : null };
  }
  // Waits saved by 1.0.112 to 1.0.114 ran out after a day and hold no price: they get the longer wait without another try.
  function adoptTermsWaits(state, platform, entries, now) {
    var n = 0;
    (entries || []).forEach(function (e) {
      var key = platform + ':' + e.id, w = state && state.items && state.items[key];
      if (!w || !w.termsWait || w.termsPrice != null || !e.priceDrift || cents(e.price) == null) return;
      state.items[key] = Object.assign(recordTermsWait(e, now), { lastAt: w.lastAt }); n++;
    });
    return n;
  }
  function clearTermsWaits(state) {
    var items = (state && state.items) || {}, n = 0;
    Object.keys(items).forEach(function (k) { if (items[k] && items[k].termsWait) { delete items[k]; n++; } });
    return n;
  }

  // The marketplace's own rule refuses this price (Grailed: "Price cannot be increased after a price drop"). Retrying the same price can
  // never work, so the item waits for a different wanted price. Kept as an ordinary retry state so nothing else has to know about it.
  var PRICE_REFUSED_CODES = ['price_increase_refused'];
  var PRICE_REFUSED_HOLD_MS = 30 * 24 * 60 * 60 * 1000;
  function isPriceRefused(res, entry) { return !!(res && res.state === 'fail' && PRICE_REFUSED_CODES.indexOf(res.code) !== -1 && entry && entry.priceDrift && cents(entry.price) != null); }
  function recordPriceRefused(entry, now, reason) {
    var t = typeof now === 'number' ? now : Date.now(), until = t + PRICE_REFUSED_HOLD_MS;
    return { attempts: 0, lastReason: String(reason || '').slice(0, 160), lastAt: t, nextAt: until, parkedUntil: until, refusedPrice: cents(entry.price) };
  }

  // 1.0.111: a new version may contain the fix, so failures counted by an older one don't make an item wait up to a day for it: each gets a
  // fresh start once per version. A price the marketplace itself refuses stays held, and nothing here touches the hourly caps or a platform's backoff.
  // 1.0.115: a price waiting on Facebook's Shipping Terms stays held too; no new version can agree to them.
  function freshRetriesFor(state, version) {
    var s = state || {};
    if (!version || s.retryVer === version) return s;
    var kept = {};
    Object.keys(s.items || {}).forEach(function (k) { if (s.items[k] && (s.items[k].refusedPrice != null || s.items[k].termsWait)) kept[k] = s.items[k]; });
    s.items = kept;
    s.retryVer = version;
    return s;
  }

  // ---- Poshmark "needs you to confirm this edit" hold (1.0.66, 2026-10-26) ------------------------------------------------
  // Poshmark answers some price/stock saves with PostValidationError { certify_action:true, certify_reason:"fragile"|"oversized"|"prohibited" }.
  // The engine tries Poshmark's own Edit Listing form once; when that also fails, the item+change is HELD: never retried automatically
  // (certifying is the seller's call, never the extension's) until the wanted price/quantity changes again, the item leaves the drift
  // queue, or POSH_HOLD_MS passes. A hold is { at, price, qty, reason, code, title }.
  var POSH_HOLD_MS = 30 * 24 * 60 * 60 * 1000;
  // 1.0.110: up to 1.0.109 the form path could press Update without the Listing Price window ever opening, so the old price was saved back
  // (verify_mismatch). That was our fault, not a check on Poshmark's side: those holds are dropped once and the edit gets a proper try.
  var POSH_HOLD_REV = 2;
  var POSH_HOLD_INFRA_CODES = ['tab_closed', 'inject_failed', 'no_result', 'login_required', 'captcha_or_verification', 'price_window_did_not_open'];   // the last: our click, not Poshmark's check
  function poshCertifyReason(text) {
    var m = /certify_reason["'\s:=]+([a-z_]+)/i.exec(String(text || ''));
    return m ? m[1].toLowerCase() : '';
  }
  function cents(n) { var v = Number(n); return isFinite(v) ? Math.round(v * 100) : null; }
  // res: a non-done result of one item's edit. Held only when the API refusal was a certify flag (scratch.apiFlagged) and the form path
  // then failed for a reason about the listing, not about the browser (closed tab, sign-in).
  function poshHoldEligible(platform, res) {
    if (platform !== 'POSHMARK' || !res || res.state === 'done') return false;
    if (!res.scratch || !res.scratch.apiFlagged) return false;
    if (res.state === 'blocked') return res.code === 'poshmark_flagged';
    return res.state === 'fail' && POSH_HOLD_INFRA_CODES.indexOf(res.code) === -1;
  }
  function poshHoldFor(entry, res, now) {
    var e = entry || {};
    return {
      at: typeof now === 'number' ? now : Date.now(),
      rev: POSH_HOLD_REV,
      price: e.priceDrift ? cents(e.price) : null,
      qty: e.quantityDrift && e.quantity != null ? Number(e.quantity) : null,
      reason: String((res && res.scratch && res.scratch.apiFlagged) || 'flagged').slice(0, 24),
      code: String((res && res.code) || '').slice(0, 40),
      title: String(e.title || '').slice(0, 80)
    };
  }
  // True while this exact change (same wanted price and quantity) is held.
  function isPoshEditHeld(hold, entry, now) {
    if (!hold || !entry) return false;
    var t = typeof now === 'number' ? now : Date.now();
    if (!(hold.at > 0) || t - hold.at >= POSH_HOLD_MS) return false;
    if (hold.code === 'verify_mismatch' && !(hold.rev >= 2)) return false;
    var wantPrice = entry.priceDrift ? cents(entry.price) : null;
    var wantQty = entry.quantityDrift && entry.quantity != null ? Number(entry.quantity) : null;
    return (hold.price == null ? null : hold.price) === wantPrice && (hold.qty == null ? null : hold.qty) === wantQty;
  }
  // holds: { itemId: hold }; entries: the platform's normalized drift queue. Drops a hold whose item left the queue, whose wanted
  // price/quantity changed, or that expired. Returns { holds, heldIds, changed }.
  function prunePoshHolds(holds, entries, now) {
    var t = typeof now === 'number' ? now : Date.now();
    var src = holds && typeof holds === 'object' ? holds : {};
    var byId = {}; (entries || []).forEach(function (e) { if (e && e.id) byId[e.id] = e; });
    var out = {}, heldIds = [], changed = false;
    Object.keys(src).forEach(function (id) {
      var e = byId[id];
      if (e && isPoshEditHeld(src[id], e, t)) { out[id] = src[id]; heldIds.push(id); } else changed = true;
    });
    return { holds: out, heldIds: heldIds, changed: changed };
  }

  // ---- A held edit the organizer finished by hand (2026-12-28) -------------------------------------------------------------
  // A held change stayed "needs you to confirm" for up to 30 days after the organizer had made it on Poshmark. The public listing page
  // carries the live price in its meta tags, so it can be read without opening a tab and without touching the listing.
  var POSH_HELD_CHECK_MS = 60 * 60 * 1000;       // each held item is looked at no more than hourly
  var POSH_HELD_CHECK_SLOW_MS = 12 * 60 * 60 * 1000;   // and twice a day once the hold is over two days old
  var POSH_HELD_CHECK_MAX = 3;                   // per run
  function metaContent(html, prop) {
    var tags = String(html || '').match(/<meta\b[^>]*>/gi) || [], found = [];
    for (var i = 0; i < tags.length; i++) {
      var pm = /\bproperty\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tags[i]), cm = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tags[i]);
      if (pm && cm && (pm[1] || pm[2]) === prop) found.push(String(cm[1] != null ? cm[1] : cm[2]).trim());
    }
    // Two different values for one property: not a page we understand.
    for (var j = 1; j < found.length; j++) if (found[j] !== found[0]) return null;
    return found.length ? found[0] : null;
  }
  // -> { id, price, inStock } of the listing page's own item, or null when the page does not state all of it plainly.
  function poshListingPageState(html) {
    var id = metaContent(html, 'product:retailer_item_id'), amt = metaContent(html, 'product:price:amount');
    if (!id || !/^[a-f0-9]{24}$/i.test(id) || !amt || !/^\d+(\.\d+)?$/.test(amt)) return null;
    if (metaContent(html, 'product:price:currency') !== 'USD') return null;
    return { id: id.toLowerCase(), price: Number(amt), inStock: metaContent(html, 'product:availability') === 'instock' };
  }
  // The held price-only changes due for a look, oldest look first. A held quantity can't be read from the page, so it keeps waiting.
  function poshHeldToCheck(holds, entries, checked, now) {
    return (entries || []).filter(function (e) {
      var h = holds && e && holds[e.id];
      if (!isPoshEditHeld(h, e, now) || h.price == null || h.qty != null || !/^[a-f0-9]{24}$/i.test(e.remoteListingId || '')) return false;
      var last = Number((checked || {})[e.id]) || 0;
      if (last > now) last = 0;
      return now - last >= (now - h.at > 2 * 24 * 60 * 60 * 1000 ? POSH_HELD_CHECK_SLOW_MS : POSH_HELD_CHECK_MS);
    }).sort(function (a, b) { return (Number((checked || {})[a.id]) || 0) - (Number((checked || {})[b.id]) || 0); }).slice(0, POSH_HELD_CHECK_MAX);
  }
  // True only when the page is this entry's own listing, still for sale, at the wanted price.
  function poshHeldDone(entry, page) {
    return !!(entry && page && page.inStock && page.id === String(entry.remoteListingId || '').toLowerCase() && entry.price != null && pricesMatch('POSHMARK', page.price, entry.price));
  }

  // ---- Caps ----------------------------------------------------------------------------------------------------------
  function pruneHourly(stamps, now) {
    var t = typeof now === 'number' ? now : Date.now();
    return (Array.isArray(stamps) ? stamps : []).filter(function (s) { return typeof s === 'number' && t - s < 3600 * 1000; });
  }
  // How many more edits this platform may do right now (min of the per-run cap and what is left of the hourly cap).
  function allowance(platform, stamps, now) {
    var lim = LIMITS[platform] || LIMITS.FACEBOOK;
    var used = pruneHourly(stamps, now).length;
    return Math.max(0, Math.min(lim.perRun, lim.perHour - used));
  }
  function jitterDelay(platform, rand) {
    var lim = LIMITS[platform] || LIMITS.FACEBOOK;
    var r = typeof rand === 'number' ? rand : Math.random();
    return Math.round(lim.delayMin + (lim.delayMax - lim.delayMin) * r);
  }

  // ---- Queue entry normalization -------------------------------------------------------------------------------------
  function toInt(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return isFinite(n) ? Math.floor(n) : null;
  }
  function toNum(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  // Accepts a /extension/pending-updates entry (newPrice) or a /extension/price-sync-queue entry (price).
  function normalizeEntry(raw, platform) {
    var r = raw || {};
    var price = toNum(r.newPrice != null ? r.newPrice : r.price);
    var qty = toInt(r.quantity != null ? r.quantity : (r.stockRemaining != null ? r.stockRemaining : null));
    var remote = r.remoteListingId != null ? String(r.remoteListingId).trim() : '';
    var url = r.remoteListingUrl || r.remoteUrl || r.listingUrl || '';
    return {
      id: String(r.id || ''),
      platform: platform,
      title: String(r.title || ''),
      price: price,
      quantity: qty,
      priceDrift: r.priceDrift !== false,      // pending-updates always sets it; a missing flag means "treat as drifted"
      quantityDrift: r.quantityDrift === true,
      remoteListingId: remote || extractIdFromUrl(platform, String(url)) || '',
      remoteListingUrl: String(url || ''),
      titleGroup: normalizeTitleGroup(r.titleGroup)
    };
  }
  // Backend-supplied accounting for items that share this item's exact title and still have no saved listing id (price-sync-queue,
  // Poshmark only): { unresolved: items (this one included) with a live listing but no saved id, claimedIds: ids already saved on siblings }.
  function normalizeTitleGroup(g) {
    if (!g || typeof g !== 'object') return null;
    var n = Number(g.unresolved);
    if (!isFinite(n) || n < 1) return null;
    var ids = [];
    (Array.isArray(g.claimedIds) ? g.claimedIds : []).forEach(function (x) { var v = String(x || '').toLowerCase(); if (/^[0-9a-f]{24}$/.test(v) && ids.indexOf(v) === -1) ids.push(v); });
    return { unresolved: Math.floor(n), claimedIds: ids };
  }
  // Pick the one closet listing that belongs to an item with no saved id, without guessing. Safe ONLY when every sibling is accounted
  // for: the backend says this is the single unresolved item of its title, and exactly one closet candidate is left once the ids
  // already saved on siblings are removed. `complete` must be true only after the closet was scrolled until no more cards loaded.
  // Returns { id } or { id: '', reason, message } where message is the plain-language needs-info text for the activity log.
  function resolveDuplicateTitleId(candidates, titleGroup, complete) {
    var cands = [], seen = {};
    (candidates || []).forEach(function (c) { var id = String(c && c.id || '').toLowerCase(); if (/^[0-9a-f]{24}$/.test(id) && !seen[id]) { seen[id] = 1; cands.push(id); } });
    var tg = normalizeTitleGroup(titleGroup);
    var no = function (reason, message) { return { id: '', reason: reason, message: 'Needs info: ' + message }; };
    if (!cands.length) return no('no_candidates', 'no closet listing with this exact title was read.');
    if (!tg) return no('no_accounting', cands.length + ' closet listings share this exact title and FindA.Sale did not send which of them are already tied to other items.');
    var unclaimed = cands.filter(function (id) { return tg.claimedIds.indexOf(id) === -1; });
    if (!complete) return no('closet_incomplete', 'the closet did not finish loading, so not every listing with this title could be counted.');
    if (tg.unresolved > 1) return no('multiple_unresolved', tg.unresolved + ' FindA.Sale items share this title with no saved listing id and ' + unclaimed.length + ' closet listing(s) are unclaimed; they cannot be told apart, so none was edited. Each needs its Poshmark listing id saved once.');
    // 1.0.83 (2026-10-29 incident): claimedIds only lists ids saved on items with the SAME FindA.Sale title, so a listing whose id is saved
    // on a differently titled item (its live title was overwritten) still looks "unclaimed" here. Neither case below is proof, so neither
    // ever yields an id to edit: both are reported and nothing is edited.
    if (unclaimed.length === 1) return Object.assign(no('single_unclaimed_unproven', cands.length + ' closet listings share this exact title; one is not tied to a same-titled item, but listings saved on differently titled items are not counted, so it cannot be proven to be this item\'s. None was edited.'), { unclaimed: unclaimed.slice() });
    if (!unclaimed.length) return no('all_claimed', 'every closet listing with this title is already tied to another item.');
    return Object.assign(no('duplicate_copies_detected', unclaimed.length + ' closet listings carry this item\'s exact title. Editing them as copies of one item is switched off (they may belong to other items), so none was edited. Save this item\'s own Poshmark listing id once.'), { unclaimed: unclaimed.slice() });
  }
  // ---- Multi-copy edits (one FindA.Sale item that exists as several identical live listings) -------------------------
  // State lives in the engine scratch so it survives page navigations: copies (ids, canonical first), copyIdx, copyDone [ids],
  // copyFail [{id, code, reason}], copyGone [ids]. Only ever edits; never deletes or delists anything.
  function copyStart(copies) {
    var ids = [], seen = {};
    (copies || []).forEach(function (c) { var id = String(c || '').toLowerCase(); if (/^[0-9a-f]{24}$/.test(id) && !seen[id]) { seen[id] = 1; ids.push(id); } });
    return { copies: ids, copyIdx: 0, copyDone: [], copyFail: [], copyGone: [], remoteId: ids[0] || '', copyWait: false };
  }
  function isListingGone(code, reason) {
    return /^(api_get_failed|verify_get_failed|csrf_not_found|edit_page_http)/.test(String(code || '')) && /\b(404|410)\b/.test(String(reason || ''));
  }
  // One copy finished with `outcome` ({ state:'done'|'fail'|'blocked', code, reason }). Returns { next:'goto'|'finish', scratch, summary? }
  // where scratch is the PATCH to merge. A failed copy never stops the others; a block stops the rest (they are reported as untried).
  function copyAdvance(S, outcome) {
    var copies = (S && S.copies) || [];
    var idx = Number(S && S.copyIdx) || 0;
    var cur = copies[idx];
    var done = ((S && S.copyDone) || []).slice(), fail = ((S && S.copyFail) || []).slice(), gone = ((S && S.copyGone) || []).slice();
    var o = outcome || {};
    if (o.state === 'done') done.push(cur);
    else if (o.state === 'fail' && isListingGone(o.code, o.reason)) gone.push(cur);
    else fail.push({ id: cur, code: String(o.code || o.state || 'failed'), reason: String(o.reason || '').slice(0, 140) });
    var blocked = o.state === 'blocked';
    var nextIdx = idx + 1;
    var base = { copyDone: done, copyFail: fail, copyGone: gone };
    if (!blocked && nextIdx < copies.length) {
      return { next: 'goto', scratch: Object.assign(base, { copyIdx: nextIdx, remoteId: copies[nextIdx], copyWait: true, phase: 'api', apiTried: false, formFallback: false, oldPrice: null }) };
    }
    var untried = blocked ? copies.slice(nextIdx) : [];
    var summary = { canonical: copies[0] || '', total: copies.length, edited: done, failed: fail, gone: gone, untried: untried, blocked: blocked ? { code: o.code || 'blocked', reason: String(o.reason || '').slice(0, 140) } : null };
    summary.allOk = !fail.length && !untried.length && !blocked && done.length > 0;
    return { next: 'finish', scratch: Object.assign(base, { copyIdx: nextIdx }), summary: summary };
  }
  function short(id) { return String(id || '').slice(-6); }
  // One plain-language activity-log line listing every copy touched.
  function copySummaryLine(title, summary) {
    var s = summary || {};
    var parts = ['Edited ' + (s.edited || []).length + ' of ' + (s.total || 0) + ' identical Poshmark copies of "' + String(title || '').slice(0, 50) + '" (one FindA.Sale item published more than once)'];
    if ((s.edited || []).length) parts.push('edited: ' + s.edited.map(short).join(', '));
    if ((s.failed || []).length) parts.push('FAILED: ' + s.failed.map(function (f) { return short(f.id) + ' (' + f.code + ')'; }).join(', '));
    if ((s.gone || []).length) parts.push('no longer on Poshmark: ' + s.gone.map(short).join(', '));
    if ((s.untried || []).length) parts.push('not attempted (stopped early): ' + s.untried.map(short).join(', '));
    parts.push('nothing was deleted or delisted');
    return parts.join('; ');
  }
  // True when this entry is applicable and carries a usable target value.
  function hasWork(entry) {
    if (!entry || !entry.id) return false;
    if (entry.priceDrift && (entry.price == null || !(entry.price > 0))) return false;
    return !!(entry.priceDrift || entry.quantityDrift);
  }
  function wantsQuantity(platform, entry) {
    return !!(QTY_PLATFORMS[platform] && entry && entry.quantityDrift && entry.quantity != null && entry.quantity >= 1);
  }

  // ---- Prices --------------------------------------------------------------------------------------------------------
  // Whole dollars for Facebook / Poshmark / Grailed / Craigslist / Mercari (their price inputs are whole-dollar in practice
  // and the backend rounds FB's newPrice itself); Gumtree keeps cents when the price has them.
  function wholeDollars(price) { return Math.max(1, Math.round(Number(price))); }
  function formatPrice(platform, price) {
    var p = Number(price);
    if (!isFinite(p)) return '';
    if (platform === 'GUMTREE_AU') return (Math.round(p * 100) % 100 === 0) ? String(Math.round(p)) : p.toFixed(2);
    return String(wholeDollars(p));
  }
  // Parses "$1,250.00", "1250", "A$ 40" -> number, else null.
  function parsePriceText(text) {
    var m = /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/.exec(String(text == null ? '' : text));
    if (!m) return null;
    return Number(m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : ''));
  }
  // Does what the page shows equal what we wanted? Whole-dollar platforms tolerate cents (a $12.00 echo of 12; 12.4 rounds to 12).
  function pricesMatch(platform, shown, wanted) {
    var s = typeof shown === 'number' ? shown : parsePriceText(shown);
    var w = Number(wanted);
    if (s == null || !isFinite(w)) return false;
    if (platform === 'GUMTREE_AU') return Math.abs(s - w) < 0.005;
    return Math.abs(s - wholeDollars(w)) < 0.5 || Math.abs(s - w) < 0.005;
  }

  // ---- Titles --------------------------------------------------------------------------------------------------------
  function foldTitle(s) {
    var t = String(s == null ? '' : s);
    try { t = t.normalize('NFKC'); } catch (e) { /* old engine */ }
    return t.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
      .replace(/ /g, ' ').replace(/…/g, '...').replace(/\s+/g, ' ').trim().toLowerCase();
  }
  // Drops a trailing "$price [size...]" tail and a trailing ellipsis (closet/meta-link text, Craigslist "Title - $20").
  function cleanCandidateTitle(s) {
    var t = foldTitle(s);
    t = t.replace(/\s*-?\s*\$\s?\d[\d,]*(?:\.\d{1,2})?(?:\s[\s\S]*)?$/, '').trim();
    return t.replace(/\s*\.{3,}\s*$/, '').trim();
  }
  var MIN_TITLE = 8;
  // A candidate's text equals the wanted title, or (platform-truncated titles) is the wanted title minus one dangling
  // trailing word when the wanted title is long. Never a loose prefix/contains match.
  function titleEquals(candidateText, wanted) {
    var c = cleanCandidateTitle(candidateText);
    var w = foldTitle(wanted).replace(/\s*\.{3,}\s*$/, '');
    if (!c || !w || w.length < MIN_TITLE) return false;
    if (c === w) return true;
    // 2026-10-19: cleanCandidateTitle strips a trailing "$price ..." tail, which also eats real titles that contain a dollar
    // amount ("1950-C $50 *Minneapolis* Federal Reserve Star Note" became "1950-c" and never matched). Also accept the un-stripped text.
    if (foldTitle(candidateText).replace(/\s*\.{3,}\s*$/, '') === w) return true;
    // 1.0.91: Craigslist's dashboard shows "<title> - $<price>", so the un-stripped text above still carries " - $85" and the same
    // title was reported listing_not_found_on_dashboard (live: posting 7963221699). Strip ONLY that trailing price suffix, then
    // compare; also compare with decoration characters (* ~ ^ | # ! $) dropped on both sides, since Craigslist may drop or keep
    // them. Every word must still be the same, in the same order.
    var suffixless = foldTitle(candidateText).replace(/\s*-\s*\$\s?\d[\d,]*(?:\.\d{1,2})?\s*$/, '').replace(/\s*\.{3,}\s*$/, '').trim();
    if (suffixless === w) return true;
    var deco = function (x) { return String(x).replace(/[*~^|#!$]+/g, ' ').replace(/\s+/g, ' ').trim(); };
    if (deco(w).length >= MIN_TITLE && (deco(suffixless) === deco(w) || deco(c) === deco(w))) return true;
    if (w.length >= 75 && c.length >= 60 && w.length > c.length && w.indexOf(c) === 0 && /^[,;:]?\s+\S+$/.test(w.slice(c.length))) return true;
    return false;
  }
  // For cards whose text is a run-on of status + brand + title + price (Grailed, Facebook): the FULL wanted title must
  // appear inside the card text. Callers still demand exactly one matching card.
  function titleContained(cardText, wanted) {
    var w = foldTitle(wanted);
    if (!w || w.length < MIN_TITLE) return false;
    return foldTitle(cardText).indexOf(w) !== -1;
  }
  // Poshmark cuts titles to 80 characters (word boundary when one falls in the last 15 chars) when FindA.Sale posts them; keep in step
  // with truncatePoshmarkTitle in fas-poshmark.js.
  function poshmarkTitle(title) {
    var MAX = 80, t = String(title == null ? '' : title);
    if (t.length <= MAX) return t;
    var cut = t.slice(0, MAX), sp = cut.lastIndexOf(' ');
    return (sp > MAX - 15 ? cut.slice(0, sp) : cut).replace(/\s+$/, '');
  }
  // 2026-10-29 (owner-approved): Poshmark's validator flags "Cartridge" in a title as a possible vape item, so fas-poshmark.js posts
  // "Cart"/"Carts" instead (whole word, any case; a doubled word this creates collapses). Titles about vaping (vape, e-cig, THC,
  // oil, 510) are left alone. Keep in step with poshmarkCartTitle in fas-poshmark.js and the backend's poshmarkTitle.ts.
  var POSH_CART_VAPE_RE = /\b(?:vapes?|vaping|vaper|e-?cigs?|e-?cigarettes?|thc|oils?|510)\b/i;
  function poshmarkCartTitle(title) {
    var t = String(title == null ? '' : title);
    if (!/\bcartridges?\b/i.test(t) || POSH_CART_VAPE_RE.test(t)) return t;
    var upper = function (w) { return w === w.toUpperCase(); };
    var out = t.replace(/\b(cartridge)(s?)\b/gi, function (m, w, pl) {
      var base = upper(w) ? 'CART' : (w.charAt(0) === 'C' ? 'Cart' : 'cart');
      return base + (pl ? (upper(w) ? 'S' : 's') : '');
    });
    var prev;
    do {
      prev = out;
      out = out.replace(/\b(carts?)\s+(carts?)\b/i, function (m, a, b) { return (/s$/i.test(a) || !/s$/i.test(b)) ? a : a + (upper(a) ? 'S' : 's'); });
    } while (out !== prev);
    return out;
  }
  // Every title a Poshmark listing of this item can carry: as saved, 80-char trimmed, and the "Cart" form (full and trimmed).
  function poshmarkTitleVariants(wanted) {
    var w = String(wanted == null ? '' : wanted), out = [];
    [w, poshmarkTitle(w), poshmarkCartTitle(w), poshmarkTitle(poshmarkCartTitle(w))].forEach(function (v) { if (out.indexOf(v) === -1) out.push(v); });
    return out;
  }
  function titleEqualsPoshmark(candidateText, wanted) {
    return poshmarkTitleVariants(wanted).some(function (v) { return titleEquals(candidateText, v); });
  }
  // Closet search words: the "Cart"/"Cartridge" word is dropped when the two titles differ, so either posted form is found.
  function poshmarkSearchTitle(title) {
    var t = String(title == null ? '' : title);
    if (poshmarkCartTitle(t) === t) return t;
    var kept = t.split(/\s+/).filter(function (w) { return !/^cart(?:ridge)?s?$/i.test(w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')); }).join(' ');
    return kept || t;
  }
  // Closet lookup: the full title first, then the 80-char title that Poshmark actually shows, then the "Cart" forms. Each later
  // form is tried only when the earlier ones found nothing.
  function pickUniquePoshmark(candidates, wanted) {
    var vs = poshmarkTitleVariants(wanted), r = null;
    for (var i = 0; i < vs.length; i++) {
      r = pickUnique(candidates, vs[i], 'equals');
      if (r.reason !== 'none') return r;
    }
    return r;
  }
  // 2026-10-20: last resort for a Poshmark listing whose title was edited on FindA.Sale after it was posted (Celestion, banker's lamp,
  // microphone cable were all live under an older title). Guarded: >= 4 shared words, >= 60% of the shorter title's words shared,
  // every number in the shorter title present in the other, and no other closet card above 40% -- otherwise no match at all.
  var FUZZY_STOP = { a: 1, an: 1, the: 1, and: 1, with: 1, for: 1, of: 1, in: 1, to: 1, by: 1, or: 1, on: 1 };
  function titleWords(t) {
    var seen = {}, out = [];
    foldTitle(t).replace(/['’]/g, '').split(/[^a-z0-9]+/).forEach(function (w) {
      if (!w || FUZZY_STOP[w] || (w.length < 2 && !/\d/.test(w)) || seen[w]) return;
      seen[w] = 1; out.push(w);
    });
    return out;
  }
  function fuzzyTitleScore(a, b) {
    var A = titleWords(a), B = titleWords(b);
    if (!A.length || !B.length) return { shared: 0, ratio: 0, numsOk: false };
    var small = A.length <= B.length ? A : B, big = A.length <= B.length ? B : A;
    var inBig = {}; big.forEach(function (w) { inBig[w] = 1; });
    var shared = small.filter(function (w) { return inBig[w]; }).length;
    var numsOk = small.filter(function (w) { return /^\d+$/.test(w); }).every(function (w) { return inBig[w]; });
    return { shared: shared, ratio: shared / small.length, numsOk: numsOk };
  }
  function pickFuzzyPoshmark(candidates, wanted) {
    var scored = (candidates || []).map(function (c) {
      var best = { shared: 0, ratio: 0, numsOk: false }, bestText = '';
      (c.texts || []).forEach(function (t) {
        if (!t || String(t).length < 12) return;
        var sc = fuzzyTitleScore(t, wanted);
        if (sc.ratio > best.ratio || (sc.ratio === best.ratio && sc.shared > best.shared)) { best = sc; bestText = String(t).replace(/\s+/g, ' ').trim(); }
      });
      return { key: c.key, sc: best, text: bestText, cand: c };
    }).sort(function (x, y) { return y.sc.ratio - x.sc.ratio || y.sc.shared - x.sc.shared; });
    var top = scored[0], second = scored[1];
    if (!top || top.sc.shared < 4 || top.sc.ratio < 0.6 || !top.sc.numsOk) return { match: null, reason: 'none', count: 0 };
    if (second && second.key !== top.key && second.sc.ratio > 0.4) return { match: null, reason: 'ambiguous', count: 2 };
    return { match: top.cand, reason: 'fuzzy', count: 1, score: top.sc, matchedTitle: top.text };
  }
  // candidates: [{ key, texts: [string] }] -> { match: candidate|null, reason: 'ok'|'none'|'ambiguous', count }
  function pickUnique(candidates, wanted, mode) {
    var fn = mode === 'contains' ? titleContained : titleEquals;
    var hits = [];
    (candidates || []).forEach(function (c) {
      if ((c.texts || []).some(function (t) { return fn(t, wanted); })) hits.push(c);
    });
    var keys = {};
    hits.forEach(function (h) { keys[h.key] = h; });
    var uniq = Object.keys(keys);
    if (uniq.length === 1) return { match: keys[uniq[0]], reason: 'ok', count: 1 };
    return { match: null, reason: uniq.length === 0 ? 'none' : 'ambiguous', count: uniq.length };
  }

  // ---- Listing ids / urls --------------------------------------------------------------------------------------------
  function extractIdFromUrl(platform, url) {
    var u = String(url || '');
    var m;
    switch (platform) {
      case 'FACEBOOK': m = /\/marketplace\/item\/(\d{6,})/.exec(u) || (/^\d{6,}$/.test(u) ? [0, u] : null); return m ? m[1] : '';
      case 'POSHMARK': m = /(?:[-/])([0-9a-f]{24})(?:[/?#]|$)/i.exec(u) || (/^[0-9a-f]{24}$/i.test(u) ? [0, u] : null); return m ? m[1].toLowerCase() : '';
      case 'MERCARI': m = /\b(m\d{6,})\b/i.exec(u); return m ? m[1].toLowerCase() : '';
      case 'GRAILED': m = /\/listings\/(\d+)/.exec(u) || (/^\d+$/.test(u) ? [0, u] : null); return m ? m[1] : '';
      case 'CRAIGSLIST': m = /(?:^|[^\d])(\d{9,12})(?:[^\d]|$)/.exec(u); return m ? m[1] : '';
      case 'GUMTREE_AU': m = /(\d{8,12})(?:[/?#]|$)/.exec(u); return m ? m[1] : '';
      default: return '';
    }
  }
  var POSH_ID_RE = /^[0-9a-f]{24}$/i;
  function startUrl(platform, entry, cfg, idCache) {
    var c = cfg || {};
    var id = (entry && entry.remoteListingId) || (idCache && entry && idCache[platform + ':' + entry.id]) || '';
    switch (platform) {
      case 'FACEBOOK': return id ? 'https://www.facebook.com/marketplace/item/' + encodeURIComponent(id) + '/' : 'https://www.facebook.com/marketplace/you/selling';
      case 'POSHMARK': return POSH_ID_RE.test(id) ? 'https://poshmark.com/edit-listing/' + id : 'https://poshmark.com/feed';
      case 'MERCARI': return /^m\d+$/i.test(id) ? (c.MERC_EDIT_URL_PREFIX || 'https://www.mercari.com/sell/edit/') + id.toLowerCase() + '/' : (c.MERC_MANAGE_URL || 'https://www.mercari.com/mypage/listings/');
      case 'GRAILED': return /^\d+$/.test(id) ? 'https://www.grailed.com/listings/' + id + '/edit' : (c.GRAILED_MANAGE_URL || 'https://www.grailed.com/sell/for-sale');
      case 'CRAIGSLIST': return craigslistPageUrl(1);
      case 'GUMTREE_AU': return 'https://www.gumtree.com.au/m-my-ads.html';
      default: return '';
    }
  }
  // filter_active=all: without it Craigslist ignores filter_page (live 2026-10-29), so a page number from a scan opened the wrong rows.
  function craigslistPageUrl(n) { return 'https://accounts.craigslist.org/login/home?filter_page=' + n + '&show_tab=postings&filter_active=all'; }

  // ---- Poshmark JSON API (same-origin, cookie session) --------------------------------------------------------------
  // Keys that survive from the raw GET into the POST body: the documented phposh update whitelist plus the extra
  // fields the ai-listings create flow sends, passed through ONLY when the raw post carries them (so nothing resets).
  var POSH_PASS_THROUGH = ['catalog', 'inventory', 'original_price_amount', 'title', 'description', 'brand', 'condition', 'pictures',
    'seller_private_info', 'offer_auto_actions_v2_enabled', 'offer_auto_actions_min_price_amount', 'seller_shipping_discount', 'style_tags'];
  function isPoshmarkErrorPayload(json) {
    if (!json || typeof json !== 'object') return null;
    var e = json.error;
    if (e && typeof e === 'object') {
      var code = e.statusCode != null ? e.statusCode : (e.status != null ? e.status : '');
      var msg = String(e.errorMessage || e.message || '').slice(0, 120);
      if (!msg) { try { var rest = {}; Object.keys(e).forEach(function (k) { if (k !== 'statusCode' && k !== 'status' && k !== 'errorType' && k !== 'type') rest[k] = e[k]; }); msg = JSON.stringify(rest).slice(0, 300); } catch (x) { /* keep empty */ } }
      return 'poshmark_error:' + String(code) + ':' + String(e.errorType || e.type || '') + ':' + msg;
    }
    if (typeof e === 'string' && e) return 'poshmark_error:' + e.slice(0, 120);
    return null;
  }
  // raw: the post object from GET /vm-rest/posts/<id> (the response may be { data: {...} } or the post itself).
  function unwrapPoshmarkPost(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.data && typeof json.data === 'object' && !Array.isArray(json.data) && (json.data.id || json.data.title || json.data.inventory)) return json.data;
    if (json.post && typeof json.post === 'object') return json.post;
    return json;
  }
  function poshmarkPriceVal(post) {
    var p = post && post.price_amount;
    if (p && typeof p === 'object' && p.val != null) return parsePriceText(p.val);
    return null;
  }
  // Returns { body, changes, error }. wantPrice: dollars. wantQty: integer or null (leave inventory untouched).
  function buildPoshmarkUpdate(raw, wantPrice, wantQty) {
    if (!raw || typeof raw !== 'object') return { error: 'no_post' };
    if (raw.original_price_amount == null) return { error: 'original_price_amount_missing' };
    var post = {};
    POSH_PASS_THROUGH.forEach(function (k) { if (raw[k] !== undefined) post[k] = deepCopy(raw[k]); });
    var colors = [];
    if (Array.isArray(raw.colors)) raw.colors.forEach(function (c) { var n = c && typeof c === 'object' ? c.name : c; if (n) colors.push(n); });
    post.colors = colors;
    if (raw.cover_shot && raw.cover_shot.id) post.cover_shot = { id: raw.cover_shot.id };
    if (!Array.isArray(post.pictures)) post.pictures = [];
    if (!post.seller_private_info || typeof post.seller_private_info !== 'object') post.seller_private_info = {};
    var cur = raw.price_amount && typeof raw.price_amount === 'object' ? raw.price_amount : {};
    var changes = [];
    if (wantPrice != null) {
      post.price_amount = { val: String(wholeDollars(wantPrice)), currency_code: cur.currency_code || 'USD', currency_symbol: cur.currency_symbol || '$' };
      changes.push('price');
    } else {
      post.price_amount = deepCopy(raw.price_amount);
    }
    if (wantQty != null) {
      var inv = post.inventory;
      var sq = inv && Array.isArray(inv.size_quantities) ? inv.size_quantities : null;
      if (!sq || !sq.length) return { error: 'inventory_size_quantities_missing' };
      if (sq.length !== 1) return { error: 'multi_size_inventory_unsupported:' + sq.length };
      if (Number(sq[0].quantity_available) !== wantQty) { sq[0].quantity_available = wantQty; changes.push('quantity'); }
      // size_quantity_revision is echoed back exactly as read (it behaves as an optimistic-concurrency counter).
    }
    return { body: { post: post }, changes: changes };
  }
  // Fields that must be identical before/after our edit (price and a deliberate quantity change excluded). Returns the
  // names that differ, e.g. ['title','brand'] -- a non-empty list means the POST reset something it should not have.
  function poshmarkCollateralDiff(before, after, quantityChanged) {
    var diffs = [];
    ['title', 'description'].forEach(function (k) { if ((before && before[k]) !== (after && after[k])) diffs.push(k); });
    ['brand', 'condition'].forEach(function (k) { if (stableJson(before && before[k]) !== stableJson(after && after[k])) diffs.push(k); });
    var bp = before && Array.isArray(before.pictures) ? before.pictures.length : 0;
    var ap = after && Array.isArray(after.pictures) ? after.pictures.length : 0;
    if (bp !== ap) diffs.push('pictures');
    if (!quantityChanged && stableJson(sizeQty(before)) !== stableJson(sizeQty(after))) diffs.push('inventory');
    if (stableJson(before && before.original_price_amount) !== stableJson(after && after.original_price_amount)) diffs.push('original_price_amount');
    return diffs;
  }
  // 1.0.83: may a price/stock save go to Poshmark listing `targetId` for `item`? The item's own saved id is always allowed (so a listing
  // whose title was damaged can be repaired; the title is still never written). An item with a saved id may not touch any other id.
  // Without a saved id the target's CURRENT title must equal the item's title (as saved, Cart form, 80-char trim).
  function poshEditTargetCheck(item, targetId, listingTitle) {
    var saved = String((item && item.remoteListingId) || '').toLowerCase();
    var tid = String(targetId || '').toLowerCase();
    if (!POSH_ID_RE.test(tid)) return { ok: false, own: false, code: 'listing_title_mismatch', reason: 'No valid Poshmark listing id to check; nothing was saved' };
    if (POSH_ID_RE.test(saved)) {
      if (tid === saved) return { ok: true, own: true };
      return { ok: false, own: false, code: 'remote_id_mismatch', reason: 'Listing ...' + tid.slice(-6) + ' is not this item\'s saved Poshmark listing (...' + saved.slice(-6) + '); nothing was saved' };
    }
    var t = String(listingTitle == null ? '' : listingTitle).trim();
    if (!t) return { ok: false, own: false, code: 'listing_title_mismatch', reason: 'Could not read the current title of listing ...' + tid.slice(-6) + ', so it cannot be proven to be this item\'s; nothing was saved' };
    if (titleEqualsPoshmark(t, item && item.title)) return { ok: true, own: false };
    return { ok: false, own: false, code: 'listing_title_mismatch', reason: 'Listing ...' + tid.slice(-6) + ' is titled "' + t.slice(0, 80) + '", not this item\'s title; nothing was saved' };
  }
  // 1.0.83: names of the fields a built update would change besides price/quantity (must be empty before any save).
  function poshmarkUpdateTouched(before, post) {
    var out = [];
    ['title', 'description', 'brand', 'condition', 'catalog', 'pictures', 'style_tags'].forEach(function (k) {
      if (before && before[k] !== undefined && stableJson(before[k]) !== stableJson(post && post[k])) out.push(k);
    });
    return out;
  }

  // 1.0.85: the same pre-save guard for every other edit path (Mercari, Grailed, Craigslist, Gumtree AU, Facebook).
  // Title limits each marketplace applies to a FindA.Sale title when it is posted: Mercari maxlength 80 (fas-mercari.js),
  // Grailed 60 cut at a word (truncateGrailedTitle, fas-grailed.js), Craigslist 70 (fas-craigslist-removal-frame.js, live 1.0.82),
  // Facebook 100 and Gumtree AU 65 [unverified: no FindA.Sale poster truncates for them]. A truncated title only matches as a
  // pure prefix of the item title that is at most a couple of characters off the limit (never a loose prefix).
  var TITLE_LIMITS = { MERCARI: 80, GRAILED: 60, CRAIGSLIST: 70, GUMTREE_AU: 65, FACEBOOK: 100, POSHMARK: 80 };
  function truncAtWord(t, max) {
    var s = String(t == null ? '' : t);
    if (s.length <= max) return s;
    var cut = s.slice(0, max), sp = cut.lastIndexOf(' ');
    return (sp > 0 ? cut.slice(0, sp) : cut).replace(/\s+$/, '');
  }
  function titleEqualsFor(platform, candidateText, wanted) {
    if (platform === 'POSHMARK') return titleEqualsPoshmark(candidateText, wanted);
    var w = String(wanted == null ? '' : wanted), lim = TITLE_LIMITS[platform] || 0;
    var vs = [w];
    if (lim && w.length > lim) { vs.push(w.slice(0, lim)); vs.push(truncAtWord(w, lim)); }
    if (vs.some(function (v) { return titleEquals(candidateText, v); })) return true;
    if (!lim) return false;
    var fw = foldTitle(w).replace(/\s*\.{3,}\s*$/, '');
    if (fw.length <= lim) return false;
    return [foldTitle(candidateText).replace(/\s*\.{3,}\s*$/, ''), cleanCandidateTitle(candidateText)].some(function (c) {
      return !!c && c.length >= Math.max(MIN_TITLE, lim - 15) && c.length <= lim + 2 && c.length < fw.length && fw.indexOf(c) === 0;
    });
  }
  // The item's own saved listing id on `platform`, normalized ('' when none or unparseable). Craigslist also keeps it in listingRefs.
  function savedListingId(platform, item) {
    var raw = item && item.remoteListingId;
    if (!raw && platform === 'CRAIGSLIST' && item && item.listingRefs) raw = item.listingRefs.CRAIGSLIST;
    raw = raw == null ? '' : String(raw).trim();
    return raw ? extractIdFromUrl(platform, raw) : '';
  }
  // May a price/stock save go to `targetId` (the listing whose edit page is open; '' when unknown) for `item`?
  //  - the item's own saved remoteListingId is always allowed (a damaged listing can be repaired; the title is never written)
  //  - an item with a saved id may not touch a different known id (remote_id_mismatch)
  //  - otherwise the listing's CURRENT title must equal the item's title (platform truncation allowed), else listing_title_mismatch
  // Callers clear the target id from scratch on a refusal, so a refused id is never cached.
  function editTargetCheck(platform, item, targetId, listingTitle) {
    if (platform === 'POSHMARK') return poshEditTargetCheck(item, targetId, listingTitle);
    var L = LABELS[platform] || platform;
    var saved = savedListingId(platform, item);
    var rawT = targetId == null ? '' : String(targetId).trim();
    var tid = rawT ? (extractIdFromUrl(platform, rawT) || rawT.toLowerCase()) : '';
    if (saved && tid) {
      if (tid === saved) return { ok: true, own: true };
      return { ok: false, own: false, code: 'remote_id_mismatch', reason: L + ' listing ...' + tid.slice(-6) + ' is not this item\'s saved listing (...' + saved.slice(-6) + '); nothing was saved' };
    }
    // 1.0.90: this item has a saved listing id but the page's own id could not be read. A same-title sibling must not pass on the
    // title alone, so nothing is saved.
    if (saved && !tid) return { ok: false, own: false, code: 'remote_id_unknown', reason: 'Could not read which ' + L + ' listing this page is, and this item has a saved listing id (...' + saved.slice(-6) + '); nothing was saved' };
    var t = String(listingTitle == null ? '' : listingTitle).trim();
    var where = tid ? ' ...' + tid.slice(-6) : '';
    if (!t) return { ok: false, own: false, code: 'listing_title_mismatch', reason: 'Could not read the current title of the ' + L + ' listing' + where + ', so it cannot be proven to be this item\'s; nothing was saved' };
    if (titleEqualsFor(platform, t, item && item.title)) return { ok: true, own: false };
    return { ok: false, own: false, code: 'listing_title_mismatch', reason: L + ' listing' + where + ' is titled "' + t.slice(0, 80) + '", not this item\'s title; nothing was saved' };
  }
  function sizeQty(p) {
    var sq = p && p.inventory && Array.isArray(p.inventory.size_quantities) ? p.inventory.size_quantities : [];
    return sq.map(function (s) { return [s.size_id, s.quantity_available]; });
  }
  function poshmarkQuantity(post) {
    var sq = sizeQty(post);
    return sq.length === 1 ? Number(sq[0][1]) : null;
  }
  function deepCopy(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function stableJson(v) { try { return JSON.stringify(v === undefined ? null : v); } catch (e) { return 'unserializable'; } }

  // ---- Page-state classification -------------------------------------------------------------------------------------
  // text: lower-cased visible text sample; title: document.title. Returns { code, stopPlatform } or null.
  function classifyBlock(title, text, url) {
    var t = foldTitle(title);
    var x = foldTitle(String(text || '').slice(0, 3000));
    var u = String(url || '').toLowerCase();
    if (/^(access denied|just a moment|attention required|verify you are human|are you a (human|robot)|you have been blocked|request blocked|pardon our interruption)/.test(t)) return { code: 'challenge_page', stopPlatform: true };
    if (/\b(error 429|too many requests)\b/.test(t + ' ' + x.slice(0, 200))) return { code: 'http_429', stopPlatform: true };
    if (/\b(error 403|403 forbidden)\b/.test(t + ' ' + x.slice(0, 200))) return { code: 'http_403', stopPlatform: true };
    if (/action blocked|you(?:'|’)re temporarily blocked|you have been temporarily blocked|temporarily restricted|try again later.*(?:slow|too fast)|we limit how often/.test(x)) return { code: 'action_blocked', stopPlatform: true };
    if (/(\/login|\/signin|\/sign_in|\/sign-in|t-login[-a-z]*\.html|accounts\.craigslist\.org\/login(?!\/home))/.test(u) && !/login\/home/.test(u)) return { code: 'login_required', stopPlatform: true };
    if (/checkpoint/.test(u) && /facebook\.com/.test(u)) return { code: 'facebook_checkpoint', stopPlatform: true };
    return null;
  }

  // ---- Diagnostics / log ring buffers --------------------------------------------------------------------------------
  var SECRET_KEY_RE = /(token|csrf|xsrf|cookie|authorization|password|passwd|secret|crypt|session|jazoest|fb_dtsg|lsd)/i;
  function redact(value, depth) {
    var d = depth || 0;
    if (d > 6) return '[deep]';
    if (value == null) return value;
    if (typeof value === 'string') return value.length > 300 ? value.slice(0, 300) + '...' : value;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.slice(0, 60).map(function (v) { return redact(v, d + 1); });
    var out = {};
    Object.keys(value).slice(0, 80).forEach(function (k) { out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : redact(value[k], d + 1); });
    return out;
  }
  // Removes secret-looking query params from a URL (keeps the path -- that is the whole point of capturing it).
  function safeUrl(u) {
    try {
      var x = new URL(String(u), 'https://x.invalid/');
      var keep = [];
      x.searchParams.forEach(function (v, k) { keep.push(SECRET_KEY_RE.test(k) ? k + '=[redacted]' : k + '=' + String(v).slice(0, 40)); });
      return (/^https?:\/\/x\.invalid/.test(x.href) ? x.pathname : x.origin + x.pathname) + (keep.length ? '?' + keep.join('&') : '');
    } catch (e) { return String(u).slice(0, 200); }
  }
  function pushRing(arr, entry, max) {
    var a = Array.isArray(arr) ? arr.slice() : [];
    a.push(entry);
    var m = max || 100;
    return a.length > m ? a.slice(a.length - m) : a;
  }
  // diag store: { PLATFORM: [records] } keeping the newest `per` records per platform and capping total JSON size.
  function addDiag(store, platform, record, per, maxChars) {
    var s = store && typeof store === 'object' ? JSON.parse(JSON.stringify(store)) : {};
    s[platform] = pushRing(s[platform], record, per || 4);
    var lim = maxChars || 60000;
    var guard = 0;
    while (JSON.stringify(s).length > lim && guard++ < 50) {
      var biggest = Object.keys(s).sort(function (a, b) { return JSON.stringify(s[b]).length - JSON.stringify(s[a]).length; })[0];
      if (!s[biggest] || s[biggest].length <= 1) break;
      s[biggest] = s[biggest].slice(1);
    }
    return s;
  }

  // ---- Automatic failure forwarding (2026-10-17) ---------------------------------------------------------------------
  // A failed/blocked edit used to leave its diagnostics only in chrome.storage until someone clicked "Copy diagnostics".
  // buildDiag() makes a compact, scrubbed, size-capped record that background.js posts to the backend runtime log
  // (source FAS_EDIT_DIAG); diagThrottle() keeps a long queue from flooding it. Pure functions: unit-tested in Node.
  var DIAG_MAX_CHARS = 12000;
  var DIAG_WINDOW_MS = 15 * 60 * 1000;
  var DIAG_TRAIL_MAX = 25;
  // Path only: no origin, no query string, no fragment. Anything unparsable is cut at the first ? or #.
  function pathOnly(u) {
    var t = String(u == null ? '' : u);
    try { return new URL(t, 'https://x.invalid/').pathname.slice(0, 160); } catch (e) { return t.split(/[?#]/)[0].slice(0, 160); }
  }
  // Removes things that must never leave the browser from free text: emails, URLs (reduced to their path), long digit runs
  // (phones, card-like numbers), token-like strings and "Bearer x" / "key=value" secrets.
  function scrubText(v, max) {
    var t = String(v == null ? '' : v);
    t = t.replace(/https?:\/\/[^\s"'<>)]+/gi, function (m) { return pathOnly(m); });
    t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
    t = t.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]');
    t = t.replace(/\b(token|csrf|xsrf|cookie|authorization|password|secret|session|jazoest|fb_dtsg|lsd)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1$2[redacted]');
    t = t.replace(/\b[A-Za-z0-9_-]{28,}\b/g, '[token]');
    t = t.replace(/\b\d{13,19}\b/g, '[number]');
    t = t.replace(/\+?\(?\d{2,4}\)?[\s.-]\d{2,4}[\s.-]\d{2,4}(?:[\s.-]\d{2,4})?/g, function (m) { return m.replace(/\D/g, '').length >= 7 ? '[number]' : m; });
    var lim = max || 300;
    return t.length > lim ? t.slice(0, lim) + '...' : t;
  }
  // redact() (secret-named keys, depth/size caps) plus scrubText on every string leaf.
  function scrubDeep(value, depth) {
    var d = depth || 0;
    if (d > 6) return '[deep]';
    if (value == null) return value;
    if (typeof value === 'string') return scrubText(value, 300);
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.slice(0, 40).map(function (v) { return scrubDeep(v, d + 1); });
    var out = {};
    Object.keys(value).slice(0, 60).forEach(function (k) { out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : scrubDeep(value[k], d + 1); });
    return out;
  }
  // One page snapshot -> form field names/types, button labels, headings/visible text, request paths. Field VALUES are dropped.
  function compactSnapshot(d) {
    if (!d || typeof d !== 'object') return null;
    var o = { note: d.note ? scrubText(d.note, 80) : undefined, path: d.url ? pathOnly(d.url) : undefined, title: d.title ? scrubText(d.title, 80) : undefined,
      dialogs: d.dialogs, text: d.textSample ? scrubText(d.textSample, 200) : undefined };
    if (Array.isArray(d.buttons)) o.buttons = d.buttons.slice(0, 30).map(function (b) { return scrubText(typeof b === 'string' ? b : (b && (b.text || b.aria)) || '', 40); }).filter(Boolean);
    if (Array.isArray(d.inputs)) o.fields = d.inputs.slice(0, 30).map(function (i) {
      if (typeof i === 'string') return scrubText(i, 60);
      return scrubText([i.name || i.id || i.aria || i.ph || i.label || '', i.type || '', i.vis === false ? 'hid' : 'vis'].join(':'), 60);
    });
    if (Array.isArray(d.editish)) o.editish = d.editish.slice(0, 8).map(function (e) { return scrubText(typeof e === 'string' ? e : (e && (e.text || e.aria)) || '', 40); }).filter(Boolean);
    if (Array.isArray(d.requests)) o.requests = d.requests.slice(-8).map(function (r) { return pathOnly(typeof r === 'string' ? r : r && r.url); });
    if (d.resp != null) o.resp = scrubDeep(d.resp);         // HTTP error body captured by the engine (already redacted there, scrubbed again here)
    if (d.status != null) o.status = d.status;
    if (d.keys != null) o.keys = scrubDeep(d.keys);
    return o;
  }
  // The payload posted to the backend. rec = the diagRecord background.js already builds for the popup; meta = { version, suppressed, firstSinceStart }.
  function buildDiag(rec, meta) {
    rec = rec || {}; meta = meta || {};
    var det = rec.details && typeof rec.details === 'object' ? rec.details : {};
    var snaps = Array.isArray(rec.snapshots) ? rec.snapshots.slice(-2).map(compactSnapshot).filter(Boolean) : [];
    var trail = Array.isArray(rec.trail) ? rec.trail.slice(-DIAG_TRAIL_MAX).map(function (t) { return scrubText(typeof t === 'string' ? t : JSON.stringify(t), 120); }) : [];
    var out = {
      kind: 'edit', v: meta.version || '', platform: String(rec.platform || '').slice(0, 30), itemId: rec.itemId != null ? String(rec.itemId).slice(0, 40) : '',
      title: scrubText(String(rec.title || '').slice(0, 60), 60), outcome: rec.outcome || '', code: String(rec.code || '').slice(0, 60), step: scrubText(rec.step || '', 80),
      selector: scrubText(rec.selector || '', 120), reason: scrubText(rec.reason || '', 400),
      counts: { trail: Array.isArray(rec.trail) ? rec.trail.length : 0, snapshots: Array.isArray(rec.snapshots) ? rec.snapshots.length : 0 },
      http: det.status != null || det.resp != null ? { status: det.status, body: scrubDeep(det.resp) } : undefined,
      details: scrubDeep(det), trail: trail, snapshots: snaps,
      suppressedSinceLast: meta.suppressed || 0, firstSinceStart: !!meta.firstSinceStart
    };
    if (out.http && out.http.status == null && snaps.length) { var hs = snaps.filter(function (s) { return s && s.status != null; })[0]; if (hs) out.http.status = hs.status; }
    // Shrink until it fits: details first, then older snapshot, then trail.
    var guard = 0;
    while (JSON.stringify(out).length > DIAG_MAX_CHARS && guard++ < 8) {
      if (out.details && Object.keys(out.details).length) out.details = { trimmed: true };
      else if (out.snapshots.length > 1) out.snapshots = out.snapshots.slice(-1);
      else if (out.trail.length > 10) out.trail = out.trail.slice(-10);
      else if (out.snapshots.length) { out.snapshots = out.snapshots.map(function (s) { return { path: s.path, buttons: (s.buttons || []).slice(0, 10), fields: (s.fields || []).slice(0, 10), resp: s.resp }; }); }
      else { out.trail = []; out.http = undefined; }
    }
    return out;
  }
  // Per-(platform, code) throttle. store: { 'PLATFORM|code': { at, suppressed } } (kept by the caller). Returns { send, suppressed, store }.
  // The first occurrence for a key is always sent (callers pass a fresh store after an extension restart); repeats inside the window are
  // only counted, and the count rides along with the next full diagnostic.
  function diagThrottle(store, platform, code, now, windowMs) {
    var s = store && typeof store === 'object' ? JSON.parse(JSON.stringify(store)) : {};
    var key = String(platform || '') + '|' + String(code || '');
    var e = s[key], win = windowMs || DIAG_WINDOW_MS;
    if (!e || now - e.at >= win || now < e.at) { var sup = e ? e.suppressed || 0 : 0; s[key] = { at: now, suppressed: 0 }; return { send: true, suppressed: sup, store: s }; }
    e.suppressed = (e.suppressed || 0) + 1;
    return { send: false, suppressed: e.suppressed, store: s };
  }
  function describeFailure(platform, entry, code, step, selector) {
    return { platform: platform, itemId: entry && entry.id, title: entry && String(entry.title || '').slice(0, 80), code: code, step: step || '', selector: selector || '' };
  }

  // 1.0.23: hard pause of Craigslist PRICE-EDIT runs. 2026-11-01 (owner decision: lift the pause safely, one item first): the boolean became
  // a staged mode, cfg.FAS_CL_PRICE_EDIT_MODE (config.js):
  //   'paused' -- no Craigslist price edit runs at all (the 1.0.23 behaviour).
  //   'canary' -- at most ONE Craigslist item is edited per CL_CANARY_GAP_MS (24 h rolling, counted from when the attempt STARTED, so a crash
  //               mid-edit still uses up the day), then Craigslist edits stop. The attempt and its verified outcome are recorded (chrome.storage
  //               fasClCanary + an ExtensionRuntimeLog warn line, source cl_canary_edit) so the posting can be checked before switching to 'on'.
  //   'on'     -- normal runs, never more than CL_ON_RUN_CAP items per run (on top of LIMITS.CRAIGSLIST and the 1.0.85 pre-save title guard).
  // Anything else (missing, misspelt, the old FAS_CL_PRICE_EDITS_PAUSED key) is 'paused': fail closed.
  var CL_CANARY_GAP_MS = 24 * 60 * 60 * 1000;
  var CL_ON_RUN_CAP = 25;
  function clPriceEditMode(cfg) {
    var m = cfg && cfg.FAS_CL_PRICE_EDIT_MODE;
    return m === 'canary' || m === 'on' ? m : 'paused';
  }
  // canary: the stored fasClCanary record ({ at, ... }) or null. -> { mode, allowed, cap, reason, nextAt }
  function clEditGate(cfg, canary, now) {
    var mode = clPriceEditMode(cfg), t = typeof now === 'number' ? now : Date.now();
    if (mode === 'on') return { mode: mode, allowed: true, cap: CL_ON_RUN_CAP, reason: '', nextAt: null };
    if (mode === 'canary') {
      var last = canary && Number(canary.at);
      // a record from the future (clock moved back) also counts as "used": fail closed
      if (last && isFinite(last) && t - last < CL_CANARY_GAP_MS) return { mode: mode, allowed: false, cap: 0, reason: 'canary_used', nextAt: last + CL_CANARY_GAP_MS };
      return { mode: mode, allowed: true, cap: 1, reason: '', nextAt: null };
    }
    return { mode: 'paused', allowed: false, cap: 0, reason: 'paused', nextAt: null };
  }
  function isEditPausedByConfig(platform, cfg, canary, now) {
    return platform === 'CRAIGSLIST' && !clEditGate(cfg, canary, now).allowed;
  }
  // Which queued platform the edit pump works on next: first in PLATFORM_ORDER that has entries, is not in `busy` (a Set) and is not paused by config.
  function nextEditPlatform(pending, busy, cfg, canary, now) {
    pending = pending || {};
    return PLATFORM_ORDER.filter(function (p) { return !(busy && busy.has(p)) && !isEditPausedByConfig(p, cfg, canary, now) && Array.isArray(pending[p]) && pending[p].length; })[0];
  }
  // The canary item: a plain price change (finite positive price, no quantity work), preferring one whose posting URL is stored (it can be
  // checked publicly afterwards), then one with a stored posting id, then a title-only one. Entries are normalizeEntry() output. null = none.
  function pickCanaryEntry(entries) {
    var ok = (entries || []).filter(function (e) { return e && e.id && e.priceDrift && typeof e.price === 'number' && isFinite(e.price) && e.price > 0 && !e.quantityDrift; });
    var rank = function (e) { return /^https?:\/\/[^/]*craigslist\.org\//i.test(String(e.remoteListingUrl || '')) && e.remoteListingId ? 0 : (e.remoteListingId ? 1 : 2); };
    var best = null;
    ok.forEach(function (e) { if (!best || rank(e) < rank(best)) best = e; });
    return best;
  }

  // ---- Craigslist posting-id backfill (2026-11-01) --------------------------------------------------------------------
  // About half of the live Craigslist POSTED rows have no saved posting id, so removal and edits fall back to 70-char title matching.
  // The reconcile scan reads every posting (all statuses); this decides which items can safely get their id filled in:
  //   - only items whose saved id is KNOWN to be empty (idKnown: the backend sent craigslistRemoteListingId: null);
  //   - exactly ONE active posting matches the item's title (titleEqualsFor('CRAIGSLIST'), the truncation-aware match the 1.0.85
  //     title guard uses); two or more -> nothing for that item;
  //   - that posting is not already the saved id of another item, and does not also match another id-less item;
  //   - a (item, posting) pair the backend already refused is not re-sent for CL_BACKFILL_RETRY_MS.
  // items: [{ id, title, remoteId, idKnown }], rows: [{ postingId, status, titleRaw, href }], memo: { itemId: { postingId, at } }.
  // -> { report: [{ id, title, postingId, postingUrl }], skipped: { ambiguous, none, claimed, shared, memo }, capped }
  var CL_BACKFILL_CAP = 50;
  var CL_BACKFILL_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
  // A public posting URL for postingId ('' when href is not one): https://<site>.craigslist.org/.../<id>.html, never accounts./post.
  function clPublicPostingUrl(href, postingId) {
    var h = String(href || '').trim(), id = String(postingId || '');
    if (!/^\d{9,12}$/.test(id)) return '';
    var m = /^https:\/\/([a-z0-9-]+)\.craigslist\.org\/(?:[^?#\s]*\/)?(\d{9,12})\.html$/i.exec(h);
    if (!m || m[2] !== id || /^(accounts|post|www)$/i.test(m[1])) return '';
    return h.slice(0, 300);
  }
  function clBackfillDecide(items, rows, memo, now, cap) {
    var t = typeof now === 'number' ? now : Date.now(), lim = cap != null ? cap : CL_BACKFILL_CAP;
    memo = memo || {};
    var active = (rows || []).filter(function (r) { return r && r.status === 'active' && /^\d{6,}$/.test(String(r.postingId || '')); });
    var claimed = {};
    (items || []).forEach(function (it) { if (it && it.remoteId) claimed[String(it.remoteId)] = 1; });
    var skipped = { ambiguous: 0, none: 0, claimed: 0, shared: 0, memo: 0 };
    var cands = [], byPosting = {};
    (items || []).forEach(function (it) {
      if (!it || !it.id || !it.idKnown || it.remoteId || !it.title) return;
      var hits = active.filter(function (r) { return titleEqualsFor('CRAIGSLIST', r.titleRaw, it.title); });
      if (!hits.length) { skipped.none++; return; }
      if (hits.length > 1) { skipped.ambiguous++; return; }
      var pid = String(hits[0].postingId);
      if (claimed[pid]) { skipped.claimed++; return; }
      cands.push({ id: String(it.id), title: String(it.title), postingId: pid, postingUrl: clPublicPostingUrl(hits[0].href, pid) });
      byPosting[pid] = (byPosting[pid] || 0) + 1;
    });
    var report = [], capped = false;
    cands.forEach(function (c) {
      if (byPosting[c.postingId] > 1) { skipped.shared++; return; }
      var m = memo[c.id];
      if (m && m.postingId === c.postingId && t - Number(m.at || 0) < CL_BACKFILL_RETRY_MS) { skipped.memo++; return; }
      if (report.length < lim) report.push(c); else capped = true;
    });
    return { report: report, skipped: skipped, capped: capped };
  }

  var api = {
    isEditPausedByConfig: isEditPausedByConfig, nextEditPlatform: nextEditPlatform,
    CL_CANARY_GAP_MS: CL_CANARY_GAP_MS, CL_ON_RUN_CAP: CL_ON_RUN_CAP, clPriceEditMode: clPriceEditMode, clEditGate: clEditGate, pickCanaryEntry: pickCanaryEntry,
    CL_BACKFILL_CAP: CL_BACKFILL_CAP, CL_BACKFILL_RETRY_MS: CL_BACKFILL_RETRY_MS, clPublicPostingUrl: clPublicPostingUrl, clBackfillDecide: clBackfillDecide,
    LIMITS: LIMITS, PLATFORM_ORDER: PLATFORM_ORDER, LABELS: LABELS, QTY_PLATFORMS: QTY_PLATFORMS,
    MAX_ATTEMPTS: MAX_ATTEMPTS, BACKOFF_BASE_MS: BACKOFF_BASE_MS, BACKOFF_CAP_MS: BACKOFF_CAP_MS, PARK_MS: PARK_MS,
    backoffMs: backoffMs, shouldAttempt: shouldAttempt, recordFailure: recordFailure, isPriceRefused: isPriceRefused, recordPriceRefused: recordPriceRefused, freshRetriesFor: freshRetriesFor,
    FB_TERMS_CODE: FB_TERMS_CODE, FB_TERMS_NEEDS_YOU: FB_TERMS_NEEDS_YOU, fbTermsCheck: fbTermsCheck, recordTermsWait: recordTermsWait, adoptTermsWaits: adoptTermsWaits, clearTermsWaits: clearTermsWaits,
    POSH_HOLD_MS: POSH_HOLD_MS, poshCertifyReason: poshCertifyReason, poshHoldEligible: poshHoldEligible, poshHoldFor: poshHoldFor, isPoshEditHeld: isPoshEditHeld, prunePoshHolds: prunePoshHolds, poshListingPageState: poshListingPageState, poshHeldToCheck: poshHeldToCheck, poshHeldDone: poshHeldDone,
    pruneHourly: pruneHourly, allowance: allowance, jitterDelay: jitterDelay,
    normalizeEntry: normalizeEntry, normalizeTitleGroup: normalizeTitleGroup, resolveDuplicateTitleId: resolveDuplicateTitleId,
    copyStart: copyStart, copyAdvance: copyAdvance, copySummaryLine: copySummaryLine, isListingGone: isListingGone, hasWork: hasWork, wantsQuantity: wantsQuantity,
    wholeDollars: wholeDollars, formatPrice: formatPrice, parsePriceText: parsePriceText, pricesMatch: pricesMatch,
    foldTitle: foldTitle, cleanCandidateTitle: cleanCandidateTitle, titleEquals: titleEquals, titleContained: titleContained, pickUnique: pickUnique, pickUniquePoshmark: pickUniquePoshmark, pickFuzzyPoshmark: pickFuzzyPoshmark, fuzzyTitleScore: fuzzyTitleScore, poshmarkTitle: poshmarkTitle,
    poshmarkCartTitle: poshmarkCartTitle, poshmarkTitleVariants: poshmarkTitleVariants, titleEqualsPoshmark: titleEqualsPoshmark, poshmarkSearchTitle: poshmarkSearchTitle,
    extractIdFromUrl: extractIdFromUrl, startUrl: startUrl, craigslistPageUrl: craigslistPageUrl,
    isPoshmarkErrorPayload: isPoshmarkErrorPayload, unwrapPoshmarkPost: unwrapPoshmarkPost, poshmarkPriceVal: poshmarkPriceVal,
    buildPoshmarkUpdate: buildPoshmarkUpdate, poshmarkCollateralDiff: poshmarkCollateralDiff, poshEditTargetCheck: poshEditTargetCheck, poshmarkUpdateTouched: poshmarkUpdateTouched, TITLE_LIMITS: TITLE_LIMITS, titleEqualsFor: titleEqualsFor, savedListingId: savedListingId, editTargetCheck: editTargetCheck, poshmarkQuantity: poshmarkQuantity,
    classifyBlock: classifyBlock, redact: redact, safeUrl: safeUrl, pathOnly: pathOnly, scrubText: scrubText, scrubDeep: scrubDeep, compactSnapshot: compactSnapshot, buildDiag: buildDiag, diagThrottle: diagThrottle, DIAG_WINDOW_MS: DIAG_WINDOW_MS, DIAG_MAX_CHARS: DIAG_MAX_CHARS, pushRing: pushRing, addDiag: addDiag, describeFailure: describeFailure
  };
  root.FAS_EDIT_CORE = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
